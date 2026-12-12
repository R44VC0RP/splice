import type { Annotation, Clip, Op, Project } from "../../shared/types"
import { ConflictError, OpError } from "./errors"
import { agentModule } from "./modules/agent"
import { annotationsModule } from "./modules/annotations"
import { audioModule } from "./modules/audio"
import { cutsModule } from "./modules/cuts"
import { motionModule } from "./modules/motion"
import { timelineModule } from "./modules/timeline"
import type {
  ModuleRoute,
  OpHandler,
  OpHandlerResult,
  RemovedMediaEntry,
  ServerModule,
  UndoExpectation,
} from "./modules/types"

/**
 * Single server module registry (AGENTS.md rule 8).
 * Add new feature modules here without editing core reducer or routing.
 */
export const MODULES: ServerModule[] = [
  timelineModule,
  motionModule,
  cutsModule,
  audioModule,
  annotationsModule,
  agentModule,
]

const opHandlers = new Map<string, OpHandler>()
const validators = MODULES.flatMap((m) => (m.validate ? [m.validate] : []))
const moduleRoutes: Array<{
  route: ModuleRoute
  regex: RegExp
  paramNames: string[]
}> = []

function compilePattern(pattern: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = []
  const parts = pattern.split("/").map((seg) => {
    if (seg === "*") return ".*"
    if (seg.startsWith(":")) {
      paramNames.push(seg.slice(1))
      return "([^/]+)"
    }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  })
  return { regex: new RegExp(`^${parts.join("/")}$`), paramNames }
}

for (const mod of MODULES) {
  if (mod.ops) {
    for (const [opName, handler] of Object.entries(mod.ops)) {
      if (handler) {
        opHandlers.set(opName, handler as OpHandler)
      }
    }
  }
  if (mod.routes) {
    for (const route of mod.routes) {
      const { regex, paramNames } = compilePattern(route.pattern)
      moduleRoutes.push({ route, regex, paramNames })
    }
  }
}

/**
 * Apply a single Op purely, returning the new project and inverse ops.
 */
export function applyOp(project: Project, op: Op): OpHandlerResult {
  if (!op || typeof op !== "object" || typeof op.op !== "string") {
    throw new OpError("Each op must be an object with an 'op' string")
  }
  const handler = opHandlers.get(op.op)
  if (!handler) {
    throw new OpError(`Unknown op "${op.op}"`)
  }
  const result = handler(project, op)
  for (const validate of validators) {
    validate(project, result.project, op)
  }
  return result
}

/**
 * Pure reducer: apply(project, op) -> project.
 */
export function apply(project: Project, op: Op): Project {
  return applyOp(project, op).project
}

export interface BatchResult {
  project: Project
  resolvedOps: Op[]
  inverse: Op[]
  expectations: UndoExpectation[]
  removedMedia: RemovedMediaEntry[]
}

/**
 * Apply a batch of ops atomically (all or nothing).
 * On failure, throws OpError and leaves the input project untouched.
 */
