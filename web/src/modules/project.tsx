import { createEffect, createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import type { Media } from "../../../shared/types"
import type { MediaInfo } from "../api"
import type { Editor } from "../editor/state"
import { tok } from "../kit"
import type { Module, PanelProps } from "../modules"
import { clock } from "../time"
import { Icon } from "../ui"
import { drag, MEDIA_TYPE } from "./dnd"
import { openMenu } from "./menu"
import { loadPeaks, peakAt } from "./peaks"
import { nearestThumb, onThumb, requestThumbs, thumb } from "./thumbs"

// The Project panel: what is in the project and what each item is. A real
// preview per item (hover across it to see the clip; audio shows its
// waveform), the full name, and one line of what matters: length, picture
// size and frame rate, and how often the sequence uses it. Two sizes, search
// and sort; drag an item to the timeline, double-click to add it at the end
// of the targeted tracks, , and . to insert or overwrite at the playhead.

const STEPS = 48

/** The frame a video shows at rest: a little way in, past black openings. */
const posterFrame = (m: Media, fps: number) => (m.kind === "image" ? 0 : Math.max(0, Math.min(m.frames - 1, Math.max(Math.round(fps), Math.round(m.frames * 0.1)))))

/** A picture of a video at a frame, from the thumbnail cache; the nearest one loaded stands in until it arrives. */
function Picture(props: { editor: Editor; media: Media; frame: number }) {
  let cv!: HTMLCanvasElement
  const [arrived, setArrived] = createSignal(0)
  const off = onThumb((mid) => mid === props.media.id && setArrived((n) => n + 1))
  onCleanup(off)
  createEffect(() => {
    arrived()
    const m = props.media
    const f = props.frame
    const exact = thumb(m.id, f)
    const bmp = exact ?? nearestThumb(m.id, f)?.[1]
    if (!exact) requestThumbs([{ mid: m.id, frame: f, url: props.editor.url.thumb(m.id, f) }])
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, Math.round(cv.clientWidth * dpr))
    const h = Math.max(1, Math.round(cv.clientHeight * dpr))
    if (cv.width !== w || cv.height !== h) {
      cv.width = w
      cv.height = h
    }
    const g = cv.getContext("2d")!
    g.clearRect(0, 0, w, h)
    if (!bmp) return
    // cover the box
    const r = w / h
    let sw = bmp.width
    let sh = bmp.height
    if (sw / sh > r) sw = sh * r
    else sh = sw / r
    g.drawImage(bmp, (bmp.width - sw) / 2, (bmp.height - sh) / 2, sw, sh, 0, 0, w, h)
  })
  return <canvas ref={cv} class="pp-pic" />
}

function Wave(props: { editor: Editor; media: Media }) {
  let cv!: HTMLCanvasElement
  const [peaks] = createResource(
    () => props.editor.url.peaks(props.media.id),
    (url) => loadPeaks(url, props.media.seconds),
  )
  const [size, setSize] = createSignal(0)
  onMount(() => {
    const ro = new ResizeObserver(() => setSize(cv.clientWidth * 1000 + cv.clientHeight))
    ro.observe(cv)
    onCleanup(() => ro.disconnect())
  })
  createEffect(() => {
    const p = peaks()
    size()
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, Math.round(cv.clientWidth * dpr))
    const h = Math.max(1, Math.round(cv.clientHeight * dpr))
    cv.width = w
    cv.height = h
    const g = cv.getContext("2d")!
    g.clearRect(0, 0, w, h)
    if (!p) return
    g.fillStyle = tok("--clip-a")
    const step = Math.max(1, Math.round(dpr * 2))
    for (let x = 0; x < w; x += step) {
      const a = peakAt(p, (x / w) * p.seconds, ((x + step) / w) * p.seconds)
      const hh = Math.max(dpr * 0.5, a * (h / 2 - dpr * 3))
      g.fillRect(x, h / 2 - hh, Math.max(1, step - dpr), hh * 2)
    }
  })
  return <canvas ref={cv} class="pp-pic" />
}

