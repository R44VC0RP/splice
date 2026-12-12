import { batch, createSignal } from "solid-js"

// The clock is the Web Audio AudioContext. While playing, the anchor maps the
// context time being heard to a timeline frame:
//   frame = anchor.frame + (heard - anchor.time) * fps * rate
// "heard" comes from getOutputTimestamp, so the output latency is included and
// the picture for a display refresh is the frame you hear when that refresh
// reaches the screen.
//
// Per-frame work stays out of Solid: one requestAnimationFrame loop calls the
// onFrame listeners directly. The playhead signal changes exactly when paused
// and only a few times a second while playing.

export interface Anchor {
  frame: number
  /** Context time the anchor frame is heard at; Infinity while prerolling. */
  time: number
}

type FrameListener = (frame: number, ts: number) => void

/** A range played forward over and over, or once and then stopped at its end (end is exclusive). */
export interface Loop {
  start: number
  end: number
  repeat: boolean
}


function outputLatency(c: AudioContext) {
  const l = c.outputLatency
  return typeof l === "number" && l > 0 && l < 0.5 ? l : c.baseLatency || 0
}

export function createTransport(opts: { fps: () => number; duration: () => number }) {
  let ctx: AudioContext | null = null
  let out: GainNode | null = null
  const [playhead, setPlayhead] = createSignal(0)
  const [playing, setPlaying] = createSignal(false)
  const [rate, setRate] = createSignal(1)
  const [anchor, setAnchor] = createSignal<Anchor>({ frame: 0, time: 0 })
  const [loopRange, setLoopRange] = createSignal<Loop | null>(null)
  const listeners = new Set<FrameListener>()
  let preroll: ((frame: number, rate: number) => Promise<unknown>) | null = null

  // plain mirrors read by the frame loop
  let isPlaying = false
  let rateV = 1
  let anchorV: Anchor = { frame: 0, time: 0 }
  let loopV: Loop | null = null
  let current = 0
  let token = 0
  let raf = 0
  let lastCoarse = 0

  // heard context time = performance.now() / 1000 + offset
  let offset: number | null = null
  let tickMs = 1000 / 60
  let lastTs = 0
  let px = 1
  let py = 0
  let phaseFresh = true
  const trace: { ts: number; exact: number; n: number; off: number; raw: number; state: string }[] = []
  let lastRaw = 0

  function audio(): AudioContext {
    if (!ctx) {
      // 48 kHz matches the server's audio proxies, so nothing is resampled.
      ctx = new AudioContext({ sampleRate: 48000, latencyHint: "playback" })
      out = ctx.createGain()
      out.connect(ctx.destination)
    }
    return ctx
  }

  function output(): GainNode {
    audio()
    return out!
  }

  /**
   * How far ahead of currentTime a change must be scheduled so the audio
   * thread, which renders in batches of baseLatency, has not already played
   * past it. Anything scheduled sooner would jump instead of ramping (a click).
   */
  function lead() {
    const b = ctx?.baseLatency
    return (typeof b === "number" && b > 0 && b < 0.2 ? b : 0.02) + 0.012
  }

  /** snap: follow the device timestamp exactly (while the first frame is held nothing moves, and the output latency is still settling). */
  function sampleOffset(snap = false) {
    const c = ctx
    if (!c) return
    let raw: number
    const o = typeof c.getOutputTimestamp === "function" ? c.getOutputTimestamp() : undefined
    if (o && o.contextTime && o.performanceTime) raw = o.contextTime - o.performanceTime / 1000
    else raw = c.currentTime - outputLatency(c) - performance.now() / 1000
    lastRaw = raw
    if (snap || offset === null || Math.abs(raw - offset) > 0.03) offset = raw
    else offset += (raw - offset) * 0.03
  }

  /** Context time heard at a performance.now() time. */
  function heardAt(perfMs: number) {
    if (offset === null) sampleOffset()
    return perfMs / 1000 + (offset ?? 0)
  }

  /** performance.now() time a context time is heard at. */
  function perfFor(contextTime: number) {
    if (offset === null) sampleOffset()
    return (contextTime - (offset ?? 0)) * 1000
  }

  /** Exact (fractional) timeline position heard at a performance time. */
  function exactAt(perfMs: number) {
    if (!isPlaying) return current
    const a = anchorV
    const t = heardAt(perfMs)
    if (!(t > a.time)) return a.frame
    return a.frame + (t - a.time) * opts.fps() * rateV
  }

  // The frame nearest the heard position goes on screen (picture within half a
  // frame of the sound). When the display refresh rate is a whole multiple of
  // the frame rate, the refreshes are also kept away from frame boundaries (at
  // most half a frame of bias), so clock jitter never shows one frame twice and
  // skips the next.
  function pick(exact: number) {
    const e = exact + 0.5
    const perFrame = 1000 / tickMs / (opts.fps() * Math.abs(rateV))
    const k = Math.round(perFrame)
    if (k < 1 || Math.abs(perFrame - k) > 0.06) return Math.floor(e)
    const psi = e * k - Math.floor(e * k)
    const a = psi * 2 * Math.PI
    if (phaseFresh) {
      px = Math.cos(a)
      py = Math.sin(a)
      phaseFresh = false
    } else {
      px += (Math.cos(a) - px) * 0.05
      py += (Math.sin(a) - py) * 0.05
    }
    let mean = Math.atan2(py, px) / (2 * Math.PI)
    if (mean < 0) mean += 1
    let b = 0.5 - mean
    if (b >= 0.5) b -= 1
    if (b < -0.5) b += 1
    return Math.floor(e + b / k)
  }

  function emit(n: number, ts: number) {
    for (const l of listeners) l(n, ts)
  }

  function loop(ts: number) {
    raf = 0
    if (!isPlaying) return
    if (lastTs) {
      const dt = ts - lastTs
      if (dt > 4 && dt < 40) tickMs += (dt - tickMs) * 0.05
    }
    lastTs = ts
    const end = opts.duration()
    let n = anchorV.frame
    if (Number.isFinite(anchorV.time)) {
      sampleOffset(heardAt(ts + tickMs) <= anchorV.time)
      const exact = exactAt(ts + tickMs) // on screen at the next refresh
      const lp = loopV
      if (lp && rateV > 0 && exact >= lp.end) {
        if (!lp.repeat) return stop(Math.max(0, Math.min(end, lp.end) - 1))
        seek(lp.start)
        raf = requestAnimationFrame(loop)
        return
      }
      if (rateV > 0 && exact >= end) return stop(Math.max(0, end - 1))
      if (rateV < 0 && exact < 0) return stop(0)
      n = Math.max(0, Math.min(Math.min(lp?.end ?? end, end) - 1, pick(exact)))
      if (trace.length < 40) trace.push({ ts: Math.round(ts * 10) / 10, exact: Math.round((exact - anchorV.frame) * 1000) / 1000, n: n - anchorV.frame, off: Math.round((offset ?? 0) * 1e5) / 1e5, raw: Math.round(lastRaw * 1e5) / 1e5, state: ctx?.state ?? "" })
    }
    current = n
    if (ts - lastCoarse > 250) {
      lastCoarse = ts
      setPlayhead(n)
    }
    emit(n, ts)
    raf = requestAnimationFrame(loop)
  }

  /** Playing ends a loop by stopping, seeking outside it or going backwards. */
  function setLoop(l: Loop | null) {
    loopV = l
    setLoopRange(l)
  }

  function stop(at: number) {
    token++
    if (loopV) setLoop(null)
    if (raf) cancelAnimationFrame(raf)
    raf = 0
    isPlaying = false
    current = Math.max(0, Math.round(at))
    batch(() => {
      setPlaying(false)
      setPlayhead(current)
    })
    emit(current, performance.now())
  }

  async function play(r = 1) {
    const c = audio()
    if (c.state === "suspended") void c.resume()
    const end = opts.duration()
    if (end <= 0) return
    const was = isPlaying
    let f = current
    if (r > 0 && f >= end - 1 && !loopV) f = 0
    if (r < 0 && f <= 0) return
    if (r < 0 && loopV) setLoop(null)
    const my = ++token
    isPlaying = true
    rateV = r
    current = f
    anchorV = { frame: f, time: Infinity }
    batch(() => {
      setRate(r)
      setAnchor(anchorV)
      setPlayhead(f)
      setPlaying(true)
    })
    lastTs = 0
    emit(f, performance.now())
    if (!raf) raf = requestAnimationFrame(loop)
    // Wait (briefly) for the first frames so playback doesn't start by dropping them.
    if (!was && preroll) await Promise.race([preroll(f, r), new Promise((res) => setTimeout(res, 800))])
    if (my !== token) return
    if (c.state !== "running") await Promise.race([c.resume(), new Promise((res) => setTimeout(res, 300))]).catch(() => {})
    if (my !== token) return
    anchorV = { frame: anchorV.frame, time: c.currentTime + lead() + 0.01 }
    offset = null
    trace.length = 0
    phaseFresh = true
    setAnchor(anchorV)
  }

  function pause() {
    if (isPlaying) stop(current)
  }

  function toggle() {
    if (isPlaying) pause()
    else void play(1)
  }

  /** The playhead is always on a frame that exists: 0 .. duration - 1. */
  function seek(frame: number) {
    const last = Math.max(0, opts.duration() - 1)
    const f = Math.max(0, Math.min(Math.round(frame), last))
    if (loopV && (f < loopV.start || f >= loopV.end)) setLoop(null)
    current = f
    if (isPlaying && ctx) {
      anchorV = { frame: f, time: Number.isFinite(anchorV.time) ? ctx.currentTime + lead() + 0.01 : Infinity }
      phaseFresh = true
      batch(() => {
        setAnchor(anchorV)
        setPlayhead(f)
      })
    } else setPlayhead(f)
    emit(f, performance.now())
  }

  function step(n: number) {
    pause()
    seek(current + n)
  }

  /** L: forward, doubling up to 4x. J: reverse picture, doubling up to 4x. K: stop. */
  function shuttle(dir: 1 | -1) {
    if (!isPlaying || Math.sign(rateV) !== dir) void play(dir)
    else void play(dir * Math.min(4, Math.abs(rateV) * 2))
  }

  function onFrame(fn: FrameListener) {
    listeners.add(fn)
    return () => void listeners.delete(fn)
  }

  function dispose() {
    token++
    if (raf) cancelAnimationFrame(raf)
    raf = 0
    listeners.clear()
    if (ctx) void ctx.close()
    ctx = null
  }

  return {
    playhead,
    playing,
    rate,
    anchor,
    loop: loopRange,
    setLoop,
    audio,
    output,
    hasAudio: () => ctx !== null,
    lead,
    audioInfo: () => (ctx ? { sampleRate: ctx.sampleRate, baseLatency: ctx.baseLatency, outputLatency: ctx.outputLatency, state: ctx.state } : null),
    /** The live playhead frame, without subscribing. */
    now: () => current,
    isPlaying: () => isPlaying,
    tickMs: () => tickMs,
    trace: () => trace,
    heardAt,
    perfFor,
    exactAt,
    onFrame,
    setPreroll: (fn: typeof preroll) => void (preroll = fn),
    play,
    pause,
    toggle,
    seek,
    step,
    shuttle,
    dispose,
  }
}

export type Transport = ReturnType<typeof createTransport>