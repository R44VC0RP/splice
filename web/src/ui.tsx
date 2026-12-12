import { createSignal, Show, splitProps, type JSX } from "solid-js"
import { parseTimecode, timecode } from "./time"

const paths: Record<string, string> = {
  play: "M5 3.5v9l7-4.5z",
  pause: "M5.5 3.5v9M10.5 3.5v9",
  stepBack: "M11 4l-5 4 5 4M4.5 4v8",
  stepFwd: "M5 4l5 4-5 4M11.5 4v8",
  toStart: "M12 4l-5 4 5 4M4 4v8",
  toEnd: "M4 4l5 4-5 4M12 4v8",
  markIn: "M9.5 3.5H6.5v9h3",
  markOut: "M6.5 3.5h3v9h-3",
  undo: "M5.5 6.5H10a3 3 0 010 6H7M5.5 6.5l2.5-2.5M5.5 6.5L8 9",
  redo: "M10.5 6.5H6a3 3 0 000 6h3M10.5 6.5L8 4M10.5 6.5L8 9",
  back: "M10 4l-4 4 4 4",
  plus: "M8 3.5v9M3.5 8h9",
  mic: "M8 2.5a2 2 0 012 2v3.5a2 2 0 01-4 0V4.5a2 2 0 012-2zM4.5 8a3.5 3.5 0 007 0M8 11.5v2",
  pencil: "M10.5 3.5l2 2-7 7H3.5v-2l7-7zM9 5l2 2",
  close: "M4.5 4.5l7 7M11.5 4.5l-7 7",
  chevron: "M6 4l4 4-4 4",
  down: "M4.5 6.5L8 10l3.5-3.5",
  select: "M4.5 2.5v10l2.8-2.6 1.9 4.1 1.6-.7-1.9-4.1 3.6-.2z",
  razor: "M3 10.5l7.5-7.5 2.5 2.5-7.5 7.5zM5.5 8l2.5 2.5M9 6.5l.5.5",
  hand: "M5.5 8.5V4a1 1 0 012 0v3.5M7.5 7V3a1 1 0 012 0v4M9.5 7V4a1 1 0 012 0v5.5a4 4 0 01-4 4H7a3.5 3.5 0 01-2.8-1.4L2.6 9.9a1 1 0 011.5-1.3l1.4 1.4",
  zoom: "M7 3a4 4 0 110 8 4 4 0 010-8zM10 10l3.5 3.5M5.5 7h3M7 5.5v3",
  magnet: "M4 3v5a4 4 0 008 0V3M4 3h2.5v5a1.5 1.5 0 003 0V3H12M4 5.5h2.5M9.5 5.5H12",
  link: "M7 9a2.5 2.5 0 003.5 0l2-2A2.5 2.5 0 009 3.5l-.8.8M9 7a2.5 2.5 0 00-3.5 0l-2 2A2.5 2.5 0 007 12.5l.8-.8",
  wrench: "M10.5 2.5a3 3 0 00-2.9 3.8L3 10.9 5.1 13l4.6-4.6a3 3 0 003.8-2.9l-1.7 1.2-1.8-.6-.6-1.8z",
  lock: "M4.5 7.5h7v5.5h-7zM6 7.5V5.5a2 2 0 014 0v2",
  unlock: "M4.5 7.5h7v5.5h-7zM6 7.5V5.5a2 2 0 013.9-.6",
  eye: "M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 6.2a1.8 1.8 0 110 3.6 1.8 1.8 0 010-3.6z",
  eyeOff: "M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM3 13L13 3",
  search: "M7 3a4 4 0 110 8 4 4 0 010-8zM10 10l3.5 3.5",
  check: "M3.5 8.5l3 3 6-7",
  more: "M4 8h.01M8 8h.01M12 8h.01",
  flag: "M4.5 13.5V3M4.5 3.5h7l-1.5 2.5 1.5 2.5h-7",
  skim: "M8 2.5v11M4.5 6L2.5 8l2 2M11.5 6l2 2-2 2",
  sort: "M5 3.5v9M2.5 10l2.5 2.5L7.5 10M11 12.5v-9M8.5 6L11 3.5 13.5 6",
  large: "M2.5 2.5h5v5h-5zM8.5 2.5h5v5h-5zM2.5 8.5h5v5h-5zM8.5 8.5h5v5h-5z",
  small: "M2.5 3.5h3v3h-3zM7.5 4h6M7.5 6h4M2.5 9.5h3v3h-3zM7.5 10h6M7.5 12h4",
}

export function Icon(props: { name: keyof typeof paths | string; fill?: boolean }) {
  return (
    <svg class="icon" viewBox="0 0 16 16" aria-hidden="true" style={props.fill ? { fill: "currentColor" } : undefined}>
      <path d={paths[props.name]} />
    </svg>
  )
}

