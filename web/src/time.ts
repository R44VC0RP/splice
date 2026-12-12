// Timecode helpers. Positions are integer frames at the project fps.

export function tcBase(fps: number) {
  return Math.max(1, Math.round(fps))
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0")

/** HH:MM:SS:FF (non-drop) */
export function timecode(frame: number, fps: number) {
  const base = tcBase(fps)
  const neg = frame < 0
  let f = Math.abs(Math.round(frame))
  const ff = f % base
  f = Math.floor(f / base)
  const ss = f % 60
  f = Math.floor(f / 60)
  const mm = f % 60
  const hh = Math.floor(f / 60)
  return `${neg ? "-" : ""}${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`
}

/** A length for people: 0:12, 14:18, 1:02:03. */
export function clock(seconds: number) {
  const s = Math.round(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`
}

/**
 * Parse a timecode typed into a field. Accepts HH:MM:SS:FF, MM:SS:FF, SS:FF,
 * a bare frame count, or seconds with a unit ("2.5s"). Returns null if unreadable.
 */
export function parseTimecode(text: string, fps: number): number | null {
  const t = text.trim()
  if (!t) return null
  const base = tcBase(fps)
  const sec = /^(\d+(?:\.\d+)?)\s*s$/i.exec(t)
  if (sec) return Math.round(Number(sec[1]) * fps)
  if (/^\d+$/.test(t)) return Number(t)
  const parts = t.split(/[:;.]/)
  if (parts.some((p) => !/^\d+$/.test(p)) || parts.length < 2 || parts.length > 4) return null
  const nums = parts.map(Number).reverse() // ff, ss, mm, hh
  const [ff = 0, ss = 0, mm = 0, hh = 0] = nums
  // out-of-range parts are a typo, not something to reinterpret
  if (ff >= base || ss >= 60 || mm >= 60) return null
  return ((hh * 60 + mm) * 60 + ss) * base + ff
}

export function dbToGain(db: number) {
  return Math.pow(10, db / 20)
}

export function formatDb(db: number) {
  const r = Math.round(db * 10) / 10
  if (r === 0) return "0 dB"
  return `${r > 0 ? "+" : "−"}${Math.abs(r).toFixed(1)} dB`
}

export function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v))
}