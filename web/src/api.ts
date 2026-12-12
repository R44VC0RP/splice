import type { Author, Op, Project } from "../../shared/types"

export const AUTHOR: Author = "ryan"

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

async function readError(res: Response) {
  try {
    const body = await res.json()
    if (body && typeof body.error === "string") return body.error
  } catch {}
  return `${res.status} ${res.statusText}`.trim()
}

export async function json<T>(url: string, init?: Omit<RequestInit, "body"> & { body?: unknown }): Promise<T> {
  const { body, ...rest } = init ?? {}
  const opts: RequestInit = { ...rest }
  if (body !== undefined) {
    opts.body = JSON.stringify(body)
    opts.headers = { "content-type": "application/json", ...((rest.headers as Record<string, string>) ?? {}) }
  }
  const res = await fetch(url, opts)
  if (!res.ok) throw new ApiError(res.status, await readError(res))
  const text = await res.text()
  return (text ? JSON.parse(text) : {}) as T
}

/** A row on the projects screen. The list endpoint's shape is read loosely. */
export interface ProjectSummary {
  id: string
  name: string
  changed?: number // epoch ms
}

function toMs(v: unknown): number | undefined {
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v
  if (typeof v === "string") {
    const t = Date.parse(v)
    return Number.isNaN(t) ? undefined : t
  }
  return undefined
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const body = await json<any>("/api/projects")
  const rows: any[] = Array.isArray(body) ? body : body.projects ?? []
  return rows
    .map((r) => {
      const p = r.project ?? r
      return {
        id: String(p.id),
        name: String(p.name ?? "Untitled"),
        changed: toMs(r.changed ?? r.updated ?? r.updatedAt ?? r.modified ?? r.mtime ?? p.changed ?? p.updated),
      }
    })
    .sort((a, b) => (b.changed ?? 0) - (a.changed ?? 0))
}

export async function createProject(name?: string): Promise<Project> {
  const body = await json<any>("/api/projects", { method: "POST", body: name ? { name } : {} })
  return (body.project ?? body) as Project
}

/** What the server knows about a media file beyond the project's media entry. */
export interface MediaInfo {
  bytes: number
  /** When it was imported (ms since the epoch). */
  added: number
  audio?: { sampleRate: number; channels: number; streams: number }
  video?: { codec: string; pixFmt: string }
}

export function getMediaInfo(pid: string, mid: string): Promise<MediaInfo> {
  return json<MediaInfo>(`/api/p/${pid}/media/${mid}/info`)
}

export async function getProject(id: string): Promise<Project> {
  const body = await json<any>(`/api/p/${id}`)
  return (body.project ?? body) as Project
}

export async function postOps(id: string, ops: Op[], baseRev?: number): Promise<Project | undefined> {
  const body = await json<any>(`/api/p/${id}/ops`, { method: "POST", body: { author: AUTHOR, ops, baseRev } })
  return body.project
}

export async function undo(id: string, redo = false): Promise<Project | undefined> {
  const body = await json<any>(`/api/p/${id}/${redo ? "redo" : "undo"}`, { method: "POST", body: { author: AUTHOR } })
  return body.project
}

export const urls = {
  audio: (pid: string, mid: string) => `/api/p/${pid}/media/${mid}/audio`,
  peaks: (pid: string, mid: string) => `/api/p/${pid}/media/${mid}/peaks`,
  thumb: (pid: string, mid: string, frame: number) => `/api/p/${pid}/media/${mid}/thumb?frame=${Math.max(0, Math.round(frame))}`,
  frame: (pid: string, n: number) => `/api/p/${pid}/frame/${n}`,
  ws: (pid: string) => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/p/${pid}/ws`,
}

/** Multipart upload of one file with progress. Resolves with the response body. */
export function uploadFile(pid: string, file: File, onProgress: (p: number) => void): { done: Promise<any>; abort: () => void } {
  const xhr = new XMLHttpRequest()
  const done = new Promise<any>((resolve, reject) => {
    xhr.open("POST", `/api/p/${pid}/media`)
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total)
    }
    xhr.onload = () => {
      let body: any = {}
      try {
        body = xhr.responseText ? JSON.parse(xhr.responseText) : {}
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(body)
      else reject(new ApiError(xhr.status, body?.error ?? `Upload failed (${xhr.status})`))
    }
    xhr.onerror = () => reject(new ApiError(0, "Upload failed"))
    xhr.onabort = () => reject(new ApiError(0, "Upload cancelled"))
    const form = new FormData()
    form.append("file", file, file.name)
    xhr.send(form)
  })
  return { done, abort: () => xhr.abort() }
}

export function uid(prefix: string) {
  const a = new Uint8Array(6)
  crypto.getRandomValues(a)
  return prefix + Array.from(a, (b) => (b % 36).toString(36)).join("")
}