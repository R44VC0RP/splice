import fs from "node:fs"
import path from "node:path"
import type { BunRequest, ServerWebSocket } from "bun"
import type { Author, Op } from "../../shared/types"
import {
  HOST,
  MAX_REQUEST_BODY_BYTES,
  getAllowedHosts,
  getEngineBin,
  getPort,
  getSpliceHome,
  getWebDist,
  isHostAllowed,
  isOriginAllowed,
} from "./config"
import { EngineClient } from "./engine"
import { ForbiddenError, HttpError, OpError, UnsupportedMediaTypeError } from "./errors"
import { matchModuleRoute } from "./modules"
import { streamMultipartFiles } from "./multipart"
import { ProjectStore, type WsData } from "./store"

const port = getPort()
const homeDir = getSpliceHome()
const engineBin = getEngineBin()
const webDist = getWebDist()
const allowedHosts = getAllowedHosts(port)

const engine = new EngineClient(engineBin)
const store = new ProjectStore(engine, homeDir)

// Attempt to start engine in the background; server works without it.
void engine.start().then((ok) => {
  if (ok) {
    console.log(`[splice] render engine connected at ${engine.baseUrl}`)
  } else {
    console.log(`[splice] render engine not active (${engineBin}); /frame and /export will return 503 until available`)
  }
})

function assertAllowedHostAndOrigin(req: Request): void {
  const host = req.headers.get("host")
  if (!isHostAllowed(host, allowedHosts)) {
    throw new ForbiddenError(`Host "${host ?? ""}" is not allowed`)
  }
  const origin = req.headers.get("origin")
  if (!isOriginAllowed(origin, allowedHosts)) {
    throw new ForbiddenError(`Origin "${origin ?? ""}" is not allowed`)
  }
}

function getMediaType(req: Request): string {
  return (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
}

function assertJsonContentType(req: Request): void {
  if (getMediaType(req) !== "application/json") {
    throw new UnsupportedMediaTypeError("Content-Type must be application/json")
  }
}

async function readJsonObject<T extends Record<string, unknown>>(
  req: Request,
  allowEmpty = false,
): Promise<T> {
  assertJsonContentType(req)
  const text = await req.text()
  if (!text.trim()) {
    if (allowEmpty) return {} as T
    throw new OpError("Request body must be a JSON object")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new OpError("Invalid JSON request body")
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OpError("Request body must be a JSON object")
  }
  return parsed as T
}

function serveStatic(pathname: string): Response {
  if (!fs.existsSync(webDist)) {
    return new Response("Not found", { status: 404 })
  }
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
  const candidate = path.resolve(webDist, rel)
  if (candidate.startsWith(webDist) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return new Response(Bun.file(candidate))
  }
  const indexHtml = path.join(webDist, "index.html")
  if (fs.existsSync(indexHtml)) {
    return new Response(Bun.file(indexHtml))
  }
  return new Response("Not found", { status: 404 })
}

function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    return Response.json({ error: err.message }, { status: err.status })
  }
  const message = err instanceof Error ? err.message : String(err)
  console.error("[splice] unhandled error:", err)
  return Response.json({ error: message }, { status: 500 })
}

function guarded<R extends Request>(
  handler: (req: R) => Promise<Response> | Response,
): (req: R) => Promise<Response> {
  return async (req: R) => {
    try {
      assertAllowedHostAndOrigin(req)
      return await handler(req)
    } catch (err) {
      return errorResponse(err)
    }
  }
}

