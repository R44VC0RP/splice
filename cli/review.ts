import path from "node:path"
import type { Annotation, Project, ServerMsg } from "../shared/types"
import { withTake } from "../shared/takes"
import { formatTimecode, parseTime, projectDuration, reviewRange } from "../shared/time"

type Flags = Record<string, string | boolean>

export interface NoteFiles {
  rev: number
  annotations: Annotation[]
  snapshots: Record<string, string>
  originals: Record<string, string>
}

// A single WebSocket subscription covers the initial state and later edits.
// Return the decision itself, even if the reviewer acted before we connected.
export async function waitForFeedback(base: string, id: string, flags: Flags) {
  const seconds = Number(flags.timeout ?? 300)
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400) throw new Error("--timeout must be 1..86400 seconds")
  const note = flags.note
  const url = new URL(`${base}/api/p/${encodeURIComponent(id)}/ws`)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  const ws = new WebSocket(url)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await new Promise<{ rev: number; notes: Annotation[] }>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`No feedback within ${seconds}s`)), seconds * 1000)
      ws.onclose = () => reject(new Error("Lost connection while waiting for feedback"))
      ws.onerror = () => reject(new Error(`Cannot watch project ${id}`))
      ws.onmessage = (e) => {
        try {
          const msg: ServerMsg = JSON.parse(e.data)
          if (msg.type !== "state") return
          const { rev, annotations } = msg.project
          if (note) {
            const n = annotations.find((n) => n.id === note)
            if (!n) return reject(new Error(`Unknown note ${note}`))
            if (n.status !== "sent") resolve({ rev, notes: [n] })
          } else {
            const notes = annotations.filter((n) => n.status === "open")
            if (notes.length) resolve({ rev, notes })
          }
        } catch (err) {
          reject(err)
        }
      }
    })
    if (flags.json) return console.log(JSON.stringify(result))
    for (const n of result.notes) {
      const latest = n.review?.at(-1)
      const reason = latest?.status === n.status && latest.text
      console.log(`r${result.rev} · ${n.id} · ${n.status}${n.priority === "urgent" ? " · urgent" : ""} · ${reason || n.text || "Drawing"}`)
    }
  } finally {
    clearTimeout(timer)
    ws.close()
  }
}

function focus(n: Annotation) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  for (const stroke of n.strokes) {
    for (const [x, y] of stroke.points) {
      left = Math.min(left, x)
      top = Math.min(top, y)
      right = Math.max(right, x)
      bottom = Math.max(bottom, y)
    }
  }
  if (left === Infinity) return null
  return { x: (left + right) / 2, y: (top + bottom) / 2, w: right - left, h: bottom - top }
}

export function noteContext(p: Project, n: Annotation, files: NoteFiles) {
  const point = n.start
  const overlaps = (m: { start: number; dur: number }) => m.start < Math.max(point + 1, n.end) && m.start + m.dur > point
  const solo = p.tracks.some((t) => t.kind === "audio" && t.solo)
  const clips = p.clips.filter(overlaps).map((c) => {
    const track = p.tracks.find((t) => t.id === c.track)!
    const media = p.media.find((m) => m.id === c.media)
    const offset = Math.max(0, point - c.start)
    return {
      ...c, source: media?.name, sourceFrame: c.in + offset, kind: track.kind,
      active: track.kind === "video" ? !track.hidden : !track.muted && !c.muted && (!solo || !!track.solo),
      gainDb: track.kind === "audio" ? c.gain + track.gain : undefined, locked: !!track.locked,
    }
  })
  return {
    ...n, snapshot: files.snapshots[n.id] ?? null, original: files.originals[n.id] ?? null,
    hasDrawing: n.strokes.length > 0, strokeCount: n.strokes.length, focus: focus(n), clips,
    layers: (p.motion ?? []).filter((m) => overlaps(m) || m.note === n.id),
  }
}

