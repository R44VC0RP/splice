// Thumbnails for the clip strips: fetched lazily (latest request first, a
// couple at a time, one while playing), decoded off the main thread into a
// small bitmap and kept in an LRU per media frame.

const MAX = 400
const WIDTH = 256

const bitmaps = new Map<string, ImageBitmap>() // `${mid}:${frame}`
const byMedia = new Map<string, Map<number, ImageBitmap>>()
const failed = new Set<string>()
const wanted = new Map<string, string>() // key -> url, newest last
const inflight = new Set<string>()
const listeners = new Set<(mid: string, frame: number) => void>()
let busy = () => false

const keyOf = (mid: string, frame: number) => `${mid}:${frame}`

export function setThumbThrottle(fn: () => boolean) {
  busy = fn
}

export function thumb(mid: string, frame: number): ImageBitmap | undefined {
  const k = keyOf(mid, frame)
  const b = bitmaps.get(k)
  if (b) {
    bitmaps.delete(k)
    bitmaps.set(k, b)
  }
  return b
}

/** The loaded thumbnail of this media closest to a frame, to stand in until the exact one arrives. */
export function nearestThumb(mid: string, frame: number): [number, ImageBitmap] | undefined {
  const m = byMedia.get(mid)
  if (!m) return undefined
  let best: [number, ImageBitmap] | undefined
  let bd = Infinity
  for (const [f, b] of m) {
    const d = Math.abs(f - frame)
    if (d < bd) {
      bd = d
      best = [f, b]
    }
  }
  return best
}

export function requestThumbs(list: { mid: string; frame: number; url: string }[]) {
  for (const t of list) {
    const k = keyOf(t.mid, t.frame)
    if (bitmaps.has(k) || failed.has(k) || inflight.has(k)) continue
    wanted.delete(k)
    wanted.set(k, t.url)
  }
  pump()
}

export function forgetThumbs(list: { mid: string; frame: number }[]) {
  for (const t of list) wanted.delete(keyOf(t.mid, t.frame))
}

export function onThumb(fn: (mid: string, frame: number) => void) {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}

function pump() {
  const limit = busy() ? 1 : 2
  while (inflight.size < limit && wanted.size) {
    const [k, url] = [...wanted].pop()!
    wanted.delete(k)
    inflight.add(k)
    void load(k, url)
  }
}

async function load(k: string, url: string) {
  const i = k.lastIndexOf(":")
  const mid = k.slice(0, i)
  const frame = Number(k.slice(i + 1))
  try {
    const res = await fetch(url)
    if (!res.ok) throw new Error(String(res.status))
    const bmp = await createImageBitmap(await res.blob(), { resizeWidth: WIDTH, resizeQuality: "medium" })
    bitmaps.set(k, bmp)
    let m = byMedia.get(mid)
    if (!m) byMedia.set(mid, (m = new Map()))
    m.set(frame, bmp)
    while (bitmaps.size > MAX) {
      const [ok, ob] = bitmaps.entries().next().value as [string, ImageBitmap]
      bitmaps.delete(ok)
      const oi = ok.lastIndexOf(":")
      byMedia.get(ok.slice(0, oi))?.delete(Number(ok.slice(oi + 1)))
      ob.close()
    }
    for (const fn of listeners) fn(mid, frame)
  } catch {
    failed.add(k)
  } finally {
    inflight.delete(k)
    pump()
  }
}