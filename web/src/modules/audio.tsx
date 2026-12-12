import { createEffect, createMemo, createResource, createRoot, createSignal, onCleanup, onMount, untrack } from "solid-js"
import type { Clip, Project } from "../../../shared/types"
import type { Anchor } from "../editor/transport"
import type { Editor } from "../editor/state"
import { tok } from "../kit"
import type { ClipOverlayProps, Module, PanelProps } from "../modules"
import { dbToGain } from "../time"
import { loadPeaks, peakAt, type Peaks } from "./peaks"

// Audio, as in Premiere: only clips on audio tracks sound (a video track's
// clip is picture only), with the clip and track gain and the fades; a muted
// track is silent, and once any track is soloed only soloed tracks sound.
// Also draws waveforms on audio clips and runs the Audio Meters panel.

const buffers = new Map<string, AudioBuffer>()
const loading = new Map<string, Promise<void>>()

/** Every start, stop, seek and clip edge without a fade ramps over this long, so nothing clicks. */
const DECLICK = 0.004

/** Fade envelope (0..1) at a frame offset inside the clip. */
export function envelope(c: Pick<Clip, "dur" | "fadeIn" | "fadeOut">, fo: number) {
  const fi = Math.min(c.fadeIn, c.dur)
  const fout = Math.min(c.fadeOut, Math.max(0, c.dur - fi))
  let e = 1
  if (fi > 0 && fo < fi) e = Math.min(e, Math.max(0, fo / fi))
  if (fout > 0 && fo > c.dur - fout) e = Math.min(e, Math.max(0, (c.dur - fo) / fout))
  return e
}

/**
 * Gain breakpoints of a clip (clip-relative frame, 0..1): its fades, or a
 * few-ms ramp at an edge without one, unless that edge continues the same
 * audio seamlessly (`head` / `tail` false).
 */
function gainPoints(c: Pick<Clip, "dur" | "fadeIn" | "fadeOut">, fps: number, edges = { head: true, tail: true }): [number, number][] {
  const dk = DECLICK * fps
  const fi = Math.min(c.fadeIn, c.dur)
  const fo = Math.min(c.fadeOut, Math.max(0, c.dur - fi))
  const a = fi > 0 ? fi : edges.head ? Math.min(dk, c.dur / 2) : 0
  const b = fo > 0 ? fo : edges.tail ? Math.min(dk, c.dur / 2) : 0
  return [
    [0, a > 0 ? 0 : 1],
    [a, 1],
    [Math.max(a, c.dur - b), 1],
    [c.dur, b > 0 ? 0 : 1],
  ]
}

/**
 * Clips that continue each other exactly (same track and media, the second
 * starting where the first ends in both timeline and source, same gain, no
 * fade between them, a split left as it was) play as one run from one source,
 * so the cut is sample-exact and gets no declick.
 */
interface Run {
  track: string
  media: string
  start: number
  in: number
  dur: number
  gain: number
  fadeIn: number
  fadeOut: number
}

/** Audio tracks that sound right now: not muted, and soloed if anything is. */
export function audible(p: Project) {
  const audio = p.tracks.filter((t) => t.kind === "audio")
  const solo = audio.some((t) => t.solo)
  return new Set(audio.filter((t) => !t.muted && (!solo || t.solo)).map((t) => t.id))
}

function runs(p: Project): Run[] {
  const out: Run[] = []
  const on = audible(p)
  const sorted = p.clips.filter((c) => !c.muted && on.has(c.track)).slice().sort((x, y) => (x.track < y.track ? -1 : x.track > y.track ? 1 : x.start - y.start))
  let cur: Run | null = null
  for (const c of sorted) {
    if (
      cur &&
      cur.track === c.track &&
      cur.media === c.media &&
      cur.start + cur.dur === c.start &&
      cur.in + cur.dur === c.in &&
      cur.gain === c.gain &&
      cur.fadeOut === 0 &&
      c.fadeIn === 0
    ) {
      cur.dur += c.dur
      cur.fadeOut = c.fadeOut
      continue
    }
    cur = { track: c.track, media: c.media, start: c.start, in: c.in, dur: c.dur, gain: c.gain, fadeIn: c.fadeIn, fadeOut: c.fadeOut }
    out.push(cur)
  }
  return out
}

