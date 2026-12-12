import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { Annotation } from "../../../shared/types"
import { maxTimelineFrames } from "../config"
import { NotFoundError, OpError } from "../errors"
import type { OpHandlerResult, ServerModule, UndoExpectation } from "./types"

function validateAnnotation(ann: Annotation, fps: number): void {
  if (typeof ann.id !== "string" || ann.id.trim().length === 0) {
    throw new OpError("annotation.id must be a non-empty string")
  }
  const maxFrames = maxTimelineFrames(fps)
  validateSafeAid(ann.id)
  if (ann.priority !== undefined && !["normal", "urgent"].includes(ann.priority)) {
    throw new OpError("annotation.priority must be normal or urgent")
  }
  if (ann.reference !== undefined) {
    const r = ann.reference
    if (!r || !Number.isSafeInteger(r.frame) || r.frame < 0 || r.frame > maxFrames || !Number.isSafeInteger(r.rev) || r.rev < 0) {
      throw new OpError("Invalid note reference frame or revision")
    }
  }
  if (ann.review !== undefined && (!Array.isArray(ann.review) || ann.review.some((e) =>
    !e || !["ryan", "agent"].includes(e.author) || !["open", "sent", "done"].includes(e.status)
    || !Number.isSafeInteger(e.rev) || e.rev < 0 || !Number.isFinite(e.time)
    || typeof e.text !== "string" || e.text.length > 4000
  ))) throw new OpError("Invalid note review event")
  if (!Number.isSafeInteger(ann.start) || ann.start < 0 || ann.start > maxFrames) {
    throw new OpError(`annotation.start must be an integer between 0 and ${maxFrames}`)
  }
  if (!Number.isSafeInteger(ann.end) || ann.end < ann.start || ann.end > maxFrames) {
    throw new OpError(`annotation.end must be an integer between ${ann.start} and ${maxFrames}`)
  }
  if (!Array.isArray(ann.strokes)) {
    throw new OpError("annotation.strokes must be an array")
  }
  for (const s of ann.strokes) {
    if (!s || !Array.isArray(s.points)) {
      throw new OpError("Each annotation stroke must have a points array")
    }
    for (const pt of s.points) {
      if (
        !Array.isArray(pt) ||
        pt.length !== 2 ||
        typeof pt[0] !== "number" ||
        typeof pt[1] !== "number" ||
        !Number.isFinite(pt[0]) ||
        !Number.isFinite(pt[1])
      ) {
        throw new OpError("Each stroke point must be a [x, y] number pair")
      }
    }
  }
  if (typeof ann.text !== "string") {
    throw new OpError("annotation.text must be a string")
  }
  if (ann.author !== "ryan" && ann.author !== "agent") {
    throw new OpError(`annotation.author must be "ryan" or "agent"`)
  }
  if (ann.status !== "open" && ann.status !== "sent" && ann.status !== "done") {
    throw new OpError(`annotation.status must be "open", "sent", or "done"`)
  }
  if (typeof ann.created !== "number" || !Number.isFinite(ann.created)) {
    throw new OpError("annotation.created must be a finite epoch ms number")
  }
}

function validateSafeAid(aid: string): void {
  if (!aid || !/^[a-zA-Z0-9_-]+$/.test(aid)) {
    throw new OpError(`Invalid annotation id "${aid}"`)
  }
}

function cloneAnnotation(ann: Annotation): Annotation {
  return {
    ...ann,
    strokes: ann.strokes.map((s) => ({
      points: s.points.map(([x, y]): [number, number] => [x, y]),
    })),
  }
}

