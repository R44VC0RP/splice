import { createSignal } from "solid-js"
import type { Ranges } from "../../../shared/types"
import { urls } from "../api"

// Timeline frames from the engine. A worker fetches and decodes them; the page
// keeps the decoded ImageBitmaps in a small LRU (each is about 2 MB at preview
// size, so the read-ahead lives in the worker as JPEGs instead).

const MAX_BITMAPS = 64

export interface WantList {
  /** Frames wanted as bitmaps, most wanted first. */
  decode: number[]
  /** Frames to download ahead of time, most wanted first. */
  fetch: number[]
  /** Requests in flight at most. */
  max: number
}

export interface FrameStats {
  netMs: number
  netMax: number
  decMs: number
  decMax: number
  blobs: number
  mb: number
  inflight: number
  ahead: number
  fetched: number
  slow: number
  netWorst: number
}

export function createFrames(pid: string, total: () => number, sampling = false) {
  const worker = new Worker(new URL("./frameWorker.ts", import.meta.url), { type: "module" })
  const bitmaps = new Map<number, ImageBitmap>()
  const arrivals = new Set<(n: number) => void>()
  const recent: { epoch: number; ranges: Ranges | "all" }[] = []
  let epoch = 0
  let pinned: ImageBitmap | null = null
  let drops: number[] = []
  const [offline, setOffline] = createSignal(false)
  const stats: FrameStats = { netMs: 0, netMax: 0, decMs: 0, decMax: 0, blobs: 0, mb: 0, inflight: 0, ahead: 0, fetched: 0, slow: 0, netWorst: 0 }

  const samples = new Map<number, number[]>() // ?stats: luminance at the centre and corners of each decoded frame
  worker.postMessage({ t: "init", base: urls.frame(pid, 0).replace(/0$/, ""), sampling })

  /** Was frame n changed by an edit after the worker's epoch e? */
  function staleSince(n: number, e: number) {
    for (const r of recent) {
      if (r.epoch <= e) continue
      if (r.ranges === "all" || r.ranges.some(([a, z]) => n >= a && n <= z)) return true
    }
    return false
  }

  worker.onmessage = (e: MessageEvent) => {
    const m = e.data
    if (m.t === "frame") {
      const bmp = m.bmp as ImageBitmap
      if (m.n >= total() || (m.epoch < epoch && staleSince(m.n, m.epoch))) {
        bmp.close()
        drop(m.n)
        return
      }
      put(m.n, bmp)
      if (m.samples) {
        samples.delete(m.n)
        samples.set(m.n, m.samples)
        if (samples.size > 4000) samples.delete(samples.keys().next().value as number)
      }
      for (const fn of arrivals) fn(m.n)
    } else if (m.t === "offline") setOffline(m.on)
    else if (m.t === "stats") Object.assign(stats, m.stats)
  }

  function drop(n: number) {
    drops.push(n)
    if (drops.length === 1) {
      queueMicrotask(() => {
        worker.postMessage({ t: "drop", frames: drops })
        drops = []
      })
    }
  }

  function release(b: ImageBitmap) {
    if (b !== pinned) b.close()
  }

  // On an in-flight graphics edit, play out a short, contiguous prefix of
  // already decoded frames. The worker can start the new scene ahead of
  // the playhead instead of spending render time on frames already passed.
  // These frames are never eligible for a still, a seek, or the next loop.
  const queued = new Map<number, ImageBitmap>()
  function clearQueued() {
    for (const b of queued.values()) release(b)
    queued.clear()
  }
  function playingFrame(n: number) {
    if (queued.size) {
      for (const [i, bmp] of queued) {
        if (i >= n) continue
        queued.delete(i)
        release(bmp)
      }
    }
    return queued.get(n) ?? get(n)
  }

  function put(n: number, bmp: ImageBitmap) {
    const old = bitmaps.get(n)
    if (old) {
      bitmaps.delete(n)
      release(old)
    }
    bitmaps.set(n, bmp)
    while (bitmaps.size > MAX_BITMAPS) {
      const [k, b] = bitmaps.entries().next().value as [number, ImageBitmap]
      bitmaps.delete(k)
      release(b)
      drop(k)
    }
  }

  /** The viewer holds on to what it drew last so it is not closed under it. */
  function pin(b: ImageBitmap | null) {
    const prev = pinned
    pinned = b
    if (prev && prev !== b) {
      let kept = false
      for (const v of bitmaps.values()) if (v === prev) kept = true
      if (!kept) prev.close()
    }
  }

  function get(n: number) {
    const b = bitmaps.get(n)
    if (b) {
      bitmaps.delete(n)
      bitmaps.set(n, b)
    }
    return b
  }

  const has = (n: number) => bitmaps.has(n)

  /**
   * Nearest decoded frame within maxDist. side 1: only frames at or before n,
   * side -1: only at or after n, 0: either (ties go to the earlier frame).
   */
  function nearest(n: number, maxDist: number, side: 1 | -1 | 0 = 0): [number, ImageBitmap] | undefined {
    let best: [number, ImageBitmap] | undefined
    let bd = Infinity
    const t = total()
    for (const [k, b] of bitmaps) {
      if (k >= t) continue // a frame past the end no longer exists
      if (side === 1 && k > n) continue
      if (side === -1 && k < n) continue
      const d = Math.abs(k - n) + (k > n ? 0.5 : 0)
      if (d < bd && d <= maxDist) {
        bd = d
        best = [k, b]
      }
    }
    return best
  }

  let lastWant = ""
  function want(w: WantList) {
    const t = total()
    const ok = (n: number) => n >= 0 && n < t && !queued.has(n)
    const decode = w.decode.filter((n) => ok(n) && !bitmaps.has(n))
    const fetch = w.fetch.filter((n) => ok(n) && !bitmaps.has(n))
    const key = `${w.max}|${decode.join(",")}|${fetch.join(",")}`
    if (key === lastWant) return
    lastWant = key
    worker.postMessage({ t: "want", decode, fetch, max: w.max })
  }

  /** Drop frames an edit changed. */
  function invalidate(ranges: Ranges | "all", playout?: { at: number; until: number }) {
    if (ranges !== "all" && !ranges.length) return
    epoch++
    recent.push({ epoch, ranges })
    if (recent.length > 64) recent.shift()
    const dirty = (n: number) => ranges === "all" || ranges.some(([a, z]) => n >= a && n <= z)
    if (!playout) clearQueued()
    else if (dirty(playout.at)) {
      for (let n = playout.at; n <= playout.until && dirty(n); n++) {
        if (queued.has(n)) continue
        const bmp = bitmaps.get(n)
        if (!bmp) break
        bitmaps.delete(n)
        queued.set(n, bmp)
      }
    }
    for (const [k, b] of bitmaps) {
      if (!dirty(k)) continue
      bitmaps.delete(k)
      release(b)
    }
    lastWant = ""
    worker.postMessage({ t: "invalidate", ranges, epoch })
  }

  function onArrive(fn: (n: number) => void) {
    arrivals.add(fn)
    return () => void arrivals.delete(fn)
  }

  function dispose() {
    worker.terminate()
    clearQueued()
    for (const b of bitmaps.values()) release(b)
    bitmaps.clear()
    arrivals.clear()
  }

  const resetStats = () => worker.postMessage({ t: "resetStats" })

  return { get, playingFrame, clearQueued, has, nearest, want, invalidate, pin, onArrive, offline, stats, resetStats, samples: (n: number) => samples.get(n), dispose }
}

export type Frames = ReturnType<typeof createFrames>