import { createEffect, createMemo, createRoot, createSignal, For, onCleanup, Show, untrack, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import type { Annotation, Stroke } from "../../../shared/types"
import { uid, urls } from "../api"
import type { Editor } from "../editor/state"
import { setText as paint, tok, toast } from "../kit"
import { comboOf, matchShortcut, type Module, type PanelProps, type RulerProps, type ViewerOverlayProps } from "../modules"
import { clamp, timecode } from "../time"
import { Icon } from "../ui"
import { appendText, dictation, MicKey } from "./dictation"
import { openMenu } from "./menu"
import { accept, AskForm, beforeUrl, CompareOverlay, Glyph, HANDLE_CHOICES, handlesLabel, looping, openCompare, replay, review, setupReview, snapshotUrl, Thread, uploadBefore } from "./review"

// Notes for the agent: Ryan presses N, types what needs fixing and presses
// Enter. A note is about a frame (or, with I and O, a range); it can carry a
// drawing on the Program monitor and dictated text. Each one is saved with a
// snapshot of its frame (drawing included) for the agent, which reads them
// with `splice notes` and marks them done with `splice note done <id>`.
//
// Reviewing goes on while a note is open: the transport keys work everywhere
// but a note field, where every character types; an empty one still takes
// Space, the arrows, Home and End as transport. A new note follows the
// playhead until its first character, stroke, I/O or dictation pins it to
// that frame. A drawing shows on the monitor only at its note's moment: its
// frame (its range), within the pointer's pixel while skimming, and for 0.75 s
// from its frame during playback.
//
// A new note also keeps its frame clean, without the drawing, as its Before
// picture. The agent sends a note back as Ready for review with a summary;
// Ryan compares Before with Now on the monitor, replays it, and accepts it or
// requests changes (review.tsx). The panel filters by state, searches the
// text and the review history, and steps through what it shows with [ and ].

/** Stroke width, as a share of the frame's width. */
const STROKE = 0.005
/** How long a single-frame note's drawing stays up when playback runs onto it. */
const LIT_MS = 750
/** Keys that still drive the picture from an empty note field: none that type a character. */
const FIELD_TRANSPORT = new Set(["space", "arrowleft", "arrowright", "shift+arrowleft", "shift+arrowright", "arrowup", "arrowdown", "home", "end"])

interface Draft {
  id: string | null // a note being edited, or null for a new one
  start: number
  end: number
  /** Pinned to its frame by its first character, stroke, I/O or dictation; until then it follows the playhead. */
  pinned: boolean
  /** The frame it was pinned at: its snapshot, when that is inside the range. */
  at: number
  strokes: Stroke[]
  text: string
  /** Is the Program monitor taking strokes? */
  drawing: boolean
  priority: "normal" | "urgent"
}

/** What the Notes panel lists: every note (by state), or one state. */
type Filter = "all" | "review" | "open" | "done"

interface NotesState {
  panelActive: () => boolean
  setPanelActive: (active: boolean) => void
  draft: () => Draft | null
  setDraft: (d: Draft | null | ((d: Draft | null) => Draft | null)) => void
  /** Notes whose drawing belongs on the monitor now (joined ids; "draft" for the one being written). */
  visible: () => string
  setVisible: (v: string) => void
  selected: () => string | null
  setSelected: (v: string | null) => void
  showDone: () => boolean
  setShowDone: (v: boolean) => void
  /** Ranges being dragged on the ruler. */
  preview: Record<string, { start: number; end: number }>
  setPreview: (id: string, v: { start: number; end: number } | undefined) => void
  /** Bumped when a note's snapshot is uploaded, so its thumbnail reloads; -1 while an upload is under way. */
  shots: Record<string, number>
  bumpShot: (id: string) => void
  pendingShot: (id: string) => void
  /** Asks the panel to focus the text field of the note being written. */
  focusField: () => number
  focus: () => void
  /** The frame a note that isn't pinned yet shows as its picture (kept still during playback). */
  follow: () => number
  setFollow: (f: number) => void
  /** Pixels per frame on the timeline (set by the ruler), for skimming onto a one-frame note. */
  ppf: () => number
  filter: () => Filter
  setFilter: (f: Filter) => void
  query: () => string
  setQuery: (q: string) => void
  urgentOnly: () => boolean
  setUrgentOnly: (v: boolean) => void
  /** Asks the panel to focus its search field. */
  searchField: () => number
  focusSearch: () => void
}

const states = new WeakMap<Editor, NotesState>()

function notes(ed: Editor): NotesState {
  let s = states.get(ed)
  if (s) return s
  const [panelActive, setPanelActive] = createSignal(true)
  const [draft, setDraft] = createSignal<Draft | null>(null)
  const [visible, setVisible] = createSignal("")
  const [selected, setSelected] = createSignal<string | null>(null)
  const [showDone, setShowDone] = createSignal(false)
  const [preview, setPrev] = createStore<Record<string, { start: number; end: number }>>({})
  const [shots, setShots] = createStore<Record<string, number>>({})
  const [focusField, setFocusField] = createSignal(0)
  const [follow, setFollow] = createSignal(0)
  const [filter, setFilter] = createSignal<Filter>("all")
  const [query, setQuery] = createSignal("")
  const [urgentOnly, setUrgentOnly] = createSignal(false)
  const [searchField, setSearchField] = createSignal(0)
  s = {
    panelActive,
    setPanelActive,
    draft,
    setDraft: setDraft as NotesState["setDraft"],
    visible,
    setVisible,
    selected,
    setSelected,
    showDone,
    setShowDone,
    preview,
    setPreview: (id, v) => setPrev(id, v!),
    shots,
    bumpShot: (id) => setShots(id, (n) => Math.max(0, n ?? 0) + 1),
    pendingShot: (id) => setShots(id, -1),
    focusField,
    focus: () => setFocusField((n) => n + 1),
    follow,
    setFollow,
    ppf: () => 1,
    filter,
    setFilter,
    query,
    setQuery,
    urgentOnly,
    setUrgentOnly,
    searchField,
    focusSearch: () => setSearchField((n) => n + 1),
  }
  states.set(ed, s)
  return s
}

/** A smooth path through the points (midpoint quadratics), in px of a w x h frame. */
export function strokePath(points: [number, number][], w: number, h: number) {
  if (!points.length) return ""
  const P = points.map(([x, y]) => [x * w, y * h])
  const n = (v: number) => Math.round(v * 10) / 10
  if (P.length === 1) return `M${n(P[0][0])} ${n(P[0][1])}l0.01 0`
  let d = `M${n(P[0][0])} ${n(P[0][1])}`
  for (let i = 1; i < P.length - 1; i++) {
    const mx = (P[i][0] + P[i + 1][0]) / 2
    const my = (P[i][1] + P[i + 1][1]) / 2
    d += `Q${n(P[i][0])} ${n(P[i][1])} ${n(mx)} ${n(my)}`
  }
  const l = P[P.length - 1]
  return d + `L${n(l[0])} ${n(l[1])}`
}

const lastFrame = (ed: Editor) => Math.max(0, ed.duration() - 1)

// ---------------------------------------------------------------- writing a note

/** The frame on the Program monitor: the skimmer's while skimming, else the playhead's. */
const shownFrame = (ed: Editor) => clamp(ed.at(), 0, lastFrame(ed))

/**
 * Start a note at the playhead (the skimmer's frame if skimming), or edit one.
 * A note already open with something in it is saved first.
 */
function start(ed: Editor, note?: Annotation, opts: { at?: number; focus?: boolean } = {}) {
  const st = notes(ed)
  if (!ed.duration()) return
  review(ed).setCompare(null)
  const prev = st.draft()
  if (prev && !empty(prev) && (!note || prev.id !== note.id)) void persist(ed, prev)
  const f = clamp(note ? note.start : opts.at ?? ed.at(), 0, lastFrame(ed))
  ed.transport.pause()
  ed.setSkim(null)
  ed.transport.seek(f)
  st.setFollow(f)
  st.setDraft(
    note
      ? {
          id: note.id,
          start: note.start,
          end: note.end,
          pinned: true,
          at: shotFrame(note),
          strokes: note.strokes.map((s) => ({ points: s.points.map(([x, y]) => [x, y] as [number, number]) })),
          text: note.text,
          drawing: true,
          priority: note.priority ?? "normal",
        }
      : { id: null, start: f, end: f + 1, pinned: false, at: f, strokes: [], text: "", drawing: true, priority: "normal" },
  )
  st.setSelected(note?.id ?? null)
  ed.ui.showPanel("notes")
  if (opts.focus !== false) st.focus()
}

/** Pin a note that is still following the playhead to the frame on the monitor. */
function pin(ed: Editor) {
  const f = shownFrame(ed)
  notes(ed).setDraft((d) => (d && !d.pinned ? { ...d, pinned: true, start: f, end: f + 1, at: f } : d))
}

function cancel(ed: Editor) {
  notes(ed).setDraft(null)
}

const empty = (d: Draft) => !d.strokes.length && !d.text.trim()
/** The frame a note's snapshot (and Before picture) is of: where it was written, if that is still inside its range. */
const shotFrame = (n: Annotation) => (n.reference && n.reference.frame >= n.start && n.reference.frame < Math.max(n.end, n.start + 1) ? n.reference.frame : n.start)
const rangeOf = (d: Draft) => ({ start: d.start, end: Math.max(d.start + 1, d.end) })

/** Save the open note: it leaves the editor at once, and comes back if it can't be saved. */
async function save(ed: Editor) {
  const st = notes(ed)
  const d = st.draft()
  if (!d || empty(d)) return
  st.setDraft(null)
  const id = await persist(ed, d, (id) => {
    if (st.draft()) return
    const n = ed.project.annotations.find((a) => a.id === id)
    if (n) ensureVisible(ed, n)
    st.setSelected(id)
  })
  if (!id && !st.draft() && (!d.id || ed.project.annotations.some((a) => a.id === d.id))) st.setDraft(d)
}

/**
 * Write a note to the project, then its pictures: its own frame with its own
 * strokes drawn on top (the snapshot), and for a new note the same frame clean
 * (its Before, kept once).
 */
async function persist(ed: Editor, d: Draft, saved?: (id: string) => void): Promise<string | null> {
  const st = notes(ed)
  if (empty(d)) return null
  const { start, end } = rangeOf(d)
  const id = d.id ?? uid("a")
  const existing = d.id ? ed.project.annotations.find((a) => a.id === d.id) : undefined
  if (d.id && !existing) return null
  const frame = clamp(d.at >= start && d.at < end ? d.at : start, 0, lastFrame(ed))
  // the picture as it is now, at the rev the note is written against
  const still = fetchFrame(ed, frame)
  still.catch(() => {})
  const text = d.text.trim()
  const ok = await ed.ops(
    existing
      ? [{ op: "annotation.set", id, patch: { start, end, strokes: d.strokes, text, ...(d.priority !== (existing.priority ?? "normal") ? { priority: d.priority } : {}) } }]
      : [
          {
            op: "annotation.add",
            annotation: {
              id,
              start,
              end,
              strokes: d.strokes,
              text,
              author: "ryan",
              status: "open",
              created: Date.now(),
              ...(d.priority === "urgent" ? { priority: "urgent" as const } : {}),
              reference: { frame, rev: ed.project.rev },
            },
          },
        ],
    ed.project.rev,
  )
  if (!ok) return null
  saved?.(id)
  st.pendingShot(id)
  const why = (e: unknown) => (e instanceof Error ? e.message : String(e))
  try {
    const jpeg = await still
    const [shot, before] = await Promise.allSettled([uploadSnapshot(ed, id, jpeg, d.strokes), existing ? Promise.resolve() : uploadBefore(ed, id, jpeg)])
    if (shot.status === "rejected") toast(`Snapshot not saved: ${why(shot.reason)}`)
    if (before.status === "rejected") toast(`Before picture not saved: ${why(before.reason)}`)
  } catch (e) {
    toast(`Snapshot not saved: ${why(e)}`)
  } finally {
    st.bumpShot(id)
  }
  return id
}

/** A frame as the server renders it for preview (JPEG). */
async function fetchFrame(ed: Editor, frame: number) {
  const res = await fetch(urls.frame(ed.id, frame), { cache: "no-store" })
  if (!res.ok) throw new Error(`frame ${frame}: ${res.status}`)
  return res.blob()
}

/** The frame at its own resolution with the strokes drawn on top, as a PNG on the server. */
async function uploadSnapshot(ed: Editor, id: string, jpeg: Blob, strokes: Stroke[]) {
  const bmp = await createImageBitmap(jpeg)
  const cv = document.createElement("canvas")
  cv.width = bmp.width
  cv.height = bmp.height
  const g = cv.getContext("2d")!
  g.drawImage(bmp, 0, 0)
  bmp.close()
  g.strokeStyle = tok("--danger")
  g.lineWidth = Math.max(2, STROKE * cv.width)
  g.lineCap = "round"
  g.lineJoin = "round"
  for (const s of strokes) g.stroke(new Path2D(strokePath(s.points, cv.width, cv.height)))
  const png = await new Promise<Blob>((ok, fail) => cv.toBlob((b) => (b ? ok(b) : fail(new Error("PNG encode failed"))), "image/png"))
  const up = await fetch(`/api/p/${encodeURIComponent(ed.id)}/annotations/${id}/snapshot`, { method: "POST", headers: { "content-type": "image/png" }, body: png })
  if (!up.ok) {
    const body = await up.json().catch(() => ({}))
    throw new Error(body?.error ?? `${up.status}`)
  }
}

const setStatus = (ed: Editor, n: Annotation, status: "open" | "done") => ed.ops([{ op: "annotation.set", id: n.id, patch: { status } }])
const setPriority = (ed: Editor, n: Annotation, urgent: boolean) => ed.ops([{ op: "annotation.set", id: n.id, patch: { priority: urgent ? "urgent" : "normal" } }])
const remove = (ed: Editor, n: Annotation) => ed.ops([{ op: "annotation.remove", id: n.id }])
const isUrgent = (n: { priority?: string }) => n.priority === "urgent"

/** Open the "request changes" field on a note's row. */
function ask(ed: Editor, n: Annotation) {
  ensureVisible(ed, n)
  notes(ed).setSelected(n.id)
  review(ed).setAsking(n.id)
}

function noteMenu(ed: Editor, n: Annotation) {
  const status =
    n.status === "sent"
      ? [
          { label: "Accept", run: () => void accept(ed, n) },
          { label: "Request Changes…", run: () => ask(ed, n) },
        ]
      : n.status === "done"
        ? [{ label: "Reopen", run: () => void setStatus(ed, n, "open") }]
        : [{ label: "Mark Done", run: () => void setStatus(ed, n, "done") }]
  return [
    { label: "Edit", run: () => start(ed, n) },
    { label: "Compare Before and Now", keys: "B", run: () => toggleCompare(ed, n) },
    { label: "Replay", run: () => replay(ed, n, false) },
    { label: isUrgent(n) ? "Mark Not Urgent" : "Mark Urgent", run: () => void setPriority(ed, n, !isUrgent(n)) },
    { separator: true },
    ...status,
    { separator: true },
    { label: "Delete", keys: "⌫", danger: true, run: () => void remove(ed, n) },
  ]
}

/** Show a note: select it, bring its row into view and put the playhead on it. */
function reveal(ed: Editor, n: Annotation) {
  const st = notes(ed)
  ensureVisible(ed, n)
  st.setSelected(n.id)
  ed.transport.pause()
  ed.transport.seek(clamp(n.start, 0, lastFrame(ed)))
  ed.ui.showPanel("notes")
}

/**
 * Compare a note's Before picture with the picture now, on the monitor, at the
 * frame it was written on. A note from before clean stills compares its
 * snapshot (drawing included) at its first frame. A note being written is
 * saved (or let go, if empty) first.
 */
function toggleCompare(ed: Editor, n: Annotation) {
  const rv = review(ed)
  if (rv.compare()?.id === n.id) return rv.setCompare(null)
  const st = notes(ed)
  const d = st.draft()
  if (d) void (empty(d) ? cancel(ed) : save(ed))
  st.setSelected(n.id)
  ed.ui.showPanel("notes")
  const snap = snapshotUrl(ed, n.id, Math.max(0, st.shots[n.id] ?? 0))
  openCompare(
    ed,
    n.reference
      ? { id: n.id, frame: clamp(n.reference.frame, 0, lastFrame(ed)), src: beforeUrl(ed, n.id), fallback: snap, marked: false }
      : { id: n.id, frame: clamp(n.start, 0, lastFrame(ed)), src: snap, marked: true },
  )
}

// ---------------------------------------------------------------- what the panel lists

const bucket = (n: Annotation): Filter => (n.status === "sent" ? "review" : n.status)
/** Urgent first, then along the timeline. */
const byPriority = (a: Annotation, b: Annotation) => Number(isUrgent(b)) - Number(isUrgent(a)) || a.start - b.start || a.created - b.created

function matchesQuery(ed: Editor, n: Annotation, q: string) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const hay = [
    n.text,
    ...(n.review ?? []).map((e) => e.text),
    rangeLabel(ed, n),
    isUrgent(n) ? "urgent" : "",
    n.status === "sent" ? "ready review" : n.status,
    n.author === "agent" ? "agent" : "",
  ]
    .join(" ")
    .toLowerCase()
  return words.every((w) => hay.includes(w))
}