export function printBrief(p: Project, files: NoteFiles, flags: Flags) {
  if (p.rev !== files.rev) throw new Error("Cut changed while reading notes. Run brief again.")
  const notes = p.annotations.filter((n) => flags.note ? n.id === flags.note : n.status === "open")
    .sort((a, b) => Number(b.priority === "urgent") - Number(a.priority === "urgent") || a.start - b.start)
    .map((n) => noteContext(p, n, files))
  if (flags.note && !notes.length) throw new Error(`Unknown note ${flags.note}`)
  const { rev, fps, width, height } = p
  const frames = projectDuration(p)
  if (flags.json) return console.log(JSON.stringify({ rev, fps, width, height, frames, notes }, null, 2))
  console.log(`${p.name} · r${rev} · ${width}×${height} · ${fps} fps · ${frames}f · ${notes.length} request(s)`)
  for (const n of notes) {
    console.log(`\n${n.priority === "urgent" ? "URGENT " : ""}${n.id} @ ${formatTimecode(n.start, fps)} [${n.start}..${n.end}) · ${n.status}\n${n.text}`)
    for (const event of n.review ?? []) console.log(`  r${event.rev} ${event.author} · ${event.status}: ${event.text}`)
    console.log(`  Markup: ${n.snapshot ?? "unavailable"}\n  Original: ${n.original ?? "unavailable"}`)
    if (n.focus) console.log(`  Drawing center and bounds: ${JSON.stringify(n.focus)}`)
    for (const c of n.clips) {
      console.log(`  ${c.track} ${c.id} · ${c.source} @ ${c.sourceFrame}f${c.active ? "" : " (off)"}${c.locked ? " (locked)" : ""}${c.gainDb === undefined ? "" : ` · ${c.gainDb} dB`}`)
    }
    for (const m of n.layers) console.log(`  ${m.id} · ${m.kind}${m.take ? ` · ${m.take}` : ""}${m.hidden ? " (hidden)" : ""} [${m.start}..${m.start + m.dur}) ${m.text ?? ""}`)
  }
  if (notes.length) console.log(`\nInspect markup, edit, verify with 'strip --note <id>', then 'note ready <id> "What changed"'.`)
}

export function frameUrl(base: string, id: string, frame: number, flags: Flags) {
  const url = new URL(`${base}/api/p/${encodeURIComponent(id)}/frame/${frame}`)
  if (flags.take !== undefined) url.searchParams.set("take", String(flags.take))
  if (flags.before !== undefined) url.searchParams.set("before", String(flags.before))
  return url
}