export function applyBatch(project: Project, ops: Op[]): BatchResult {
  if (!Array.isArray(ops)) {
    throw new OpError("ops must be an array")
  }
  let current = project
  const resolvedOps: Op[] = []
  const inverseSteps: Op[][] = []
  const removedMedia: RemovedMediaEntry[] = []
  const expMap = new Map<string, UndoExpectation>()

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    try {
      const res = applyOp(current, op)
      current = res.project
      resolvedOps.push(res.resolvedOp ?? op)
      inverseSteps.push(res.inverse)
      if (res.removedMedia?.length) {
        removedMedia.push(...res.removedMedia)
      }

      if (res.deletedEntities?.length) {
        for (const del of res.deletedEntities) {
          for (const key of Array.from(expMap.keys())) {
            if (key === `${del.kind}.match:${del.id}` || key.startsWith(`${del.kind}.field:${del.id}:`)) {
              expMap.delete(key)
            }
          }
        }
      }

      if (res.expectations?.length) {
        for (const exp of res.expectations) {
          if (exp.kind === "motion.match") {
            expMap.set(`motion.match:${exp.id}`, exp)
          } else if (exp.kind === "clip.match") {
            expMap.set(`clip.match:${exp.id}`, { ...exp, expected: { ...exp.expected } })
          } else if (exp.kind === "clip.field") {
            const matchEntry = expMap.get(`clip.match:${exp.id}`)
            if (matchEntry && matchEntry.kind === "clip.match") {
              if (exp.field === "link" && (exp.expected === "" || exp.expected === undefined)) {
                delete matchEntry.expected.link
              } else {
                ;(matchEntry.expected as unknown as Record<string, unknown>)[exp.field] = exp.expected
              }
            } else {
              expMap.set(`clip.field:${exp.id}:${exp.field}`, exp)
            }
          } else if (exp.kind === "annotation.match") {
            expMap.set(`annotation.match:${exp.id}`, exp)
          } else if (exp.kind === "annotation.field") {
            const matchEntry = expMap.get(`annotation.match:${exp.id}`)
            if (matchEntry && matchEntry.kind === "annotation.match") {
              ;(matchEntry.expected as unknown as Record<string, unknown>)[exp.field] = exp.expected
            } else {
              expMap.set(`annotation.field:${exp.id}:${exp.field}`, exp)
            }
          } else if (exp.kind === "track.field") {
            expMap.set(`track.field:${exp.id}:${exp.field}`, exp)
          } else if (exp.kind === "project.field") {
            expMap.set(`project.field:${exp.field}`, exp)
          }
        }
      }
    } catch (err) {
      if (err instanceof OpError) {
        throw new OpError(`op[${i}] (${op?.op ?? "unknown"}): ${err.message}`)
      }
      throw err
    }
  }

  if (current.motion !== project.motion) {
    const selected = new Map<string, string>()
    for (const layer of current.motion ?? []) {
      if (!layer.note || !layer.take || layer.hidden) continue
      const active = selected.get(layer.note)
      if (active && active !== layer.take) throw new OpError("Choose only one take per note")
      selected.set(layer.note, layer.take)
    }
  }

  // Inverse of [op1, op2, ..., opK] is [...invK, ..., ...inv2, ...inv1].
  const inverse: Op[] = []
  for (let i = inverseSteps.length - 1; i >= 0; i--) {
    inverse.push(...inverseSteps[i])
  }

  return {
    project: current,
    resolvedOps,
    inverse,
    expectations: Array.from(expMap.values()),
    removedMedia,
  }
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

function formatVal(v: unknown): string {
  if (v === undefined) return "undefined"
  if (typeof v === "string") return JSON.stringify(v)
  if (typeof v === "number" || typeof v === "boolean" || v === null) return String(v)
  return JSON.stringify(v)
}

function normalizeTrackField(field: string, value: unknown): unknown {
  if (field === "solo" || field === "hidden" || field === "locked") {
    return Boolean(value)
  }
  return value
}

function normalizeClipField(field: string, value: unknown): unknown {
  if (field === "link") {
    return typeof value === "string" ? value : ""
  }
  return value
}

/**
 * Verify that every field/entity modified by a batch still holds the expected value
 * before reverting it. Throws 409 ConflictError naming the entity and field on mismatch.
 */