function valueAt(pts: [number, number][], x: number) {
  if (x <= pts[0][0]) return pts[0][1]
  for (let i = 1; i < pts.length; i++) {
    const [x1, y1] = pts[i]
    if (x <= x1) {
      const [x0, y0] = pts[i - 1]
      return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0)
    }
  }
  return pts[pts.length - 1][1]
}

interface Session {
  anchor: Anchor
  gain: GainNode
  /** When its fade-in starts. */
  t0: number
  sources: AudioBufferSourceNode[]
}

function audioSetup(ed: Editor) {
  const tr = ed.transport
  const [decoded, setDecoded] = createSignal(0)
  let session: Session | null = null

  function ensure(mid: string) {
    const url = ed.url.audio(mid)
    if (buffers.has(url) || loading.has(url)) return
    const job = fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status))
        return r.arrayBuffer()
      })
      .then((buf) => tr.audio().decodeAudioData(buf))
      .then((ab) => {
        buffers.set(url, ab)
        setDecoded((n) => n + 1)
      })
      .catch(() => {})
      .finally(() => loading.delete(url))
    loading.set(url, job)
  }

  /** Fade the playing sources out from `at` (or as soon as the audio thread can still ramp) and stop them. */
  function endSession(at: number) {
    const s = session
    session = null
    if (!s) return
    const c = tr.audio()
    at = Math.max(at, c.currentTime + tr.lead())
    // An explicit value at `at` (where the fade-in has got to by then), so the
    // ramp to silence starts there and not from the last event in the past.
    const g = s.gain.gain
    g.cancelScheduledValues(at)
    g.setValueAtTime(Math.max(0, Math.min(1, (at - s.t0) / DECLICK)), at)
    g.linearRampToValueAtTime(0, at + DECLICK)
    for (const src of s.sources) {
      try {
        src.stop(at + DECLICK + 0.002)
      } catch {}
    }
    const node = s.gain
    setTimeout(() => node.disconnect(), Math.max(0, at - c.currentTime + 0.2) * 1000)
  }

  /** Schedule every clip from context time t0 on the anchor's line, fading in over a few ms. */
  function startSession(anchor: Anchor, rate: number, t0: number) {
    const c = tr.audio()
    const fps = ed.fps()
    const f0 = anchor.frame + (t0 - anchor.time) * fps * rate
    const at = (f: number) => t0 + (f - f0) / fps / rate
    const bus = c.createGain()
    bus.gain.setValueAtTime(0, t0)
    bus.gain.linearRampToValueAtTime(1, t0 + DECLICK)
    bus.connect(tr.output())
    const sources: AudioBufferSourceNode[] = []
    for (const clip of runs(ed.project)) {
      const m = ed.mediaById(clip.media)
      const track = ed.trackById(clip.track)
      if (!m?.hasAudio || !track) continue
      const buf = buffers.get(ed.url.audio(m.id))
      if (!buf) continue
      // a proxy a little shorter than the clip still ends on a ramp
      const dur = Math.min(clip.dur, Math.floor(buf.duration * fps - clip.in))
      if (dur <= 0) continue
      const end = clip.start + dur
      if (end <= f0) continue
      const from = Math.max(clip.start, f0)
      const offset = (clip.in + (from - clip.start)) / fps
      const when = at(from)
      const src = c.createBufferSource()
      src.buffer = buf
      src.playbackRate.value = rate
      const g = c.createGain()
      const base = dbToGain(clip.gain + track.gain)
      const pts = gainPoints({ dur, fadeIn: clip.fadeIn, fadeOut: clip.fadeOut }, fps)
      const x0 = from - clip.start
      g.gain.setValueAtTime(base * valueAt(pts, x0), when)
      for (const [x, v] of pts) if (x > x0) g.gain.linearRampToValueAtTime(base * v, at(clip.start + x))
      src.connect(g).connect(bus)
      src.start(when, offset, (end - from) / fps)
      sources.push(src)
    }
    session = { anchor, gain: bus, t0, sources }
  }

  const dispose = createRoot((dispose) => {
    // fetch and decode each media's audio proxy once, when an audio track uses it
    createEffect(() => {
      const ids = new Set(ed.project.clips.filter((c) => ed.trackById(c.track)?.kind === "audio").map((c) => c.media))
      for (const mid of ids) if (ed.mediaById(mid)?.hasAudio) ensure(mid)
    })
    // Notes, graphics and picture edits don't interrupt scheduled sound.
    const mix = createMemo(() => JSON.stringify([
      ed.fps(), runs(ed.project), ed.audioTracks().map((t) => [t.id, t.gain]),
    ]))
    createEffect(() => {
      const playing = tr.playing()
      const rate = tr.rate()
      const anchor = tr.anchor()
      mix()
      decoded()
      untrack(() => {
        if (!tr.hasAudio()) return
        const c = tr.audio()
        if (!playing || rate <= 0 || !Number.isFinite(anchor.time)) {
          endSession(c.currentTime + tr.lead())
          return
        }
        // same timing line (an edit, a proxy finished decoding): crossfade in place
        const same = session?.anchor === anchor
        const soon = c.currentTime + tr.lead()
        const t0 = same ? soon : Math.max(anchor.time, soon)
        endSession(same ? t0 : soon)
        startSession(anchor, rate, t0)
      })
    })
    return dispose
  })

  const stats = (window as any).__spliceStats
  if (stats) stats.meter = () => meters.get(ed)?.read()
  return () => {
    if (tr.hasAudio()) endSession(tr.audio().currentTime)
    dispose()
  }
}