export async function strip(p: Project, base: string, flags: Flags) {
  let note = p.annotations.find((a) => a.id === flags.note)
  if (flags.note && !note) throw new Error(`Unknown note ${flags.note}`)
  if (flags.take) {
    const layer = p.motion?.find((m) => m.id === flags.take)
    if (!layer?.take || !layer.note) throw new Error(`Unknown take layer ${flags.take}`)
    if (note && note.id !== layer.note) throw new Error("That take belongs to a different note")
    note ??= p.annotations.find((a) => a.id === layer.note)
    p = withTake(p, layer.note, layer.take)
  }
  const range = note ? reviewRange(p, note) : undefined
  const count = Number(flags.count ?? 6)
  if (!Number.isInteger(count) || count < 2 || count > 24) throw new Error("--count must be 2..24")
  const pad = Math.round(p.fps)
  const from = flags.from !== undefined ? parseTime(String(flags.from), p.fps) : range ? Math.max(0, range.start - pad) : 0
  const to = flags.to !== undefined ? parseTime(String(flags.to), p.fps) : Math.min(projectDuration(p), range ? range.end + pad : Infinity)
  if (from < 0 || from >= to || (!flags.before && to > projectDuration(p))) throw new Error("Expected a nonempty [from, to) range inside the sequence")
  const frames = Array.from({ length: Math.min(to - from, count) }, (_, i) =>
    from + Math.round(i * (to - 1 - from) / Math.max(1, Math.min(to - from, count) - 1)))
  // Even a short or offset take needs a visible sample, not just its
  // transparent first/last frames. Keep the reviewer's frame as well.
  const layer = p.motion?.find((m) => flags.take ? m.id === flags.take : note && !m.hidden && m.note === note.id)
  const target = note?.reference?.frame ?? note?.start
  const center = layer && layer.start + Math.floor(layer.dur / 2)
  const pinned = new Set<number>()
  for (const frame of [target, center]) {
    if (frame === undefined || frame < from || frame >= to) continue
    if (!frames.includes(frame)) {
      const available = frames.filter((f) => !pinned.has(f))
      if (!available.length) break
      const closest = available.reduce((a, b) => Math.abs(a - frame) < Math.abs(b - frame) ? a : b)
      frames[frames.indexOf(closest)] = frame
    }
    pinned.add(frame)
  }
  frames.sort((a, b) => a - b)
  const images: ArrayBuffer[] = []
  for (const frame of frames) {
    const r = await fetch(frameUrl(base, p.id, frame, flags))
    if (!r.ok) throw new Error(`Frame ${frame}: ${await r.text()}`)
    images.push(await r.arrayBuffer())
  }
  if (!flags.before) {
    const current = await fetch(`${base}/api/p/${encodeURIComponent(p.id)}`)
    if (!current.ok || (await current.json() as { project: Project }).project.rev !== p.rev) throw new Error("Cut changed during strip. Render again.")
  }
  const out = path.resolve(String(flags.out ?? "strip.jpg"))
  if (!/\.(jpg|jpeg|png)$/i.test(out)) throw new Error("Use a .jpg or .png file for the strip")
  const cols = Math.min(frames.length, frames.length > 9 ? 4 : 3)
  const rows = Math.ceil(frames.length / cols)
  const proc = Bun.spawn([
    "ffmpeg", "-v", "error", "-y", "-f", "image2pipe", "-vcodec", "mjpeg", "-i", "pipe:0",
    "-vf", `scale=480:-2,tile=${cols}x${rows}:padding=3:color=0x202020`, "-frames:v", "1", "-q:v", "2", "-update", "1", out,
  ], { stdin: new Blob(images), stderr: "pipe", stdout: "ignore" })
  const [error, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
  if (code || !await Bun.file(out).exists()) throw new Error(error || "Could not assemble strip")
  const rev = flags.before ? Number(flags.before) - 1 : p.rev
  console.log(flags.json ? JSON.stringify({ rev, path: out, frames, cols, rows }) : `r${rev} · ${frames.join(", ")}f (left to right) → ${out}`)
}


/** Decode an actual range export once, measuring the encoded mix and picture.
 * Times in the result are relative to the file (which may be a short proof). */
export async function inspectRender(file: string) {
  const input = path.resolve(file)
  if (!await Bun.file(input).exists()) throw new Error(`File not found: ${input}`)
  const p = Bun.spawn([
    "ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-xerror", "-i", input,
    "-map", "0:v:0?", "-map", "0:a:0?",
    "-vf", "blackdetect=d=0.08:pix_th=0.06,freezedetect=n=-60dB:d=1",
    "-af", "silencedetect=n=-50dB:d=0.5,ebur128=peak=true:framelog=verbose",
    "-f", "null", "-",
  ], { stdout: "ignore", stderr: "pipe" })
  const [output, code] = await Promise.all([new Response(p.stderr).text(), p.exited])
  if (code) throw new Error(`Decode failed: ${output.trim().slice(-500)}`)
  const number = (pattern: RegExp) => {
    const match = output.match(pattern)
    return match && Number.isFinite(Number(match[1])) ? Number(match[1]) : null
  }
  const events: { kind: string; from: number; to: number | null }[] = []
  const pending = new Map<string, number>()
  for (const match of output.matchAll(/\b(black|silence|freeze)_(start|end):\s*(-?[\d.]+)/g)) {
    const [, kind, edge, raw] = match
    if (edge === "start") pending.set(kind, Number(raw))
    else if (pending.has(kind)) {
      events.push({ kind, from: pending.get(kind)!, to: Number(raw) })
      pending.delete(kind)
    }
  }
  for (const [kind, from] of pending) events.push({ kind, from, to: null })
  const streams = output.split("Stream mapping:")[0]
  return {
    path: input, video: /\bVideo:/.test(streams), audio: /\bAudio:/.test(streams),
    lufs: number(/\bI:\s*(-?[\d.]+) LUFS/), truePeakDb: number(/\bPeak:\s*(-?[\d.]+) dBFS/),
    rangeLu: number(/\bLRA:\s*([\d.]+) LU/), events: events.sort((a, b) => a.from - b.from),
  }
}
