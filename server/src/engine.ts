import fs from "node:fs"
import type { Project } from "../../shared/types"
import { HOST, PREVIEW_QUALITY, PREVIEW_SCALE, getEngineBin } from "./config"
import { OpError, ServiceUnavailableError } from "./errors"

export interface EngineExportStatus {
  state: "idle" | "running" | "done" | "error"
  done: number
  total: number
  error?: string
}

const MAX_CONCURRENT_USER_FRAMES = 8

function pickFreePort(): number {
  const listener = Bun.listen({
    hostname: HOST,
    port: 0,
    socket: {
      data() {},
    },
  })
  const port = listener.port
  listener.stop(true)
  return port
}

function extractEngineError(rawText: string, fallback: string): string {
  const trimmed = rawText.trim()
  if (!trimmed) return fallback
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim()
    }
  } catch {}
  return trimmed
}

function throwForEngineResponse(res: Response, text: string, context: string): never {
  const msg = extractEngineError(text, `${context} failed (${res.status})`)
  if (res.status >= 400 && res.status < 500) {
    throw new OpError(msg)
  }
  throw new ServiceUnavailableError(`Render engine ${context} failed (${res.status}): ${msg}`)
}

export class EngineClient {
  private readonly binPath: string
  private proc: Bun.Subprocess | null = null
  private port: number | null = null
  private healthy = false
  private starting: Promise<boolean> | null = null
  private lastStartAttempt = 0
  private lastError = "Render engine has not been started"

  private loadedKey: string | null = null
  private scene: {
    key: string
    ready: Promise<string>
    done: Promise<void>
    finish: () => void
    users: number
  } | null = null

  // Concurrency control: up to MAX_CONCURRENT_USER_FRAMES in flight; filler yields to user requests.
  private activeUserFrames = 0
  private userSlotWaiters: Array<() => void> = []
  private userIdleWaiters: Array<() => void> = []

  private loadTimer: ReturnType<typeof setTimeout> | null = null
  private pendingLoad: { dir: string; project: Project } | null = null

  constructor(binPath = getEngineBin()) {
    this.binPath = binPath
  }

  get baseUrl(): string | null {
    return this.port ? `http://${HOST}:${this.port}` : null
  }

  isHealthy(): boolean {
    return this.healthy && this.proc !== null && this.port !== null
  }

  hasActiveUserRequests(): boolean {
    return this.activeUserFrames > 0 || this.userSlotWaiters.length > 0
  }

  async waitForUserIdle(): Promise<void> {
    if (!this.hasActiveUserRequests()) return
    await new Promise<void>((resolve) => {
      this.userIdleWaiters.push(resolve)
    })
  }

  private async acquireUserSlot(): Promise<void> {
    if (this.activeUserFrames < MAX_CONCURRENT_USER_FRAMES) {
      this.activeUserFrames++
      return
    }
    await new Promise<void>((resolve) => {
      this.userSlotWaiters.push(resolve)
    })
    this.activeUserFrames++
  }

  private releaseUserSlot(): void {
    this.activeUserFrames = Math.max(0, this.activeUserFrames - 1)
    if (this.userSlotWaiters.length > 0 && this.activeUserFrames < MAX_CONCURRENT_USER_FRAMES) {
      const next = this.userSlotWaiters.shift()!
      next()
    } else if (this.activeUserFrames === 0 && this.userSlotWaiters.length === 0 && this.userIdleWaiters.length > 0) {
      for (const resolve of this.userIdleWaiters.splice(0)) resolve()
    }
  }

  async start(): Promise<boolean> {
    if (this.isHealthy()) return true
    if (this.starting) return this.starting

    const now = Date.now()
    if (now - this.lastStartAttempt < 3000) {
      return false
    }
    this.lastStartAttempt = now

    this.starting = this.spawnAndWait()
    try {
      return await this.starting
    } finally {
      this.starting = null
    }
  }