export const annotationsModule: ServerModule = {
  name: "annotations",
  cli: ["notes", "note"],
  ops: {
    "annotation.add"(project, op): OpHandlerResult {
      if (!op.annotation || typeof op.annotation !== "object") {
        throw new OpError("annotation.add requires an annotation object")
      }
      validateAnnotation(op.annotation, project.fps)
      if (project.annotations.some((a) => a.id === op.annotation.id)) {
        throw new OpError(`Duplicate annotation id "${op.annotation.id}"`)
      }
      const ann = cloneAnnotation({ priority: "normal", review: [], ...op.annotation })
      return {
        project: { ...project, annotations: [...project.annotations, ann] },
        inverse: [{ op: "annotation.remove", id: ann.id }],
        expectations: [{ kind: "annotation.match", id: ann.id, expected: cloneAnnotation(ann) }],
      }
    },

    "annotation.set"(project, op): OpHandlerResult {
      const idx = project.annotations.findIndex((a) => a.id === op.id)
      if (idx === -1) {
        throw new OpError(`Unknown annotation id "${op.id}"`)
      }
      if (!op.patch || typeof op.patch !== "object" || Array.isArray(op.patch)) {
        throw new OpError("annotation.set requires a patch object")
      }
      const existing = project.annotations[idx]
      if ("reference" in op.patch) throw new OpError("The original reference is immutable")
      const updated: Annotation = { ...cloneAnnotation(existing), ...op.patch, id: existing.id }
      validateAnnotation(updated, project.fps)

      const prevPatch: Partial<Omit<Annotation, "id">> = {}
      const expectations: UndoExpectation[] = []
      const keys: (keyof Omit<Annotation, "id">)[] = [
        "start",
        "end",
        "strokes",
        "text",
        "author",
        "status",
        "created",
        "priority",
        "review",
      ]
      for (const k of keys) {
        if (k in op.patch && op.patch[k] !== undefined) {
          if (k === "strokes") {
            prevPatch.strokes = existing.strokes.map((s) => ({
              points: s.points.map(([x, y]): [number, number] => [x, y]),
            }))
            expectations.push({
              kind: "annotation.field",
              id: op.id,
              field: "strokes",
              expected: updated.strokes.map((s) => ({
                points: s.points.map(([x, y]): [number, number] => [x, y]),
              })),
            })
          } else {
            ;(prevPatch as Record<string, unknown>)[k] = existing[k] ?? (k === "review" ? [] : "normal")
            expectations.push({
              kind: "annotation.field",
              id: op.id,
              field: k,
              expected: updated[k],
            })
          }
        }
      }

      const annotations = project.annotations.map((a, i) => (i === idx ? updated : a))
      return {
        project: { ...project, annotations },
        inverse: [{ op: "annotation.set", id: op.id, patch: prevPatch }],
        expectations,
      }
    },

    "annotation.remove"(project, op): OpHandlerResult {
      const idx = project.annotations.findIndex((a) => a.id === op.id)
      if (idx === -1) {
        throw new OpError(`Unknown annotation id "${op.id}"`)
      }
      const removed = cloneAnnotation(project.annotations[idx])
      const annotations = project.annotations.filter((a) => a.id !== op.id)
      return {
        project: { ...project, annotations },
        inverse: [{ op: "annotation.add", annotation: removed }],
        deletedEntities: [{ kind: "annotation", id: op.id }],
      }
    },
  },
  routes: [
    {
      method: "POST",
      pattern: "/api/p/:id/annotations/:aid/before",
      async handler({ req, params, server }) {
        const project = await server.getProject(params.id)
        validateSafeAid(params.aid)
        if (!project.annotations.some((n) => n.id === params.aid && n.reference)) {
          throw new NotFoundError("No reference for this note")
        }
        const bytes = new Uint8Array(await req.arrayBuffer())
        if (bytes.length > 16 * 1024 * 1024 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) {
          throw new OpError("Expected a JPEG preview up to 16 MiB")
        }
        const file = path.join(server.projectDir(params.id), "annotations", `${params.aid}.before.jpg`)
        // A later edit to the markup must never replace the original picture.
        if (!fs.existsSync(file)) fs.writeFileSync(file, bytes, { flag: "wx" })
        return Response.json({ id: params.aid }, { status: 201 })
      },
    },
    {
      method: "GET",
      pattern: "/api/p/:id/annotations/:aid/before",
      async handler({ params, server }) {
        await server.getProject(params.id)
        validateSafeAid(params.aid)
        const file = path.join(server.projectDir(params.id), "annotations", `${params.aid}.before.jpg`)
        if (!fs.existsSync(file)) throw new NotFoundError("Original frame unavailable")
        return new Response(Bun.file(file), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" } })
      },
    },
    {
      method: "GET",
      pattern: "/api/p/:id/annotations",
      async handler({ params, server }) {
        const project = await server.getProject(params.id)
        const annDir = path.join(server.projectDir(params.id), "annotations")
        const snapshots: Record<string, string> = {}
        const originals: Record<string, string> = {}
        for (const a of project.annotations) {
          const snap = path.join(annDir, `${a.id}.png`)
          if (fs.existsSync(snap)) snapshots[a.id] = snap
          const original = path.join(annDir, `${a.id}.before.jpg`)
          if (fs.existsSync(original)) originals[a.id] = original
        }
        return Response.json({ rev: project.rev, annotations: project.annotations, snapshots, originals })
      },
    },
    {
      method: "POST",
      pattern: "/api/p/:id/annotations/:aid/snapshot",
      async handler({ req, params, server }) {
        await server.getProject(params.id)
        validateSafeAid(params.aid)
        const bytes = new Uint8Array(await req.arrayBuffer())
        if (bytes.length === 0) {
          throw new OpError("Snapshot body is empty")
        }
        const dir = path.join(server.projectDir(params.id), "annotations")
        fs.mkdirSync(dir, { recursive: true })
        const outPath = path.join(dir, `${params.aid}.png`)
        const tmpPath = `${outPath}.${crypto.randomBytes(4).toString("hex")}.tmp`
        fs.writeFileSync(tmpPath, bytes)
        fs.renameSync(tmpPath, outPath)
        return Response.json({ id: params.aid, path: outPath, bytes: bytes.length }, { status: 201 })
      },
    },
    {
      method: "GET",
      pattern: "/api/p/:id/annotations/:aid/snapshot",
      async handler({ params, server }) {
        await server.getProject(params.id)
        validateSafeAid(params.aid)
        const filePath = path.join(server.projectDir(params.id), "annotations", `${params.aid}.png`)
        if (!fs.existsSync(filePath)) {
          throw new NotFoundError(`Snapshot not found for annotation "${params.aid}"`)
        }
        return new Response(Bun.file(filePath), {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "no-store",
          },
        })
      },
    },
  ],
}