/** Notes passing the search and the urgent filter, by state. */
function sections(ed: Editor) {
  const st = notes(ed)
  const q = st.query().trim()
  const only = st.urgentOnly()
  const all = ed.project.annotations.filter((a) => (!only || isUrgent(a)) && matchesQuery(ed, a, q)).sort(byPriority)
  return { review: all.filter((a) => a.status === "sent"), open: all.filter((a) => a.status === "open"), done: all.filter((a) => a.status === "done") }
}

/** Done notes are folded away in All, except while searching. */
const doneShown = (ed: Editor) => notes(ed).showDone() || !!notes(ed).query().trim()

/** The notes in the panel, in the order it shows them: what [ and ] step through. */
function listed(ed: Editor) {
  const s = sections(ed)
  const f = notes(ed).filter()
  if (f !== "all") return s[f]
  return [...s.review, ...s.open, ...(doneShown(ed) ? s.done : [])]
}

/** Change the filters as little as needed for a note's row to be in the list. */
function ensureVisible(ed: Editor, n: Annotation) {
  const st = notes(ed)
  if (st.filter() !== "all" && st.filter() !== bucket(n)) st.setFilter("all")
  if (n.status === "done") st.setShowDone(true)
  if (st.urgentOnly() && !isUrgent(n)) st.setUrgentOnly(false)
  if (st.query().trim() && !matchesQuery(ed, n, st.query())) st.setQuery("")
}

