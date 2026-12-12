// Fetches timeline frames and decodes them with createImageBitmap, off the
// main thread. The page sends two ordered wish lists: `decode` (frames it wants
// as bitmaps now) and `fetch` (the read-ahead it wants downloaded). JPEGs are
// kept in a byte-capped LRU, so a frame the page dropped decodes again without
// going back to the server.

const scope = self as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void
  onmessage: ((e: MessageEvent) => void) | null
}

interface Want {
  decode: number[]
  fetch: number[]
  max: number
}

const MAX_BYTES = 256 * 1024 * 1024
const MAX_DECODE = 3

let base = ""
let probe: OffscreenCanvasRenderingContext2D | null = null
let sampling = false // ?stats: report the luminance of each frame at its centre and corners

/** Luminance at the centre and four corners (of a 32x18 reduction), for the viewer's blank-frame check. */
function sample(bmp: ImageBitmap): number[] {
  if (!probe) probe = new OffscreenCanvas(32, 18).getContext("2d", { willReadFrequently: true })!
  probe.clearRect(0, 0, 32, 18)
  probe.drawImage(bmp, 0, 0, 32, 18)
  const d = probe.getImageData(0, 0, 32, 18).data
  const at = (x: number, y: number) => {
    const o = (y * 32 + x) * 4
    return Math.round(0.2126 * d[o] + 0.7152 * d[o + 1] + 0.0722 * d[o + 2])
  }
  return [at(16, 9), at(1, 1), at(30, 1), at(1, 16), at(30, 16)]
}
const blobs = new Map<number, Blob>()
let bytes = 0
const fetching = new Set<number>()
const decoding = new Set<number>()
const held = new Set<number>() // the page has these as bitmaps
const failedUntil = new Map<number, number>()
const gen = new Map<number, number>()
let genAll = 0
let epoch = 0
let want: Want = { decode: [], fetch: [], max: 4 }
let offline = false
let offlineUntil = 0
let retry = 0
let netMs = 0
let netMax = 0
let decMs = 0
let decMax = 0
let fetched = 0
let slow = 0 // fetches over 8 ms: the server rendered them on demand
let netWorst = 0

const stamp = (n: number) => `${genAll}:${gen.get(n) ?? 0}`

function setOffline(on: boolean) {
  if (offline === on) return
  offline = on
  scope.postMessage({ t: "offline", on })
}

function storeBlob(n: number, b: Blob) {
  const old = blobs.get(n)
  if (old) {
    bytes -= old.size
    blobs.delete(n)
  }
  blobs.set(n, b)
  bytes += b.size
  while (bytes > MAX_BYTES && blobs.size > 1) {
    const [k, v] = blobs.entries().next().value as [number, Blob]
    blobs.delete(k)
    bytes -= v.size
  }
}

async function fetchOne(n: number) {
  fetching.add(n)
  const s = stamp(n)
  const t0 = performance.now()
  try {
    const res = await fetch(base + n, { cache: "no-store" })
    if (res.status === 503) {
      setOffline(true)
      offlineUntil = performance.now() + 3000
      clearTimeout(retry)
      retry = setTimeout(pump, 3100) as unknown as number
      return
    }
    if (!res.ok) {
      failedUntil.set(n, performance.now() + 2000)
      return
    }
    const blob = await res.blob()
    const ms = performance.now() - t0
    netMs = netMs ? netMs * 0.9 + ms * 0.1 : ms
    netMax = Math.max(netMax, ms)
    netWorst = Math.max(netWorst, ms)
    fetched++
    if (ms > 8) slow++
    setOffline(false)
    if (stamp(n) === s) storeBlob(n, blob)
  } catch {
    failedUntil.set(n, performance.now() + 500)
  } finally {
    fetching.delete(n)
    pump()
  }
}

async function decodeOne(n: number, blob: Blob) {
  decoding.add(n)
  const s = stamp(n)
  const t0 = performance.now()
  try {
    const bmp = await createImageBitmap(blob)
    const ms = performance.now() - t0
    decMs = decMs ? decMs * 0.9 + ms * 0.1 : ms
    decMax = Math.max(decMax, ms)
    if (stamp(n) !== s) {
      bmp.close()
      return
    }
    held.add(n)
    scope.postMessage({ t: "frame", n, bmp, epoch, samples: sampling ? sample(bmp) : undefined }, [bmp])
  } catch {
    failedUntil.set(n, performance.now() + 2000)
  } finally {
    decoding.delete(n)
    pump()
  }
}

function pump() {
  const now = performance.now()
  for (const n of want.decode) {
    if (decoding.size >= MAX_DECODE) break
    if (held.has(n) || decoding.has(n)) continue
    const b = blobs.get(n)
    if (b) {
      blobs.delete(n) // touch
      blobs.set(n, b)
      void decodeOne(n, b)
    }
  }
  if (offline && now < offlineUntil) return
  const max = offline ? 1 : want.max
  for (const list of [want.decode, want.fetch]) {
    // read-ahead leaves one request free for a frame wanted on screen now
    const cap = list === want.fetch && max > 1 ? max - 1 : max
    for (const n of list) {
      if (fetching.size >= cap) break
      if (fetching.has(n) || blobs.has(n) || held.has(n)) continue
      if ((failedUntil.get(n) ?? 0) > now) continue
      void fetchOne(n)
      if (offline) return
    }
    if (fetching.size >= max) return
  }
}

function invalidate(ranges: [number, number][] | "all") {
  if (ranges === "all") {
    genAll++
    gen.clear()
    blobs.clear()
    bytes = 0
    held.clear()
    return
  }
  const inAny = (k: number) => ranges.some(([a, z]) => k >= a && k <= z)
  for (const [k, v] of [...blobs]) {
    if (inAny(k)) {
      blobs.delete(k)
      bytes -= v.size
    }
  }
  for (const k of [...held]) if (inAny(k)) held.delete(k)
  for (const k of [...fetching, ...decoding]) if (inAny(k)) gen.set(k, (gen.get(k) ?? 0) + 1)
}

scope.onmessage = (e: MessageEvent) => {
  const m = e.data
  if (m.t === "init") {
    base = m.base
    sampling = !!m.sampling
  }
  else if (m.t === "want") want = { decode: m.decode, fetch: m.fetch, max: m.max }
  else if (m.t === "drop") for (const n of m.frames as number[]) held.delete(n)
  else if (m.t === "resetStats") {
    fetched = 0
    slow = 0
    netWorst = 0
  }
  else if (m.t === "invalidate") {
    epoch = m.epoch
    invalidate(m.ranges)
    // The next want has the new playhead window; the old one may be obsolete.
    want = { decode: [], fetch: [], max: 4 }
  }
  pump()
}

setInterval(() => {
  let ahead = 0
  for (const n of want.fetch) {
    if (!blobs.has(n) && !held.has(n)) break
    ahead++
  }
  scope.postMessage({ t: "stats", stats: { netMs, netMax, decMs, decMax, blobs: blobs.size, mb: bytes / 1e6, inflight: fetching.size, ahead, fetched, slow, netWorst } })
  netMax = 0
  decMax = 0
}, 250)