const server = Bun.serve<WsData>({
  hostname: HOST,
  port,
  maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
  error(err) {
    return errorResponse(err)
  },
  routes: {
    "/api/projects": {
      GET: guarded(() => Response.json({ projects: store.listProjects() })),
      POST: guarded(async (req: Request) => {
        const body = await readJsonObject<{ name?: string }>(req, true)
        const project = await store.createProject(body.name)
        return Response.json({ project }, { status: 201 })
      }),
    },

    "/api/p/:id": {
      GET: guarded(async (req: BunRequest<"/api/p/:id">) => {
        const project = await store.getProject(decodeURIComponent(req.params.id))
        return Response.json({ project })
      }),
    },

    "/api/p/:id/ops": {
      POST: guarded(async (req: BunRequest<"/api/p/:id/ops">) => {
        const id = decodeURIComponent(req.params.id)
        const body = await readJsonObject<{ author?: Author; ops?: Op[]; baseRev?: number; dryRun?: boolean }>(req)
        const project = await store.applyOps(id, body.author as Author, body.ops as Op[], body.baseRev, body.dryRun === true)
        return Response.json({ project })
      }),
    },

    "/api/p/:id/undo": {
      POST: guarded(async (req: BunRequest<"/api/p/:id/undo">) => {
        const id = decodeURIComponent(req.params.id)
        const body = await readJsonObject<{ author?: Author }>(req)
        const project = await store.undo(id, body.author as Author)
        return Response.json({ project })
      }),
    },

    "/api/p/:id/redo": {
      POST: guarded(async (req: BunRequest<"/api/p/:id/redo">) => {
        const id = decodeURIComponent(req.params.id)
        const body = await readJsonObject<{ author?: Author }>(req)
        const project = await store.redo(id, body.author as Author)
        return Response.json({ project })
      }),
    },

    "/api/p/:id/media": {
      POST: guarded(async (req: BunRequest<"/api/p/:id/media">) => {
        const id = decodeURIComponent(req.params.id)
        const mediaType = getMediaType(req)
        if (mediaType === "multipart/form-data") {
          await store.getProject(id) // validate project exists before writing temp files
          const tempDir = path.join(store.projectDir(id), "media")
          const parts = await streamMultipartFiles(req, tempDir, "file")
          const result = await store.importStreamedFiles(id, parts)
          return Response.json(result, { status: 201 })
        }
        if (mediaType === "application/json") {
          const body = await readJsonObject<{ path?: string }>(req)
          if (!body.path || typeof body.path !== "string") {
            throw new OpError('Expected multipart upload ("file") or JSON { path }')
          }
          const result = await store.importLocalFile(id, body.path)
          return Response.json(result, { status: 201 })
        }
        throw new UnsupportedMediaTypeError(
          "Content-Type must be multipart/form-data or application/json",
        )
      }),
    },

    "/api/p/:id/media/:mid/thumb": {
      GET: guarded(async (req: BunRequest<"/api/p/:id/media/:mid/thumb">) => {
        const id = decodeURIComponent(req.params.id)
        const mid = decodeURIComponent(req.params.mid)
        const url = new URL(req.url)
        const frameParam = url.searchParams.get("frame")
        const frame = frameParam !== null ? Number.parseInt(frameParam, 10) : 0
        if (!Number.isInteger(frame) || frame < 0) {
          throw new OpError("Query parameter 'frame' must be a non-negative integer")
        }
        const thumbPath = await store.getThumbPath(id, mid, frame)
        return new Response(Bun.file(thumbPath), {
          status: 200,
          headers: {
            "Content-Type": "image/jpeg",
            "Cache-Control": "public, max-age=31536000, immutable",
          },
        })
      }),
    },

    "/api/p/:id/frame/:n": {
      GET: guarded(async (req: BunRequest<"/api/p/:id/frame/:n">) => {
        const id = decodeURIComponent(req.params.id)
        const n = Number.parseInt(req.params.n, 10)
        if (!/^\d+$/.test(req.params.n) || !Number.isSafeInteger(n) || n < 0) {
          throw new OpError("Frame number must be a non-negative integer")
        }
        const params = new URL(req.url).searchParams
        const before = params.get("before")
        const res = await store.getFrame(id, n, before === null ? undefined : Number(before), params.get("take") ?? undefined)
        const headers = {
          "Content-Type": "image/jpeg",
          "Cache-Control": "no-store",
          "X-Frame-Key": res.key,
        }
        if (res.filePath) {
          return new Response(Bun.file(res.filePath), { status: 200, headers })
        }
        return new Response(Buffer.from(res.bytes!), { status: 200, headers })
      }),
    },

    "/api/p/:id/exports/:file": {
      GET: guarded((req: BunRequest<"/api/p/:id/exports/:file">) => {
        const file = store.getExportFile(decodeURIComponent(req.params.id), decodeURIComponent(req.params.file))
        return new Response(Bun.file(file), {
          headers: {
            "Content-Type": "video/mp4",
            "Content-Disposition": `attachment; filename="${path.basename(file)}"`,
            "Cache-Control": "private, no-store",
          },
        })
      }),
    },

    "/api/p/:id/export": {
      GET: guarded((req: BunRequest<"/api/p/:id/export">) => {
        const id = decodeURIComponent(req.params.id)
        return Response.json(store.getExportStatus(id))
      }),
      POST: guarded(async (req: BunRequest<"/api/p/:id/export">) => {
        const id = decodeURIComponent(req.params.id)
        const body = await readJsonObject<{
          range?: [number, number]
          from?: number
          to?: number
        }>(req, true)
        const range =
          body.range ??
          (body.from !== undefined || body.to !== undefined
            ? { from: body.from, to: body.to }
            : undefined)
        const status = await store.startExport(id, range)
        return Response.json(status, { status: 202 })
      }),
    },
  },

  async fetch(req, bunServer) {
    try {
      assertAllowedHostAndOrigin(req)

      const url = new URL(req.url)
      const pathname = url.pathname

      // WebSocket upgrade: /api/p/:id/ws
      const wsMatch = pathname.match(/^\/api\/p\/([^/]+)\/ws$/)
      if (wsMatch) {
        const projectId = decodeURIComponent(wsMatch[1])
        await store.getProject(projectId) // 404 if missing
        const upgraded = bunServer.upgrade(req, { data: { projectId } })
        if (upgraded) return undefined as unknown as Response
        return Response.json({ error: "WebSocket upgrade required" }, { status: 426 })
      }

      // Module routes (audio proxy/peaks, annotations, agent/transcribe)
      const matched = matchModuleRoute(req.method, pathname)
      if (matched) {
        return await matched.route.handler({
          req,
          url,
          params: matched.params,
          server: store,
        })
      }

      if (pathname.startsWith("/api/")) {
        return Response.json({ error: "Not found" }, { status: 404 })
      }

      if (req.method === "GET" || req.method === "HEAD") {
        return serveStatic(pathname)
      }

      return Response.json({ error: "Not found" }, { status: 404 })
    } catch (err) {
      return errorResponse(err)
    }
  },

  websocket: {
    open(ws: ServerWebSocket<WsData>) {
      store.onWsOpen(ws)
    },
    message(ws: ServerWebSocket<WsData>, message) {
      store.onWsMessage(ws, message)
    },
    close(ws: ServerWebSocket<WsData>) {
      store.onWsClose(ws)
    },
  },
})

const serverUrlFile = path.join(homeDir, ".splice-url")
try {
  fs.writeFileSync(serverUrlFile, `http://${server.hostname}:${server.port}\n`, "utf8")
} catch {}

console.log(`[splice] server listening on http://${server.hostname}:${server.port} (home: ${homeDir})`)

function shutdown() {
  try {
    fs.unlinkSync(serverUrlFile)
  } catch {}
  store.shutdown()
  server.stop(true)
  process.exit(0)
}

process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)