/** The previous or next note in the list, from the selected one (or from the playhead). */
function go(ed: Editor, dir: 1 | -1) {
  const list = listed(ed)
  if (!list.length) return
  const sel = notes(ed).selected()
  const i = sel ? list.findIndex((a) => a.id === sel) : -1
  let next: Annotation | undefined
  if (i >= 0) next = list[i + dir]
  else {
    const f = ed.at()
    next = dir > 0 ? list.find((a) => a.start > f) ?? list[0] : [...list].reverse().find((a) => a.start < f) ?? list[list.length - 1]
  }
  if (next) reveal(ed, next)
}

const selectedNote = (ed: Editor) => {
  const id = notes(ed).selected()
  return id ? ed.project.annotations.find((a) => a.id === id) : undefined
}

// ---------------------------------------------------------------- the Program monitor

function NotesOverlay(props: ViewerOverlayProps) {
  const ed = props.editor
  const st = notes(ed)
  let svg!: SVGSVGElement
  let live!: SVGPathElement
  const r = props.rect
  const ids = createMemo(() => st.visible().split(","))
  const shown = createMemo(() => {
    const editing = st.draft()?.id
    return ed.project.annotations.filter((a) => a.id !== editing && ids().includes(a.id))
  })
  const draftShown = () => ids().includes("draft")
  // Keep review playback and take previews clean. The marked frame stays
  // available in Notes, including when stepping or skimming the edit.
  const showMarks = () => st.panelActive() && !review(ed).compare() && !ed.transport.loop()
  const accepting = () => showMarks() && !!st.draft()?.drawing
  let cur: [number, number][] | null = null
  let sx = 0
  let sy = 0
  /** A press away from the open note's frame: a drag starts a new note here, a click only leaves the text field. */
  let pending: { x: number; y: number; p: [number, number]; id: number } | null = null

  const norm = (e: PointerEvent): [number, number] => {
    const b = svg.getBoundingClientRect()
    return [clamp((e.clientX - b.left) / b.width, 0, 1), clamp((e.clientY - b.top) / b.height, 0, 1)]
  }
  /** Is the monitor on the open note's moment (or is the note still following the playhead)? */
  const onNote = () => {
    const d = st.draft()
    if (!d) return false
    if (!d.pinned) return true
    const f = shownFrame(ed)
    return f >= d.start && f < Math.max(d.end, d.start + 1)
  }
  function begin(p: [number, number]) {
    ed.transport.pause()
    pin(ed)
    sx = p[0]
    sy = p[1]
    cur = [p]
    live.setAttribute("d", strokePath(cur, r().w, r().h))
  }
  function down(e: PointerEvent) {
    if (!accepting() || e.button !== 0) return
    // the press keeps the focus where it was: in the note's field if it was there
    e.preventDefault()
    svg.setPointerCapture(e.pointerId)
    if (onNote()) begin(norm(e))
    else pending = { x: e.clientX, y: e.clientY, p: norm(e), id: e.pointerId }
  }
  function move(e: PointerEvent) {
    if (pending) {
      if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) < 3) return
      // he has moved on from the open note: this drawing is a new note here (the open one is saved if it has anything)
      const hadField = document.activeElement?.classList.contains("nt-field") ?? false
      const p = pending.p
      pending = null
      ed.transport.pause()
      start(ed, undefined, { at: shownFrame(ed), focus: hadField })
      begin(p)
    }
    if (!cur) return
    const p = norm(e)
    // a little smoothing of the input, and no points closer than 1.5 px
    sx += (p[0] - sx) * 0.6
    sy += (p[1] - sy) * 0.6
    const last = cur[cur.length - 1]
    if (Math.hypot((sx - last[0]) * r().w, (sy - last[1]) * r().h) < 1.5) return
    cur.push([sx, sy])
    live.setAttribute("d", strokePath(cur, r().w, r().h))
  }
  function up(e: PointerEvent) {
    if (pending) {
      pending = null
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      return
    }
    if (!cur) return
    const p = norm(e)
    cur.push(p)
    const points = cur.map(([x, y]) => [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4] as [number, number])
    cur = null
    live.setAttribute("d", "")
    st.setDraft((d) => (d ? { ...d, strokes: [...d.strokes, { points }] } : d))
  }

  return (
    <>
    <svg
      ref={svg}
      class="notes-overlay"
      classList={{ drawing: accepting() }}
      style={{ left: `${r().x}px`, top: `${r().y}px`, width: `${r().w}px`, height: `${r().h}px`, "stroke-width": `${Math.max(2, STROKE * r().w)}px` }}
      viewBox={`0 0 ${Math.max(1, r().w)} ${Math.max(1, r().h)}`}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      aria-hidden="true"
    >
      <Show when={showMarks()}>
        <Show when={draftShown()}>
          <For each={st.draft()?.strokes ?? []}>{(s) => <path d={strokePath(s.points, r().w, r().h)} />}</For>
        </Show>
        <For each={shown()}>{(a) => <For each={a.strokes}>{(s) => <path d={strokePath(s.points, r().w, r().h)} />}</For>}</For>
      </Show>
      <path ref={live} />
    </svg>
    <CompareOverlay editor={ed} rect={props.rect} />
    </>
  )
}

