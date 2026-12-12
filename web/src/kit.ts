// Small wrappers around the Keys kit so components can call it safely.

export function toast(text: string) {
  window.Keys?.toast(text)
}

export function initKeys(el: Element | Document | undefined) {
  if (el) window.Keys?.init(el)
}

const root = document.documentElement
const cached = new Map<string, string>()
/** A colour token from the root, cached (the app is always dark; safe to call every frame). */
export function tok(name: string) {
  let v = cached.get(name)
  if (v === undefined) {
    v = getComputedStyle(root).getPropertyValue(name).trim() || "#888"
    cached.set(name, v)
  }
  return v
}

/** True when a key event should go to a text field rather than the app. */
export function typingIn(e: KeyboardEvent) {
  const t = e.target as HTMLElement | null
  if (!t || !t.closest) return false
  if (t.closest("textarea, select, [contenteditable=''], [contenteditable='true']")) return true
  const input = t.closest("input") as HTMLInputElement | null
  if (!input) return false
  if (input.type === "range") return /^(arrow|home|end|page)/i.test(e.key)
  return !["checkbox", "radio", "button"].includes(input.type)
}
/** Write text in place, without a new text node each frame. */
export function setText(el: HTMLElement, text: string) {
  const t = el.firstChild
  if (t && t.nodeType === 3 && !t.nextSibling) (t as Text).data = text
  else el.textContent = text
}
