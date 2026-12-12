import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import type { ServerWebSocket } from "bun"
import type {
  Author,
  Clip,
  Media,
  Op,
  Project,
  Ranges,
  ServerMsg,
} from "../../shared/types"
import {
  PREVIEW_QUALITY,
  PREVIEW_SCALE,
  genId,
  getCacheMaxBytes,
  getCacheOrphanMs,
  getFillAheadSec,
  getFillBehindSec,
  getHistoryMax,
  getSpliceHome,
  maxTimelineFrames,
  slugify,
} from "./config"
import { EngineClient } from "./engine"
import { ConflictError, NotFoundError, OpError } from "./errors"
import { computeFrameInfo, computeFrameKey, mergeRanges } from "./frameKey"
import {
  buildMediaInfoFromProbe,
  ffprobeFile,
  generateAudioProxy,
  generatePeaks,
  getOrGenerateThumb,
  probeVideoOpaque,
  writeMediaInfo,
} from "./media"
import { withTake } from "../../shared/takes"
import { describeCut, previousCut, recordCut } from "./modules/cuts"
import { applyBatch, verifyExpectations } from "./modules"
import type { RemovedMediaEntry, UndoExpectation } from "./modules/types"
import type { StreamedFilePart } from "./multipart"

export interface WsData {
  projectId: string
}

interface HistoryEntry {
  inverse: Op[]
  expectations: UndoExpectation[]
  removedMedia: RemovedMediaEntry[]
  restoredMediaIds: string[]
}

interface PersistedHistory {
  version: 1
  undo: Record<Author, HistoryEntry[]>
  redo: Record<Author, HistoryEntry[]>
}

interface CacheEntry {
  size: number
  atime: number
  orphanedSince: number | null
  topVideo?: [string, number]
  motionFrame?: number
  isUniform?: boolean
}

interface PersistedCacheIndex {
  version: 1
  entries: Record<
    string,
    {
      atime: number
      orphanedSince: number | null
      topVideo?: [string, number]
      motionFrame?: number
      isUniform?: boolean
    }
  >
}

interface PersistedMediaMeta {
  version: 1
  opaque: Record<string, boolean>
}

export interface ExportStatus {
  state: "idle" | "running" | "done" | "error"
  done: number
  total: number
  path?: string
  error?: string
}

export interface ProjectSummary {
  id: string
  name: string
  rev: number
  fps: number
  width: number
  height: number
  mediaCount: number
  clipCount: number
  duration: number
  updatedAt: number
}

interface ProjectRuntime {
  id: string
  dir: string
  project: Project
  lock: Promise<void>
  undoStacks: Record<Author, HistoryEntry[]>
  redoStacks: Record<Author, HistoryEntry[]>
  wsClients: Set<ServerWebSocket<WsData>>
  playhead: number

  // Media opacity metadata & cached lookup map (for frame key occlusion & 60fps hot path)
  mediaOpaque: Map<string, boolean>
  opaqueVideoIds: Set<string>
  mediaById: Map<string, Media>
  mediaByIdRev: number
  recentFrames: Map<string, Uint8Array>

  // Sparse frame cache state (never O(timeline) arrays)
  cacheEntries: Map<string, CacheEntry>
  totalCacheBytes: number
  cacheRev: number
  cachedRanges: Ranges
  cacheDirty: boolean
  lastCacheBroadcast: number
  cacheBroadcastTimer: ReturnType<typeof setTimeout> | null
  cacheIndexSaveTimer: ReturnType<typeof setTimeout> | null
  orphanSweepTimer: ReturnType<typeof setInterval> | null
  fillerRunning: boolean

  // Export state
  exportStatus: ExportStatus
  exportPollTimer: ReturnType<typeof setInterval> | null
}

function validateProjectId(id: string): void {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("..") || id.startsWith(".")) {
    throw new NotFoundError(`Invalid project id "${id}"`)
  }
}

function safeProjectDuration(project: Project): number {
  const cap = maxTimelineFrames(project.fps)
  let max = 0
  for (const c of project.clips) {
    if (!Number.isFinite(c.start) || !Number.isFinite(c.dur)) continue
    if (c.start < 0 || c.dur <= 0) continue
    const end = c.start + c.dur
    if (!Number.isFinite(end)) continue
    if (end > max) max = end
  }
  for (const m of project.motion ?? []) {
    if (!m.take || !m.hidden) max = Math.max(max, m.start + m.dur)
  }
  return Math.min(Math.floor(max), cap)
}

function atomicWriteText(filePath: string, content: string): void {
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`
  fs.writeFileSync(tmpPath, content, "utf8")
  fs.renameSync(tmpPath, filePath)
}

function atomicWriteBytes(filePath: string, bytes: Uint8Array): void {
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`
  fs.writeFileSync(tmpPath, bytes)
  fs.renameSync(tmpPath, filePath)
}

function moveOrCopyFile(src: string, dest: string): void {
  try {
    fs.renameSync(src, dest)
  } catch {
    fs.copyFileSync(src, dest)
    try {
      fs.unlinkSync(src)
    } catch {}
  }
}

const SPLICE_CLI_BIN = path.resolve(import.meta.dir, "../../cli/bin/splice")

export function makeProjectAgentsMd(id: string, name: string): string {
  return `# Splice Project: ${name} (${id})

This directory is a live Splice video editing project. Ryan reviews the timeline in the web editor and leaves timestamped notes with drawn frame snapshots. There is no chat inside the editor — every CLI edit appears live in his timeline.

## Notes Workflow (Start Here)

1. Run \`${SPLICE_CLI_BIN} brief\` for open notes in priority order, sources, active layers, mix and previous feedback. Read the latest request for changes.
2. Inspect the marked snapshot and original still at the paths in the brief. Check \`show\` for the surrounding edit.
3. Edit with the CLI. Use \`motion add camera --note <id> --scale 1.5\` to target a drawing. For alternatives give each treatment a \`--take "Name"\` on the same note. Only one take is visible. Check existing layers before revising.
4. Inspect \`strip --note <id> -o proof.jpg\`, \`frame <t>\`, and \`check\`. Compare to an earlier cut with \`--before <change revision>\`. Use \`check --file <export.mp4>\` for loudness, peaks, silence, freezes and black frames. Listen to sound changes.
5. Submit with \`note ready <id> "What changed"\`. Ryan accepts or requests another pass in Notes. Leave acceptance to him.

## Rules

- Never edit \`project.json\` or \`oplog.jsonl\` directly. Always use \`${SPLICE_CLI_BIN}\` (auto-targets this directory's project).
- Premiere-style tracks: video tracks are picture-only; audio tracks are sound-only. Adding video with audio creates a linked V+A pair; \`move\`, \`trim\`, \`split\`, \`rm\` and \`fade\` act on both halves unless \`--unlinked\` is passed.
- \`muted\` and \`solo\` affect audio only; \`hidden\` hides a video track's picture; \`locked\` blocks clip edits on that track.

## CLI Commands (\`${SPLICE_CLI_BIN}\`)

- \`notes [--open]\` — list notes with stroke count and snapshot path
- \`note show <id>\` / \`notes --ready\` — full note details or the review queue
- \`wait [--note <id>] [--timeout 300]\` — wait for an open note, or for the decision on a submitted note; then read \`brief\` again
- \`changes [--since <rev>]\` / \`check\` — recent material edits and timeline issues
- \`motion --help\` — titles, captions, masks, shapes, push-ins, animations, SRT import, reusable JSON styles and --dry-run
- \`motion list --note <id>\` / \`motion choose <note> <take>\` — inspect or switch treatments
- \`strip --note <id> [--take <layer id>] [-o strip.jpg]\` — contact sheet, including hidden takes
- \`show\` — media, tracks (S/H/L/M flags), clips with frames/timecodes/links, and notes
- \`import <path>...\` — import local video, audio, or image files
- \`add <media> --at <t> [--track V1] [--audio-track A1] [--in <t>] [--dur <t>] [--video-only|--audio-only]\`
- \`move <clip> --at <t> [--track X] [--unlinked]\` — move clip (and linked partner)
- \`trim <clip> [--in <t>] [--dur <t>] [--start <t>] [--unlinked]\` — trim clip (and linked partner)
- \`split <clip> --at <t> [--unlinked]\` — cut clip (and linked partner) at timeline time \`<t>\`
- \`rm <clip> [--ripple] [--unlinked]\` — delete clip (and linked partner; \`--ripple\` closes both gaps)
- \`fade <clip> [--in <t>] [--out <t>] [--unlinked]\` — set fade-in / fade-out frames
- \`gain <clip|track> <dB>\` — set audio gain in dB (redirects to linked audio partner if given a video clip)
- \`mute <clip|track> [on|off]\` — audio-only mute (redirects to linked audio partner if given a video clip)
- \`link <clipA> <clipB>\` / \`unlink <clip>\` — link or unlink A/V clips
- \`solo <track> [on|off]\` / \`hide <track> [on|off]\` / \`lock <track> [on|off]\` — track S/H/L toggles
- \`track add <video|audio> [--name X]\` / \`track rm <track>\` — add or remove tracks
- \`ops <file.json|-> [--rev <revision>] [--dry-run]\` — apply a raw JSON \`Op[]\` batch atomically
- \`undo\` / \`redo\` — undo or redo your (\`agent\`) latest batch without reverting Ryan's edits
- \`frame <t> [-o out.jpg]\` — save a rendered preview JPEG
- \`export [--wait]\` — render final mp4 to \`exports/\`

Add \`--json\` to any command for JSON output. Times \`<t>\`: frames (\`120\`), seconds (\`4.5s\`), or timecode (\`1:05.5\`).
`
}

function formatExportTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

// The engine atomically renames its hidden temporary file to this name on success.
const exportName = /^[a-z0-9-]+-\d{8}-\d{6}(?:-\d+)?\.mp4$/

function lastExport(dir: string): string | undefined {
  const folder = path.join(dir, "exports")
  if (!fs.existsSync(folder)) return
  let latest: string | undefined
  let newest = -1
  for (const name of fs.readdirSync(folder)) {
    if (!exportName.test(name)) continue
    const stat = fs.lstatSync(path.join(folder, name), { throwIfNoEntry: false })
    if (stat?.isFile() && stat.mtimeMs > newest) {
      latest = name
      newest = stat.mtimeMs
    }
  }
  return latest
}

function loadHistoryFromDisk(dir: string, maxPerAuthor: number): {
  undo: Record<Author, HistoryEntry[]>
  redo: Record<Author, HistoryEntry[]>
} {
  const empty = () => ({
    undo: { ryan: [] as HistoryEntry[], agent: [] as HistoryEntry[] },
    redo: { ryan: [] as HistoryEntry[], agent: [] as HistoryEntry[] },
  })
  const histPath = path.join(dir, "history.json")
  if (!fs.existsSync(histPath)) return empty()
  try {
    const raw = JSON.parse(fs.readFileSync(histPath, "utf8")) as Partial<PersistedHistory>
    const sanitizeList = (arr: unknown): HistoryEntry[] => {
      if (!Array.isArray(arr)) return []
      const cleaned: HistoryEntry[] = []
      for (const item of arr) {
        if (!item || typeof item !== "object") continue
        const rec = item as Partial<HistoryEntry>
        cleaned.push({
          inverse: Array.isArray(rec.inverse) ? rec.inverse : [],
          expectations: Array.isArray(rec.expectations) ? rec.expectations : [],
          removedMedia: Array.isArray(rec.removedMedia) ? rec.removedMedia : [],
          restoredMediaIds: Array.isArray(rec.restoredMediaIds) ? rec.restoredMediaIds : [],
        })
      }
      return cleaned.slice(-maxPerAuthor)
    }
    return {
      undo: {
        ryan: sanitizeList(raw.undo?.ryan),
        agent: sanitizeList(raw.undo?.agent),
      },
      redo: {
        ryan: sanitizeList(raw.redo?.ryan),
        agent: sanitizeList(raw.redo?.agent),
      },
    }
  } catch (err) {
    console.warn(`[splice] failed to load ${histPath}, starting with empty history:`, err)
    return empty()
  }
}

function collectReferencedMediaIds(
  project: Project,
  undoStacks: Record<Author, HistoryEntry[]>,
  redoStacks: Record<Author, HistoryEntry[]>,
): Set<string> {
  const ids = new Set<string>()
  for (const m of project.media) ids.add(m.id)
  for (const author of ["ryan", "agent"] as const) {
    for (const entry of undoStacks[author]) {
      for (const rm of entry.removedMedia) ids.add(rm.media.id)
    }
    for (const entry of redoStacks[author]) {
      for (const rm of entry.removedMedia) ids.add(rm.media.id)
    }
  }
  return ids
}

function extractMediaIdFromFilename(filename: string): string | null {
  if (filename.startsWith(".")) return null
  const dotIdx = filename.indexOf(".")
  const prefix = dotIdx > 0 ? filename.slice(0, dotIdx) : filename
  return /^m_[a-f0-9]+$/i.test(prefix) ? prefix : null
}

function gcUnreferencedMediaFiles(dir: string, referencedIds: ReadonlySet<string>): number {
  let deleted = 0
  for (const sub of ["media", "proxies"]) {
    const folder = path.join(dir, sub)
    if (!fs.existsSync(folder)) continue
    try {
      for (const name of fs.readdirSync(folder)) {
        const mid = extractMediaIdFromFilename(name)
        if (!mid) continue
        if (!referencedIds.has(mid)) {
          try {
            fs.unlinkSync(path.join(folder, name))
            deleted++
          } catch {}
        }
      }
    } catch {}
  }
  return deleted
}

export class ProjectStore {
  readonly homeDir: string
  readonly engine: EngineClient
  private readonly maxCacheBytes: number
  private readonly cacheOrphanMs: number
  private readonly fillAheadSec: number
  private readonly fillBehindSec: number
  private readonly historyMax: number

  private runtimes = new Map<string, ProjectRuntime>()
  private inFlightFrames = new Map<string, Promise<Uint8Array>>()

  constructor(engine: EngineClient, homeDir = getSpliceHome()) {
    this.homeDir = homeDir
    this.engine = engine
    this.maxCacheBytes = getCacheMaxBytes()
    this.cacheOrphanMs = getCacheOrphanMs()
    this.fillAheadSec = getFillAheadSec()
    this.fillBehindSec = getFillBehindSec()
    this.historyMax = getHistoryMax()

    fs.mkdirSync(this.homeDir, { recursive: true })

    // Reclaim unreferenced media/proxy files on startup (item 8c)
    this.gcAllProjectsOnStartup()
  }

  private gcAllProjectsOnStartup(): void {
    try {
      const entries = fs.readdirSync(this.homeDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue
        const dir = path.join(this.homeDir, entry.name)
        const pFile = path.join(dir, "project.json")
        if (!fs.existsSync(pFile)) continue
        try {
          const project = JSON.parse(fs.readFileSync(pFile, "utf8")) as Project
          const hist = loadHistoryFromDisk(dir, this.historyMax)
          const referenced = collectReferencedMediaIds(project, hist.undo, hist.redo)
          gcUnreferencedMediaFiles(dir, referenced)
        } catch {}
      }
    } catch {}
  }

  projectDir(id: string): string {
    validateProjectId(id)
    return path.join(this.homeDir, id)
  }

  listProjects(): ProjectSummary[] {
    if (!fs.existsSync(this.homeDir)) return []
    const entries = fs.readdirSync(this.homeDir, { withFileTypes: true })
    const results: ProjectSummary[] = []

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue
      const pFile = path.join(this.homeDir, entry.name, "project.json")
      if (!fs.existsSync(pFile)) continue
      try {
        const cached = this.runtimes.get(entry.name)
        const project: Project = cached
          ? cached.project
          : (JSON.parse(fs.readFileSync(pFile, "utf8")) as Project)
        const stat = fs.statSync(pFile)
        results.push({
          id: project.id,
          name: project.name,
          rev: project.rev,
          fps: project.fps,
          width: project.width,
          height: project.height,
          mediaCount: project.media.length,
          clipCount: project.clips.length,
          duration: safeProjectDuration(project),
          updatedAt: Math.round(stat.mtimeMs),
        })
      } catch {
        // Ignore malformed folders
      }
    }

