import type { Annotation, Author, Clip, Media, Motion, Op, Project } from "../../../shared/types"

export interface RemovedMediaEntry {
  media: Media
  index: number
}

export type UndoExpectation =
  | { kind: "motion.match"; id: string; expected: Motion }
  | {
      kind: "project.field"
      field: "name" | "fps" | "width" | "height"
      expected: unknown
    }
  | {
      kind: "track.field"
      id: string
      field: "name" | "muted" | "gain" | "solo" | "hidden" | "locked"
      expected: unknown
    }
  | {
      kind: "clip.field"
      id: string
      field: keyof Omit<Clip, "id">
      expected: unknown
    }
  | {
      kind: "clip.match"
      id: string
      expected: Clip
    }
  | {
      kind: "annotation.field"
      id: string
      field: keyof Omit<Annotation, "id">
      expected: unknown
    }
  | {
      kind: "annotation.match"
      id: string
      expected: Annotation
    }

export interface OpHandlerResult {
  project: Project
  /** Operations that invert this op when applied to the resulting project. */
  inverse: Op[]
  /** Expected field/entity values that must still hold when undoing this op. */
  expectations?: UndoExpectation[]
  /** Entity ids deleted by this op (clears earlier expectations in the same batch). */
  deletedEntities?: Array<{ kind: "clip" | "track" | "annotation" | "motion"; id: string }>
  /** Resolved forward op (e.g. clip.split with concrete newId). */
  resolvedOp?: Op
  /** Removed media items with original bin indices (for undo of media.remove). */
  removedMedia?: RemovedMediaEntry[]
}

export type OpHandler<T extends Op = Op> = (project: Project, op: T) => OpHandlerResult

export type OpValidator = (prev: Project, next: Project, op: Op) => void

export interface SpliceServerContext {
  getProject(id: string): Promise<Project>
  projectDir(id: string): string
  applyOps(id: string, author: Author, ops: Op[]): Promise<Project>
  ensureProjectAgentsMd(id: string): void
}

export interface RouteContext {
  req: Request
  url: URL
  params: Record<string, string>
  server: SpliceServerContext
}

export interface ModuleRoute {
  method: string | "*"
  /** Express-style path pattern with :param segments or trailing /* wildcard */
  pattern: string
  handler: (ctx: RouteContext) => Promise<Response> | Response
}

export interface ServerModule {
  name: string
  ops?: Partial<{ [K in Op["op"]]: OpHandler<Extract<Op, { op: K }>> }>
  /** Optional post-op validator hook run after any op handler */
  validate?: OpValidator
  routes?: ModuleRoute[]
  /** CLI commands associated with this module */
  cli?: string[]
}