/**
 * Waveform height (0..1) for a peak, on a decibel scale so quiet passages stay
 * readable. Gain moves it only gently (the gain line shows the real value).
 */
const RANGE_DB = 54
function level(peak: number, gainDb: number) {
  if (peak <= 1e-5) return 0
  const db = 20 * Math.log10(peak) + gainDb * 0.3
  return Math.max(0, Math.min(1, (db + RANGE_DB) / RANGE_DB))
}

// Waveforms are drawn as Premiere draws them, rectified and rising from the
// bottom of the clip, in tiles placed in the media's own coordinates, only for
// the part of the clip on screen. A tile is redrawn in place only when what it
// shows changes (zoom, gain, a fade over it); moving or trimming a clip just
// slides the tiles. Tiles that scroll out of view are reused for the ones
// scrolling in, so the DOM never changes while you work.
const TILE = 256

interface Tile {
  cv: HTMLCanvasElement
  key: string
}

function Waveform(props: ClipOverlayProps) {
  let box!: HTMLDivElement
  const on = () => props.track?.kind === "audio" && !!props.media?.hasAudio && props.editor.prefs.waves
  const [peaks] = createResource(
    () => (on() ? { url: props.editor.url.peaks(props.media!.id), secs: props.media!.seconds } : undefined),
    (k) => loadPeaks(k.url, k.secs),
  )
  const tiles = new Map<number, Tile>()

  function draw(cv: HTMLCanvasElement, i: number, ppf: number, c: Clip, h: number, p: Peaks | null | undefined, color: string) {
    const dpr = window.devicePixelRatio || 1
    // one px wider than the step, so neighbouring tiles overlap and no seam shows at fractional positions
    const w = Math.round((TILE + 1) * dpr)
    const hh = Math.max(1, Math.round(h * dpr))
    if (cv.width !== w || cv.height !== hh) {
      cv.width = w
      cv.height = hh
    }
    const g = cv.getContext("2d")!
    g.clearRect(0, 0, w, hh)
    if (!p) return
    g.fillStyle = color
    const fps = props.editor.fps()
    const col = 1 / (dpr * ppf) // media frames per device pixel
    const m0 = (i * TILE) / ppf
    const room = hh - dpr
    for (let x = 0; x < w; x++) {
      const m = m0 + x * col
      const amp = level(peakAt(p, m / fps, (m + col) / fps) * envelope(c, m - c.in), c.gain)
      const bar = Math.max(dpr * 0.5, amp * room)
      g.fillRect(x, hh - bar, 1, bar)
    }
  }

  createEffect(() => {
    const v = props.view()
    const c: Clip = { ...props.clip }
    const p = peaks()
    const show = on()
    untrack(() => {
      if (!show || v.height < 6) {
        for (const t of tiles.values()) t.cv.remove()
        tiles.clear()
        return
      }
      const ppf = v.ppf
      const dpr = window.devicePixelRatio || 1
      const h = v.height
      const base = `${ppf}|${c.gain}|${h}|${dpr}|${p ? 1 : 0}`
      const off = c.in * ppf // where the clip starts, in media px
      const first = Math.max(0, Math.floor((off + v.visibleFrom) / TILE))
      const last = Math.ceil((off + Math.min(v.visibleTo, v.width)) / TILE)
      const spare: HTMLCanvasElement[] = []
      for (const [i, t] of tiles) {
        if (i < first || i >= last) {
          tiles.delete(i)
          spare.push(t.cv)
        }
      }
      const color = tok("--clip-a-wave")
      for (let i = first; i < last; i++) {
        const m0 = (i * TILE) / ppf
        const m1 = ((i + 1) * TILE) / ppf
        let key = base
        if (c.fadeIn > 0 && m1 > c.in && m0 < c.in + c.fadeIn) key += `|i${c.in},${c.fadeIn}`
        if (c.fadeOut > 0 && m1 > c.in + c.dur - c.fadeOut && m0 < c.in + c.dur) key += `|o${c.in + c.dur},${c.fadeOut}`
        let t = tiles.get(i)
        if (!t) {
          let cv = spare.pop()
          if (!cv) {
            cv = document.createElement("canvas")
            cv.className = "clip-wave"
          }
          t = { cv, key: "" }
          tiles.set(i, t)
        }
        if (t.key !== key) {
          draw(t.cv, i, ppf, c, h, p, color)
          t.key = key
        }
        t.cv.style.transform = `translateX(${i * TILE - off}px)`
        if (t.cv.parentNode !== box) box.appendChild(t.cv)
      }
      for (const cv of spare) cv.remove()
    })
  })

  return <div ref={box} class="clip-waves" />
}