/** The preview box: hover across it to see frames across the clip (or a position on the waveform). */
function Preview(props: { editor: Editor; media: Media }) {
  const m = () => props.media
  const fps = () => props.editor.fps()
  const [at, setAt] = createSignal<number | null>(null)
  const frame = () => {
    const a = at()
    if (a === null || m().kind !== "video") return posterFrame(m(), fps())
    return Math.round((Math.floor(a * STEPS) / STEPS) * Math.max(0, m().frames - 1))
  }
  return (
    <span
      class="pp-preview"
      data-kind={m().kind}
      style={{ "aspect-ratio": "16 / 9" }}
      onPointerMove={(e) => {
        if (m().kind === "image") return
        const r = e.currentTarget.getBoundingClientRect()
        setAt(Math.min(0.999, Math.max(0, (e.clientX - r.left) / r.width)))
      }}
      onPointerLeave={() => setAt(null)}
    >
      <Show when={m().kind !== "audio"} fallback={<Wave editor={props.editor} media={m()} />}>
        <Picture editor={props.editor} media={m()} frame={frame()} />
      </Show>
      <Show when={at() !== null}>
        <Show when={m().kind === "audio"} fallback={<i class="pp-progress" style={{ width: `${(at() ?? 0) * 100}%` }} />}>
          <i class="pp-position" style={{ left: `${(at() ?? 0) * 100}%` }} />
        </Show>
      </Show>
    </span>
  )
}

// a name that wraps to two lines, cut in the middle (keeping the end and extension) only past that
let measurer: CanvasRenderingContext2D | null = null
function fitName(name: string, width: number, lines: number) {
  if (width <= 0) return name
  measurer ??= document.createElement("canvas").getContext("2d")!
  measurer.font = `500 12px "Mona Sans", "Helvetica Neue", sans-serif`
  const room = width * lines * 0.92
  if (measurer.measureText(name).width <= room) return name
  const dot = name.lastIndexOf(".")
  const tailLen = Math.min(name.length - 1, Math.max(10, dot > 0 ? name.length - dot + 6 : 10))
  const tail = name.slice(-tailLen)
  let lo = 1
  let hi = name.length - tailLen
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (measurer.measureText(`${name.slice(0, mid)}…${tail}`).width <= room) lo = mid
    else hi = mid - 1
  }
  return `${name.slice(0, lo)}…${tail}`
}