  private async spawnAndWait(): Promise<boolean> {
    if (!fs.existsSync(this.binPath)) {
      this.healthy = false
      this.lastError = `Render engine binary not found at ${this.binPath}`
      return false
    }

    const port = pickFreePort()
    this.port = port
    this.loadedKey = null

    try {
      const proc = Bun.spawn([this.binPath, "--port", String(port)], {
        stdout: "inherit",
        stderr: "inherit",
      })
      this.proc = proc

      proc.exited.then((code) => {
        if (this.proc === proc) {
          this.proc = null
          this.healthy = false
          this.loadedKey = null
          this.lastError = `Render engine exited with code ${code}`
        }
      })

      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        if (this.proc !== proc) {
          return false
        }
        try {
          const res = await fetch(`http://${HOST}:${port}/health`, {
            signal: AbortSignal.timeout(500),
          })
          if (res.ok) {
            this.healthy = true
            this.lastError = ""
            return true
          }
        } catch {
          // retry until deadline
        }
        await Bun.sleep(100)
      }

      this.healthy = false
      this.lastError = "Render engine failed health check within 5s"
      try {
        proc.kill()
      } catch {}
      this.proc = null
      return false
    } catch (err) {
      this.healthy = false
      this.proc = null
      this.lastError = `Failed to spawn render engine: ${err instanceof Error ? err.message : String(err)}`
      return false
    }
  }

  private async ensureReady(): Promise<string> {
    if (!this.isHealthy()) {
      const ok = await this.start()
      if (!ok || !this.baseUrl) {
        throw new ServiceUnavailableError(this.lastError || "Render engine unavailable")
      }
    }
    return this.baseUrl!
  }

  /**
   * The engine has one loaded scene. Concurrent frames of that scene share
   * the load, but changing scenes must wait for the previous group to finish
   * (including an export acquiring its immutable snapshot). Otherwise an old
   * request could cache the new cut's pixels under the old frame's key.
   */
  private async withScene<T>(dir: string, project: Project, run: (url: string) => Promise<T>): Promise<T> {
    const key = `${project.id}:${project.rev}`
    let group = this.scene
    if (!group || group.key !== key) {
      const previous = group?.done
      let finish!: () => void
      const done = new Promise<void>((resolve) => { finish = resolve })
      const ready = (async () => {
        await previous
        const url = await this.ensureReady()
        if (this.loadedKey !== key) {
          const res = await fetch(`${url}/load`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ dir, project }),
          }).catch((err) => {
            this.healthy = false
            this.loadedKey = null
            throw new ServiceUnavailableError(`Render engine unreachable during /load: ${err}`)
          })
          if (!res.ok) throwForEngineResponse(res, await res.text().catch(() => ""), "/load")
          this.loadedKey = key
        }
        return url
      })()
      group = this.scene = { key, ready, done, finish, users: 0 }
    }
    group.users++
    try {
      return await run(await group.ready)
    } finally {
      if (--group.users === 0) {
        if (this.scene === group) this.scene = null
        group.finish()
      }
    }
  }

  /**
   * Debounced load after state changes. Always sends the latest snapshot.
   */
  scheduleLoad(dir: string, project: Project): void {
    this.pendingLoad = { dir, project }
    if (this.loadTimer) clearTimeout(this.loadTimer)
    this.loadTimer = setTimeout(() => {
      this.loadTimer = null
      const pending = this.pendingLoad
      this.pendingLoad = null
      if (!pending) return
      void this.withScene(pending.dir, pending.project, async () => {}).catch(() => {
        // Engine may be absent; frame/export requests will report cleanly.
      })
    }, 15)
  }

  async renderFrame(
    dir: string,
    project: Project,
    frame: number,
    priority: 0 | 1 = 0,
    scale = PREVIEW_SCALE,
    quality = PREVIEW_QUALITY,
  ): Promise<Uint8Array> {
    const draw = (url: string) => this.fetchFrame(url, frame, scale, quality)
    if (priority === 1) {
      // Filler yields whenever any user frame request is active
      if (this.hasActiveUserRequests()) {
        await this.waitForUserIdle()
      }
      return this.withScene(dir, project, draw)
    }

    await this.acquireUserSlot()
    try {
      return await this.withScene(dir, project, draw)
    } finally {
      this.releaseUserSlot()
    }
  }

  private async fetchFrame(
    baseUrl: string,
    frame: number,
    scale: number,
    quality: number,
  ): Promise<Uint8Array> {
    let res: Response
    try {
      res = await fetch(`${baseUrl}/frame/${frame}?scale=${scale}&quality=${quality}`)
    } catch (err) {
      this.healthy = false
      this.loadedKey = null
      throw new ServiceUnavailableError(
        `Render engine unreachable during /frame: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throwForEngineResponse(res, text, `/frame/${frame}`)
    }
    return new Uint8Array(await res.arrayBuffer())
  }

  async startExport(
    dir: string,
    project: Project,
    out: string,
    from?: number,
    to?: number,
  ): Promise<EngineExportStatus> {
    return this.withScene(dir, project, (url) => this.requestExport(url, out, from, to))
  }

  private async requestExport(baseUrl: string, out: string, from?: number, to?: number): Promise<EngineExportStatus> {
    const body: Record<string, unknown> = { out }
    if (from !== undefined) body.from = from
    if (to !== undefined) body.to = to

    let res: Response
    try {
      res = await fetch(`${baseUrl}/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    } catch (err) {
      this.healthy = false
      this.loadedKey = null
      throw new ServiceUnavailableError(
        `Render engine unreachable during /export: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throwForEngineResponse(res, text, "/export")
    }

    const data = (await res.json().catch(() => ({}))) as Partial<EngineExportStatus>
    return {
      state: data.state ?? "running",
      done: data.done ?? 0,
      total: data.total ?? 0,
      ...(data.error ? { error: data.error } : {}),
    }
  }

  async getExportStatus(): Promise<EngineExportStatus> {
    const baseUrl = await this.ensureReady()
    let res: Response
    try {
      res = await fetch(`${baseUrl}/export`)
    } catch (err) {
      this.healthy = false
      throw new ServiceUnavailableError(
        `Render engine unreachable during GET /export: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throwForEngineResponse(res, text, "GET /export")
    }
    return (await res.json()) as EngineExportStatus
  }

  shutdown(): void {
    if (this.loadTimer) {
      clearTimeout(this.loadTimer)
      this.loadTimer = null
    }
    if (this.proc) {
      try {
        this.proc.kill()
      } catch {}
      this.proc = null
    }
    this.healthy = false
    this.loadedKey = null
  }
}