// ---------------------------------------------------------------- audio meters

// The output after every gain, split into left and right, read once per
// display refresh while anything is moving: peak level on a dB scale, a peak
// hold line that waits a second and falls, and a clip light that stays on
// until clicked.
const FLOOR = -60
const SCALE = [0, -6, -12, -18, -24, -30, -36, -42, -48, -54]

interface Meter {
  read: () => { db: [number, number]; hold: [number, number]; clipped: [boolean, boolean] }
  tick: () => boolean
  reset: () => void
}

const meters = new WeakMap<Editor, Meter>()

function meter(ed: Editor): Meter | null {
  const tr = ed.transport
  if (!tr.hasAudio()) return null
  let m = meters.get(ed)
  if (m) return m
  const c = tr.audio()
  // mono sources reach both sides
  const mix = c.createGain()
  mix.channelCount = 2
  mix.channelCountMode = "explicit"
  mix.channelInterpretation = "speakers"
  tr.output().connect(mix)
  const split = c.createChannelSplitter(2)
  mix.connect(split)
  const sink = c.createGain()
  sink.gain.value = 0
  sink.connect(c.destination)
  const an = [0, 1].map((i) => {
    const a = c.createAnalyser()
    a.fftSize = 2048
    split.connect(a, i)
    a.connect(sink)
    return a
  })
  const buf = new Float32Array(2048)
  const db: [number, number] = [FLOOR, FLOOR]
  const hold: [number, number] = [FLOOR, FLOOR]
  const holdAt = [0, 0]
  const clipped: [boolean, boolean] = [false, false]
  let last = performance.now()
  m = {
    read: () => ({ db: [...db] as [number, number], hold: [...hold] as [number, number], clipped: [...clipped] as [boolean, boolean] }),
    reset: () => void (clipped[0] = clipped[1] = false),
    tick() {
      const now = performance.now()
      const dt = Math.min(0.1, (now - last) / 1000)
      last = now
      let moving = false
      for (let i = 0; i < 2; i++) {
        an[i].getFloatTimeDomainData(buf)
        let peak = 0
        for (let k = 0; k < buf.length; k++) {
          const v = Math.abs(buf[k])
          if (v > peak) peak = v
        }
        const d = peak > 1e-6 ? Math.max(FLOOR, 20 * Math.log10(peak)) : FLOOR
        if (peak >= 0.999) clipped[i] = true
        // rise at once, fall at 24 dB a second
        db[i] = d >= db[i] ? d : Math.max(d, db[i] - 24 * dt)
        if (d >= hold[i]) {
          hold[i] = d
          holdAt[i] = now
        } else if (now - holdAt[i] > 1000) hold[i] = Math.max(FLOOR, hold[i] - 30 * dt)
        if (db[i] > FLOOR || hold[i] > FLOOR) moving = true
      }
      return moving
    },
  }
  meters.set(ed, m)
  return m
}

