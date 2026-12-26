/**
 * screen.js — Display screen logic
 *
 * Connects to /ws as client_type="screen". Plays the server's live HLS
 * stream via hls.js (or native HLS on Safari).
 *
 * Multi-screen sync strategy:
 *   1. On connect, the screen runs a short NTP-lite handshake to measure
 *      its clock offset against the server (serverNow() below).
 *   2. On 'play', the server supplies play_at (server Unix seconds). The
 *      screen waits until serverNow() === play_at before calling video.play().
 *   3. Pitch changes are sent back to the server; the server restarts the
 *      HLS session and broadcasts a fresh 'play' message to every screen.
 */
import Hls from 'hls.js'

const WS_RECONNECT_MS = 3000
const TIMESYNC_ROUNDS  = 5
const TIMESYNC_INTERVAL_MS = 30000

// Pre-roll gate: wait for a minimum seconds-ahead buffer before starting
// playback. Constrained clients (Fire TV / Silk) stall on 1s segments if
// playback begins the moment the first fragment is appended; a longer
// pre-roll gives the decoder + WiFi headroom to absorb network jitter.
const _UA = typeof navigator !== 'undefined' ? navigator.userAgent : ''
const _IS_CONSTRAINED = /\bSilk\b/i.test(_UA) || /\bAFT[A-Z0-9]+/i.test(_UA) || /Fire\s?TV/i.test(_UA)
const PREROLL_TARGET_SEC = _IS_CONSTRAINED ? 5.0 : 1.5
const PREROLL_MAX_WAIT_MS = 3000   // never block playback longer than this past play_at
const PREROLL_POLL_MS = 150