// ---------------------------------------------------------------- flags on the ruler

type Zone = "move" | "end"

/** A note on the time ruler: a flag at its first frame and, for a range, a bar to its end. Click shows it in the Notes panel; drag moves it; drag the bar (or, for one frame, the flag's right edge) to change the range. */
function Flag(props: { ruler: RulerProps; note: Annotation | null }) {
  const ed = props.ruler.editor
  const st = notes(ed)
  const tl = props.ruler.tl
  const range = () => {
    if (!props.note) {
      const d = st.draft()!
      return { start: d.start, end: d.end }
    }
    return st.preview[props.note.id] ?? { start: props.note.start, end: props.note.end }
  }
  const span = () => Math.max(1, range().end - range().start)
  const current = () => !!props.note && st.visible().split(",").includes(props.note.id)
  let stop: (() => void) | null = null
  onCleanup(() => stop?.())

  function down(e: PointerEvent) {
    if (e.button !== 0) return
    e.stopPropagation()
    const zone = ((e.target as HTMLElement).closest("[data-zone]")?.getAttribute("data-zone") ?? "move") as Zone
    const orig = range()
    const id = props.note?.id
    const x0 = e.clientX
    let moved = false
    let last = orig
    const set = (v: { start: number; end: number }) => (id ? st.setPreview(id, v) : st.setDraft((d) => (d ? { ...d, ...v } : d)))
    const move = (ev: PointerEvent) => {
      if (id && !ed.project.annotations.some((n) => n.id === id)) return finish(false)
      if (!moved && Math.abs(ev.clientX - x0) < 3) return
      moved = true
      const dx = (ev.clientX - x0) / tl.ppf()
      const len = orig.end - orig.start
      if (zone === "move") {
        let s = Math.max(0, Math.round(orig.start + dx))
        const snapped = tl.snap(s)
        if (snapped !== s) s = snapped
        else if (len > 1) s = Math.max(0, tl.snap(s + len) - len)
        last = { start: s, end: s + len }
      } else last = { start: orig.start, end: Math.max(orig.start + 1, tl.snap(Math.round(orig.end + dx))) }
      set(last)
    }
    const finish = async (commit: boolean) => {
      stop?.()
      stop = null
      if (!moved) {
        if (commit && props.note) reveal(ed, props.note)
        else if (commit) (ed.transport.pause(), ed.transport.seek(orig.start))
        return
      }
      if (!id) return
      if (commit && (last.start !== props.note!.start || last.end !== props.note!.end)) await ed.ops([{ op: "annotation.set", id, patch: last }])
      st.setPreview(id, undefined)
    }
    const up = () => void finish(true)
    const cancelIt = () => void finish(false)
    const esc = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return
      ev.stopPropagation()
      void finish(false)
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
    window.addEventListener("pointercancel", cancelIt)
    window.addEventListener("keydown", esc, true)
    stop = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      window.removeEventListener("pointercancel", cancelIt)
      window.removeEventListener("keydown", esc, true)
    }
  }

  return (
    <div
      class="flag"
      data-flag={props.note?.id ?? "draft"}
      classList={{ done: props.note?.status === "done", sent: props.note?.status === "sent", draft: !props.note, selected: !!props.note && st.selected() === props.note.id, current: current() }}
      style={{ transform: `translateX(${range().start * tl.ppf()}px)` }}
      data-tip={props.note ? props.note.text || "Note" : "New note"}
      onPointerDown={down}
      onDblClick={() => props.note && start(ed, props.note)}
      onContextMenu={(e) => (props.note ? openMenu(e, noteMenu(ed, props.note)) : e.preventDefault())}
    >
      <i class="flag-tab" />
      <Show when={span() > 1} fallback={<i class="flag-grow" data-zone="end" />}>
        <i class="flag-bar" style={{ width: `${Math.max(4, span() * tl.ppf())}px` }} data-zone="end" />
      </Show>
    </div>
  )
}

