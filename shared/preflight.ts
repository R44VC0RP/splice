import type { Project } from "./types"
import { projectDuration } from "./time"

// Structural checks deliberately don't purport to measure rendered loudness or detect black pixels.
export function preflight(p: Project) {
  const findings: { frame: number; detail: string }[] = []
  const add = (frame: number, detail: string) => findings.push({ frame, detail })
  const end = projectDuration(p)
  if (!end) add(0, "Empty sequence")
  for (const n of p.annotations) {
    if (n.status !== "done") add(n.start, `${n.id}: ${n.status === "sent" ? "awaiting review" : "open note"}${n.priority === "urgent" ? " (urgent)" : ""}`)
    if (n.start >= end) add(n.start, `${n.id}: note past end of sequence`)
  }
  const visible = new Set(p.tracks.filter((t) => t.kind === "video" && !t.hidden).map((t) => t.id))
  const picture = p.clips.filter((c) => visible.has(c.track))
  for (const c of picture) if (c.dur <= 2) add(c.start, `${c.id}: ${c.dur}-frame shot`)
  let covered = 0
  for (const c of [...picture, ...(p.motion ?? []).filter((m) => !m.hidden && m.kind !== "camera")].sort((a, b) => a.start - b.start)) {
    if (c.start > covered) add(covered, `${c.start - covered}f without a visible picture layer`)
    covered = Math.max(covered, c.start + c.dur)
  }
  if (covered < end) add(covered, `${end - covered}f without a visible picture layer at the end`)
  const audio = p.tracks.filter((t) => t.kind === "audio")
  const solo = audio.filter((t) => t.solo)
  if (solo.length) add(0, `Solo enabled: ${solo.map((t) => t.name).join(", ")}`)
  const audioIds = new Set(audio.map((a) => a.id))
  const audible = new Set((solo.length ? solo : audio).filter((t) => !t.muted).map((t) => t.id))
  if (p.clips.some((c) => audioIds.has(c.track)) && !p.clips.some((c) => audible.has(c.track) && !c.muted)) add(0, "All audio disabled")
  const captions = (p.motion ?? []).filter((m) => !m.hidden && m.kind === "caption").sort((a, b) => a.start - b.start)
  let last = 0
  for (const m of captions) {
    if (m.start < last) add(m.start, `${m.id}: overlapping captions`)
    if (Array.from(m.text ?? "").length * p.fps / m.dur > 24) add(m.start, `${m.id}: caption over 24 characters/sec`)
    last = Math.max(last, m.start + m.dur)
  }
  return findings.sort((a, b) => a.frame - b.frame)
}