function initScreen() {
  return {
    // Connection / UI state
    connected: false,
    nowPlaying: null,
    upNext: null,
    queue: [],
    error: null,
    waitingForNext: false,
    currentlyPlaying: null,

    // Pitch
    semitones: 0,

    // Sync
    _serverOffsetMs: 0,     // serverNow() = Date.now() + _serverOffsetMs
    _serverTs: 0,           // ms since epoch when the song started (server frame)
    _playAt: 0,             // ms since epoch when all screens should begin
    _playTimer: null,

    // Progress
    playProgress: 0,
    _duration: 0,

    // Autoplay gating
    needsGesture: true,
    _pendingPlay: false,

    // DOM / media
    video: null,
    ws: null,
    _hls: null,
    _currentStreamUrl: null,  // dedupe repeated 'play' broadcasts with same URL
    _pingInterval: null,
    _timesyncInterval: null,

    async init() {
      this.video = this.$refs.video
      this._applyTheme()
      this._connect()
      await this._renderQR()
    },

    _applyTheme() {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
      document.documentElement.classList.toggle('dark', prefersDark)
    },

    async _renderQR() {
      const canvas = this.$refs.qrCanvas
      if (!canvas) return
      try {
        const QRCode = (await import('qrcode')).default
        await QRCode.toCanvas(canvas, location.origin, {
          width: 180,
          margin: 2,
          color: { dark: '#ffffff', light: '#00000000' },
        })
      } catch (e) {
        console.warn('QR render failed:', e)
      }
    },

    serverNow() { return Date.now() + this._serverOffsetMs },

    _connect() {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws'
      this.ws = new WebSocket(`${proto}://${location.host}/ws?client_type=screen&name=display`)

      this.ws.onopen = () => {
        this.connected = true
        this.error = null
        this._startTimeSync()
      }

      this.ws.onmessage = (ev) => {
        try { this._handle(JSON.parse(ev.data)) }
        catch (e) { console.error('WS parse error', e) }
      }

      this.ws.onerror = () => { this.connected = false }

      this.ws.onclose = () => {
        this.connected = false
        clearInterval(this._pingInterval)
        clearInterval(this._timesyncInterval)
        setTimeout(() => this._connect(), WS_RECONNECT_MS)
      }

      this._pingInterval = setInterval(() => {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'ping' }))
        }
      }, 30000)
    },

    // ── Clock sync ─────────────────────────────────────────────────────────
    _startTimeSync() {
      this._timesyncSamples = []
      let rounds = TIMESYNC_ROUNDS
      const send = () => {
        if (this.ws?.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ type: 'time_sync', t1: Date.now() }))
      }
      // Fire a short burst now to get an initial offset…
      const burst = setInterval(() => {
        if (--rounds <= 0) clearInterval(burst)
        send()
      }, 120)
      send()
      // …then one round every 30 s to compensate for drift.
      clearInterval(this._timesyncInterval)
      this._timesyncInterval = setInterval(send, TIMESYNC_INTERVAL_MS)
    },

    _recordTimeSync(msg) {
      const t4 = Date.now()
      const { t1, t2, t3 } = msg
      if (typeof t1 !== 'number') return
      const rtt    = (t4 - t1) - (t3 - t2)
      const offset = ((t2 - t1) + (t3 - t4)) / 2
      this._timesyncSamples.push({ rtt, offset })
      // Keep the 8 best (lowest-rtt) samples and use their median offset.
      this._timesyncSamples.sort((a, b) => a.rtt - b.rtt)
      this._timesyncSamples = this._timesyncSamples.slice(0, 8)
      const offsets = this._timesyncSamples.map(s => s.offset).sort((a, b) => a - b)
      this._serverOffsetMs = offsets[Math.floor(offsets.length / 2)]
    },

    // ── WS message dispatch ────────────────────────────────────────────────
    _handle(msg) {
      if (msg.type !== 'time_sync' && msg.type !== 'pong') {
        console.info('[ws]', msg.type, msg)
      }
      switch (msg.type) {
        case 'time_sync':
          this._recordTimeSync(msg)
          break

        case 'state':
          this.queue = msg.queue || []
          this.upNext = this.queue[0] || null
          if (msg.now_playing && msg.now_playing.stream_url) {
            // Joining mid-song: show the "waiting" screen; the next 'play'
            // broadcast (which also fires on pitch change) will start us.
            this.waitingForNext = true
            this.currentlyPlaying = msg.now_playing
          }
          break

        case 'play':
          this.waitingForNext = false
          this.currentlyPlaying = null
          this.nowPlaying = msg
          this.semitones = typeof msg.semitones === 'number' ? msg.semitones : 0
          // Defence against a stale queue snapshot: if our view of the queue
          // still carries the entry that just became now_playing, drop it so
          // upNext doesn't end up equal to nowPlaying.
          if (msg.queue_id != null) {
            const filtered = this.queue.filter(e => e.queue_id !== msg.queue_id)
            if (filtered.length !== this.queue.length) this.queue = filtered
          }
          this.upNext = this.queue[0] || null
          this._startPlayback(msg)
          break

        case 'queue_update':
          this.queue = msg.queue || []
          if (this.waitingForNext) {
            this.currentlyPlaying = msg.now_playing || this.currentlyPlaying
          } else if (this.nowPlaying) {
            this.nowPlaying = msg.now_playing || this.nowPlaying
          }
          this.upNext = this.queue[0] || null
          break

        case 'pause':
          if (this.video) this.video.pause()
          break

        case 'resume':
          if (this.video && this.nowPlaying) this.video.play().catch(() => {})
          break

        case 'stop':
          this.waitingForNext = false
          this.currentlyPlaying = null
          this.nowPlaying = null
          this.upNext = this.queue[0] || null
          this._stopPlayback()
          break
      }
    },

    // ── Playback ──────────────────────────────────────────────────────────
    _startPlayback(msg) {
      this._playAt   = (msg.play_at   || 0) * 1000
      this._serverTs = (msg.server_ts || 0) * 1000
      this._duration = msg.duration_secs || 0
      if (!msg.stream_url) return
      // Re-broadcasting the same stream_url (e.g. a redundant queue_update
      // translated into play) must NOT tear down and re-attach hls.js —
      // that would restart playback from segment 0 and look like a loop.
      if (msg.stream_url === this._currentStreamUrl) {
        console.info('[play] same stream_url, only rescheduling')
        this._schedulePlay()
        return
      }
      this._currentStreamUrl = msg.stream_url
      this._loadVideo(msg.stream_url)
    },

    _destroyHls() {
      if (this._hls) {
        try { this._hls.destroy() } catch (_) {}
        this._hls = null
      }
    },

    _loadVideo(url) {
      console.info('[load] new stream:', url)
      this.video.pause()
      clearTimeout(this._playTimer)
      this._stopEndWatchdog && this._stopEndWatchdog()
      this._destroyHls()
      this.playProgress = 0

      this.video.onerror = () => {
        const e = this.video.error
        console.error('Video error:', e ? `code=${e.code} message=${e.message}` : 'unknown')
      }
      this.video.ontimeupdate = () => {
        const dur = this._duration || this.video.duration
        if (dur && isFinite(dur)) {
          this.playProgress = Math.min(1, this.video.currentTime / dur)
        }
      }
      // Mark the song as ended exactly once, from whichever signal arrives
      // first: the native 'ended' event (currentTime == duration), or the
      // end-of-song watchdog below that catches cases where the video
      // freezes a hair short of duration.
      this._endedReported = false
      const reportEnded = (reason) => {
        if (this._endedReported) return
        this._endedReported = true
        this._stopEndWatchdog()
        console.info(`[video] song_ended (${reason}) @ currentTime=${this.video.currentTime.toFixed(2)}/${(this._duration || this.video.duration || 0).toFixed(2)}`)
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'song_ended' }))
        }
      }
      this._reportEnded = reportEnded

      this.video.onended = () => {
        const dur = this._duration || this.video.duration || 0
        const ct = this.video.currentTime
        // Guard against hls.js' default stall-nudge behavior landing
        // currentTime past the end of the source buffer and firing 'ended'
        // well before the song has actually finished. If we're far from
        // the server-authoritative duration, resume instead of advancing
        // the queue.
        if (dur && ct < dur - 2) {
          console.warn(`[video] spurious 'ended' at ${ct.toFixed(2)}s (duration ${dur.toFixed(2)}s); resuming`)
          const p = this.video.play()
          if (p !== undefined) p.catch(err => console.warn('resume failed:', err))
          return
        }
        reportEnded('native ended')
      }
      this.video.onseeked = () => {
        console.info('[video] seeked → ' + this.video.currentTime.toFixed(2))
      }
      this.video.onwaiting = () => {
        console.info('[video] waiting (buffer underrun) @ ' + this.video.currentTime.toFixed(2))
      }

      const isHls = /\.m3u8(\?|$)/.test(url)
      if (isHls && Hls.isSupported()) {
        const hls = new Hls({
          // ffmpeg writes segments as fast as it can and appends
          // #EXT-X-ENDLIST on exit. The playlist is always further
          // ahead than playback, so even during the brief "still live"
          // window the live-edge heuristics don't fight us.
          startPosition: 0,
          maxLiveSyncPlaybackRate: 1,
          enableWorker: true,
          lowLatencyMode: false,
          backBufferLength: 90,
          maxBufferLength: 60,
          // Disable the 60-MB byte cap so the time cap (maxBufferLength)
          // is what actually governs how far ahead we buffer; otherwise
          // high-bitrate videos end up with only ~3 s of head-room on
          // constrained devices.
          maxBufferSize: 0,
          // Completely disable hls.js' stall-nudge and gap-skip. Its
          // defaults (nudgeMaxRetry=3, nudgeOffset=0.1, maxBufferHole=
          // 0.1) treat any sub-second buffer stall as something to seek
          // past, which on Silk skipped ~1 s per stall mid-song and
          // cumulatively cut the end off every track. We belt-and-brace
          // the three relevant knobs: no retries, zero-length nudge,
          // and a gap-size threshold large enough that no real-world
          // hole ever qualifies. A real underrun now pauses briefly
          // instead of silently fast-forwarding.
          nudgeMaxRetry: 0,
          nudgeOffset: 0,
          maxBufferHole: 60,
          debug: false,
        })
        this._hls = hls
        hls.loadSource(url)
        hls.attachMedia(this.video)
        // BUFFER_EOS fires when hls.js finishes LOADING the last
        // fragment into the source buffer, which — now that ffmpeg
        // runs at full speed — happens many seconds before the <video>
        // element actually plays through the song. Rely on the native
        // 'ended' event instead, which fires once currentTime reaches
        // the duration set by #EXT-X-ENDLIST.
        hls.on(Hls.Events.ERROR, (_e, data) => {
          console.warn('[hls] ERROR', data.type, data.details, data.fatal ? '(fatal)' : '')
          if (data.fatal) {
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad()
            else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError()
          }
        })
      } else if (isHls && this.video.canPlayType('application/vnd.apple.mpegurl')) {
        this.video.src = url
        this.video.load()
      } else {
        this.video.src = url
        this.video.load()
      }

      if (this.needsGesture) {
        this._pendingPlay = true
        return
      }
      this._schedulePlay()
    },

    _schedulePlay() {
      clearTimeout(this._playTimer)
      const msUntilPlay = Math.max(0, this._playAt - this.serverNow())
      this._playTimer = setTimeout(() => this._doPlay(), msUntilPlay)
    },

    _doPlay() {
      // Pre-roll gate: on constrained devices (Fire TV / Silk) one-second
      // HLS segments underrun almost immediately if playback begins at
      // the instant the first fragment is appended. Delay play() until we
      // have PREROLL_TARGET_SEC buffered ahead of currentTime, but never
      // more than PREROLL_MAX_WAIT_MS past the scheduled start — a late
      // start beats a stall.
      const deadline = performance.now() + PREROLL_MAX_WAIT_MS

      const bufferedAhead = () => {
        const v = this.video
        if (!v) return 0
        const t = v.currentTime
        const b = v.buffered
        for (let i = 0; i < b.length; i++) {
          if (t >= b.start(i) && t <= b.end(i)) return b.end(i) - t
        }
        return b.length ? Math.max(0, b.end(0) - t) : 0
      }

      const startPlayback = () => {
        const p = this.video.play()
        if (p !== undefined) {
          p.catch(err => {
            if (err.name === 'NotAllowedError') {
              this.needsGesture = true
              this._pendingPlay = true
            } else {
              console.warn('Play failed:', err)
            }
          })
        }
        this._startEndWatchdog()
      }

      const tryPlay = () => {
        const ahead = bufferedAhead()
        if (ahead >= PREROLL_TARGET_SEC) {
          console.info(`[preroll] ready: ${ahead.toFixed(2)}s buffered`)
          startPlayback()
          return
        }
        if (performance.now() >= deadline) {
          console.info(`[preroll] deadline hit with ${ahead.toFixed(2)}s buffered, starting anyway`)
          startPlayback()
          return
        }
        this._playTimer = setTimeout(tryPlay, PREROLL_POLL_MS)
      }
      tryPlay()
    },

    unlockAndPlay() {
      this.needsGesture = false
      if (this._pendingPlay && this.video) {
        this._pendingPlay = false
        this._schedulePlay()
      }
    },

    _stopPlayback() {
      console.info('[stop] playback cleared')
      this._pendingPlay = false
      this._currentStreamUrl = null
      this.playProgress = 0
      this._duration = 0
      clearTimeout(this._playTimer)
      this._stopEndWatchdog()
      this._destroyHls()
      this.video.pause()
      this.video.removeAttribute('src')
      this.video.load()
    },

    // End-of-song watchdog: hls.js + <video> sometimes freeze a hair short
    // of the server-reported duration (last fragment EOS vs. duration
    // mismatch), which means 'ended' never fires and the queue would sit
    // on a frozen last frame until the server's 2-hour safety timeout.
    // Poll once a second while we're within the final few seconds of the
    // song; if currentTime hasn't advanced for a bit and we're close to
    // duration, treat the song as ended.
    _startEndWatchdog() {
      this._stopEndWatchdog()
      let lastCt = -1
      let stillSince = 0
      this._endWatchdogTimer = setInterval(() => {
        if (!this.video || this._endedReported) {
          this._stopEndWatchdog()
          return
        }
        const dur = this._duration || this.video.duration || 0
        if (!dur || !isFinite(dur)) return
        const ct = this.video.currentTime
        const remaining = dur - ct
        if (remaining > 3) {
          lastCt = -1
          stillSince = 0
          return
        }
        if (Math.abs(ct - lastCt) < 0.05) {
          stillSince += 1
        } else {
          lastCt = ct
          stillSince = 0
        }
        // Within 3 s of duration AND no currentTime movement for ~2 s → done.
        if (remaining < 3 && stillSince >= 2) {
          this._reportEnded && this._reportEnded('end-watchdog')
        }
      }, 1000)
    },

    _stopEndWatchdog() {
      if (this._endWatchdogTimer) {
        clearInterval(this._endWatchdogTimer)
        this._endWatchdogTimer = null
      }
    },

    clearError() {
      this.error = null
      if (this.video && this.nowPlaying) {
        this.video.play().catch(() => {})
      }
    },
  }
}

export { initScreen }