function bytes(n: number) {
  if (n < 1e3) return `${n} B`
  const [v, u] = n < 1e6 ? [n / 1e3, "KB"] : n < 1e9 ? [n / 1e6, "MB"] : [n / 1e9, "GB"]
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u}`
}

const channels = (n: number) => (n === 1 ? "Mono" : n === 2 ? "Stereo" : `${n} ch`)

function meta(m: Media, info: MediaInfo | undefined) {
  const parts: string[] = []
  if (m.kind === "image") parts.push("Still")
  else parts.push(clock(m.seconds))
  if (m.width && m.height) parts.push(`${m.width}×${m.height}`)
  if (m.kind === "video" && m.fps) parts.push(`${Math.round(m.fps * 100) / 100} fps`)
  if (m.kind === "audio") {
    const a = info?.audio
    if (a?.sampleRate) parts.push(`${Math.round(a.sampleRate / 100) / 10} kHz`)
    if (a?.channels) parts.push(channels(a.channels))
    if (!a) parts.push("Audio")
  } else if (m.kind === "video" && !m.hasAudio) parts.push("No audio")
  if (info?.bytes) parts.push(bytes(info.bytes))
  return parts.join(" · ")
}

function ProjectPanel(props: PanelProps) {
  const ed = props.editor
  let body!: HTMLDivElement
  const [query, setQuery] = createSignal("")
  const [anchor, setAnchor] = createSignal<string | null>(null)
  const [bodyW, setBodyW] = createSignal(0)
  const size = () => ed.prefs.projectSize

  // a linked video and audio clip are one use
  const uses = createMemo(() => {
    const seen = new Map<string, Set<string>>()
    for (const c of ed.project.clips) {
      const s = seen.get(c.media) ?? new Set<string>()
      s.add(c.link ?? c.id)
      seen.set(c.media, s)
    }
    return new Map([...seen].map(([m, s]) => [m, s.size]))
  })
  // file facts for every item (fetched once per media)
  createEffect(() => {
    for (const m of ed.project.media) void ed.loadMediaInfo(m.id)
  })
  const items = createMemo(() => {
    const q = query().trim().toLowerCase()
    const { by, dir } = ed.prefs.projectSort
    const order = new Map(ed.project.media.map((m, i) => [m.id, i]))
    // import time from the server; project order until it has answered
    const added = (m: Media) => ed.mediaInfo[m.id]?.added ?? Number.MAX_SAFE_INTEGER - 1e6 + (order.get(m.id) ?? 0)
    const key = (m: Media): string | number => (by === "name" ? m.name.toLowerCase() : by === "duration" ? m.seconds : added(m))
    return ed.project.media
      .filter((m) => !q || m.name.toLowerCase().includes(q))
      .slice()
      .sort((a, b) => {
        const x = key(a)
        const y = key(b)
        return (x < y ? -1 : x > y ? 1 : 0) * dir || a.name.localeCompare(b.name)
      })
  })
  const picked = () => ed.picked()
  const isPicked = (id: string) => picked().includes(id)

  onMount(() => {
    const ro = new ResizeObserver(() => setBodyW(body.clientWidth))
    ro.observe(body)
    onCleanup(() => ro.disconnect())
  })
  /** Room for an item's name: beside the preview in rows, under it in the grid. */
  const nameW = () => (size() === "small" ? bodyW() - 96 - 36 : Math.max(120, (bodyW() - 24) / Math.max(1, Math.floor((bodyW() - 16) / 176))) - 16)

  // a re-imported file or Reveal in Project selects the item and brings it into view
  createEffect(() => {
    const f = ed.projectFocus()
    if (!f) return
    setQuery("")
    ed.setPicked([f.media])
    setAnchor(f.media)
    queueMicrotask(() => body?.querySelector(`[data-media="${f.media}"]`)?.scrollIntoView({ block: "nearest" }))
  })
  // items that leave the project leave the selection
  createEffect(() => {
    const ids = new Set(ed.project.media.map((m) => m.id))
    if (picked().some((id) => !ids.has(id))) ed.setPicked(picked().filter((id) => ids.has(id)))
  })

  function choose(e: MouseEvent, id: string) {
    const list = items().map((m) => m.id)
    if (e.shiftKey && anchor()) {
      const a = list.indexOf(anchor()!)
      const b = list.indexOf(id)
      if (a >= 0 && b >= 0) {
        ed.setPicked(list.slice(Math.min(a, b), Math.max(a, b) + 1))
        return
      }
    }
    if (e.metaKey || e.ctrlKey) {
      ed.setPicked(isPicked(id) ? picked().filter((x) => x !== id) : [...picked(), id])
      setAnchor(id)
      return
    }
    if (!isPicked(id) || picked().length > 1) ed.setPicked([id])
    setAnchor(id)
  }

  function dragStart(e: DragEvent, id: string) {
    const ids = isPicked(id) ? items().map((m) => m.id).filter(isPicked) : [id]
    if (!isPicked(id)) ed.setPicked([id])
    drag.media = ids
    e.dataTransfer!.setData(MEDIA_TYPE, ids.join(","))
    e.dataTransfer!.setData("text/plain", ids.map((x) => ed.mediaById(x)?.name ?? x).join("\n"))
    e.dataTransfer!.effectAllowed = "copy"
  }
  function dragEnd() {
    drag.media = null
    drag.clear?.()
  }

  function menu(e: MouseEvent, m: Media) {
    if (!isPicked(m.id)) ed.setPicked([m.id])
    const ids = picked()
    const used = ids.some((id) => uses().has(id))
    openMenu(e, [
      { label: "Insert at Playhead", keys: ",", run: () => place(ed, "insert") },
      { label: "Overwrite at Playhead", keys: ".", run: () => place(ed, "overwrite") },
      { label: "Add at the End", run: () => append(ed, ids) },
      { separator: true },
      {
        label: ids.length > 1 ? `Remove ${ids.length} Items from Project` : "Remove from Project",
        danger: true,
        disabled: used,
        run: () => void ed.ops(ids.map((id) => ({ op: "media.remove" as const, id }))).then((ok) => ok && ed.setPicked([])),
      },
    ])
  }

  function sortMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const s = ed.prefs.projectSort
    const by = (k: typeof s.by, dir: 1 | -1) => ({ label: k === "name" ? "Name" : k === "duration" ? "Duration" : "Date Added", checked: s.by === k, run: () => ed.setPref("projectSort", { by: k, dir: s.by === k ? (s.dir === 1 ? -1 : 1) : dir }) })
    openMenu({ clientX: r.left, clientY: r.bottom + 4 }, [
      by("name", 1),
      by("duration", -1),
      by("added", -1),
      { separator: true },
      { label: s.by === "name" ? "A to Z" : s.by === "duration" ? "Shortest First" : "Oldest First", checked: s.dir === 1, run: () => ed.setPref("projectSort", { ...s, dir: 1 }) },
      { label: s.by === "name" ? "Z to A" : s.by === "duration" ? "Longest First" : "Newest First", checked: s.dir === -1, run: () => ed.setPref("projectSort", { ...s, dir: -1 }) },
    ])
  }
  const sortLabel = () => {
    const s = ed.prefs.projectSort
    return s.by === "name" ? (s.dir === 1 ? "Name" : "Name, Z to A") : s.by === "duration" ? (s.dir === -1 ? "Longest" : "Shortest") : s.dir === -1 ? "Newest" : "Oldest"
  }

  const usage = (m: Media) => {
    const n = uses().get(m.id) ?? 0
    return n ? `Used ${n}×` : "Unused"
  }

  const common = (m: Media) => ({
    "data-media": m.id,
    draggable: true,
    onPointerDown: (e: PointerEvent) => e.button === 0 && choose(e, m.id),
    onDragStart: (e: DragEvent) => dragStart(e, m.id),
    onDragEnd: dragEnd,
    onDblClick: () => append(ed, [m.id]),
    onContextMenu: (e: MouseEvent) => menu(e, m),
  })

  return (
    <div class="pp" data-size={size()}>
      <div class="pp-head">
        <label class="pp-search">
          <Icon name="search" />
          <input
            class="pp-search-input"
            type="search"
            placeholder="Search"
            aria-label="Search the project"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => e.key === "Escape" && (setQuery(""), e.currentTarget.blur())}
          />
        </label>
        <button class="pp-sort" type="button" aria-haspopup="menu" aria-label="Sort" data-tip="Sort" onClick={sortMenu}>
          <Icon name="sort" />
          {sortLabel()}
        </button>
      </div>
      <div
        ref={body}
        class="pp-body"
        onPointerDown={(e) => {
          if (!(e.target as HTMLElement).closest("[data-media]") && e.button === 0) ed.setPicked([])
        }}
      >
        <div class={size() === "small" ? "pp-rows" : "pp-grid"}>
          <For each={items()}>
            {(m) => (
              <div class="pp-item" classList={{ selected: isPicked(m.id), unused: !uses().get(m.id) }} {...common(m)} title={m.name}>
                <Preview editor={ed} media={m} />
                <span class="pp-text">
                  <span class="pp-name">{fitName(m.name, nameW(), 2)}</span>
                  <Show when={size() === "small"} fallback={<span class="pp-meta">{m.kind === "image" ? "Still" : clock(m.seconds)}</span>}>
                    <span class="pp-meta">{meta(m, ed.mediaInfo[m.id])}</span>
                  </Show>
                  <span class="pp-use">{usage(m)}</span>
                </span>
              </div>
            )}
          </For>
        </div>
        <For each={ed.uploads}>
          {(u) => (
            <div class="pp-upload">
              <span class="spinner" role="status" aria-label="Importing" />
              <span class="pp-upload-name">{u.name}</span>
              <span class="progress" style={{ "--value": u.progress }}>
                <i />
              </span>
              <span class="pp-upload-pct mono">{Math.round(u.progress * 100)}%</span>
            </div>
          )}
        </For>
        <Show when={!ed.project.media.length && !ed.uploads.length}>
          <p class="pp-empty">Drop footage or music here, or use + below.</p>
        </Show>
        <Show when={ed.project.media.length > 0 && !items().length}>
          <p class="pp-empty">Nothing matches “{query()}”.</p>
        </Show>
      </div>
      <div class="pp-foot">
        <button class="pp-key" type="button" aria-pressed={size() === "small" ? "true" : "false"} aria-label="Rows" data-tip="Rows with small previews" onClick={() => ed.setPref("projectSize", "small")}>
          <Icon name="small" />
        </button>
        <button class="pp-key" type="button" aria-pressed={size() === "large" ? "true" : "false"} aria-label="Large previews" data-tip="Large previews" onClick={() => ed.setPref("projectSize", "large")}>
          <Icon name="large" />
        </button>
        <span class="pp-count">
          {picked().length > 1 ? `${picked().length} of ${ed.project.media.length} selected` : `${ed.project.media.length} ${ed.project.media.length === 1 ? "item" : "items"}`}
        </span>
        <ImportKey editor={ed} />
      </div>
    </div>
  )
}

function ImportKey(props: { editor: Editor }) {
  let input!: HTMLInputElement
  return (
    <>
      <button class="pp-key" type="button" aria-label="Import media" data-tip="Import media" onClick={() => input.click()}>
        <Icon name="plus" />
      </button>
      <input
        ref={input}
        type="file"
        multiple
        accept="video/*,audio/*,image/*"
        hidden
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? [])
          if (files.length) void props.editor.importFiles(files)
          e.currentTarget.value = ""
        }}
      />
    </>
  )
}

/** , and . : the selected items at the playhead (the skimmer while skimming), on the patched tracks. */
function place(ed: Editor, mode: "insert" | "overwrite") {
  const ids = ed.project.media.map((m) => m.id).filter((id) => ed.picked().includes(id))
  if (!ids.length) return
  void ed.putMedia(ids, { start: ed.at(), mode })
}

/** Double-click: after the last clip on the targeted tracks (the patched tracks when none of a kind is targeted). */
function append(ed: Editor, ids: string[]) {
  const t = ed.targets()
  const pick = (kind: "video" | "audio") => (kind === "video" ? [...ed.videoTracks()].reverse() : ed.audioTracks()).find((x) => t.has(x.id))?.id ?? ed.patched(kind)
  const video = pick("video")
  const audio = pick("audio")
  const on = new Set([video, audio].filter(Boolean))
  const end = ed.project.clips.filter((c) => on.has(c.track)).reduce((m, c) => Math.max(m, c.start + c.dur), 0)
  void ed.putMedia(ids, { start: end, video, audio, mode: "overwrite" })
}

export const projectModule: Module = {
  name: "project",
  panels: [{ id: "project", title: "Project", area: "lower", component: ProjectPanel }],
  shortcuts: [
    { keys: ",", when: (ed) => ed.picked().length > 0, run: (ed) => place(ed, "insert") },
    { keys: ".", when: (ed) => ed.picked().length > 0, run: (ed) => place(ed, "overwrite") },
  ],
}