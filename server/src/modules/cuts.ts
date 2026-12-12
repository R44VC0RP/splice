import fs from "node:fs"
import path from "node:path"
import type { Author, Clip, CutChange, Op, Project } from "../../../shared/types"
import { NotFoundError, OpError } from "../errors"
import type { ServerModule } from "./types"

const keep = 30

// Only material edits produce a cut. Review actions should never push a
// version out of history, and a batch of a thousand subtitles is one change.
export function describeCut(before: Project, after: Project, ops: Op[], author: Author): CutChange | null {
  const labels = new Map<string, number>()
  const moments = new Set<number>()
  const add = (label: string, layer?: Clip) => {
    labels.set(label, (labels.get(label) ?? 0) + 1)
    if (layer) moments.add(layer.start)
  }
  const clip = (id: string) => after.clips.find((c) => c.id === id) ?? before.clips.find((c) => c.id === id)
  const prior = new Map(before.motion?.map((m) => [m.id, m]))
  const current = new Map(after.motion?.map((m) => [m.id, m]))
  const seen = new Set<string>()
  const motion = (id: string) => {
    if (seen.has(id)) return
    seen.add(id)
    const was = prior.get(id)
    const now = current.get(id)
    const m = now ?? was
    if (!m) return
    const target = after.annotations.find((a) => a.id === m.note)?.reference?.frame
    const poster = target !== undefined && target >= m.start && target < m.start + m.dur
      ? target : m.start + Math.floor(m.dur / 2)
    const action = !was ? "Added" : !now ? "Removed" :
      !!now.hidden !== !!was.hidden ? now.hidden ? "Hid" : "Showed" : "Updated"
    add(`${action} ${m.kind}${m.take ? ` · ${m.take}` : ""}`)
    moments.add(poster)
  }
  for (const op of ops) {
    switch (op.op) {
      case "motion.add": motion(op.layer.id); break
      case "motion.remove":
      case "motion.set": motion(op.id); break
      case "clip.add": add(`Added clip on ${op.clip.track}`, op.clip); break
      case "clip.remove": add(op.ripple ? "Ripple delete" : "Removed clip", clip(op.id)); break
      case "clip.split": add("Split clip"); moments.add(op.at); break
      case "clip.set": {
        const c = clip(op.id)
        const fields = Object.keys(op.patch)
        if (fields.every((key) => key === "link")) break
        const action = op.patch.gain !== undefined ? `Gain ${op.patch.gain} dB` :
          op.patch.muted !== undefined ? op.patch.muted ? "Muted" : "Unmuted" :
          op.patch.fadeIn !== undefined || op.patch.fadeOut !== undefined ? "Adjusted fades" :
          op.patch.dur !== undefined || op.patch.in !== undefined ? "Trimmed" : "Moved"
        add(`${action} on ${c?.track ?? op.id}`, c)
        break
      }
      case "track.set": {
        const fields = Object.entries(op.patch).filter(([k]) => k !== "name" && k !== "locked")
        if (!fields.length) break
        add(`${op.id} · ${fields.map(([k, v]) => `${k} ${typeof v === "boolean" ? v ? "on" : "off" : v}`).join(", ")}`,
          after.clips.find((c) => c.track === op.id))
        break
      }
      case "track.add": add(`Added ${op.track.name}`); break
      case "track.remove": add(`Removed ${op.id}`, before.clips.find((c) => c.track === op.id)); break
      case "project.set":
        if ("width" in op.patch || "height" in op.patch || "fps" in op.patch) add("Sequence settings")
        break
    }
  }
  if (!labels.size) return null
  const summary = Array.from(labels, ([label, n]) => n > 1 ? `${label} ×${n}` : label).join(" · ")
  return {
    rev: before.rev + 1, author, time: Date.now(), summary,
    frames: moments.size ? [...moments].sort((a, b) => a - b) : [0],
  }
}

function recent(dir: string): CutChange[] {
  const file = path.join(dir, "cache/cuts/index.json")
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : []
}

export function recordCut(dir: string, before: Project, change: CutChange) {
  const folder = path.join(dir, "cache/cuts")
  fs.mkdirSync(folder, { recursive: true })
  const index = recent(dir)
  const old = index.splice(keep - 1)
  const write = (name: string, data: unknown) => {
    const file = path.join(folder, name)
    fs.writeFileSync(file + ".tmp", JSON.stringify(data))
    fs.renameSync(file + ".tmp", file)
  }
  // Store no annotations, proxies or duplicate originals. A deleted source
  // stays available only while the existing undo history retains its file.
  write(`${change.rev}.json`, { ...before, annotations: [] })
  write("index.json", [change, ...index])
  for (const { rev } of old) fs.rmSync(path.join(folder, `${rev}.json`), { force: true })
}

export function previousCut(dir: string, rev: number): Project {
  if (!Number.isSafeInteger(rev) || rev < 1) throw new OpError("Expected a positive revision")
  const file = path.join(dir, `cache/cuts/${rev}.json`)
  if (!fs.existsSync(file)) throw new NotFoundError(`No saved cut before revision ${rev}`)
  const project: Project = JSON.parse(fs.readFileSync(file, "utf8"))
  const used = new Set(project.clips.map((c) => c.media))
  for (const m of project.media) {
    if (used.has(m.id) && !fs.existsSync(path.join(dir, "media", m.file))) {
      throw new NotFoundError(`Source no longer available: ${m.name}`)
    }
  }
  return project
}

export const cutsModule: ServerModule = {
  name: "cuts",
  cli: ["changes"],
  routes: [{
    method: "GET",
    pattern: "/api/p/:id/changes",
    async handler({ server, params }) {
      const project = await server.getProject(params.id)
      return Response.json({ rev: project.rev, changes: recent(server.projectDir(params.id)) })
    },
  }],
}