function Flags(props: RulerProps) {
  const ed = props.editor
  const st = notes(ed)
  st.ppf = () => props.tl.ppf()
  const shown = () => ed.project.annotations.filter((a) => a.id !== st.draft()?.id)
  return (
    <>
      <For each={shown()}>{(a) => <Flag ruler={props} note={a} />}</For>
      <Show when={st.draft()?.pinned}>
        <Flag ruler={props} note={null} />
      </Show>
    </>
  )
}

/** Add Note, in the timeline's button row. */
function NoteKey(props: { editor: Editor }) {
  const st = notes(props.editor)
  return (
    <button
      class="tl-btn note-key"
      type="button"
      aria-label="Add Note"
      data-tip="Add Note (N)"
      aria-pressed={st.draft() ? "true" : "false"}
      disabled={!props.editor.duration()}
      onClick={() => {
        const d = st.draft()
        if (d && empty(d)) cancel(props.editor)
        else start(props.editor)
      }}
    >
      <Icon name="flag" />
    </button>
  )
}

// ---------------------------------------------------------------- the Notes panel

/** The frame and drawing of a note as a small picture: its snapshot once saved, the live frame and strokes while written. */
function Thumb(props: { editor: Editor; note?: Annotation; draft?: Draft }) {
  const ed = props.editor
  const st = notes(ed)
  const aspect = () => `${ed.project.width || 16} / ${ed.project.height || 9}`
  const frameUrl = (f: number) => ed.url.frame(clamp(f, 0, lastFrame(ed)))
  return (
    <span class="nt-thumb" style={{ "aspect-ratio": aspect() }}>
      <Show
        when={props.draft}
        fallback={
          <Show when={st.shots[props.note!.id] !== -1} fallback={<img alt="" draggable={false} src={frameUrl(props.note!.start)} />}>
          <img
            alt=""
            loading="lazy"
            draggable={false}
            src={`/api/p/${encodeURIComponent(ed.id)}/annotations/${props.note!.id}/snapshot?v=${st.shots[props.note!.id] ?? 0}`}
            onError={(e) => {
              const alt = frameUrl(props.note!.start)
              if (!e.currentTarget.src.endsWith(alt)) e.currentTarget.src = alt
            }}
          />
          </Show>
        }
      >
        {(d) => (
          <>
            <img alt="" draggable={false} src={frameUrl(d().pinned ? d().start : st.follow())} />
            <svg class="nt-strokes" viewBox="0 0 160 90" preserveAspectRatio="none" aria-hidden="true">
              <For each={d().strokes}>{(s) => <path d={strokePath(s.points, 160, 90)} />}</For>
            </svg>
          </>
        )}
      </Show>
    </span>
  )
}

function rangeLabel(ed: Editor, a: { start: number; end: number }) {
  const fps = ed.fps()
  return a.end - a.start > 1 ? `${timecode(a.start, fps)} – ${timecode(a.end - 1, fps)}` : timecode(a.start, fps)
}

/** The row a note is written or edited in. */
function Writer(props: { editor: Editor }) {
  const ed = props.editor
  const st = notes(ed)
  let field!: HTMLTextAreaElement
  let tc!: HTMLSpanElement
  const d = () => st.draft()!
  // the first character pins a note that is still following the playhead
  const setText = (text: string) => {
    if (!d().pinned && text.trim()) pin(ed)
    st.setDraft((x) => (x ? { ...x, text } : x))
  }
  // until then its time is wherever the monitor is
  const following = () => !d().pinned
  const writeTc = () => tc && following() && paint(tc, timecode(shownFrame(ed), ed.fps()))
  onCleanup(ed.transport.onFrame(() => writeTc()))
  createEffect(() => {
    ed.skim()
    if (following()) untrack(writeTc)
  })
  const grow = () => {
    if (!field) return
    field.style.height = "auto"
    field.style.height = `${Math.min(field.scrollHeight, 160)}px`
  }
  createEffect(() => {
    st.draft()?.text
    queueMicrotask(grow)
  })
  // focus only when asked (N, the Note keys, editing a note), not whenever the writer appears
  let asked = untrack(st.focusField)
  createEffect(() => {
    const n = st.focusField()
    if (n === asked) return
    asked = n
    queueMicrotask(() => {
      if (!field) return
      field.focus()
      field.setSelectionRange(field.value.length, field.value.length)
    })
  })
  return (
    <div class="nt-row nt-writing" data-note={d().id ?? "new"}>
      <Thumb editor={ed} draft={d()} />
      <div class="nt-main">
        <div class="nt-head">
          <Show
            when={d().pinned}
            fallback={<span ref={tc} class="nt-tc mono" data-tip="At the playhead until you type or draw">{timecode(shownFrame(ed), ed.fps())}</span>}
          >
            <span class="nt-tc mono" data-tip="Set a range with I and O, or drag the flag on the ruler">
              {rangeLabel(ed, d())}
            </span>
          </Show>
          <span class="nt-tools">
            <button
              class="nt-key"
              type="button"
              aria-pressed={d().priority === "urgent" ? "true" : "false"}
              aria-label="Urgent"
              data-tip={d().priority === "urgent" ? "Urgent. Click to make it normal" : "Mark urgent"}
              onClick={() => st.setDraft((x) => (x ? { ...x, priority: x.priority === "urgent" ? "normal" : "urgent" } : x))}
            >
              <Glyph name="urgent" />
            </button>
            <button
              class="nt-key"
              type="button"
              aria-pressed={d().drawing ? "true" : "false"}
              aria-label="Draw on the frame"
              data-tip="Draw on the frame"
              onClick={() => st.setDraft((x) => (x ? { ...x, drawing: !x.drawing } : x))}
            >
              <Icon name="pencil" />
            </button>
            <Show when={d().strokes.length}>
              <button class="nt-key" type="button" aria-label="Undo the last mark" data-tip="Undo the last mark (⌘Z)" onClick={() => st.setDraft((x) => (x ? { ...x, strokes: x.strokes.slice(0, -1) } : x))}>
                <Icon name="undo" />
              </button>
            </Show>
            <MicKey editor={ed} put={(t) => setText(appendText(st.draft()?.text ?? "", t))} />
          </span>
        </div>
        <textarea
          ref={field}
          class="nt-field"
          rows={1}
          placeholder="What needs fixing?"
          aria-label="Note"
          value={d().text}
          spellcheck={true}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            e.stopPropagation()
            // every character types; with nothing typed yet, Space and the arrows, Home and End still play and step the picture
            if (!e.currentTarget.value.trim() && FIELD_TRANSPORT.has(comboOf(e))) {
              e.preventDefault()
              matchShortcut(ed, e)?.run(ed, e)
              return
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault()
              void save(ed)
            } else if (e.key === "Escape") {
              e.preventDefault()
              if (empty(d())) cancel(ed)
              else e.currentTarget.blur()
            }
          }}
        />
        <div class="nt-actions">
          <button class="btn sm ghost" type="button" onClick={() => cancel(ed)}>
            Discard
          </button>
          <button class="btn sm primary" type="button" disabled={empty(d())} onClick={() => void save(ed)}>
            Save
          </button>
        </div>
      </div>
    </div>
  )
}

