import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from "solid-js"
import { initKeys, setText } from "../kit"
import { viewerOverlays } from "../modules"
import { openMenu } from "../modules/menu"
import { parseTimecode, timecode } from "../time"
import { Icon, IconButton } from "../ui"
import type { Editor } from "./state"
import { AV, CLICK_LIMIT, createPlaybackStats, STATS, TAP_WORKLET } from "./stats"

// Seconds of picture kept ahead while playing: downloaded (as JPEGs, in the
// frame worker) and decoded (as bitmaps, ready to draw).
const FETCH_AHEAD = 2
const DECODE_AHEAD = 0.48
const PREROLL = 0.2

export function Viewer(props: { editor: Editor }) {
  const ed = props.editor
  const tr = ed.transport
  const frames = ed.frames
  let stage!: HTMLDivElement
  let canvas!: HTMLCanvasElement
  let root!: HTMLDivElement
  let tcEl!: HTMLSpanElement
  let statsEl: HTMLDivElement | undefined
  const [size, setSize] = createSignal({ w: 0, h: 0 })
  /** "fit", or a percentage of the sequence frame size (Premiere's zoom menu). */
  const [zoom, setZoom] = createSignal<"fit" | number>("fit")
  const [typing, setTyping] = createSignal(false)
  const stats = STATS ? createPlaybackStats() : null

  let g: CanvasRenderingContext2D | null = null
  let cw = 0
  let ch = 0
  let drawn = -1
  let drawnBmp: ImageBitmap | null = null
  let lastTc = -1

  const empty = () => ed.loaded() && ed.project.media.length === 0 && ed.duration() === 0

  /** Picture rectangle at the project aspect: letterboxed to fit, or at a zoom (it may then run past the monitor). */
  const rect = createMemo(() => {
    const { w, h } = size()
    const pw = ed.project.width || 16
    const ph = ed.project.height || 9
    const z = zoom()
    const s = z === "fit" ? Math.min(Math.max(0, w - 8) / pw, Math.max(0, h - 8) / ph) : z / 100
    const rw = Math.floor(pw * s)
    const rh = Math.floor(ph * s)
    return { x: Math.round((w - rw) / 2), y: Math.round((h - rh) / 2), w: rw, h: rh }
  })
  /** The part of the picture inside the monitor: the canvas covers only that. */
  const vis = createMemo(() => {
    const r = rect()
    const { w, h } = size()
    const x = Math.max(0, r.x)
    const y = Math.max(0, r.y)
    return { x, y, w: Math.max(1, Math.min(w, r.x + r.w) - x), h: Math.max(1, Math.min(h, r.y + r.h) - y) }
  })

  function blit(bmp: ImageBitmap | null) {
    if (!g) return
    if (!bmp) return g.clearRect(0, 0, cw, ch)
    const r = rect()
    const v = vis()
    if (v.w >= r.w && v.h >= r.h) return g.drawImage(bmp, 0, 0, cw, ch)
    const sx = ((v.x - r.x) / r.w) * bmp.width
    const sy = ((v.y - r.y) / r.h) * bmp.height
    g.drawImage(bmp, sx, sy, (v.w / r.w) * bmp.width, (v.h / r.h) * bmp.height, 0, 0, cw, ch)
  }

  createEffect(() => {
    const v = vis()
    rect()
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, Math.round(v.w * dpr))
    const h = Math.max(1, Math.round(v.h * dpr))
    if (w !== cw || h !== ch || !g) {
      canvas.width = cw = w
      canvas.height = ch = h
      g = canvas.getContext("2d")!
      g.imageSmoothingQuality = "high"
    }
    blit(drawnBmp)
  })

  function zoomMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const z = zoom()
    openMenu(
      { clientX: r.left, clientY: r.bottom + 4 },
      (["fit", 10, 25, 50, 75, 100, 150, 200] as const).map((v) => ({ label: v === "fit" ? "Fit" : `${v}%`, checked: z === v, run: () => setZoom(v) })),
    )
  }

  function writeTc(n: number) {
    if (n === lastTc || !tcEl) return
    lastTc = n
    setText(tcEl, timecode(n, ed.fps()))
  }

  /** Put frame n on screen, or the best stand-in. Returns the ms spent drawing, or null if nothing new was drawn. */
  function present(n: number, playing: boolean, dir: number): number | null {
    if (ed.duration() === 0) {
      if (drawnBmp) {
        drawn = -1
        drawnBmp = null
        frames.pin(null)
        blit(null)
      }
      return null
    }
    let pick: [number, ImageBitmap] | undefined
    const exact = playing ? frames.playingFrame(n) : frames.get(n)
    if (exact) pick = [n, exact]
    else if (playing) {
      // hold the last frame, or move to a later one we have
      const near = drawn >= 0 ? frames.nearest(n, Math.abs(n - drawn), dir > 0 ? 1 : -1) : undefined
      if (near && (near[0] - drawn) * dir > 0) pick = near
    } else if (n !== drawn) {
      // While a live edit replaces the paused frame, keep it pinned. The
      // nearest unaffected image may be an entirely different shot.
      pick = frames.nearest(n, ed.fps() * 10)
    }
    if (!pick || pick[1] === drawnBmp) return null
    const t0 = performance.now()
    drawn = pick[0]
    drawnBmp = pick[1]
    frames.pin(drawnBmp)
    blit(drawnBmp)
    return performance.now() - t0
  }

  // ---- what to ask the frame worker for ----
  let schedAt = -1e9
  let schedKey = ""
  function schedule(n: number, force = false) {
    const r = tr.rate()
    const key = `${r}|${ed.project.rev}`
    if (!force && key === schedKey && Math.abs(n - schedAt) < 4) return
    schedAt = n
    schedKey = key
    const fps = ed.fps()
    const speed = Math.abs(r)
    const dir = r < 0 ? -1 : 1
    const step = Math.max(1, Math.round(speed))
    const nDecode = Math.ceil((DECODE_AHEAD * fps * speed) / step)
    const nFetch = Math.ceil((FETCH_AHEAD * fps * speed) / step)
    const decode: number[] = []
    const fetch: number[] = []
    for (let i = 0; i <= nFetch; i++) {
      const f = n + dir * i * step
      fetch.push(f)
      if (i <= nDecode) decode.push(f)
    }
    frames.want({ decode, fetch, max: 5 })
  }

  /** Frames the server already has near n, to keep warm for skimming and stepping. */
  function cachedAround(n: number, seconds: number) {
    const out: number[] = []
    const r = Math.round(ed.fps() * seconds)
    for (let i = 1; i <= r; i++) {
      if (ed.serverHas(n + i)) out.push(n + i)
      if (ed.serverHas(n - i)) out.push(n - i)
    }
    return out
  }

  // Paused: the frame itself first (renders queue in the engine, so its
  // neighbours would only delay it), then its neighbours and half a second
  // ahead once it is here.
  function requestStill(n: number) {
    if (!frames.has(n)) {
      frames.want({ decode: [n], fetch: cachedAround(n, 1.5), max: 4 })
      return
    }
    const ahead: number[] = []
    for (let i = 1; i <= Math.round(ed.fps() / 2); i++) ahead.push(n + i)
    frames.want({ decode: [n + 1, n - 1, n + 2, n + 3], fetch: [...ahead, ...cachedAround(n, 1.5)], max: 4 })
  }

  // While skimming only the latest position is wanted, with two requests in flight at most.
  function requestSkim(n: number) {
    frames.want({ decode: [n], fetch: cachedAround(n, 1.5), max: 2 })
  }

  function showStill(n: number) {
    writeTc(n)
    present(n, false, 1)
    if (ed.skim() === null) requestStill(n)
    else requestSkim(n)
  }

  // ---- the frame loop: one call per display refresh while playing ----
  const offFrame = tr.onFrame((n, ts) => {
    if (!tr.isPlaying()) {
      if (ed.skim() === null) showStill(n)
      return
    }
    const r = tr.rate()
    const dir = r < 0 ? -1 : 1
    writeTc(n)
    const drew = present(n, true, dir)
    schedule(n)
    if (stats && Number.isFinite(tr.anchor().time)) {
      stats.tick(n, ts, dir, Math.max(1, Math.round(Math.abs(r))), drawn === n, drew)
      if (AV && drew !== null && drawn === n && n % Math.round(ed.fps()) === 0) stats.flash(n, ts)
    }
  })

  // a paused viewer draws frames as they arrive; a playing one picks them up on its next refresh
  const offArrive = frames.onArrive((n) => {
    if (tr.isPlaying()) return
    const want = ed.skim() ?? tr.now()
    if (n === want || drawn !== want) present(want, false, 1)
    if (n === want && ed.skim() === null) requestStill(want)
  })

  tr.setPreroll(
    (f, r) =>
      new Promise<void>((resolve) => {
        const dir = r < 0 ? -1 : 1
        const step = Math.max(1, Math.round(Math.abs(r)))
        const need: number[] = []
        for (let i = 0; i < Math.round(ed.fps() * PREROLL); i++) {
          const k = f + dir * i * step
          if (k >= 0 && k < ed.duration()) need.push(k)
        }
        schedule(f, true)
        const done = () => {
          off()
          clearTimeout(timer)
          resolve()
        }
        const off = frames.onArrive(() => need.every((k) => frames.has(k)) && done())
        const timer = setTimeout(done, 900)
        if (need.every((k) => frames.has(k))) done()
      }),
  )

  createEffect(() => {
    const s = ed.skim()
    const end = ed.duration()
    untrack(() => {
      if (tr.isPlaying()) return
      showStill(s === null ? tr.now() : Math.max(0, Math.min(s, Math.max(0, end - 1))))
    })
  })

  // an edit: ask again for what is on screen. A frame that no longer exists
  // (the timeline got shorter) is never left on screen.
  createEffect(
    on(
      () => [ed.project.rev, ed.fps(), ed.duration()],
      () => {
        schedKey = ""
        lastTc = -1
        if (drawn >= ed.duration()) {
          drawn = -1
          drawnBmp = null
          frames.pin(null)
          blit(null)
        }
        if (!tr.isPlaying()) showStill(Math.min(ed.skim() ?? tr.now(), Math.max(0, ed.duration() - 1)))
      },
      { defer: true },
    ),
  )

  // ---- ?stats ----
  let avText = ""
  const clicks: { time: number; jump: number; before?: number[]; after?: number[]; block?: number }[] = []

  // Blank-frame watcher: on every display refresh, read the canvas at the
  // centre and corners and compare with the same points of the frame that is
  // supposed to be on screen (sampled by the frame worker when it decoded it).
  const PTS: [number, number][] = [
    [16.5 / 32, 9.5 / 18],
    [1.5 / 32, 1.5 / 18],
    [30.5 / 32, 1.5 / 18],
    [1.5 / 32, 16.5 / 18],
    [30.5 / 32, 16.5 / 18],
  ]
  const blank = { on: false, checked: 0, blank: 0, transparent: 0, noFrame: 0, events: [] as { frame: number; ts: number; px: number[] }[] }
  function watchTick(ts: number) {
    if (!blank.on) return
    requestAnimationFrame(watchTick)
    if (!g || !drawnBmp) {
      if (ed.duration() > 0) blank.noFrame++
      return
    }
    const px: number[] = []
    let lit = false
    let opaque = true
    for (const [x, y] of PTS) {
      const d = g.getImageData(Math.floor(x * cw), Math.floor(y * ch), 1, 1).data
      const lum = Math.round(0.2126 * d[0] + 0.7152 * d[1] + 0.0722 * d[2])
      px.push(d[3] < 250 ? -1 : lum)
      if (d[3] < 250) opaque = false
      else if (lum > 6) lit = true
    }
    blank.checked++
    const exp = frames.samples(drawn)
    const expectLit = !exp || exp.some((l) => l > 30)
    if ((!lit || !opaque) && expectLit) {
      blank.blank++
      if (!opaque) blank.transparent++
      if (blank.events.length < 20) blank.events.push({ frame: drawn, ts: Math.round(ts), px })
    }
  }

  // DOM churn in the timeline: nodes added or removed, and whole clips among them.
  let mutObs: MutationObserver | null = null
  const churn = { added: 0, removed: 0, clipsAdded: 0, clipsRemoved: 0, examples: [] as string[] }
  const isClip = (n: Node) => n instanceof HTMLElement && (n.classList.contains("clip") || !!n.querySelector(".clip"))
  const describe = (n: Node) => (n instanceof HTMLElement ? `${n.tagName.toLowerCase()}.${[...n.classList].join(".")}` : n.nodeName)

  if (stats) {
    createEffect(
      on(
        tr.playing,
        (p) => {
          if (!p) return
          stats.reset()
          frames.resetStats()
        },
        { defer: true },
      ),
    )
    const timer = setInterval(() => {
      if (!statsEl) return
      const fs = frames.stats
      const speed = Math.abs(tr.rate()) || 1
      const rep = stats.report(tr.tickMs())
      if (rep.av.length) {
        const sorted = rep.av.slice().sort((a, b) => a - b)
        avText = `\nA/V ${sorted[sorted.length >> 1] > 0 ? "+" : ""}${sorted[sorted.length >> 1]} ms (${sorted[0]} to ${sorted[sorted.length - 1]}, ${sorted.length} flashes)`
      }
      statsEl.textContent =
        `${stats.lastSecond()} fps · ${rep.dropped} dropped · ${rep.late} late · gap ${rep.maxGapMs} ms\n` +
        `ahead ${(fs.ahead / (ed.fps() * speed)).toFixed(1)} s · net ${fs.netMs.toFixed(0)} ms · decode ${fs.decMs.toFixed(1)} ms · draw ${rep.drawMsAvg} ms · ${Math.round(1000 / tr.tickMs())} Hz` +
        (blank.on || blank.checked ? `\nblank ${blank.blank} of ${blank.checked} refreshes` : "") +
        avText
    }, 250)
    onCleanup(() => clearInterval(timer))
    ;(window as any).__spliceStats = {
      reset: () => (stats.reset(), frames.resetStats()),
      report: () => ({ ...stats.report(tr.tickMs()), frames: { ...frames.stats }, tickMs: tr.tickMs(), fps: ed.fps() }),
      trace: () => tr.trace(),
      watch: {
        start() {
          Object.assign(blank, { on: true, checked: 0, blank: 0, transparent: 0, noFrame: 0, events: [] })
          requestAnimationFrame(watchTick)
        },
        stop() {
          blank.on = false
          const { on: _, ...rest } = blank
          return rest
        },
      },
      mutations: {
        start(selector = ".tl") {
          Object.assign(churn, { added: 0, removed: 0, clipsAdded: 0, clipsRemoved: 0, examples: [] })
          mutObs?.disconnect()
          mutObs = new MutationObserver((list) => {
            for (const m of list) {
              for (const n of m.addedNodes) {
                churn.added++
                if (isClip(n)) churn.clipsAdded++
                if (churn.examples.length < 10) churn.examples.push("+" + describe(n))
              }
              for (const n of m.removedNodes) {
                churn.removed++
                if (isClip(n)) churn.clipsRemoved++
                if (churn.examples.length < 10) churn.examples.push("-" + describe(n))
              }
            }
          })
          const el = document.querySelector(selector)
          if (el) mutObs.observe(el, { childList: true, subtree: true })
          return !!el
        },
        stop() {
          if (mutObs) for (const m of mutObs.takeRecords()) {
            churn.added += m.addedNodes.length
            churn.removed += m.removedNodes.length
          }
          mutObs?.disconnect()
          mutObs = null
          return { ...churn }
        },
      },
      drawn: () => drawn,
      clicks: { read: () => clicks.slice(), reset: () => void (clicks.length = 0) },
      audio: () => tr.audioInfo(),
      seek: (f: number) => tr.seek(f),
      play: () => tr.play(1),
      pause: () => tr.pause(),
      now: () => tr.now(),
      playing: () => tr.isPlaying(),
      cached: () => ed.cache(),
      duration: () => ed.duration(),
    }
    if (AV) {
      const c = tr.audio()
      const url = URL.createObjectURL(new Blob([TAP_WORKLET], { type: "text/javascript" }))
      void c.audioWorklet.addModule(url).then(() => {
        const tap = new AudioWorkletNode(c, "splice-tap", { processorOptions: { limit: CLICK_LIMIT } })
        const sink = c.createGain()
        sink.gain.value = 0
        tr.output().connect(tap)
        tap.connect(sink).connect(c.destination)
        tap.port.onmessage = (e) => {
          if (e.data.t === "beep") stats.beep(tr.perfFor(e.data.time))
          else if (clicks.length < 50) clicks.push({ time: Math.round(e.data.time * 1000) / 1000, jump: Math.round(e.data.jump * 1000) / 1000, before: e.data.before, after: e.data.after, block: e.data.block })
        }
      })
    }
  }

  onMount(() => {
    const ro = new ResizeObserver(() => setSize({ w: stage.clientWidth, h: stage.clientHeight }))
    ro.observe(stage)
    initKeys(root)
    writeTc(tr.now())
    onCleanup(() => {
      ro.disconnect()
      offFrame()
      offArrive()
      tr.setPreroll(null)
    })
  })

  const total = () => ed.duration()

  return (
    <div ref={root} class="viewer">
      <div ref={stage} class="viewer-stage">
        <canvas
          ref={canvas}
          class="viewer-canvas"
          hidden={empty()}
          style={{ left: `${vis().x}px`, top: `${vis().y}px`, width: `${vis().w}px`, height: `${vis().h}px` }}
        />
        <For each={viewerOverlays()}>{(O) => <O editor={ed} rect={rect} />}</For>
        <Show when={empty()}>
          <p class="viewer-line">Drop footage or music here</p>
        </Show>
        <Show when={!empty() && frames.offline()}>
          <p class="viewer-line viewer-note">Renderer offline</p>
        </Show>
        <Show when={STATS}>
          <div ref={statsEl} class="viewer-stats mono" />
        </Show>
      </div>
      <div class="pm-bar" hidden={empty()}>
        <Show
          when={typing()}
          fallback={
            <span
              ref={(el) => {
                tcEl = el
                lastTc = -1
                writeTc(tr.now())
              }}
              class="pm-tc mono" role="button" tabIndex={0} data-tip="Playhead position: click to type a time" onClick={() => setTyping(true)} />
          }
        >
          <input
            class="pm-tc-input mono"
            type="text"
            aria-label="Go to time"
            value={timecode(tr.now(), ed.fps())}
            spellcheck={false}
            ref={(el) => queueMicrotask(() => (el.focus(), el.select()))}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const f = parseTimecode(e.currentTarget.value, ed.fps())
                if (f === null) return e.currentTarget.setAttribute("aria-invalid", "true")
                tr.pause()
                tr.seek(f)
                setTyping(false)
              } else if (e.key === "Escape") {
                e.stopPropagation()
                setTyping(false)
              }
            }}
            onBlur={() => setTyping(false)}
          />
        </Show>
        <button class="pm-zoom" type="button" aria-haspopup="menu" aria-label="Zoom level" data-tip="Zoom level" onClick={zoomMenu}>
          {zoom() === "fit" ? "Fit" : `${zoom()}%`}
          <Icon name="down" />
        </button>
        <span class="pm-rate mono">{tr.playing() && tr.rate() !== 1 ? `${tr.rate() < 0 ? "−" : ""}${Math.abs(tr.rate())}×` : ""}</span>
        <span class="pm-dur mono" data-tip="Sequence duration">
          {timecode(total(), ed.fps())}
        </span>
      </div>
      <div class="transport" hidden={empty()}>
        <IconButton class="ghost" icon="markIn" label="Mark In" tip="Mark In (I)" onClick={() => ed.markIn(tr.now())} />
        <IconButton class="ghost" icon="markOut" label="Mark Out" tip="Mark Out (O)" onClick={() => ed.markOut(tr.now())} />
        <span class="transport-gap" />
        <IconButton class="ghost" icon="toStart" label="Go to In" tip="Go to In (⇧I)" onClick={() => (tr.pause(), tr.seek(ed.marks().in ?? 0))} />
        <IconButton class="ghost" icon="stepBack" label="Step Back 1 Frame" tip="Step Back 1 Frame (←)" onClick={() => tr.step(-1)} />
        <IconButton
          class="ghost play-key"
          icon={tr.playing() ? "pause" : "play"}
          fill={!tr.playing()}
          label={tr.playing() ? "Stop" : "Play"}
          tip={tr.playing() ? "Stop (Space)" : "Play (Space)"}
          disabled={!total()}
          onClick={() => tr.toggle()}
        />
        <IconButton class="ghost" icon="stepFwd" label="Step Forward 1 Frame" tip="Step Forward 1 Frame (→)" onClick={() => tr.step(1)} />
        <IconButton class="ghost" icon="toEnd" label="Go to Out" tip="Go to Out (⇧O)" onClick={() => (tr.pause(), tr.seek(ed.marks().out ?? Math.max(0, total() - 1)))} />
      </div>
    </div>
  )
}