export function verifyExpectations(
  project: Project,
  expectations: UndoExpectation[],
  action: "undo" | "redo",
): void {
  for (const exp of expectations) {
    if (exp.kind === "motion.match") {
      const actual = project.motion?.find((m) => m.id === exp.id)
      if (!valuesEqual(actual, exp.expected)) throw new ConflictError(`Cannot ${action}: motion layer "${exp.id}" changed`)
    } else if (exp.kind === "project.field") {
      const actual = project[exp.field]
      if (!valuesEqual(actual, exp.expected)) {
        throw new ConflictError(
          `Cannot ${action}: project field "${exp.field}" was modified (expected ${formatVal(exp.expected)}, found ${formatVal(actual)})`,
        )
      }
    } else if (exp.kind === "track.field") {
      const track = project.tracks.find((t) => t.id === exp.id)
      if (!track) {
        throw new ConflictError(`Cannot ${action}: track "${exp.id}" no longer exists`)
      }
      const actual = normalizeTrackField(exp.field, track[exp.field])
      const expected = normalizeTrackField(exp.field, exp.expected)
      if (!valuesEqual(actual, expected)) {
        throw new ConflictError(
          `Cannot ${action}: track "${exp.id}" field "${exp.field}" was modified (expected ${formatVal(expected)}, found ${formatVal(actual)})`,
        )
      }
    } else if (exp.kind === "clip.field") {
      const clip = project.clips.find((c) => c.id === exp.id)
      if (!clip) {
        throw new ConflictError(`Cannot ${action}: clip "${exp.id}" no longer exists`)
      }
      const actual = normalizeClipField(exp.field, clip[exp.field])
      const expected = normalizeClipField(exp.field, exp.expected)
      if (!valuesEqual(actual, expected)) {
        throw new ConflictError(
          `Cannot ${action}: clip "${exp.id}" field "${exp.field}" was modified (expected ${formatVal(expected)}, found ${formatVal(actual)})`,
        )
      }
    } else if (exp.kind === "clip.match") {
      const clip = project.clips.find((c) => c.id === exp.id)
      if (!clip) {
        throw new ConflictError(`Cannot ${action}: clip "${exp.id}" no longer exists`)
      }
      const keys: (keyof Omit<Clip, "id">)[] = [
        "track",
        "media",
        "start",
        "in",
        "dur",
        "gain",
        "fadeIn",
        "fadeOut",
        "muted",
        "link",
      ]
      for (const k of keys) {
        const actual = normalizeClipField(k, clip[k])
        const expected = normalizeClipField(k, exp.expected[k])
        if (!valuesEqual(actual, expected)) {
          throw new ConflictError(
            `Cannot ${action}: clip "${exp.id}" field "${k}" was modified (expected ${formatVal(expected)}, found ${formatVal(actual)})`,
          )
        }
      }
    } else if (exp.kind === "annotation.field") {
      const ann = project.annotations.find((a) => a.id === exp.id)
      if (!ann) {
        throw new ConflictError(`Cannot ${action}: annotation "${exp.id}" no longer exists`)
      }
      const actual = ann[exp.field]
      if (!valuesEqual(actual, exp.expected)) {
        throw new ConflictError(
          `Cannot ${action}: annotation "${exp.id}" field "${exp.field}" was modified (expected ${formatVal(exp.expected)}, found ${formatVal(actual)})`,
        )
      }
    } else if (exp.kind === "annotation.match") {
      const ann = project.annotations.find((a) => a.id === exp.id)
      if (!ann) {
        throw new ConflictError(`Cannot ${action}: annotation "${exp.id}" no longer exists`)
      }
      const keys: (keyof Omit<Annotation, "id">)[] = [
        "start",
        "end",
        "strokes",
        "text",
        "author",
        "status",
        "created",
        "priority",
        "reference",
        "review",
      ]
      for (const k of keys) {
        if (!valuesEqual(ann[k], exp.expected[k])) {
          throw new ConflictError(
            `Cannot ${action}: annotation "${exp.id}" field "${k}" was modified (expected ${formatVal(exp.expected[k])}, found ${formatVal(ann[k])})`,
          )
        }
      }
    }
  }
}

/**
 * Match a request against registered module routes.
 */
export function matchModuleRoute(
  method: string,
  pathname: string,
): { route: ModuleRoute; params: Record<string, string> } | null {
  for (const entry of moduleRoutes) {
    if (entry.route.method !== "*" && entry.route.method !== method) continue
    const match = pathname.match(entry.regex)
    if (!match) continue
    const params: Record<string, string> = {}
    for (let i = 0; i < entry.paramNames.length; i++) {
      params[entry.paramNames[i]] = decodeURIComponent(match[i + 1])
    }
    return { route: entry.route, params }
  }
  return null
}