function Row(props: { editor: Editor; note: Annotation }) {
  const ed = props.editor
  const st = notes(ed)
  const rv = review(ed)
  const n = () => props.note
  const done = () => n().status === "done"
  const ready = () => n().status === "sent"
  const urgent = () => isUrgent(n())
  const open = () => st.selected() === n().id
  const [busy, setBusy] = createSignal(false)
  async function acceptIt() {
    setBusy(true)
    await accept(ed, n())
    setBusy(false)
  }
  function handlesMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const h = rv.handles()
    openMenu(
      { clientX: r.left, clientY: r.bottom + 4 },
      HANDLE_CHOICES.map((v) => ({ label: v ? `${v} s Before and After` : "No Handles", checked: v === h, run: () => rv.setHandles(v) })),
    )
  }
  return (
    <div
      class="nt-row"
      classList={{ done: done(), ready: ready(), urgent: urgent(), selected: open() }}
      data-note={n().id}
      tabIndex={0}
      aria-current={st.visible().split(",").includes(n().id) ? "true" : undefined}
      onFocus={() => st.setSelected(n().id)}
      onClick={(e) => !(e.target as HTMLElement).closest("button, input, form") && reveal(ed, n())}
      onKeyDown={(e) => {
        if ((e.key === "Backspace" || e.key === "Delete") && e.target === e.currentTarget) {
          e.preventDefault()
          e.stopPropagation()
          void remove(ed, n())
        }
      }}
      onContextMenu={(e) => openMenu(e, noteMenu(ed, n()))}
    >
      <Thumb editor={ed} note={n()} />
      <div class="nt-main">
        <div class="nt-head">
          <button class="nt-tc mono" type="button" data-tip="Go to this frame" onClick={() => reveal(ed, n())}>
            {rangeLabel(ed, n())}
          </button>
          <Show when={ready()}>
            <span class="rv-pill ready">Ready for review</span>
          </Show>
          <Show when={urgent()}>
            <span class="rv-pill urgent">Urgent</span>
          </Show>
          <Show when={n().author === "agent"}>
            <span class="nt-by">Agent</span>
          </Show>
          <span class="nt-tools">
            <button
              class="nt-key rv-urgent-key"
              type="button"
              aria-pressed={urgent() ? "true" : "false"}
              aria-label="Urgent"
              data-tip={urgent() ? "Urgent. Click to make it normal" : "Mark urgent"}
              onClick={() => void setPriority(ed, n(), !urgent())}
            >
              <Glyph name="urgent" />
            </button>
            <Show when={done()}>
              <button class="nt-key nt-done" type="button" aria-label="Reopen" data-tip="Done. Click to reopen" onClick={() => void setStatus(ed, n(), "open")}>
                <Icon name="check" />
              </button>
            </Show>
            <button class="nt-key" type="button" aria-label="Note actions" data-tip="Note actions" onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect()
              openMenu({ clientX: r.right - 4, clientY: r.bottom + 4 }, noteMenu(ed, n()))
            }}>
              <Icon name="more" />
            </button>
          </span>
        </div>
        <button class="nt-text" type="button" data-tip="Click to edit" onClick={() => start(ed, n())}>
          {n().text || (n().strokes.length ? "Drawing" : "Empty note")}
        </button>
        <Thread note={n()} all={open()} />
        <Show when={open() || ready()}>
          <div class="rv-actions">
            <button
              class="btn sm"
              type="button"
              aria-pressed={rv.compare()?.id === n().id ? "true" : "false"}
              data-tip="Before and Now on the Program monitor (B)"
              onClick={() => toggleCompare(ed, n())}
            >
              <Glyph name="wipe" />
              Compare
            </button>
            <Show when={open()}>
              <button class="btn sm ghost" type="button" data-tip={`Play the note with ${handlesLabel(rv.handles())} around it`} onClick={() => replay(ed, n(), false)}>
                <Glyph name="replay" />
                Replay
              </button>
              <button
                class="btn sm ghost"
                type="button"
                aria-pressed={looping(ed, n()) ? "true" : "false"}
                data-tip={looping(ed, n()) ? "Stop looping" : "Loop the note"}
                onClick={() => (looping(ed, n()) ? ed.transport.pause() : replay(ed, n(), true))}
              >
                <Glyph name="loop" />
                Loop
              </button>
              <button class="btn sm ghost rv-handles" type="button" aria-haspopup="menu" aria-label="Handles" data-tip="Time played before and after the note" onClick={handlesMenu}>
                {handlesLabel(rv.handles())}
              </button>
            </Show>
            <Show when={ready()}>
              <span class="rv-decide">
                <button class="btn sm" type="button" aria-expanded={rv.asking() === n().id ? "true" : "false"} disabled={busy()} onClick={() => ask(ed, n())}>
                  Request changes
                </button>
                <button class="btn sm primary" type="button" disabled={busy()} data-tip="Mark it done" onClick={() => void acceptIt()}>
                  <Icon name="check" />
                  Accept
                </button>
              </span>
            </Show>
          </div>
          <Show when={ready() && rv.asking() === n().id}>
            <AskForm editor={ed} note={n()} />
          </Show>
        </Show>
      </div>
    </div>
  )
}

/** A note's row, or the writer while it is being edited. */
function Item(props: { editor: Editor; note: Annotation; editing: boolean }) {
  return (
    <Show when={props.editing} fallback={<Row editor={props.editor} note={props.note} />}>
      <Writer editor={props.editor} />
    </Show>
  )
}

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "review", label: "Review" },
  { id: "open", label: "Open" },
  { id: "done", label: "Done" },
]