    results.sort((a, b) => b.updatedAt - a.updatedAt)
    return results
  }

  async createProject(rawName?: string): Promise<Project> {
    const name = rawName && rawName.trim().length > 0 ? rawName.trim() : "Untitled"
    const now = new Date()
    const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
    const slug = slugify(name, "untitled")

    let id = ""
    let dir = ""
    for (let attempt = 0; attempt < 10; attempt++) {
      const suffix = crypto.randomBytes(2).toString("hex").slice(0, 3)
      id = `${dateStr}-${slug}-${suffix}`
      dir = path.join(this.homeDir, id)
      if (!fs.existsSync(dir)) break
    }

    fs.mkdirSync(path.join(dir, "media"), { recursive: true })
    fs.mkdirSync(path.join(dir, "proxies"), { recursive: true })
    fs.mkdirSync(path.join(dir, "cache", "frames"), { recursive: true })
    fs.mkdirSync(path.join(dir, "annotations"), { recursive: true })
    fs.mkdirSync(path.join(dir, "exports"), { recursive: true })

    const project: Project = {
      id,
      name,
      rev: 0,
      fps: 30,
      width: 1920,
      height: 1080,
      media: [],
      tracks: [
        { id: "V1", kind: "video", name: "V1", muted: false, gain: 0 },
        { id: "A1", kind: "audio", name: "A1", muted: false, gain: 0 },
      ],
      clips: [],
      annotations: [],
    }

    atomicWriteText(path.join(dir, "project.json"), JSON.stringify(project, null, 2) + "\n")
    fs.writeFileSync(path.join(dir, "oplog.jsonl"), "", "utf8")
    fs.writeFileSync(path.join(dir, "AGENTS.md"), makeProjectAgentsMd(id, name), "utf8")

    this.initRuntime(id, dir, project)
    return project
  }

  private loadCacheEntries(dir: string): { entries: Map<string, CacheEntry>; totalBytes: number } {
    const framesDir = path.join(dir, "cache", "frames")
    const indexPath = path.join(dir, "cache", "index.json")

    let persisted: PersistedCacheIndex["entries"] = {}
    if (fs.existsSync(indexPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8")) as Partial<PersistedCacheIndex>
        if (parsed.entries && typeof parsed.entries === "object") {
          persisted = parsed.entries
        }
      } catch {}
    }

    const entries = new Map<string, CacheEntry>()
    let totalBytes = 0
    if (fs.existsSync(framesDir)) {
      for (const file of fs.readdirSync(framesDir)) {
        if (!file.endsWith(".jpg")) continue
        const key = file.slice(0, -4)
        try {
          const st = fs.statSync(path.join(framesDir, file))
          const meta = persisted[key]
          entries.set(key, {
            size: st.size,
            atime: meta?.atime ?? Math.round(st.mtimeMs),
            orphanedSince: meta?.orphanedSince ?? null,
            motionFrame: meta?.motionFrame,
            ...(meta?.topVideo ? { topVideo: meta.topVideo } : {}),
            ...(meta?.isUniform !== undefined ? { isUniform: meta.isUniform } : {}),
          })
          totalBytes += st.size
        } catch {}
      }
    }
    return { entries, totalBytes }
  }

  private loadMediaOpaque(dir: string): Map<string, boolean> {
    const metaPath = path.join(dir, "proxies", ".media-meta.json")
    const map = new Map<string, boolean>()
    if (!fs.existsSync(metaPath)) return map
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<PersistedMediaMeta>
      if (parsed.opaque && typeof parsed.opaque === "object") {
        for (const [k, v] of Object.entries(parsed.opaque)) {
          if (typeof v === "boolean") map.set(k, v)
        }
      }
    } catch {}
    return map
  }

  private saveMediaOpaque(rt: ProjectRuntime): void {
    try {
      const proxiesDir = path.join(rt.dir, "proxies")
      fs.mkdirSync(proxiesDir, { recursive: true })
      const obj: Record<string, boolean> = {}
      for (const [k, v] of rt.mediaOpaque) obj[k] = v
      const payload: PersistedMediaMeta = { version: 1, opaque: obj }
      atomicWriteText(path.join(proxiesDir, ".media-meta.json"), JSON.stringify(payload))
    } catch {}
  }

  private refreshOpaqueSet(rt: ProjectRuntime): void {
    rt.opaqueVideoIds.clear()
    for (const [id, isOpaque] of rt.mediaOpaque) {
      if (isOpaque) rt.opaqueVideoIds.add(id)
    }
  }

  private warmMissingMediaOpacity(rt: ProjectRuntime): void {
    const missing = rt.project.media.filter(
      (m) => m.kind === "video" && !rt.mediaOpaque.has(m.id),
    )
    if (missing.length === 0) return

    void (async () => {
      let changed = false
      for (const m of missing) {
        const mediaPath = path.join(rt.dir, "media", m.file)
        const opaque = await probeVideoOpaque(mediaPath)
        rt.mediaOpaque.set(m.id, opaque)
        if (opaque) changed = true
      }
      this.refreshOpaqueSet(rt)
      this.saveMediaOpaque(rt)
      if (changed) {
        rt.cacheRev = -1
        this.broadcastCacheNow(rt)
      }
    })().catch(() => {})
  }

  private initRuntime(id: string, dir: string, project: Project): ProjectRuntime {
    const hist = loadHistoryFromDisk(dir, this.historyMax)
    const { entries, totalBytes } = this.loadCacheEntries(dir)
    const mediaOpaque = this.loadMediaOpaque(dir)
    const opaqueVideoIds = new Set<string>()
    for (const [mid, isOpaque] of mediaOpaque) {
      if (isOpaque) opaqueVideoIds.add(mid)
    }

    const rt: ProjectRuntime = {
      id,
      dir,
      project,
      lock: Promise.resolve(),
      undoStacks: hist.undo,
      redoStacks: hist.redo,
      wsClients: new Set(),
      playhead: 0,
      mediaOpaque,
      opaqueVideoIds,
      mediaById: new Map(project.media.map((m) => [m.id, m])),
      mediaByIdRev: project.rev,
      recentFrames: new Map(),
      cacheEntries: entries,
      totalCacheBytes: totalBytes,
      cacheRev: -1,
      cachedRanges: [],
      cacheDirty: false,
      lastCacheBroadcast: 0,
      cacheBroadcastTimer: null,
      cacheIndexSaveTimer: null,
      orphanSweepTimer: null,
      fillerRunning: false,
      exportStatus: { state: "idle", done: 0, total: 0 },
      exportPollTimer: null,
    }
    this.runtimes.set(id, rt)

    // Periodic orphan frame sweep
    const sweepInterval = Math.min(60_000, Math.max(1000, Math.floor(this.cacheOrphanMs / 2)))
    rt.orphanSweepTimer = setInterval(() => {
      try {
        this.recomputeCacheRanges(rt)
        const evicted = this.evictExpiredOrphans(rt)
        if (evicted > 0) {
          this.scheduleCacheIndexSave(rt)
          this.scheduleCacheBroadcast(rt)
        }
      } catch (err) {
        console.error(`[splice] orphan cache sweep error (${id}):`, err)
      }
    }, sweepInterval)

    this.warmMissingMediaOpacity(rt)
    return rt
  }

  private getRuntime(id: string): ProjectRuntime {
    validateProjectId(id)
    const existing = this.runtimes.get(id)
    if (existing) return existing

    const dir = path.join(this.homeDir, id)
    const pFile = path.join(dir, "project.json")
    if (!fs.existsSync(pFile)) {
      throw new NotFoundError(`Project "${id}" not found`)
    }
    const project = JSON.parse(fs.readFileSync(pFile, "utf8")) as Project
    const rt = this.initRuntime(id, dir, project)
    this.migrateLinkedAudio(rt)
    this.syncAgentsMd(rt)
    return rt
  }

  /**
   * Idempotent migration on project load: split any unlinked video-track clip whose
   * media has audio into a linked video + audio clip pair in a single oplog batch by "agent".
   */
  private migrateLinkedAudio(rt: ProjectRuntime): void {
    try {
      const project = rt.project
      const trackById = new Map(project.tracks.map((t) => [t.id, t]))
      const mediaById = new Map(project.media.map((m) => [m.id, m]))

      const toMigrate = project.clips.filter((c) => {
        if (c.link) return false
        const track = trackById.get(c.track)
        if (!track || track.kind !== "video" || track.locked) return false
        const media = mediaById.get(c.media)
        return Boolean(media && media.hasAudio)
      })

      if (toMigrate.length === 0) return

      const parseTrackNum = (id: string): number => {
        const m = id.match(/(\d+)$/)
        return m ? Number.parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER
      }

      const usedTrackIds = new Set(project.tracks.map((t) => t.id))
      const audioTrackIds = project.tracks
        .filter((t) => t.kind === "audio" && !t.locked)
        .map((t) => t.id)
        .sort((a, b) => parseTrackNum(a) - parseTrackNum(b))

      const intervalsByTrack = new Map<string, Array<[number, number]>>()
      for (const tid of audioTrackIds) intervalsByTrack.set(tid, [])
      for (const c of project.clips) {
        const list = intervalsByTrack.get(c.track)
        if (list) list.push([c.start, c.start + c.dur])
      }

      const ops: Op[] = []

      const allocAudioTrack = (start: number, end: number): string => {
        for (const tid of audioTrackIds) {
          const list = intervalsByTrack.get(tid)!
          const overlaps = list.some(([s, e]) => start < e && s < end)
          if (!overlaps) {
            list.push([start, end])
            return tid
          }
        }
        let n = 1
        while (usedTrackIds.has(`A${n}`)) n++
        const newId = `A${n}`
        usedTrackIds.add(newId)
        audioTrackIds.push(newId)
        audioTrackIds.sort((a, b) => parseTrackNum(a) - parseTrackNum(b))
        intervalsByTrack.set(newId, [[start, end]])
        ops.push({
          op: "track.add",
          track: { id: newId, kind: "audio", name: newId, muted: false, gain: 0 },
        })
        return newId
      }

      for (const c of toMigrate) {
        const linkId = genId("l")
        const audioClipId = genId("c")
        const audioTrack = allocAudioTrack(c.start, c.start + c.dur)

        ops.push({
          op: "clip.set",
          id: c.id,
          patch: {
            link: linkId,
            gain: 0,
            fadeIn: 0,
            fadeOut: 0,
            muted: false,
          },
        })
        ops.push({
          op: "clip.add",
          clip: {
            id: audioClipId,
            track: audioTrack,
            media: c.media,
            start: c.start,
            in: c.in,
            dur: c.dur,
            gain: c.gain,
            fadeIn: c.fadeIn,
            fadeOut: c.fadeOut,
            muted: c.muted,
            link: linkId,
          },
        })
      }

      const res = applyBatch(project, ops)
      this.commitState(rt, res.project, rt.undoStacks, rt.redoStacks, {
        by: "agent",
        ops: res.resolvedOps,
        historyChanged: false,
      })
    } catch (err) {
      console.error(`[splice] linked-audio migration failed (${rt.id}):`, err)
    }
  }

  private syncAgentsMd(rt: ProjectRuntime): void {
    try {
      const desired = makeProjectAgentsMd(rt.project.id, rt.project.name)
      const agentsPath = path.join(rt.dir, "AGENTS.md")
      let current = ""
      try {
        current = fs.readFileSync(agentsPath, "utf8")
      } catch {}
      if (current !== desired) {
        atomicWriteText(agentsPath, desired)
      }
    } catch (err) {
      console.error(`[splice] failed to sync AGENTS.md (${rt.id}):`, err)
    }
  }

  ensureProjectAgentsMd(id: string): void {
    const rt = this.getRuntime(id)
    this.syncAgentsMd(rt)
  }

  async getProject(id: string): Promise<Project> {
    return this.getRuntime(id).project
  }

  private async withLock<T>(rt: ProjectRuntime, fn: () => Promise<T> | T): Promise<T> {
    const prev = rt.lock
    let release!: () => void
    rt.lock = new Promise<void>((r) => {
      release = r
    })
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  private writeHistory(
    dir: string,
    undoStacks: Record<Author, HistoryEntry[]>,
    redoStacks: Record<Author, HistoryEntry[]>,
  ): void {
    const payload: PersistedHistory = {
      version: 1,
      undo: undoStacks,
      redo: redoStacks,
    }
    atomicWriteText(path.join(dir, "history.json"), JSON.stringify(payload))
  }

  private commitState(
    rt: ProjectRuntime,
    nextProject: Project,
    nextUndo: Record<Author, HistoryEntry[]>,
    nextRedo: Record<Author, HistoryEntry[]>,
    meta?: { by?: Author; ops?: Op[]; historyChanged?: boolean; droppedRemovedMedia?: boolean },
  ): Project {
    const stamped: Project = { ...nextProject, rev: rt.project.rev + 1 }

    // Persist atomically BEFORE mutating in-memory state.
    atomicWriteText(
      path.join(rt.dir, "project.json"),
      JSON.stringify(stamped, null, 2) + "\n",
    )

    if (meta?.historyChanged) {
      this.writeHistory(rt.dir, nextUndo, nextRedo)
    }

    if (meta?.by && meta?.ops) {
      const logEntry = {
        rev: stamped.rev,
        author: meta.by,
        ops: meta.ops,
        time: Date.now(),
      }
      fs.appendFileSync(path.join(rt.dir, "oplog.jsonl"), JSON.stringify(logEntry) + "\n", "utf8")
    }

    // Keep the prior scene of each material batch for frame-accurate review.
    const before = rt.project
    const reviewOnly = meta?.ops?.length && meta.ops.every((op) => op.op.startsWith("annotation."))
    const sameCache = reviewOnly && rt.cacheRev === before.rev
    rt.project = stamped
    rt.undoStacks = nextUndo
    rt.redoStacks = nextRedo
    rt.cacheRev = sameCache ? stamped.rev : -1

    if (meta?.by && meta.ops && !reviewOnly) {
      try {
        const cut = describeCut(before, stamped, meta.ops, meta.by)
        if (cut) recordCut(rt.dir, before, cut)
      } catch (error) {
        console.error(`[splice] could not save prior cut for ${rt.id}:`, error)
      }
    }

    // Post-commit side effects must NEVER throw back and poison the response.
    try {
      if (meta?.droppedRemovedMedia) {
        const referenced = collectReferencedMediaIds(stamped, nextUndo, nextRedo)
        gcUnreferencedMediaFiles(rt.dir, referenced)
      }
      this.recomputeCacheRanges(rt)

      const stateMsg: ServerMsg = {
        type: "state",
        project: stamped,
        ...(meta?.by ? { by: meta.by } : {}),
        ...(meta?.ops ? { ops: meta.ops } : {}),
      }
      this.broadcast(rt, stateMsg)
      this.broadcastCacheNow(rt)

      if (!reviewOnly) this.engine.scheduleLoad(rt.dir, stamped)
      this.kickFiller(rt)
    } catch (err) {
      console.error(`[splice] post-commit side effect error (${rt.id}):`, err)
    }

    return stamped
  }

  async applyOps(id: string, author: Author, ops: Op[], baseRev?: number, dryRun = false): Promise<Project> {
    if (author !== "ryan" && author !== "agent") {
      throw new OpError(`author must be "ryan" or "agent"`)
    }
    if (!Array.isArray(ops) || ops.length === 0) {
      throw new OpError("ops must be a non-empty array")
    }

    const rt = this.getRuntime(id)
    return this.withLock(rt, () => {
      if (baseRev !== undefined && baseRev !== rt.project.rev) {
        throw new ConflictError(`Stale edit: expected revision ${baseRev}, now at ${rt.project.rev}. Refresh the project before retrying.`)
      }
      const res = applyBatch(rt.project, ops)
      if (dryRun) return res.project

      const entry: HistoryEntry = {
        inverse: res.inverse,
        expectations: res.expectations,
        removedMedia: res.removedMedia,
        restoredMediaIds: [],
      }

      const nextAuthorUndo = [...rt.undoStacks[author], entry]
      let droppedRemovedMedia = rt.redoStacks[author].some((e) => e.removedMedia.length > 0)
      if (nextAuthorUndo.length > this.historyMax) {
        const dropped = nextAuthorUndo.splice(0, nextAuthorUndo.length - this.historyMax)
        if (dropped.some((e) => e.removedMedia.length > 0)) {
          droppedRemovedMedia = true
        }
      }

      const nextUndo: Record<Author, HistoryEntry[]> = {
        ...rt.undoStacks,
        [author]: nextAuthorUndo,
      }
      const nextRedo: Record<Author, HistoryEntry[]> = {
        ...rt.redoStacks,
        [author]: [],
      }

      return this.commitState(rt, res.project, nextUndo, nextRedo, {
        by: author,
        ops: res.resolvedOps,
        historyChanged: true,
        droppedRemovedMedia,
      })
    })
  }

  private applyHistoryEntry(
    rt: ProjectRuntime,
    entry: HistoryEntry,
    action: "undo" | "redo",
  ): {
    project: Project
    appliedOps: Op[]
    nextEntry: HistoryEntry
  } {
    // Verify field-level expectations first (item 4): never overwrite newer changes silently.
    verifyExpectations(rt.project, entry.expectations, action)

    let working: Project = rt.project
    const restoredNow: string[] = []

    // Restore media items removed by media.remove at their original bin indices (item 13).
    if (entry.removedMedia.length > 0) {
      const media = [...working.media]
      for (let i = entry.removedMedia.length - 1; i >= 0; i--) {
        const { media: m, index } = entry.removedMedia[i]
        if (media.some((existing) => existing.id === m.id)) {
          throw new ConflictError(`Cannot ${action}: media "${m.id}" already exists`)
        }
        const insertAt = Math.max(0, Math.min(index, media.length))
        media.splice(insertAt, 0, { ...m })
        restoredNow.push(m.id)
      }
      working = { ...working, media }
    }

    let res: ReturnType<typeof applyBatch>
    try {
      res = applyBatch(working, entry.inverse)
    } catch (err) {
      if (err instanceof OpError) {
        throw new ConflictError(`Conflict reverting changes: ${err.message}`)
      }
      throw err
    }

    let finalProject = res.project
    const removedNow: RemovedMediaEntry[] = [...res.removedMedia]

    // If the entry previously restored media, reversing it removes those media items again
    if (entry.restoredMediaIds.length > 0) {
      const nextMedia = [...finalProject.media]
      for (const mid of entry.restoredMediaIds) {
        const usedBy = finalProject.clips.find((c) => c.media === mid)
        if (usedBy) {
          throw new ConflictError(
            `Cannot ${action}: media "${mid}" is now used by clip "${usedBy.id}"`,
          )
        }
        const idx = nextMedia.findIndex((x) => x.id === mid)
        if (idx === -1) {
          throw new ConflictError(`Cannot ${action}: media "${mid}" no longer exists`)
        }
        const [removed] = nextMedia.splice(idx, 1)
        removedNow.push({ media: { ...removed }, index: idx })
      }
      finalProject = { ...finalProject, media: nextMedia }
    }

    return {
      project: finalProject,
      appliedOps: res.resolvedOps,
      nextEntry: {
        inverse: res.inverse,
        expectations: res.expectations,
        removedMedia: removedNow,
        restoredMediaIds: restoredNow,
      },
    }
  }

  async undo(id: string, author: Author): Promise<Project> {
    if (author !== "ryan" && author !== "agent") {
      throw new OpError(`author must be "ryan" or "agent"`)
    }
    const rt = this.getRuntime(id)
    return this.withLock(rt, () => {
      const stack = rt.undoStacks[author]
      if (stack.length === 0) {
        throw new ConflictError(`Nothing to undo for "${author}"`)
      }
      const entry = stack[stack.length - 1]
      const { project, appliedOps, nextEntry } = this.applyHistoryEntry(rt, entry, "undo")

      const nextAuthorUndo = stack.slice(0, -1)
      const nextAuthorRedo = [...rt.redoStacks[author], nextEntry]
      let droppedRemovedMedia = false
      if (nextAuthorRedo.length > this.historyMax) {
        const dropped = nextAuthorRedo.splice(0, nextAuthorRedo.length - this.historyMax)
        if (dropped.some((e) => e.removedMedia.length > 0)) droppedRemovedMedia = true
      }

      const nextUndo = { ...rt.undoStacks, [author]: nextAuthorUndo }
      const nextRedo = { ...rt.redoStacks, [author]: nextAuthorRedo }
      return this.commitState(rt, project, nextUndo, nextRedo, {
        by: author,
        ops: appliedOps,
        historyChanged: true,
        droppedRemovedMedia,
      })
    })
  }

  async redo(id: string, author: Author): Promise<Project> {
    if (author !== "ryan" && author !== "agent") {
      throw new OpError(`author must be "ryan" or "agent"`)
    }
    const rt = this.getRuntime(id)
    return this.withLock(rt, () => {
      const stack = rt.redoStacks[author]
      if (stack.length === 0) {
        throw new ConflictError(`Nothing to redo for "${author}"`)
      }
      const entry = stack[stack.length - 1]
      const { project, appliedOps, nextEntry } = this.applyHistoryEntry(rt, entry, "redo")

      const nextAuthorRedo = stack.slice(0, -1)
      const nextAuthorUndo = [...rt.undoStacks[author], nextEntry]
      let droppedRemovedMedia = false
      if (nextAuthorUndo.length > this.historyMax) {
        const dropped = nextAuthorUndo.splice(0, nextAuthorUndo.length - this.historyMax)
        if (dropped.some((e) => e.removedMedia.length > 0)) droppedRemovedMedia = true
      }

      const nextUndo = { ...rt.undoStacks, [author]: nextAuthorUndo }
      const nextRedo = { ...rt.redoStacks, [author]: nextAuthorRedo }
      return this.commitState(rt, project, nextUndo, nextRedo, {
        by: author,
        ops: appliedOps,
        historyChanged: true,
        droppedRemovedMedia,
      })
    })
  }

  async importLocalFile(id: string, srcPath: string): Promise<{ media: Media[]; project: Project }> {
    const resolved = path.resolve(srcPath)
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new OpError(`File not found: "${srcPath}"`)
    }
    return this.importSources(id, [
      {
        originalName: path.basename(resolved),
        writeTo: async (dest) => {
          fs.copyFileSync(resolved, dest)
        },
      },
    ])
  }

  async importStreamedFiles(
    id: string,
    parts: StreamedFilePart[],
  ): Promise<{ media: Media[]; project: Project }> {
    if (parts.length === 0) {
      throw new OpError('Multipart upload requires at least one "file" field')
    }
    try {
      return await this.importSources(
        id,
        parts.map((part) => ({
          originalName: part.filename,
          writeTo: async (dest) => {
            moveOrCopyFile(part.tempPath, dest)
          },
        })),
      )
    } finally {
      for (const p of parts) {
        try {
          if (fs.existsSync(p.tempPath)) fs.unlinkSync(p.tempPath)
        } catch {}
      }
    }
  }

  private async importSources(
    id: string,
    sources: Array<{ originalName: string; writeTo: (dest: string) => Promise<void> }>,
  ): Promise<{ media: Media[]; project: Project }> {
    const rt = this.getRuntime(id)
    const mediaDir = path.join(rt.dir, "media")
    const proxiesDir = path.join(rt.dir, "proxies")
    fs.mkdirSync(mediaDir, { recursive: true })
    fs.mkdirSync(proxiesDir, { recursive: true })

    const staged: Array<{
      mid: string
      originalName: string
      storedFile: string
      probe: Awaited<ReturnType<typeof ffprobeFile>>
    }> = []

    for (const src of sources) {
      const mid = genId("m")
      const rawExt = path.extname(src.originalName).toLowerCase()
      const safeExt = /^\.[a-z0-9]{1,10}$/.test(rawExt) ? rawExt : ""
      const storedFile = `${mid}${safeExt}`
      const destPath = path.join(mediaDir, storedFile)

      await src.writeTo(destPath)

      let probe: Awaited<ReturnType<typeof ffprobeFile>>
      try {
        probe = await ffprobeFile(destPath)
      } catch (err) {
        try {
          fs.unlinkSync(destPath)
        } catch {}
        throw err
      }

      writeMediaInfo(
        path.join(proxiesDir, `${mid}.info.json`),
        buildMediaInfoFromProbe(destPath, probe, Date.now()),
      )

      if (probe.hasAudio) {
        const proxyPath = path.join(proxiesDir, `${mid}.m4a`)
        const peaksPath = path.join(proxiesDir, `${mid}.peaks.json`)
        await Promise.all([
          generateAudioProxy(destPath, proxyPath, probe.audioStreamCount),
          generatePeaks(destPath, peaksPath, probe.audioStreamCount),
        ])
      }

      staged.push({ mid, originalName: src.originalName, storedFile, probe })
    }

    return this.withLock(rt, () => {
      let next: Project = { ...rt.project, media: [...rt.project.media] }
      const added: Media[] = []

      for (const item of staged) {
        const isFirstVideoWithNoClips =
          item.probe.kind === "video" &&
          next.clips.length === 0 && !next.motion?.length &&
          !next.media.some((m) => m.kind === "video")

        if (isFirstVideoWithNoClips) {
          const prevFps = next.fps
          if (item.probe.fps && item.probe.fps > 0) next.fps = item.probe.fps
          if (item.probe.width && item.probe.width > 0) next.width = item.probe.width
          if (item.probe.height && item.probe.height > 0) next.height = item.probe.height

          if (next.fps !== prevFps) {
            next.media = next.media.map((m) =>
              m.kind === "image" ? m : { ...m, frames: Math.round(m.seconds * next.fps) },
            )
          }
        }

        const frames =
          item.probe.kind === "image" ? 0 : Math.round(item.probe.seconds * next.fps)

        const mediaItem: Media = {
          id: item.mid,
          name: item.originalName,
          file: item.storedFile,
          kind: item.probe.kind,
          frames,
          seconds: item.probe.seconds,
          ...(item.probe.width !== undefined ? { width: item.probe.width } : {}),
          ...(item.probe.height !== undefined ? { height: item.probe.height } : {}),
          ...(item.probe.fps !== undefined ? { fps: item.probe.fps } : {}),
          hasAudio: item.probe.hasAudio,
        }

        if (item.probe.kind === "video") {
          rt.mediaOpaque.set(item.mid, item.probe.opaqueVideo)
        }

        next.media.push(mediaItem)
        added.push(mediaItem)
      }

      this.refreshOpaqueSet(rt)
      this.saveMediaOpaque(rt)

      const project = this.commitState(rt, next, rt.undoStacks, rt.redoStacks)
      return { media: added, project }
    })
  }

  async getThumbPath(id: string, mid: string, frame: number): Promise<string> {
    const rt = this.getRuntime(id)
    const media = rt.project.media.find((m) => m.id === mid)
    if (!media) throw new NotFoundError(`Unknown media id "${mid}"`)
    if (media.kind === "audio") {
      throw new NotFoundError(`Audio media "${mid}" has no thumbnails`)
    }
    return getOrGenerateThumb(rt.dir, media, rt.project.fps, frame)
  }

  // --- Sparse frame cache, LRU eviction, orphan GC & playhead-window filler ---

  private scheduleCacheIndexSave(rt: ProjectRuntime): void {
    if (rt.cacheIndexSaveTimer) return
    rt.cacheIndexSaveTimer = setTimeout(() => {
      rt.cacheIndexSaveTimer = null
      this.saveCacheIndexNow(rt)
    }, 1000)
  }

  private saveCacheIndexNow(rt: ProjectRuntime): void {
    try {
      const cacheDir = path.join(rt.dir, "cache")
      fs.mkdirSync(cacheDir, { recursive: true })
      const out: PersistedCacheIndex = { version: 1, entries: {} }
      for (const [k, e] of rt.cacheEntries) {
        out.entries[k] = {
          atime: e.atime,
          orphanedSince: e.orphanedSince,
          motionFrame: e.motionFrame,
          ...(e.topVideo ? { topVideo: e.topVideo } : {}),
          ...(e.isUniform !== undefined ? { isUniform: e.isUniform } : {}),
        }
      }
      atomicWriteText(path.join(cacheDir, "index.json"), JSON.stringify(out))
    } catch {}
  }

  private recomputeCacheRanges(rt: ProjectRuntime): void {
    if (rt.cacheRev === rt.project.rev) return

    const total = safeProjectDuration(rt.project)
    const now = Date.now()

    if (total === 0 || rt.cacheEntries.size === 0) {
      rt.cachedRanges = []
      rt.cacheRev = rt.project.rev
      for (const entry of rt.cacheEntries.values()) {
        if (entry.orphanedSince === null) entry.orphanedSince = now
      }
      return
    }

    const mediaById = new Map<string, Media>()
    for (const m of rt.project.media) mediaById.set(m.id, m)

    const videoTrackIds = new Set(
      rt.project.tracks.filter((t) => t.kind === "video" && !t.hidden).map((t) => t.id),
    )

    const clipsByMedia = new Map<string, Clip[]>()
    const boundarySet = new Set<number>([0, total])

    for (const c of rt.project.clips) {
      if (!videoTrackIds.has(c.track)) continue
      if (!Number.isFinite(c.start) || !Number.isFinite(c.dur) || c.dur <= 0 || c.start < 0) continue
      const s = Math.max(0, Math.min(total, Math.floor(c.start)))
      const e = Math.max(0, Math.min(total, Math.floor(c.start + c.dur)))
      if (e <= s) continue
      boundarySet.add(s)
      boundarySet.add(e)
      let list = clipsByMedia.get(c.media)
      if (!list) {
        list = []
        clipsByMedia.set(c.media, list)
      }
      list.push(c)
    }

    for (const m of rt.project.motion ?? []) {
      if (m.hidden) continue
      boundarySet.add(m.start)
      boundarySet.add(m.start + m.dur)
    }

    const referencedKeys = new Set<string>()
    const intervals: Ranges = []

    // Pass 1: uniform segments (blank or still-image-only) — O(clips), independent of timeline length
    const boundaries = Array.from(boundarySet).sort((a, b) => a - b)
    for (let i = 0; i < boundaries.length - 1; i++) {
      const a = boundaries[i]
      const b = boundaries[i + 1]
      if (b <= a) continue
      const info = computeFrameInfo(
        rt.project,
        a,
        PREVIEW_SCALE,
        PREVIEW_QUALITY,
        rt.opaqueVideoIds,
        mediaById,
      )
      if (info.isUniform && rt.cacheEntries.has(info.key)) {
        referencedKeys.add(info.key)
        intervals.push([a, b - 1])
      }
    }

    // Pass 2: video-bearing cached keys — O(cachedEntries), independent of timeline length
    let hasUnknownEntries = false
    for (const [key, entry] of rt.cacheEntries) {
      if (entry.topVideo) {
        const [mid, srcFrame] = entry.topVideo
        const candidates = clipsByMedia.get(mid)
        if (!candidates) continue
        for (const c of candidates) {
          const f = c.start + (srcFrame - c.in)
          if (f >= c.start && f < c.start + c.dur && f >= 0 && f < total) {
            const actualKey = computeFrameKey(
              rt.project,
              f,
              PREVIEW_SCALE,
              PREVIEW_QUALITY,
              rt.opaqueVideoIds,
              mediaById,
            )
            if (actualKey === key) {
              referencedKeys.add(key)
              intervals.push([f, f])
            }
          }
        }
      } else if (entry.motionFrame !== undefined) {
        const f = entry.motionFrame
        if (f < total && computeFrameKey(rt.project, f, PREVIEW_SCALE, PREVIEW_QUALITY, rt.opaqueVideoIds, mediaById) === key) {
          referencedKeys.add(key)
          intervals.push([f, f])
        }
      } else if (entry.isUniform === undefined) {
        hasUnknownEntries = true
      }
    }

    // Fallback for legacy disk cache files lacking index.json metadata: scan only the playhead window
    if (hasUnknownEntries) {
      const ahead = Math.round(this.fillAheadSec * rt.project.fps)
      const behind = Math.round(this.fillBehindSec * rt.project.fps)
      const anchor = Math.max(0, Math.min(rt.playhead, total - 1))
      const winStart = Math.max(0, anchor - behind)
      const winEnd = Math.min(total - 1, anchor + ahead)
      for (let f = winStart; f <= winEnd; f++) {
        const info = computeFrameInfo(
          rt.project,
          f,
          PREVIEW_SCALE,
          PREVIEW_QUALITY,
          rt.opaqueVideoIds,
          mediaById,
        )
        const entry = rt.cacheEntries.get(info.key)
        if (entry) {
          entry.topVideo = info.topVideo
          entry.motionFrame = info.motionFrame
          entry.isUniform = info.isUniform
          referencedKeys.add(info.key)
          intervals.push([f, f])
        }
      }
    }

    // Track orphan timestamps
    let metaChanged = false
    for (const [key, entry] of rt.cacheEntries) {
      if (referencedKeys.has(key)) {
        if (entry.orphanedSince !== null) {
          entry.orphanedSince = null
          metaChanged = true
        }
      } else if (entry.orphanedSince === null) {
        entry.orphanedSince = now
        metaChanged = true
      }
    }
    if (metaChanged) {
      this.scheduleCacheIndexSave(rt)
    }

    rt.cachedRanges = mergeRanges(intervals)
    rt.cacheRev = rt.project.rev
  }

  private deleteCacheKey(rt: ProjectRuntime, key: string): boolean {
    const entry = rt.cacheEntries.get(key)
    if (!entry) return false
    rt.cacheEntries.delete(key)
    rt.totalCacheBytes = Math.max(0, rt.totalCacheBytes - entry.size)
    try {
      fs.unlinkSync(path.join(rt.dir, "cache", "frames", `${key}.jpg`))
    } catch {}
    rt.cacheRev = -1
    return true
  }

  private evictExpiredOrphans(rt: ProjectRuntime, protectedKey?: string): number {
    const now = Date.now()
    let removed = 0
    for (const [key, entry] of Array.from(rt.cacheEntries.entries())) {
      if (key === protectedKey) continue
      if (entry.orphanedSince !== null && now - entry.orphanedSince >= this.cacheOrphanMs) {
        if (this.deleteCacheKey(rt, key)) removed++
      }
    }
    return removed
  }

  private evictCacheIfNeeded(rt: ProjectRuntime, protectedKey?: string): boolean {
    let changed = false
    if (this.evictExpiredOrphans(rt, protectedKey) > 0) {
      changed = true
    }

    if (rt.totalCacheBytes > this.maxCacheBytes) {
      // Sort candidates: orphaned entries first, then oldest atime (LRU)
      const candidates = Array.from(rt.cacheEntries.entries())
        .filter(([k]) => k !== protectedKey)
        .sort(([, a], [, b]) => {
          const aOrph = a.orphanedSince !== null ? 0 : 1
          const bOrph = b.orphanedSince !== null ? 0 : 1
          if (aOrph !== bOrph) return aOrph - bOrph
          return a.atime - b.atime
        })

      for (const [key] of candidates) {
        if (rt.totalCacheBytes <= this.maxCacheBytes) break
        if (this.deleteCacheKey(rt, key)) changed = true
      }
    }

    if (changed) {
      this.recomputeCacheRanges(rt)
      this.scheduleCacheIndexSave(rt)
      this.scheduleCacheBroadcast(rt)
    }
    return changed
  }

  private getCacheSnapshot(rt: ProjectRuntime): { cached: Ranges; total: number } {
    this.recomputeCacheRanges(rt)
    return {
      cached: rt.cachedRanges,
      total: safeProjectDuration(rt.project),
    }
  }

  private getMediaMap(rt: ProjectRuntime): Map<string, Media> {
    if (rt.mediaByIdRev !== rt.project.rev) {
      rt.mediaById = new Map(rt.project.media.map((m) => [m.id, m]))
      rt.mediaByIdRev = rt.project.rev
    }
    return rt.mediaById
  }

  private recordCachedFrame(
    rt: ProjectRuntime,
    key: string,
    size: number,
    meta: { topVideo?: [string, number]; motionFrame?: number; isUniform: boolean },
    renderedFrame?: number,
    snapshotRev?: number,
  ): void {
    const now = Date.now()
    const existing = rt.cacheEntries.get(key)
    if (existing) {
      rt.totalCacheBytes = Math.max(0, rt.totalCacheBytes - existing.size) + size
      existing.size = size
      existing.atime = now
      existing.orphanedSince = null
      existing.topVideo = meta.topVideo
      existing.motionFrame = meta.motionFrame
      existing.isUniform = meta.isUniform
    } else {
      rt.cacheEntries.set(key, {
        size,
        atime: now,
        orphanedSince: null,
        topVideo: meta.topVideo,
        motionFrame: meta.motionFrame,
        isUniform: meta.isUniform,
      })
      rt.totalCacheBytes += size
    }

    // Fast O(ranges) incremental merge during playback instead of recomputing all ranges
    if (
      renderedFrame !== undefined &&
      snapshotRev === rt.project.rev &&
      rt.cacheRev === rt.project.rev &&
      !meta.isUniform
    ) {
      rt.cachedRanges = mergeRanges([...rt.cachedRanges, [renderedFrame, renderedFrame]])
    } else {
      rt.cacheRev = -1
    }

    this.evictCacheIfNeeded(rt, key)
    this.scheduleCacheIndexSave(rt)
    this.scheduleCacheBroadcast(rt)
  }

  private broadcastCacheNow(rt: ProjectRuntime): void {
    if (rt.cacheBroadcastTimer) {
      clearTimeout(rt.cacheBroadcastTimer)
      rt.cacheBroadcastTimer = null
    }
    rt.cacheDirty = false
    rt.lastCacheBroadcast = Date.now()
    if (rt.wsClients.size === 0) return
    const { cached, total } = this.getCacheSnapshot(rt)
    this.broadcast(rt, { type: "cache", cached, total })
  }

  private scheduleCacheBroadcast(rt: ProjectRuntime): void {
    if (rt.wsClients.size === 0) return
    rt.cacheDirty = true
    const elapsed = Date.now() - rt.lastCacheBroadcast
    if (elapsed >= 250) {
      this.broadcastCacheNow(rt)
      return
    }
    if (!rt.cacheBroadcastTimer) {
      rt.cacheBroadcastTimer = setTimeout(() => {
        rt.cacheBroadcastTimer = null
        if (rt.cacheDirty) {
          this.broadcastCacheNow(rt)
        }
      }, 250 - elapsed)
    }
  }

  async getFrame(
    id: string,
    frame: number,
    beforeRev?: number,
    take?: string,
  ): Promise<{ bytes?: Uint8Array; filePath?: string; key: string; fromCache: boolean }> {
    const rt = this.getRuntime(id)
    const maxFrames = maxTimelineFrames(rt.project.fps)
    if (!Number.isSafeInteger(frame) || frame < 0 || frame > maxFrames) {
      throw new OpError(`Frame number must be an integer between 0 and ${maxFrames}`)
    }
    let snapshot = beforeRev === undefined ? rt.project : previousCut(rt.dir, beforeRev)
    if (take !== undefined) {
      if (beforeRev !== undefined) throw new OpError("Choose a take or a prior cut, not both")
      const layer = snapshot.motion?.find((m) => m.id === take)
      if (!layer?.take || !layer.note) throw new NotFoundError("Unknown take layer")
      // Keep the temporary scene out of the live render group and cache
      // coverage. Its JPEG key is reusable if the reviewer selects this take.
      snapshot = {
        ...withTake(snapshot, layer.note, layer.take), id: `${id}:take:${layer.id}`,
      }
    }
    const mediaById = beforeRev === undefined ? this.getMediaMap(rt) : undefined
    const info = computeFrameInfo(
      snapshot,
      frame,
      PREVIEW_SCALE,
      PREVIEW_QUALITY,
      rt.opaqueVideoIds,
      mediaById,
    )

    // 1. Check in-memory staging buffer (frame rendered & currently flushing asynchronously to disk)
    const recent = rt.recentFrames.get(info.key)
    if (recent) {
      const entry = rt.cacheEntries.get(info.key)
      if (entry) entry.atime = Date.now()
      return { bytes: recent, key: info.key, fromCache: true }
    }

    // 2. Fast cache hit path: check in-memory index first, serve zero-copy Bun.file
    const cachePath = path.join(rt.dir, "cache", "frames", `${info.key}.jpg`)
    const indexed = rt.cacheEntries.get(info.key)
    if (indexed) {
      indexed.atime = Date.now()
      indexed.orphanedSince = null
      this.scheduleCacheIndexSave(rt)
      return { filePath: cachePath, key: info.key, fromCache: true }
    }
    if (fs.existsSync(cachePath)) {
      const st = fs.statSync(cachePath)
      this.recordCachedFrame(
        rt,
        info.key,
        st.size,
        { topVideo: info.topVideo, motionFrame: info.motionFrame, isUniform: info.isUniform },
        frame,
        snapshot.id === rt.id ? snapshot.rev : -1,
      )
      return { filePath: cachePath, key: info.key, fromCache: true }
    }

    // 3. Cache miss: render via engine concurrently; disk write happens off the response hot path
    const bytes = await this.renderAndCacheFrame(rt, snapshot, frame, info, 0)
    return { bytes, key: info.key, fromCache: false }
  }

  private renderAndCacheFrame(
    rt: ProjectRuntime,
    snapshot: Project,
    frame: number,
    info: { key: string; topVideo?: [string, number]; motionFrame?: number; isUniform: boolean },
    priority: 0 | 1,
  ): Promise<Uint8Array> {
    const flightKey = `${rt.id}:${info.key}`
    const existing = this.inFlightFrames.get(flightKey)
    if (existing) return existing

    const cachePath = path.join(rt.dir, "cache", "frames", `${info.key}.jpg`)
    const task = (async () => {
      try {
        const bytes = await this.engine.renderFrame(
          rt.dir,
          snapshot,
          frame,
          priority,
          PREVIEW_SCALE,
          PREVIEW_QUALITY,
        )

        // Stage bytes in memory so immediate repeat hits succeed without blocking response on disk I/O
        rt.recentFrames.set(info.key, bytes)

        const persistTask = (async () => {
          try {
            const tmpPath = `${cachePath}.${crypto.randomBytes(4).toString("hex")}.tmp`
            await Bun.write(tmpPath, bytes)
            await fs.promises.rename(tmpPath, cachePath)
            this.recordCachedFrame(
              rt,
              info.key,
              bytes.byteLength,
              { topVideo: info.topVideo, motionFrame: info.motionFrame, isUniform: info.isUniform },
              frame,
              snapshot.id === rt.id ? snapshot.rev : -1,
            )
          } catch (err) {
            console.error(`[splice] async frame cache write failed (${rt.id}/${info.key}):`, err)
          } finally {
            rt.recentFrames.delete(info.key)
          }
        })()

        // For low-priority filler, await write so filler stays strictly paced; for user requests, return immediately!
        if (priority === 1) {
          await persistTask
        } else {
          void persistTask
        }

        return bytes
      } finally {
        this.inFlightFrames.delete(flightKey)
      }
    })()

    this.inFlightFrames.set(flightKey, task)
    return task
  }

  /**
   * Pick the next uncached frame inside the playhead window:
   * [playhead - SPLICE_FILL_BEHIND_SEC, playhead + SPLICE_FILL_AHEAD_SEC].
   * Scans forward from playhead first, then backward from playhead - 1, then stops.
   */
  private pickNextUncachedFrame(
    rt: ProjectRuntime,
  ): { frame: number; info: ReturnType<typeof computeFrameInfo> } | null {
    const total = safeProjectDuration(rt.project)
    if (total <= 0) return null

    const fps = Number.isFinite(rt.project.fps) && rt.project.fps > 0 ? rt.project.fps : 30
    const aheadFrames = Math.max(0, Math.round(this.fillAheadSec * fps))
    const behindFrames = Math.max(0, Math.round(this.fillBehindSec * fps))
    const anchor = Math.max(0, Math.min(rt.playhead, total - 1))
    const winStart = Math.max(0, anchor - behindFrames)
    const winEnd = Math.min(total - 1, anchor + aheadFrames)

    // Jump over complete runs instead of rehashing thousands of warm frames
    // on every single background render.
    this.recomputeCacheRanges(rt)
    let forward = anchor
    let backward = anchor - 1
    for (const [a, b] of rt.cachedRanges) {
      if (a <= forward && forward <= b) forward = b + 1
      if (a <= backward && backward <= b) backward = a - 1
      if (a > forward) break
    }
    const frame = forward <= winEnd ? forward : backward
    if (frame < winStart) return null
    const info = computeFrameInfo(rt.project, frame, PREVIEW_SCALE, PREVIEW_QUALITY, rt.opaqueVideoIds, this.getMediaMap(rt))
    return { frame, info }
  }

  private kickFiller(rt: ProjectRuntime): void {
    if (rt.fillerRunning || rt.wsClients.size === 0) return
    rt.fillerRunning = true

    void (async () => {
      try {
        while (rt.wsClients.size > 0) {
          if (this.engine.hasActiveUserRequests()) {
            await this.engine.waitForUserIdle()
            continue
          }
          const snapshot = rt.project
          const next = this.pickNextUncachedFrame(rt)
          if (!next) break

          if (!this.engine.isHealthy()) {
            const ok = await this.engine.start()
            if (!ok) break
          }

          if (snapshot !== rt.project) continue
          const info = next.info
          if (rt.cacheEntries.has(info.key)) {
            // A legacy cache file may not yet have reverse lookup metadata.
            rt.cacheRev = -1
            this.recordCachedFrame(rt, info.key, rt.cacheEntries.get(info.key)!.size, info, next.frame, snapshot.rev)
            continue
          }

          try {
            await this.renderAndCacheFrame(rt, snapshot, next.frame, info, 1)
          } catch {
            break
          }
        }
      } catch (err) {
        console.error(`[splice] cache filler error (${rt.id}):`, err)
      } finally {
        rt.fillerRunning = false
      }
    })()
  }

  // --- WebSocket (never throw out of handlers) ---

  onWsOpen(ws: ServerWebSocket<WsData>): void {
    try {
      const rt = this.getRuntime(ws.data.projectId)
      rt.wsClients.add(ws)

      const stateMsg: ServerMsg = { type: "state", project: rt.project }
      ws.send(JSON.stringify(stateMsg))

      const { cached, total } = this.getCacheSnapshot(rt)
      const cacheMsg: ServerMsg = { type: "cache", cached, total }
      ws.send(JSON.stringify(cacheMsg))

      if (rt.exportStatus.state !== "idle") {
        const expMsg: ServerMsg = { type: "export", ...rt.exportStatus }
        ws.send(JSON.stringify(expMsg))
      }

      this.kickFiller(rt)
    } catch (err) {
      console.error(`[splice] WS open error (${ws.data?.projectId}):`, err)
    }
  }

  onWsMessage(ws: ServerWebSocket<WsData>, raw: string | Buffer): void {
    try {
      const rt = this.runtimes.get(ws.data.projectId)
      if (!rt) return
      const text = typeof raw === "string" ? raw : raw.toString("utf8")
      const msg = JSON.parse(text) as { type?: string; frame?: unknown }
      if (msg && msg.type === "playhead" && typeof msg.frame === "number" && Number.isFinite(msg.frame)) {
        const cap = maxTimelineFrames(rt.project.fps)
        rt.playhead = Math.max(0, Math.min(cap, Math.floor(msg.frame)))
        this.kickFiller(rt)
      }
    } catch (err) {
      if (!(err instanceof SyntaxError)) {
        console.error(`[splice] WS message error (${ws.data?.projectId}):`, err)
      }
    }
  }

  onWsClose(ws: ServerWebSocket<WsData>): void {
    try {
      const rt = this.runtimes.get(ws.data.projectId)
      if (!rt) return
      rt.wsClients.delete(ws)
    } catch (err) {
      console.error(`[splice] WS close error (${ws.data?.projectId}):`, err)
    }
  }

  private broadcast(rt: ProjectRuntime, msg: ServerMsg): void {
    if (rt.wsClients.size === 0) return
    const encoded = JSON.stringify(msg)
    for (const ws of rt.wsClients) {
      try {
        ws.send(encoded)
      } catch {
        rt.wsClients.delete(ws)
      }
    }
  }

  // --- Export ---

  getExportStatus(id: string): ExportStatus & { lastFile?: string } {
    const rt = this.getRuntime(id)
    const status = rt.exportStatus
    if (status.state === "running" || status.state === "done") return status
    return { ...status, lastFile: lastExport(rt.dir) }
  }

  getExportFile(id: string, name: string): string {
    const dir = path.join(this.getRuntime(id).dir, "exports")
    if (!exportName.test(name)) throw new NotFoundError("Export not found")
    const file = path.join(dir, name)
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new NotFoundError("Export not found")
    return file
  }

  async startExport(
    id: string,
    range?: [number, number] | { from?: number; to?: number },
  ): Promise<ExportStatus> {
    const rt = this.getRuntime(id)
    if (rt.exportStatus.state === "running") {
      throw new ConflictError("An export is already running for this project")
    }

    let from: number | undefined
    let to: number | undefined
    if (Array.isArray(range)) {
      if (
        range.length !== 2 ||
        !Number.isSafeInteger(range[0]) ||
        !Number.isSafeInteger(range[1]) ||
        range[0] < 0 ||
        range[1] < range[0]
      ) {
        throw new OpError("export range must be [from, to] non-negative integers with to >= from")
      }
      from = range[0]
      to = range[1]
    } else if (range && typeof range === "object") {
      if (range.from !== undefined) {
        if (!Number.isSafeInteger(range.from) || range.from < 0) {
          throw new OpError("export from must be a non-negative integer")
        }
        from = range.from
      }
      if (range.to !== undefined) {
        if (!Number.isSafeInteger(range.to) || range.to < 0) {
          throw new OpError("export to must be a non-negative integer")
        }
        to = range.to
      }
      if (from !== undefined && to !== undefined && to < from) {
        throw new OpError("export to must be >= from")
      }
    }

    const exportsDir = path.join(rt.dir, "exports")
    fs.mkdirSync(exportsDir, { recursive: true })
    const stem = `${slugify(rt.project.name, "export")}-${formatExportTimestamp()}`
    let outPath = path.join(exportsDir, `${stem}.mp4`)
    for (let i = 2; fs.existsSync(outPath); i++) outPath = path.join(exportsDir, `${stem}-${i}.mp4`)

    const initial = await this.engine.startExport(rt.dir, rt.project, outPath, from, to)
    rt.exportStatus = {
      state: initial.state,
      done: initial.done,
      total: initial.total,
      path: outPath,
      ...(initial.error ? { error: initial.error } : {}),
    }
    this.broadcast(rt, { type: "export", ...rt.exportStatus })

    if (rt.exportStatus.state === "running") {
      this.startExportPolling(rt, outPath)
    }

    return rt.exportStatus
  }

  private startExportPolling(rt: ProjectRuntime, outPath: string): void {
    if (rt.exportPollTimer) {
      clearInterval(rt.exportPollTimer)
      rt.exportPollTimer = null
    }

    rt.exportPollTimer = setInterval(() => {
      void (async () => {
        try {
          const st = await this.engine.getExportStatus()
          const prev = rt.exportStatus
          const next: ExportStatus = {
            state: st.state,
            done: st.done,
            total: st.total,
            path: outPath,
            ...(st.error ? { error: st.error } : {}),
          }
          const changed =
            prev.state !== next.state ||
            prev.done !== next.done ||
            prev.total !== next.total ||
            prev.error !== next.error

          rt.exportStatus = next
          if (changed) {
            this.broadcast(rt, { type: "export", ...next })
          }

          if (next.state !== "running") {
            if (rt.exportPollTimer) {
              clearInterval(rt.exportPollTimer)
              rt.exportPollTimer = null
            }
          }
        } catch (err) {
          rt.exportStatus = {
            ...rt.exportStatus,
            state: "error",
            error: err instanceof Error ? err.message : String(err),
          }
          this.broadcast(rt, { type: "export", ...rt.exportStatus })
          if (rt.exportPollTimer) {
            clearInterval(rt.exportPollTimer)
            rt.exportPollTimer = null
          }
        }
      })()
    }, 250)
  }

  shutdown(): void {
    for (const rt of this.runtimes.values()) {
      if (rt.cacheBroadcastTimer) clearTimeout(rt.cacheBroadcastTimer)
      if (rt.cacheIndexSaveTimer) {
        clearTimeout(rt.cacheIndexSaveTimer)
        this.saveCacheIndexNow(rt)
      }
      if (rt.orphanSweepTimer) clearInterval(rt.orphanSweepTimer)
      if (rt.exportPollTimer) clearInterval(rt.exportPollTimer)
    }
    this.engine.shutdown()
  }
}