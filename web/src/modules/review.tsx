import { createEffect, createRoot, createSignal, For, onMount, Show, untrack } from "solid-js"
import type { Annotation, Op, ReviewEvent } from "../../../shared/types"
import type { Editor } from "../editor/state"
import { toast } from "../kit"
import type { ViewerOverlayProps } from "../modules"
import { reviewRange } from "../../../shared/time"
import { clamp } from "../time"
import { Icon } from "../ui"
import "./review.css"

// Reviewing the agent's work on a note. The agent sets a note to "sent"
// (Ready for review) with a summary as its last review entry. Ryan compares
// the note's clean Before still with the picture Now on the Program monitor,
// replays or loops the note with handles either side, then accepts it (done)
// or requests changes (open again, with a short reason). A decision carries
// the rev it was made at, so one made on a picture that has since changed is
// refused by the server.
//
// Comparing pauses on the note's frame and wipes the Before still over the
// rendered picture: left of the line is Before, right of it the canvas as it
// is now. It ends on play, seek, skim or Esc.

export interface Compare {
  id: string
  frame: number
  src: string
  /** Tried when src can't be loaded: the note's snapshot, drawing included. */
  fallback?: string
  /** The Before picture is the note's snapshot, drawing included (a note from before clean stills). */
  marked: boolean
}

interface ReviewState {
  compare: () => Compare | null
  setCompare: (c: Compare | null) => void
  /** Share of the picture showing Before, 0..1. */
  wipe: () => number
  setWipe: (v: number) => void
  /** Seconds played before and after a note by Replay and Loop. */
  handles: () => number
  setHandles: (s: number) => void
  /** The note whose "request changes" field is open. */
  asking: () => string | null
  setAsking: (id: string | null) => void
}

const HANDLES_KEY = "splice-note-handles"
export const HANDLE_CHOICES = [0, 0.5, 1, 2, 3]

const states = new WeakMap<Editor, ReviewState>()

export function review(ed: Editor): ReviewState {
  let s = states.get(ed)
  if (s) return s
  const [compare, setCompare] = createSignal<Compare | null>(null)
  const [wipe, setWipe] = createSignal(0.5)
  const stored = Number(localStorage.getItem(HANDLES_KEY))
  const [handles, setHandlesS] = createSignal(HANDLE_CHOICES.includes(stored) && localStorage.getItem(HANDLES_KEY) !== null ? stored : 1)
  const [asking, setAsking] = createSignal<string | null>(null)
  s = {
    compare,
    setCompare,
    wipe,
    setWipe,
    handles,
    setHandles: (v) => {
      setHandlesS(v)
      localStorage.setItem(HANDLES_KEY, String(v))
    },
    asking,
    setAsking,
  }
  states.set(ed, s)
  return s
}

// ---------------------------------------------------------------- the Before still

const noteUrl = (ed: Editor, id: string) => `/api/p/${encodeURIComponent(ed.id)}/annotations/${id}`
export const beforeUrl = (ed: Editor, id: string) => `${noteUrl(ed, id)}/before`
export const snapshotUrl = (ed: Editor, id: string, v = 0) => `${noteUrl(ed, id)}/snapshot?v=${v}`

async function failure(res: Response) {
  const body = await res.json().catch(() => ({}))
  return body?.error ?? `${res.status}`
}

/** The clean frame a note was written on, kept once and never replaced. */
export async function uploadBefore(ed: Editor, id: string, jpeg: Blob) {
  const up = await fetch(beforeUrl(ed, id), { method: "POST", headers: { "content-type": jpeg.type || "image/jpeg" }, body: jpeg })
  if (!up.ok) throw new Error(await failure(up))
}

// ---------------------------------------------------------------- decisions

function decide(ed: Editor, n: Annotation, status: "open" | "done", text: string) {
  const rev = ed.project.rev
  const event: ReviewEvent = { author: "ryan", rev: rev + 1, time: Date.now(), status, text }
  const op: Op = { op: "annotation.set", id: n.id, patch: { status, review: [...(n.review ?? []), event] } }
  return ed.ops([op], rev)
}