/** All, Review, Open, Done: a radio group the arrows move through. */
function Filters(props: { editor: Editor; counts: () => Record<Exclude<Filter, "all">, number> }) {
  const st = notes(props.editor)
  let el!: HTMLDivElement
  return (
    <div
      ref={el}
      class="rv-filter"
      role="radiogroup"
      aria-label="Show notes"
      onKeyDown={(e) => {
        const i = FILTERS.findIndex((f) => f.id === st.filter())
        const n = e.key === "ArrowRight" ? (i + 1) % FILTERS.length : e.key === "ArrowLeft" ? (i - 1 + FILTERS.length) % FILTERS.length : e.key === "Home" ? 0 : e.key === "End" ? FILTERS.length - 1 : -1
        if (n < 0) return
        e.preventDefault()
        e.stopPropagation()
        st.setFilter(FILTERS[n].id)
        el.querySelectorAll<HTMLElement>('[role="radio"]')[n]?.focus()
      }}
    >
      <For each={FILTERS}>
        {(f) => (
          <button type="button" role="radio" aria-checked={st.filter() === f.id ? "true" : "false"} tabIndex={st.filter() === f.id ? 0 : -1} onClick={() => st.setFilter(f.id)}>
            {f.label}
            <Show when={f.id !== "all" && f.id}>
              {(id) => (
                <span class="rv-n" classList={{ hot: id() === "review" && props.counts().review > 0 }}>
                  {props.counts()[id() as Exclude<Filter, "all">]}
                </span>
              )}
            </Show>
          </button>
        )}
      </For>
    </div>
  )
}

function Section(props: { label: string; count: number }) {
  return (
    <div class="rv-section">
      {props.label}
      <span class="rv-n">{props.count}</span>
    </div>
  )
}

function NotesPanel(props: PanelProps) {
  const ed = props.editor
  const st = notes(ed)
  createEffect(() => {
    st.setPanelActive(props.active !== false)
    if (props.active === false) review(ed).setCompare(null)
  })
  let listEl!: HTMLDivElement
  let search!: HTMLInputElement
  const groups = createMemo(() => sections(ed))
  const list = createMemo(() => listed(ed))
  const counts = () => ({ review: groups().review.length, open: groups().open.length, done: groups().done.length })
  const pos = createMemo(() => {
    const id = st.selected()
    return id ? list().findIndex((a) => a.id === id) : -1
  })
  const editing = () => st.draft()?.id ?? null
  const items = (l: Annotation[]) => <For each={l}>{(a) => <Item editor={ed} note={a} editing={editing() === a.id} />}</For>
  const none = (text: JSX.Element) => (
    <Show when={!st.draft()}>
      <p class="nt-empty">{st.query().trim() || st.urgentOnly() ? "No notes match." : text}</p>
    </Show>
  )
  // the selected note's row comes into view (a click on its flag, a new save, [ and ])
  createEffect(() => {
    const id = st.selected()
    if (!id || !listEl) return
    queueMicrotask(() => listEl.querySelector<HTMLElement>(`[data-note="${id}"]`)?.scrollIntoView({ block: "nearest" }))
  })
  createEffect(() => {
    if (st.draft() && !st.draft()!.id) queueMicrotask(() => listEl?.scrollTo({ top: 0 }))
  })
  let asked = untrack(st.searchField)
  createEffect(() => {
    const n = st.searchField()
    if (n === asked) return
    asked = n
    queueMicrotask(() => (search?.focus(), search?.select()))
  })
  return (
    <div class="nt">
      <div class="nt-bar rv-bar">
        <Filters editor={ed} counts={counts} />
        <label class="pp-search rv-search">
          <Icon name="search" />
          <input
            ref={search}
            class="pp-search-input"
            type="search"
            placeholder="Search notes"
            aria-label="Search notes"
            autocomplete="off"
            spellcheck={false}
            value={st.query()}
            onInput={(e) => st.setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && e.currentTarget.value) {
                e.preventDefault()
                e.stopPropagation()
                st.setQuery("")
              } else if (e.key === "Enter") {
                e.preventDefault()
                const first = list()[0]
                if (first) reveal(ed, first)
              } else if (e.key === "ArrowDown") {
                e.preventDefault()
                listEl.querySelector<HTMLElement>(".nt-row[tabindex]")?.focus()
              }
            }}
          />
        </label>
        <button
          class="nt-key"
          type="button"
          aria-pressed={st.urgentOnly() ? "true" : "false"}
          aria-label="Only urgent notes"
          data-tip={st.urgentOnly() ? "Showing urgent notes only" : "Only urgent notes"}
          onClick={() => st.setUrgentOnly(!st.urgentOnly())}
        >
          <Glyph name="urgent" />
        </button>
        <span class="rv-nav">
          <button class="nt-key" type="button" aria-label="Previous note" data-tip="Previous note ([)" disabled={!list().length || pos() === 0} onClick={() => go(ed, -1)}>
            <Glyph name="up" />
          </button>
          <span class="rv-pos mono" aria-live="polite">
            {pos() >= 0 ? `${pos() + 1}/${list().length}` : `–/${list().length}`}
          </span>
          <button class="nt-key" type="button" aria-label="Next note" data-tip="Next note (])" disabled={!list().length || pos() === list().length - 1} onClick={() => go(ed, 1)}>
            <Glyph name="down" />
          </button>
        </span>
        <button class="btn sm rv-add" type="button" aria-label="New note" data-tip="New note at the playhead (N)" disabled={!ed.duration()} onClick={() => start(ed)}>
          <Icon name="plus" />
          <span class="rv-add-label">Note</span>
        </button>
      </div>
      <div ref={listEl} class="nt-list">
        <Show when={st.draft() && !st.draft()!.id}>
          <Writer editor={ed} />
        </Show>
        <Show when={st.filter() === "all"}>
          <Show when={groups().review.length}>
            <Section label="Ready for review" count={groups().review.length} />
            {items(groups().review)}
            <Show when={groups().open.length}>
              <Section label="Open" count={groups().open.length} />
            </Show>
          </Show>
          {items(groups().open)}
          <Show when={!groups().review.length && !groups().open.length}>{none("Press N to leave a note at the playhead.")}</Show>
          <Show when={groups().done.length}>
            <button class="nt-group" type="button" aria-expanded={doneShown(ed) ? "true" : "false"} onClick={() => st.setShowDone(!st.showDone())}>
              <Icon name="chevron" />
              Done
              <span class="nt-group-n">{groups().done.length}</span>
            </button>
            <Show when={doneShown(ed)}>{items(groups().done)}</Show>
          </Show>
        </Show>
        <Show when={st.filter() === "review"}>
          {items(groups().review)}
          <Show when={!groups().review.length}>{none("Nothing is ready for review.")}</Show>
        </Show>
        <Show when={st.filter() === "open"}>
          {items(groups().open)}
          <Show when={!groups().open.length}>{none("No open notes. Press N to leave one at the playhead.")}</Show>
        </Show>
        <Show when={st.filter() === "done"}>
          {items(groups().done)}
          <Show when={!groups().done.length}>{none("No done notes.")}</Show>
        </Show>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- module

