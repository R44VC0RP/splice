import { createEffect, createSignal, For, onCleanup, Show, type JSX } from "solid-js"

// Context menus and small popovers: one at a time, at the pointer. Menus are
// built from the kit's menu (ul.menu); Esc or a click outside closes either;
// arrows, Home/End and Enter work a menu from the keyboard. A menu item can be
// a slider row (track volume) that the arrows adjust while it has focus.

export interface MenuSlider {
  value: number
  min: number
  max: number
  step: number
  format: (v: number) => string
  /** While dragging. */
  onInput: (v: number) => void
  /** On release. */
  onChange: (v: number) => void
  /** Double-click resets to this. */
  reset?: number
}

export interface MenuItem {
  label?: string
  /** Shortcut shown on the right. */
  keys?: string
  disabled?: boolean
  danger?: boolean
  checked?: boolean
  separator?: boolean
  slider?: MenuSlider
  run?: () => void
}

type At = { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void }

const [open, setOpen] = createSignal<{ x: number; y: number; items: MenuItem[] } | null>(null)
const [pop, setPop] = createSignal<{ x: number; y: number; render: () => JSX.Element } | null>(null)

export function openMenu(e: At, items: MenuItem[]) {
  e.preventDefault?.()
  e.stopPropagation?.()
  if (!items.some((i) => !i.separator)) return
  setPop(null)
  setOpen({ x: e.clientX, y: e.clientY, items })
}

/** A small panel at the pointer (the Clip… timing fields). */
export function openPopover(e: At, render: () => JSX.Element) {
  e.preventDefault?.()
  setOpen(null)
  setPop({ x: e.clientX, y: e.clientY, render })
}

export const closePopover = () => setPop(null)
export const contextMenuOpen = () => open() !== null
export const popoverOpen = () => pop() !== null

/** Keep a box on screen: flip it at the right and bottom edges. */
function place(el: HTMLElement | undefined, x: number, y: number, set: (p: { x: number; y: number }) => void) {
  set({ x, y })
  requestAnimationFrame(() => {
    if (!el) return
    const r = el.getBoundingClientRect()
    set({ x: x + r.width > innerWidth - 4 ? Math.max(4, x - r.width) : x, y: y + r.height > innerHeight - 4 ? Math.max(4, y - r.height) : y })
  })
}

function SliderRow(props: { item: MenuItem }) {
  const s = () => props.item.slider!
  const [v, setV] = createSignal(s().value)
  const pct = () => ((v() - s().min) / (s().max - s().min)) * 100
  const input = (n: number) => {
    setV(n)
    s().onInput(n)
  }
  return (
    <li class="menu-slider" role="none" onClick={(e) => e.stopPropagation()}>
      <span class="menu-slider-label">{props.item.label}</span>
      <input
        class="menu-range"
        type="range"
        min={s().min}
        max={s().max}
        step={s().step}
        value={v()}
        aria-label={props.item.label}
        style={{ "--p": `${pct()}%` }}
        onInput={(e) => input(Number(e.currentTarget.value))}
        onChange={(e) => s().onChange(Number(e.currentTarget.value))}
        onDblClick={() => {
          if (s().reset === undefined) return
          input(s().reset!)
          s().onChange(s().reset!)
        }}
      />
      <output class="menu-slider-value mono">{s().format(v())}</output>
    </li>
  )
}

export function ContextMenu() {
  let el: HTMLUListElement | undefined
  let popEl: HTMLDivElement | undefined
  const [active, setActive] = createSignal(-1)
  const [pos, setPos] = createSignal({ x: 0, y: 0 })
  const [popPos, setPopPos] = createSignal({ x: 0, y: 0 })

  const choosable = () => (open()?.items ?? []).map((it, i) => (!it.separator && !it.disabled && !it.slider ? i : -1)).filter((i) => i >= 0)

  createEffect(() => {
    const m = open()
    setActive(-1)
    if (m) place(el, m.x, m.y, setPos)
  })
  createEffect(() => {
    const p = pop()
    if (p) place(popEl, p.x, p.y, setPopPos)
  })

  function run(i: number) {
    const it = open()?.items[i]
    if (!it || it.disabled || it.separator || it.slider) return
    setOpen(null)
    it.run?.()
  }

  const onKey = (e: KeyboardEvent) => {
    if (pop()) {
      // the popover's own fields take keys; Esc outside a field closes it
      if (e.key === "Escape" && !(e.target as HTMLElement).closest?.("input")) {
        e.preventDefault()
        e.stopPropagation()
        setPop(null)
      }
      return
    }
    if (!open()) return
    const inField = (e.target as HTMLElement).closest?.(".context-menu input")
    if (inField && e.key !== "Escape") return
    const list = choosable()
    const at = list.indexOf(active())
    let handled = true
    if (e.key === "Escape") setOpen(null)
    else if (e.key === "ArrowDown") setActive(list[Math.min(list.length - 1, at + 1)] ?? list[0])
    else if (e.key === "ArrowUp") setActive(list[at <= 0 ? list.length - 1 : at - 1])
    else if (e.key === "Home") setActive(list[0])
    else if (e.key === "End") setActive(list[list.length - 1])
    else if (e.key === "Enter" || e.key === " ") run(active())
    else if (e.key !== "Shift" && e.key !== "Meta" && e.key !== "Control" && e.key !== "Alt") setOpen(null)
    else handled = false
    if (handled) {
      e.preventDefault()
      e.stopPropagation()
    }
  }
  const onDown = (e: PointerEvent) => {
    const t = e.target as Node
    if (open() && el && !el.contains(t)) setOpen(null)
    if (pop() && popEl && !popEl.contains(t)) setPop(null)
  }
  const shut = () => {
    if (open()) setOpen(null)
  }
  window.addEventListener("keydown", onKey, true)
  window.addEventListener("pointerdown", onDown, true)
  window.addEventListener("resize", shut)
  window.addEventListener("blur", shut)
  window.addEventListener("wheel", shut, { passive: true })
  onCleanup(() => {
    window.removeEventListener("keydown", onKey, true)
    window.removeEventListener("pointerdown", onDown, true)
    window.removeEventListener("resize", shut)
    window.removeEventListener("blur", shut)
    window.removeEventListener("wheel", shut)
  })

  return (
    <>
      <Show when={open()}>
        {(m) => (
          <ul ref={el} class="menu context-menu" role="menu" style={{ left: `${pos().x}px`, top: `${pos().y}px` }} onContextMenu={(e) => e.preventDefault()}>
            <For each={m().items}>
              {(it, i) =>
                it.separator ? (
                  <hr />
                ) : it.slider ? (
                  <SliderRow item={it} />
                ) : (
                  <li
                    role="menuitem"
                    aria-disabled={it.disabled ? "true" : undefined}
                    classList={{ danger: !!it.danger }}
                    data-active={active() === i() ? "" : undefined}
                    onPointerMove={() => !it.disabled && setActive(i())}
                    onPointerLeave={() => setActive(-1)}
                    onClick={() => run(i())}
                  >
                    <span class="menu-label">
                      <span class="menu-check">{it.checked ? "✓" : ""}</span>
                      {it.label}
                    </span>
                    <span class="menu-keys">{it.keys ?? ""}</span>
                  </li>
                )
              }
            </For>
          </ul>
        )}
      </Show>
      <Show when={pop()}>
        {(p) => (
          <div ref={popEl} class="menu context-menu popover" role="dialog" style={{ left: `${popPos().x}px`, top: `${popPos().y}px` }} onContextMenu={(e) => e.preventDefault()}>
            {p().render()}
          </div>
        )}
      </Show>
    </>
  )
}