export const accept = (ed: Editor, n: Annotation) => decide(ed, n, "done", "")
export const requestChanges = (ed: Editor, n: Annotation, reason: string) => decide(ed, n, "open", reason)

// ---------------------------------------------------------------- replay and loop

/** A note's frames with the handles either side, inside the timeline. */
export function span(ed: Editor, n: Annotation) {
  const total = ed.duration()
  const pad = Math.round(review(ed).handles() * ed.fps())
  const range = reviewRange(ed.project, n)
  const start = clamp(range.start - pad, 0, Math.max(0, total - 1))
  const end = clamp(range.end + pad, start + 1, Math.max(start + 1, total))
  return { start, end }
}

/** Play a note with its handles: once, or over and over until stopped. */
export function replay(ed: Editor, n: Annotation, repeat: boolean) {
  if (!ed.duration()) return
  const tr = ed.transport
  const r = span(ed, n)
  tr.pause()
  ed.setSkim(null)
  tr.seek(r.start)
  tr.setLoop({ ...r, repeat })
  void tr.play(1)
}

export function looping(ed: Editor, n: Annotation) {
  const l = ed.transport.loop()
  if (!l?.repeat) return false
  const r = span(ed, n)
  return l.start === r.start && l.end === r.end
}

export const handlesLabel = (s: number) => (s ? `±${s}s` : "±0")

// ---------------------------------------------------------------- comparing

export function openCompare(ed: Editor, c: Compare) {
  const rv = review(ed)
  rv.setCompare(null)
  ed.transport.pause()
  ed.setSkim(null)
  ed.transport.seek(c.frame)
  rv.setCompare(c)
}

/** Comparing ends on play, a seek, skimming, or the note going away. */
export function setupReview(ed: Editor) {
  const rv = review(ed)
  const off = ed.transport.onFrame((n) => {
    const c = rv.compare()
    if (c && (ed.transport.isPlaying() || n !== c.frame)) rv.setCompare(null)
  })
  const dispose = createRoot((dispose) => {
    createEffect(() => {
      if (ed.skim() !== null) untrack(() => rv.compare() && rv.setCompare(null))
    })
    createEffect(() => {
      const c = rv.compare()
      if (c && !ed.project.annotations.some((a) => a.id === c.id)) untrack(() => rv.setCompare(null))
    })
    createEffect(() => {
      const id = rv.asking()
      if (id && ed.project.annotations.find((a) => a.id === id)?.status !== "sent") untrack(() => rv.setAsking(null))
    })
    return dispose
  })
  return () => {
    off()
    dispose()
    rv.setCompare(null)
  }
}

/** The Before / Now wipe on the Program monitor while a note is compared. */
export function CompareOverlay(props: ViewerOverlayProps) {
  const rv = review(props.editor)
  return (
    <Show when={rv.compare()} keyed>
      {(c) => <Wipe editor={props.editor} rect={props.rect} c={c} />}
    </Show>
  )
}

const SWEEP_MS = 520
const EASE = "cubic-bezier(0.23, 1, 0.32, 1)"

