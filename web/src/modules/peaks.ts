// Waveform peaks from /media/:mid/peaks. The JSON shape is read loosely:
// an array of numbers or [min, max] pairs, or an object holding one under
// peaks/data/values/samples, with an optional rate (peaks per second).
// Without a rate the peaks are taken to span the whole media.

export interface Peaks {
  values: Float32Array // 0..1, the loudest sample in each bucket
  seconds: number // how long the peaks span
  levels: Float32Array[] // levels[k][i] is the loudest of values[i * 2^k .. (i + 1) * 2^k)
}

function pyramid(v: Float32Array) {
  const levels = [v]
  let cur = v
  while (cur.length > 1) {
    const next = new Float32Array(Math.ceil(cur.length / 2))
    for (let i = 0; i < next.length; i++) next[i] = Math.max(cur[2 * i], cur[2 * i + 1] ?? 0)
    levels.push(next)
    cur = next
  }
  return levels
}

const cache = new Map<string, Promise<Peaks | null>>()

function rateOf(o: any): number | undefined {
  for (const k of ["rate", "pps", "perSecond", "peaksPerSecond", "bucketsPerSecond"]) {
    if (typeof o?.[k] === "number" && o[k] > 0) return o[k]
  }
  if (typeof o?.sampleRate === "number" && typeof o?.samplesPerPixel === "number") return o.sampleRate / o.samplesPerPixel
  if (typeof o?.sampleRate === "number" && typeof o?.samplesPerPeak === "number") return o.sampleRate / o.samplesPerPeak
  if (typeof o?.bucket === "number" && o.bucket > 0) return 1 / o.bucket
  return undefined
}

export function parsePeaks(json: any, mediaSeconds: number): Peaks | null {
  let arr: any = json
  let rate: number | undefined
  if (!Array.isArray(json)) {
    arr = json?.peaks ?? json?.data ?? json?.values ?? json?.samples ?? json?.max
    rate = rateOf(json)
    if (arr && !Array.isArray(arr) && typeof arr === "object") {
      rate ??= rateOf(arr)
      arr = arr.peaks ?? arr.data ?? arr.values
    }
  }
  if (!Array.isArray(arr) || !arr.length) return null
  // channels: [[...], [...]] of equal long arrays -> merge by max
  if (Array.isArray(arr[0]) && arr.length <= 8 && arr[0].length > 2) {
    const chans = arr as number[][]
    const n = Math.max(...chans.map((c) => c.length))
    const merged = new Array(n).fill(0)
    for (const c of chans) for (let i = 0; i < c.length; i++) merged[i] = Math.max(merged[i], Math.abs(c[i]))
    arr = merged
  }
  const flat: number[] = Array.isArray(arr[0]) ? (arr as number[][]).map((p) => Math.max(Math.abs(p[0] ?? 0), Math.abs(p[1] ?? 0))) : (arr as number[]).map(Math.abs)
  let max = 0
  for (const v of flat) if (v > max) max = v
  const scale = max <= 1 ? 1 : max <= 128 ? 128 : max <= 255 ? 255 : max <= 32768 ? 32767 : max
  const values = new Float32Array(flat.length)
  for (let i = 0; i < flat.length; i++) values[i] = Math.min(1, flat[i] / scale)
  const seconds = typeof json?.seconds === "number" ? json.seconds : typeof json?.duration === "number" ? json.duration : rate ? flat.length / rate : mediaSeconds
  return { values, seconds: seconds > 0 ? seconds : mediaSeconds, levels: pyramid(values) }
}

export function loadPeaks(url: string, mediaSeconds: number): Promise<Peaks | null> {
  let p = cache.get(url)
  if (!p) {
    p = fetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => (j ? parsePeaks(j, mediaSeconds) : null))
      .catch(() => null)
    cache.set(url, p)
    p.then((v) => {
      if (!v) cache.delete(url) // try again next time
    })
  }
  return p
}

/** Loudest peak between two source times, in a handful of reads at any zoom. */
export function peakAt(p: Peaks, t0: number, t1: number) {
  const n = p.values.length
  const a = (t0 / p.seconds) * n
  const b = (t1 / p.seconds) * n
  const lvl = Math.max(0, Math.min(p.levels.length - 1, Math.floor(Math.log2(Math.max(1, (b - a) / 2)))))
  const s = 2 ** lvl
  const arr = p.levels[lvl]
  let i0 = Math.max(0, Math.floor(a / s))
  let i1 = Math.min(arr.length, Math.ceil(b / s))
  if (i1 <= i0) i1 = Math.min(arr.length, i0 + 1)
  let m = 0
  for (let i = i0; i < i1; i++) if (arr[i] > m) m = arr[i]
  return m
}