let holding = false

function setup(ed: Editor) {
  const st = notes(ed)
  ed.ui.addNote = (frame?: number) => start(ed, undefined, { at: frame })
  const keyUp = (e: KeyboardEvent) => {
    if (holding && e.key.toLowerCase() === "d") {
      holding = false
      dictation(ed).stop()
    }
  }
  window.addEventListener("keyup", keyUp)
  const offTarget = dictation(ed).addTarget({
    priority: 2,
    active: () => !!st.draft(),
    put: (t) => st.setDraft((d) => (d ? { ...d, text: appendText(d.text, t) } : d)),
  })
  // Which drawings belong on the monitor, updated only when that set changes:
  // a range for its range; a single frame on its frame, within the pointer's
  // pixel while skimming, and for LIT_MS from its frame during playback.
  const lit = new Map<string, number>()
  let prev = -1
  let followTimer = 0
  const update = (f: number, ts = performance.now()) => {
    const d = st.draft()
    const items = ed.project.annotations
      .filter((a) => a.status === "open" && a.id !== d?.id)
      .map((a) => ({ key: a.id, start: a.start, end: Math.max(a.end, a.start + 1) }))
    if (d?.pinned) items.push({ key: "draft", ...rangeOf(d) })
    const playing = ed.transport.isPlaying()
    const skim = ed.skim()
    const pixel = skim !== null ? Math.max(1, 1 / Math.max(1e-6, st.ppf())) : 1
    const on: string[] = []
    for (const a of items) {
      if (f >= a.start && f < a.end) on.push(a.key)
      else if (a.end - a.start > 1) continue
      else if (playing) {
        if ((lit.get(a.key) ?? 0) > ts) on.push(a.key)
      } else if (skim !== null && Math.abs(a.start - f) <= pixel / 2) on.push(a.key)
      if (!playing) continue
      // playing onto or across a single frame lights it for a moment (not a seek that jumps over it)
      const crossed = prev >= 0 && Math.abs(f - prev) <= 12 && (prev < a.start ? f >= a.start : f <= a.start) && prev !== a.start
      if (a.end - a.start <= 1 && (crossed || (f === a.start && prev !== f))) {
        lit.set(a.key, ts + LIT_MS)
        if (!on.includes(a.key)) on.push(a.key)
      }
    }
    prev = playing ? f : -1
    if (!playing) lit.clear()
    const ids = on.join(",")
    if (ids !== untrack(st.visible)) st.setVisible(ids)
    // a note still following the playhead shows the frame it is on, once the picture is still
    if (d && !d.pinned && !playing) {
      clearTimeout(followTimer)
      followTimer = window.setTimeout(() => st.setFollow(shownFrame(ed)), 120)
    }
  }
  const offFrame = ed.transport.onFrame((n, ts) => update(ed.skim() ?? n, ts))
  const offReview = setupReview(ed)
  const dispose = createRoot((dispose) => {
    createEffect(() => {
      for (const a of ed.project.annotations) void (a.start, a.end, a.status)
      const d = st.draft()
      void (d?.pinned, d?.start, d?.end, d?.id)
      st.ppf()
      const s = ed.skim()
      untrack(() => update(s ?? ed.transport.now()))
    })
    // a note that is gone while being edited ends the edit
    createEffect(() => {
      const d = st.draft()
      if (d?.id && !ed.project.annotations.some((a) => a.id === d.id)) untrack(() => st.setDraft(null))
    })
    // dictating into a note pins it where he started speaking
    createEffect(() => {
      if (dictation(ed).recording()) untrack(() => pin(ed))
    })
    return dispose
  })
  return () => {
    clearTimeout(followTimer)
    window.removeEventListener("keyup", keyUp)
    offTarget()
    offFrame()
    offReview()
    dispose()
  }
}

const writing = (ed: Editor) => !!notes(ed).draft()

export const notesModule: Module = {
  name: "notes",
  panels: [{ id: "notes", title: "Notes", area: "upper", component: NotesPanel }],
  rulerOverlay: Flags,
  timelineButtons: NoteKey,
  viewerOverlay: NotesOverlay,
  shortcuts: [
    // Esc ends comparing first
    { keys: "escape", when: (ed) => !!review(ed).compare(), run: (ed) => review(ed).setCompare(null) },
    {
      keys: "b",
      when: (ed) => !!review(ed).compare() || !!selectedNote(ed),
      run: (ed) => {
        const c = review(ed).compare()
        if (c) review(ed).setCompare(null)
        else toggleCompare(ed, selectedNote(ed)!)
      },
    },
    { keys: "[", when: (ed) => ed.project.annotations.length > 0, run: (ed) => go(ed, -1) },
    { keys: "]", when: (ed) => ed.project.annotations.length > 0, run: (ed) => go(ed, 1) },
    {
      keys: "/",
      run: (ed) => {
        ed.ui.showPanel("notes")
        notes(ed).focusSearch()
      },
    },
    // a note open with something in it is saved first
    { keys: "n", when: (ed) => ed.duration() > 0, run: (ed) => start(ed) },
    {
      // hold D to dictate into the note (starting one if none is open)
      keys: "d",
      run: (ed, e) => {
        if (e.repeat || holding || !ed.duration()) return
        if (!writing(ed)) start(ed, undefined, { focus: false })
        holding = true
        void dictation(ed).start()
      },
    },
    {
      keys: "i",
      when: writing,
      run: (ed) => {
        const f = shownFrame(ed)
        notes(ed).setDraft((d) => (d ? { ...d, pinned: true, at: d.pinned ? d.at : f, start: f, end: d.pinned && d.end > f ? d.end : f + 1 } : d))
      },
    },
    {
      keys: "o",
      when: writing,
      run: (ed) => {
        const f = shownFrame(ed) + 1
        notes(ed).setDraft((d) => (d ? { ...d, pinned: true, at: d.pinned ? d.at : f - 1, end: f, start: d.pinned && d.start < f ? d.start : f - 1 } : d))
      },
    },
    { keys: "mod+z", when: writing, run: (ed) => notes(ed).setDraft((d) => (d ? { ...d, strokes: d.strokes.slice(0, -1) } : d)) },
    // Esc lets go of an empty note; one with something in it stays until it is saved or discarded
    { keys: "escape", when: (ed) => !!notes(ed).draft() && empty(notes(ed).draft()!), run: (ed) => cancel(ed) },
    { keys: "enter", when: writing, run: (ed) => void save(ed) },
  ],
  setup,
}