export function IconButton(props: { icon: string; label: string; tip?: string; fill?: boolean } & JSX.ButtonHTMLAttributes<HTMLButtonElement>) {
  const [local, rest] = splitProps(props, ["icon", "label", "tip", "fill", "class"])
  return (
    <button class={`btn icon ${local.class ?? ""}`} type="button" aria-label={local.label} data-tip={local.tip ?? local.label} {...rest}>
      <Icon name={local.icon} fill={local.fill} />
    </button>
  )
}

/**
 * Premiere's hot-text: a value you drag sideways to change, or click to type.
 * Enter commits a typed value, Esc puts it back. A drag previews on the way
 * (`onPreview`) and commits once on release.
 */
function HotText(props: {
  value: number
  /** Shown text for a value. */
  format: (v: number) => string
  /** Parse typed text; null means it can't be read. */
  parse: (text: string) => number | null
  /** Value change per px dragged (Shift makes it 10x). */
  step: number
  min?: number
  max?: number
  label: string
  disabled?: boolean
  class?: string
  /** Round a dragged value. */
  round?: (v: number) => number
  onPreview?: (v: number | null) => void
  onCommit: (v: number) => void
}) {
  const [typing, setTyping] = createSignal(false)
  const [bad, setBad] = createSignal(false)
  const [text, setText] = createSignal("")
  let input: HTMLInputElement | undefined
  const clampV = (v: number) => Math.min(props.max ?? Infinity, Math.max(props.min ?? -Infinity, v))

  function down(e: PointerEvent) {
    if (e.button !== 0 || props.disabled) return
    e.preventDefault()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const x0 = e.clientX
    const v0 = props.value
    let moved = false
    let last = v0
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0
      if (!moved && Math.abs(dx) < 3) return
      moved = true
      const raw = v0 + dx * props.step * (ev.shiftKey ? 10 : 1)
      last = clampV(props.round ? props.round(raw) : raw)
      props.onPreview?.(last)
    }
    const up = (ev: PointerEvent) => {
      el.removeEventListener("pointermove", move)
      el.removeEventListener("pointerup", up)
      el.removeEventListener("pointercancel", cancel)
      if (!moved) {
        if (ev.type === "pointerup") startTyping()
        return
      }
      props.onPreview?.(null)
      if (last !== v0) props.onCommit(last)
    }
    const cancel = (ev: PointerEvent) => {
      moved = true
      last = v0
      up(ev)
    }
    el.addEventListener("pointermove", move)
    el.addEventListener("pointerup", up)
    el.addEventListener("pointercancel", cancel)
  }

  function startTyping() {
    setText(props.format(props.value))
    setBad(false)
    setTyping(true)
    queueMicrotask(() => {
      input?.focus()
      input?.select()
    })
  }

  function commit() {
    const v = props.parse(text())
    if (v === null || (props.min !== undefined && v < props.min) || (props.max !== undefined && v > props.max)) {
      setBad(true)
      return false
    }
    setBad(false)
    setTyping(false)
    if (v !== props.value) props.onCommit(v)
    return true
  }

  return (
    <Show
      when={typing()}
      fallback={
        <span
          class={`hot ${props.class ?? ""}`}
          classList={{ disabled: !!props.disabled }}
          role="spinbutton"
          tabIndex={props.disabled ? -1 : 0}
          aria-label={props.label}
          aria-valuenow={props.value}
          onPointerDown={down}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              startTyping()
            }
          }}
        >
          {props.format(props.value)}
        </span>
      }
    >
      <input
        ref={input}
        class={`hot-input mono ${props.class ?? ""}`}
        classList={{ bad: bad() }}
        type="text"
        aria-label={props.label}
        aria-invalid={bad() ? "true" : undefined}
        autocomplete="off"
        spellcheck={false}
        value={text()}
        size={Math.max(4, text().length + 1)}
        onInput={(e) => {
          setText(e.currentTarget.value)
          if (bad()) setBad(false)
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault()
            if (commit()) e.currentTarget.blur()
          } else if (e.key === "Escape") {
            e.preventDefault()
            e.stopPropagation()
            setBad(false)
            setTyping(false)
          }
        }}
        onBlur={() => {
          // leaving a field with an unreadable value keeps what was typed, marked
          if (typing() && !bad()) commit()
        }}
      />
    </Show>
  )
}

/** Hot-text for a frame position, shown and typed as timecode. */
export function HotTimecode(props: {
  value: number
  fps: number
  label: string
  min?: number
  max?: number
  class?: string
  onPreview?: (v: number | null) => void
  onCommit: (v: number) => void
}) {
  return (
    <HotText
      value={props.value}
      label={props.label}
      class={`mono ${props.class ?? ""}`}
      min={props.min ?? 0}
      max={props.max}
      step={0.25}
      round={Math.round}
      format={(v) => timecode(v, props.fps)}
      parse={(t) => parseTimecode(t, props.fps)}
      onPreview={props.onPreview}
      onCommit={props.onCommit}
    />
  )
}