function Meters(props: PanelProps) {
  const ed = props.editor
  const tr = ed.transport
  let cv!: HTMLCanvasElement
  let wrap!: HTMLDivElement
  let raf = 0
  let size = { w: 0, h: 0 }

  function paint() {
    const m = meter(ed)
    const r = m?.read() ?? { db: [FLOOR, FLOOR], hold: [FLOOR, FLOOR], clipped: [false, false] }
    const dpr = window.devicePixelRatio || 1
    const { w, h } = size
    if (!w || !h) return
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr)
      cv.height = Math.round(h * dpr)
    }
    const g = cv.getContext("2d")!
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, w, h)
    const top = 14
    const bottom = h - 16
    const y = (d: number) => top + ((0 - d) / (0 - FLOOR)) * (bottom - top)
    const barW = Math.max(6, Math.min(12, (w - 30) / 2 - 2))
    const x0 = w - 4 - barW * 2 - 2
    g.font = `10px "Berkeley Mono", ui-monospace, monospace`
    g.textAlign = "right"
    g.textBaseline = "middle"
    g.fillStyle = tok("--tl-text")
    for (const d of SCALE) g.fillText(String(d), x0 - 4, y(d))
    g.fillText("dB", x0 - 4, h - 6)
    const ok = tok("--meter-ok")
    const warn = tok("--meter-warn")
    const hot = tok("--meter-clip")
    for (let i = 0; i < 2; i++) {
      const x = x0 + i * (barW + 2)
      g.fillStyle = tok("--meter-well")
      g.fillRect(x, top, barW, bottom - top)
      const d = r.db[i]
      if (d > FLOOR) {
        const seg = (a: number, b: number, col: string) => {
          if (d <= a) return
          g.fillStyle = col
          const yb = y(a)
          const yt = y(Math.min(d, b))
          g.fillRect(x, yt, barW, yb - yt)
        }
        seg(FLOOR, -18, ok)
        seg(-18, -6, warn)
        seg(-6, 0, hot)
      }
      if (r.hold[i] > FLOOR) {
        g.fillStyle = r.hold[i] > -6 ? hot : r.hold[i] > -18 ? warn : ok
        g.fillRect(x, Math.round(y(r.hold[i])), barW, 1)
      }
      g.fillStyle = r.clipped[i] ? hot : tok("--meter-well")
      g.fillRect(x, 2, barW, 8)
    }
  }

  function loop() {
    raf = 0
    const m = meter(ed)
    const moving = m ? m.tick() : false
    paint()
    if (tr.isPlaying() || moving) raf = requestAnimationFrame(loop)
  }
  const wake = () => {
    if (!raf) raf = requestAnimationFrame(loop)
  }
  createEffect(() => {
    tr.playing()
    untrack(wake)
  })
  onMount(() => {
    const ro = new ResizeObserver(() => {
      size = { w: wrap.clientWidth, h: wrap.clientHeight }
      paint()
    })
    ro.observe(wrap)
    onCleanup(() => {
      ro.disconnect()
      cancelAnimationFrame(raf)
    })
  })
  return (
    <div ref={wrap} class="meters" data-tip="Click to reset the clip lights" onClick={() => (meter(ed)?.reset(), paint())}>
      <canvas ref={cv} class="meters-canvas" aria-label="Audio meters" role="img" />
    </div>
  )
}

export const audioModule: Module = {
  name: "audio",
  panels: [{ id: "meters", title: "Audio Meters", area: "meters", component: Meters }],
  trackKinds: [
    {
      kind: "audio",
      name: (n) => `A${n}`,
      accepts: (m) => m.hasAudio && m.kind !== "image",
      height: 44,
    },
  ],
  clipOverlay: Waveform,
  setup: audioSetup,
}