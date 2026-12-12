// The Otto "Keys" kit is loaded as a classic script from /keys/keys.js.
interface KeysKit {
  init(el: Element | Document): void
  toast(text: string, opts?: { duration?: number }): () => void
  roll(el: Element, text: string | number, dir: number): void
  timeScale: number
}

declare global {
  interface Window {
    Keys?: KeysKit
  }
}

export {}