function Wipe(props: { editor: Editor; rect: ViewerOverlayProps["rect"]; c: Compare }) {
  const rv = review(props.editor)
  const r = props.rect
  const [src, setSrc] = createSignal(props.c.src)
  const [marked, setMarked] = createSignal(props.c.marked)
  const [ready, setReady] = createSignal(false)
  const [p, setP] = createSignal(rv.wipe())
  const [dragging, setDragging] = createSignal(false)
  const [tags, setTags] = createSignal({ before: 56, now: 40 })
  let root!: HTMLDivElement
  let img!: HTMLImageElement
  let line!: HTMLDivElement
  let knob!: HTMLDivElement
  let beforeTag!: HTMLSpanElement
  let nowTag!: HTMLSpanElement

  const x = () => Math.round(p() * r().w)
  const clipOf = (v: number) => `inset(0 ${((1 - v) * 100).toFixed(3)}% 0 0)`
  const measure = () => setTags({ before: beforeTag.offsetWidth, now: nowTag.offsetWidth })

  function loaded() {
    if (ready()) return
    setReady(true)
    measure()
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return
    // Before wipes in from the left, over the picture that is already on screen
    const to = p()
    const opts = { duration: SWEEP_MS, easing: EASE }
    img.animate([{ clipPath: clipOf(0) }, { clipPath: clipOf(to) }], opts)
    line.animate([{ transform: "translateX(0px)" }, { transform: `translateX(${Math.round(to * r().w)}px)` }], opts)
    for (const t of [beforeTag, nowTag]) t.animate([{ opacity: 0 }, { opacity: 0, offset: 0.55 }, { opacity: 1 }], { duration: SWEEP_MS, easing: "ease-out" })
  }

  function failed() {
    const fb = props.c.fallback
    if (fb && src() !== fb) {
      setMarked(true)
      setSrc(fb)
      return
    }
    toast("This note has no Before picture")
    rv.setCompare(null)
  }

  const settle = () => {
    for (const a of root.getAnimations({ subtree: true })) a.cancel()
  }
  const at = (e: PointerEvent) => {
    const b = root.getBoundingClientRect()
    return clamp((e.clientX - b.left) / Math.max(1, b.width), 0, 1)
  }
  function down(e: PointerEvent) {
    if (e.button !== 0 || !ready() || (e.target as HTMLElement).closest(".rv-close")) return
    e.preventDefault()
    settle()
    root.setPointerCapture(e.pointerId)
    knob.focus({ preventScroll: true })
    setDragging(true)
    setP(at(e))
  }
  function move(e: PointerEvent) {
    if (dragging()) setP(at(e))
  }
  function up() {
    if (!dragging()) return
    setDragging(false)
    rv.setWipe(p())
  }
  function key(e: KeyboardEvent) {
    const step = e.shiftKey ? 0.1 : 0.02
    let v: number | null = null
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") v = p() - step
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") v = p() + step
    else if (e.key === "Home") v = 0
    else if (e.key === "End") v = 1
    else if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      rv.setCompare(null)
      return
    }
    if (v === null) return
    e.preventDefault()
    e.stopPropagation()
    settle()
    setP(clamp(v, 0, 1))
    rv.setWipe(p())
  }

  onMount(() => {
    // an image already in the cache may have loaded before the handler was attached
    if (img.complete && img.naturalWidth) loaded()
  })

  return (
    <div
      ref={root}
      class="rv-wipe"
      classList={{ ready: ready(), dragging: dragging() }}
      style={{ left: `${r().x}px`, top: `${r().y}px`, width: `${r().w}px`, height: `${r().h}px` }}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onDblClick={(e) => {
        if ((e.target as HTMLElement).closest(".rv-close")) return
        settle()
        setP(0.5)
        rv.setWipe(0.5)
      }}
    >
      <img ref={img} class="rv-before" src={src()} alt="" draggable={false} decoding="async" style={{ "clip-path": clipOf(p()) }} onLoad={loaded} onError={failed} />
      <div ref={line} class="rv-line" style={{ transform: `translateX(${x()}px)` }}>
        <span ref={beforeTag} class="rv-tag before" classList={{ gone: x() < tags().before + 14 }}>
          {marked() ? "Before, marked" : "Before"}
        </span>
        <span ref={nowTag} class="rv-tag now" classList={{ gone: r().w - x() < tags().now + 46 }}>
          Now
        </span>
        <div
          ref={knob}
          class="rv-knob"
          role="slider"
          tabIndex={0}
          aria-label="Before and Now wipe"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(p() * 100)}
          aria-valuetext={`${Math.round(p() * 100)}% Before`}
          onKeyDown={key}
        >
          <Glyph name="grip" />
        </div>
      </div>
      <button class="rv-close" type="button" aria-label="Stop comparing" data-tip="Stop comparing (Esc)" onPointerDown={(e) => e.stopPropagation()} onClick={() => rv.setCompare(null)}>
        <Icon name="close" />
      </button>
      <Show when={!ready()}>
        <span class="rv-loading">Loading Before…</span>
      </Show>
    </div>
  )
}

