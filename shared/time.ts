import type { Annotation, Project } from "./types"

/**
 * Parse a time value into integer frames at the given fps.
 * Accepts:
 * - integer frames: "0", "120"
 * - seconds: "4s", "4.5s", ".5s"
 * - timecode: "1:05", "1:05.5", "0:01:05.5"
 */
export function parseTime(raw: string, fps: number): number {
  const s = raw.trim()
  if (!s) throw new Error("Time value cannot be empty")
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error(`Invalid fps: ${fps}`)
  }

  // Plain integer frames
  if (/^-?\d+$/.test(s)) {
    return Number.parseInt(s, 10)
  }

  // Seconds with trailing 's'
  const secMatch = s.match(/^(-?(?:\d+(?:\.\d*)?|\.\d+))s$/i)
  if (secMatch) {
    const secs = Number.parseFloat(secMatch[1])
    if (!Number.isFinite(secs)) throw new Error(`Invalid seconds: ${raw}`)
    return Math.round(secs * fps)
  }

  // Timecode M:SS(.s) or H:MM:SS(.s)
  const tcMatch = s.match(/^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/)
  if (tcMatch) {
    const hours = tcMatch[1] ? Number.parseInt(tcMatch[1], 10) : 0
    const mins = Number.parseInt(tcMatch[2], 10)
    const secs = Number.parseFloat(tcMatch[3])
    if (!Number.isFinite(secs) || mins < 0 || secs < 0) {
      throw new Error(`Invalid timecode: ${raw}`)
    }
    const totalSeconds = hours * 3600 + mins * 60 + secs
    return Math.round(totalSeconds * fps)
  }

  throw new Error(`Invalid time "${raw}" (use frames like 120, seconds like 4.5s, or timecode like 1:05.5)`)
}

/**
 * Format an integer frame count as compact timecode M:SS.ss (or H:MM:SS.ss).
 */
export function formatTimecode(frames: number, fps: number): string {
  if (!Number.isFinite(frames) || !Number.isFinite(fps) || fps <= 0) return "0:00.00"
  const sign = frames < 0 ? "-" : ""
  const totalSec = Math.abs(frames) / fps
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  const secStr = secs.toFixed(2).padStart(5, "0")
  if (hours > 0) {
    return `${sign}${hours}:${String(mins).padStart(2, "0")}:${secStr}`
  }
  return `${sign}${mins}:${secStr}`
}

/**
 * Total project duration in integer frames (end of the latest clip or layer, or 0).
 */
export function projectDuration(project: Project): number {
  let max = 0
  for (const c of project.clips) {
    const end = c.start + c.dur
    if (end > max) max = end
  }
  // Unselected alternatives must not pad the chosen cut with empty frames.
  for (const layer of project.motion ?? []) {
    if (!layer.take || !layer.hidden) max = Math.max(max, layer.start + layer.dur)
  }
  return max
}

/** Keep the note's flag and drawing at their original time, but replay the
 * whole treatment, including its entrance and exit. */
export function reviewRange(p: Project, note: Annotation) {
  let start = note.start
  let end = Math.max(start + 1, note.end)
  for (const m of p.motion ?? []) {
    if (m.hidden || m.note !== note.id) continue
    start = Math.min(start, m.start)
    end = Math.max(end, m.start + m.dur)
  }
  return { start, end }
}
