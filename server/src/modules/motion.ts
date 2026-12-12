import type { Motion, Pose } from "../../../shared/types"
import { maxTimelineFrames } from "../config"
import { OpError } from "../errors"
import type { ServerModule } from "./types"

const bounds = {
  x: [-4, 5], y: [-4, 5], w: [0.001, 8], h: [0.001, 8],
  scale: [0.01, 20], rotate: [-3600, 3600], opacity: [0, 1],
} satisfies Record<keyof Pose, [number, number]>
const styles = {
  dim: [0, 1], size: [1, 600], radius: [0, 1080], stroke: [0, 256], weight: [100, 900],
} as const
const kinds = ["title", "lower-third", "caption", "spotlight", "box", "ring", "arrow", "matte", "camera", "progress"]
const poses = Object.keys(bounds)
const fields = new Set([
  "id", "kind", "start", "dur", "note", "take", "hidden", "text", "subtitle", "color", "background",
  "accent", "font", "enter", "exit", "animation", "keys", ...poses, ...Object.keys(styles),
])

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new OpError(`motion: ${message}`)
}

function numeric(obj: object, limits: Record<string, readonly [number, number]>) {
  for (const [field, [min, max]] of Object.entries(limits)) {
    const n = (obj as Record<string, unknown>)[field]
    if (n !== undefined) check(typeof n === "number" && n >= min && n <= max, `${field} must be ${min}..${max}`)
  }
}

function validate(layer: Motion, fps: number) {
  check(layer && typeof layer === "object" && !Array.isArray(layer), "expected a layer")
  for (const field of Object.keys(layer)) check(fields.has(field), `unknown field ${field}`)
  check(typeof layer.id === "string" && /^[\w-]{1,128}$/.test(layer.id), "invalid id")
  check(kinds.includes(layer.kind), `unknown kind ${layer.kind}`)
  check(Number.isSafeInteger(layer.start) && layer.start >= 0, "start must be a nonnegative frame")
  check(Number.isSafeInteger(layer.dur) && layer.dur > 0, "dur must be a positive frame count")
  check(layer.start + layer.dur <= maxTimelineFrames(fps), "layer extends beyond timeline limit")
  for (const n of [layer.enter, layer.exit]) {
    if (n !== undefined) check(Number.isInteger(n) && n >= 0 && n <= layer.dur, "enter/exit must be 0..dur frames")
  }
  numeric(layer, bounds)
  numeric(layer, styles)
  check(layer.weight === undefined || Number.isInteger(layer.weight), "weight must be an integer")
  if (layer.take !== undefined) {
    check(typeof layer.take === "string" && layer.take.trim() && layer.take.length <= 80 && !/[\u0000-\u001f]/.test(layer.take), "expected a take name of 1..80 characters")
    check(layer.note && /^[\w-]+$/.test(layer.note), "a take requires a note")
  }
  check(layer.hidden === undefined || typeof layer.hidden === "boolean", "hidden must be boolean")
  for (const field of ["text", "subtitle", "font", "note"] as const) {
    const v = layer[field]
    if (v !== undefined) check(typeof v === "string" && v.length <= 2000 && !v.includes("\0"), `invalid ${field}`)
  }
  if (["title", "caption", "lower-third"].includes(layer.kind)) check(layer.text?.trim(), "text is required")
  for (const color of [layer.color, layer.background, layer.accent]) {
    if (color !== undefined) check(typeof color === "string" && /^#[\da-f]{6}$/i.test(color), "expected a #rrggbb color")
  }
  check(layer.animation === undefined || ["fade", "rise", "pop", "slide", "type"].includes(layer.animation), "invalid animation")
  if (layer.keys === undefined) return
  check(Array.isArray(layer.keys) && layer.keys.length <= 4096, "expected up to 4096 keyframes")
  let last = -1
  for (const key of layer.keys) {
    check(key && Number.isInteger(key.at) && last < key.at && key.at < layer.dur, "keys must increase within 0..dur-1")
    last = key.at
    for (const k of Object.keys(key)) check(k === "at" || k === "ease" || poses.includes(k), `invalid key property ${k}`)
    check(poses.some((k) => Object.hasOwn(key, k)), "each key needs a pose property")
    check(key.ease === undefined || ["linear", "hold", "in", "out", "smooth", "spring"].includes(key.ease), "invalid easing")
    numeric(key, bounds)
  }
}

export const motionModule: ServerModule = {
  name: "motion",
  cli: ["motion"],
  ops: {
    "motion.add"(project, { layer, index }) {
      validate(layer, project.fps)
      const motion = [...(project.motion ?? [])]
      check(!motion.some((m) => m.id === layer.id), `duplicate id ${layer.id}`)
      if (index !== undefined) check(Number.isInteger(index) && index >= 0, "invalid layer index")
      motion.splice(index ?? motion.length, 0, layer)
      return {
        project: { ...project, motion },
        inverse: [{ op: "motion.remove", id: layer.id }],
        expectations: [{ kind: "motion.match", id: layer.id, expected: layer }],
      }
    },
    "motion.set"(project, { id, patch }) {
      const motion = [...(project.motion ?? [])]
      const i = motion.findIndex((m) => m.id === id)
      check(i >= 0, `unknown layer ${id}`)
      check(patch && typeof patch === "object" && !Array.isArray(patch) && !("id" in patch), "expected a patch without id")
      const prev = motion[i]
      const next = { ...prev, ...patch }
      validate(next, project.fps)
      motion[i] = next
      // Restore the exact layer (including absent optional fields) after a restart.
      return {
        project: { ...project, motion },
        inverse: [{ op: "motion.remove", id }, { op: "motion.add", layer: prev, index: i }],
        expectations: [{ kind: "motion.match", id, expected: next }],
      }
    },
    "motion.remove"(project, { id }) {
      const motion = [...(project.motion ?? [])]
      const index = motion.findIndex((m) => m.id === id)
      check(index >= 0, `unknown layer ${id}`)
      const [layer] = motion.splice(index, 1)
      return {
        project: { ...project, motion },
        inverse: [{ op: "motion.add", layer, index }],
        deletedEntities: [{ kind: "motion", id }],
      }
    },
  },
  validate(_prev, next, op) {
    if (op.op === "project.set" && op.patch.fps !== undefined) {
      for (const layer of next.motion ?? []) validate(layer, next.fps)
    }
  },
}