// ---------------------------------------------------------------- in the Notes panel

export function ago(t: number, now = Date.now()) {
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 45) return "just now"
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.round(h / 24)
  if (d < 7) return `${d}d ago`
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

function eventLabel(ev: ReviewEvent) {
  if (ev.status === "sent") return "Ready for review"
  if (ev.status === "done") return ev.author === "ryan" ? "Accepted" : "Done"
  return ev.author === "ryan" ? "Changes requested" : "Reopened"
}

/** A note's review history: the latest entry, or all of them while the note is selected. */
export function Thread(props: { note: Annotation; all: boolean }) {
  const events = () => {
    const list = props.note.review ?? []
    return props.all ? list : list.slice(-1)
  }
  return (
    <Show when={events().length}>
      <ol class="rv-thread" aria-label="Review">
        <For each={events()}>
          {(ev) => (
            <li class="rv-ev" data-who={ev.author}>
              <div class="rv-ev-head">
                <span class="rv-who">{ev.author === "agent" ? "Agent" : "You"}</span>
                <span>{eventLabel(ev)}</span>
                <time class="rv-when" dateTime={new Date(ev.time).toISOString()} title={new Date(ev.time).toLocaleString()}>
                  {ago(ev.time)}
                </time>
              </div>
              <Show when={ev.text.trim()}>
                <p class="rv-ev-text">{ev.text}</p>
              </Show>
            </li>
          )}
        </For>
      </ol>
    </Show>
  )
}

/** The short reason for sending a note back to the agent. */
export function AskForm(props: { editor: Editor; note: Annotation }) {
  const ed = props.editor
  const rv = review(ed)
  const [text, setText] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  let field!: HTMLInputElement
  onMount(() => queueMicrotask(() => field?.focus()))
  async function send() {
    const reason = text().trim()
    if (!reason || busy()) return
    setBusy(true)
    const ok = await requestChanges(ed, props.note, reason)
    setBusy(false)
    if (ok) rv.setAsking(null)
  }
  return (
    <form
      class="rv-ask"
      onSubmit={(e) => {
        e.preventDefault()
        void send()
      }}
    >
      <input
        ref={field}
        class="rv-ask-field"
        type="text"
        maxLength={240}
        placeholder="What still needs changing?"
        aria-label="What still needs changing?"
        autocomplete="off"
        value={text()}
        disabled={busy()}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return
          e.preventDefault()
          e.stopPropagation()
          rv.setAsking(null)
        }}
      />
      <button class="btn sm ghost" type="button" onClick={() => rv.setAsking(null)}>
        Cancel
      </button>
      <button class="btn sm primary" type="submit" disabled={!text().trim() || busy()}>
        Send
      </button>
    </form>
  )
}

const glyphs: Record<string, string> = {
  urgent: "M8 1.75a6.25 6.25 0 110 12.5 6.25 6.25 0 010-12.5zM8 4.75v3.75M8 11.1v.01",
  wipe: "M2.5 3.5h11v9h-11zM8 2v12",
  replay: "M3.6 9.5A4.6 4.6 0 103.7 6M3.2 3.2v3h3",
  loop: "M2.75 7.5V6.75a2 2 0 012-2h7.5M10.25 2.75l2 2-2 2M13.25 8.5v.75a2 2 0 01-2 2h-7.5M5.75 13.25l-2-2 2-2",
  up: "M4.5 9.75L8 6.25l3.5 3.5",
  down: "M4.5 6.25L8 9.75l3.5-3.5",
  grip: "M6 5L3 8l3 3M10 5l3 3-3 3",
}

/** Icons the shared set doesn't have, drawn the same way. `wipe` shades its Before half. */
export function Glyph(props: { name: keyof typeof glyphs | string }) {
  return (
    <svg class="icon" viewBox="0 0 16 16" aria-hidden="true">
      <Show when={props.name === "wipe"}>
        <path d="M3 4h5v8H3z" style={{ fill: "currentColor", stroke: "none", opacity: 0.35 }} />
      </Show>
      <path d={glyphs[props.name]} />
    </svg>
  )
}
