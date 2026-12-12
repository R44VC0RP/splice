#!/usr/bin/env bun
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { motionCommand, motionHelp } from "./motion"
import { preflight } from "../shared/preflight"
import { frameUrl, inspectRender, noteContext, printBrief, strip, waitForFeedback, type NoteFiles } from "./review"
import type { Author, Clip, CutChange, Media, Op, Project, ReviewEvent, Track } from "../shared/types"
import { formatTimecode, parseTime, projectDuration } from "../shared/time"

interface ParsedArgs {
  positionals: string[]
  flags: Record<string, string | boolean>
}

const BOOL_FLAGS = new Set([
  "json",
  "ripple",
  "open",
  "ready",
  "dry-run",
  "wait",
  "help",
  "unlinked",
  "video-only",
  "audio-only",
])

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg === "-" || /^-\d/.test(arg)) {
      positionals.push(arg)
      continue
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=")
      if (eq !== -1) {
        const key = arg.slice(2, eq)
        flags[key] = arg.slice(eq + 1)
      } else {
        const key = arg.slice(2)
        if (BOOL_FLAGS.has(key)) {
          flags[key] = true
        } else {
          const next = argv[i + 1]
          if (next === undefined) {
            throw new Error(`Missing value for --${key}`)
          }
          flags[key] = next
          i++
        }
      }
      continue
    }
    if (arg.startsWith("-") && arg.length === 2) {
      const short = arg[1]
      const mapped = short === "p" ? "project" : short === "o" ? "out" : short === "h" ? "help" : short
      if (mapped === "help") {
        flags.help = true
      } else {
        const next = argv[i + 1]
        if (next === undefined) {
          throw new Error(`Missing value for -${short}`)
        }
        flags[mapped] = next
        i++
      }
      continue
    }
    positionals.push(arg)
  }

  return { positionals, flags }
}

function getSpliceHome(): string {
  const raw = process.env.SPLICE_HOME
  if (raw && raw.trim()) {
    return path.resolve(raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw)
  }
  return path.join(os.homedir(), "Splice")
}

function findProjectDirFromCwd(): { dir: string; id: string } | null {
  let cur = process.cwd()
  try {
    cur = fs.realpathSync(cur)
  } catch {}

  for (let depth = 0; depth < 3; depth++) {
    const pFile = path.join(cur, "project.json")
    if (fs.existsSync(pFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pFile, "utf8")) as { id?: string }
        if (typeof parsed.id === "string" && parsed.id.trim()) {
          return { dir: cur, id: parsed.id.trim() }
        }
      } catch {}
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

function getServerUrl(flags: Record<string, string | boolean>): string {
  if (typeof flags.url === "string") return flags.url.replace(/\/+$/, "")
  if (process.env.SPLICE_URL) return process.env.SPLICE_URL.replace(/\/+$/, "")
  if (process.env.SPLICE_PORT) return `http://127.0.0.1:${process.env.SPLICE_PORT}`

  const cwdProj = findProjectDirFromCwd()
  const candidates = [
    ...(cwdProj ? [path.join(path.dirname(cwdProj.dir), ".splice-url")] : []),
    path.join(getSpliceHome(), ".splice-url"),
  ]
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const url = fs.readFileSync(file, "utf8").trim().replace(/\/+$/, "")
        if (/^https?:\/\//.test(url)) return url
      }
    } catch {}
  }

  return "http://127.0.0.1:4740"
}

function getAuthor(flags: Record<string, string | boolean>): Author {
  const raw = typeof flags.author === "string" ? flags.author : "agent"
  if (raw !== "ryan" && raw !== "agent") {
    throw new Error(`--author must be "ryan" or "agent", got "${raw}"`)
  }
  return raw
}

function resolveProjectId(flags: Record<string, string | boolean>): string {
  if (typeof flags.project === "string" && flags.project.trim()) {
    return flags.project.trim()
  }

  const fromCwd = findProjectDirFromCwd()
  if (fromCwd) return fromCwd.id

  const home = getSpliceHome()
  let realHome = home
  let realCwd = process.cwd()
  try {
    realHome = fs.realpathSync(home)
  } catch {}
  try {
    realCwd = fs.realpathSync(realCwd)
  } catch {}

  const rel = path.relative(realHome, realCwd)
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    const firstSeg = rel.split(path.sep)[0]
    if (firstSeg && fs.existsSync(path.join(realHome, firstSeg, "project.json"))) {
      return firstSeg
    }
  }

  throw new Error(
    `No project specified. Pass --project <id> or run inside ${home}/<project-id>/`,
  )
}

function genClipId(): string {
  return `c_${crypto.randomBytes(3).toString("hex")}`
}

function genLinkId(): string {
  return `l_${crypto.randomBytes(3).toString("hex")}`
}

function parseTrackNum(id: string): number {
  const m = id.match(/(\d+)$/)
  return m ? Number.parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER
}

function nextTrackId(project: Project, kind: "video" | "audio"): string {
  const prefix = kind === "video" ? "V" : "A"
  const used = new Set(project.tracks.map((t) => t.id))
  let n = 1
  while (used.has(`${prefix}${n}`)) n++
  return `${prefix}${n}`
}

function findLinkedPartners(project: Project, clip: Clip): Clip[] {
  if (!clip.link) return []
  return project.clips.filter((c) => c.link === clip.link && c.id !== clip.id)
}

function findLinkedAudioPartner(project: Project, clip: Clip): Clip | null {
  if (!clip.link) return null
  const trackById = new Map(project.tracks.map((t) => [t.id, t]))
  for (const c of project.clips) {
    if (c.id === clip.id || c.link !== clip.link) continue
    if (trackById.get(c.track)?.kind === "audio") return c
  }
  return null
}

function findFirstFreeAudioTrack(
  project: Project,
  start: number,
  dur: number,
): { id: string; create: boolean } {
  const end = start + dur
  const audioTracks = project.tracks
    .filter((t) => t.kind === "audio" && !t.locked)
    .sort((a, b) => parseTrackNum(a.id) - parseTrackNum(b.id))

  for (const t of audioTracks) {
    const overlaps = project.clips.some(
      (c) => c.track === t.id && start < c.start + c.dur && c.start < end,
    )
    if (!overlaps) return { id: t.id, create: false }
  }
  return { id: nextTrackId(project, "audio"), create: true }
}

function findDefaultVideoTrack(project: Project): string {
  const videoTracks = project.tracks
    .filter((t) => t.kind === "video")
    .sort((a, b) => parseTrackNum(a.id) - parseTrackNum(b.id))
  return videoTracks[0]?.id ?? "V1"
}

function parseOnOff(raw?: string): boolean | undefined {
  if (raw === undefined) return undefined
  const low = raw.toLowerCase()
  if (low === "on") return true
  if (low === "off") return false
  throw new Error(`Expected "on" or "off", got "${raw}"`)
}

async function apiRequest<T>(
  baseUrl: string,
  method: string,
  endpoint: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = {}
  let reqBody: string | undefined
  if (body !== undefined) {
    headers["Content-Type"] = "application/json"
    reqBody = JSON.stringify(body)
  }

  let res: Response
  try {
    res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers,
      body: reqBody,
    })
  } catch (err) {
    throw new Error(
      `Cannot reach Splice server at ${baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const text = await res.text()
  let parsed: Record<string, unknown> = {}
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text}`)
  }

  if (!res.ok) {
    const msg = typeof parsed.error === "string" ? parsed.error : text || `HTTP ${res.status}`
    throw new Error(`HTTP ${res.status}: ${msg}`)
  }

  return parsed as T
}

async function fetchProject(baseUrl: string, id: string): Promise<Project> {
  const data = await apiRequest<{ project: Project }>(
    baseUrl,
    "GET",
    `/api/p/${encodeURIComponent(id)}`,
  )
  return data.project
}

async function postOps(
  baseUrl: string,
  id: string,
  author: Author,
  ops: Op[],
  baseRev?: number,
  dryRun = false,
): Promise<Project> {
  const data = await apiRequest<{ project: Project }>(
    baseUrl,
    "POST",
    `/api/p/${encodeURIComponent(id)}/ops`,
    { author, ops, baseRev, dryRun },
  )
  return data.project
}

function padTable(rows: string[][]): string {
  if (rows.length === 0) return ""
  const widths: number[] = []
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      widths[i] = Math.max(widths[i] ?? 0, row[i].length)
    }
  }
  return rows
    .map((row) =>
      row
        .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i])))
        .join("  "),
    )
    .join("\n")
}

function formatTrackFlags(track: Track): string {
  const chars = [
    track.solo ? "S" : "",
    track.hidden ? "H" : "",
    track.locked ? "L" : "",
    track.muted ? "M" : "",
  ].join("")
  return chars || "-"
}

function printProjectSummary(project: Project): void {
  const dur = projectDuration(project)
  console.log(
    `${project.name} (${project.id})  rev=${project.rev}  ${project.width}x${project.height} @ ${project.fps}fps  dur=${dur}f (${formatTimecode(dur, project.fps)})`,
  )

  console.log("\nMedia:")
  if (project.media.length === 0) {
    console.log("  (none)")
  } else {
    const rows = [["ID", "KIND", "NAME", "FRAMES", "DUR", "INFO"]]
    for (const m of project.media) {
      const infoParts: string[] = []
      if (m.width && m.height) infoParts.push(`${m.width}x${m.height}`)
      if (m.fps) infoParts.push(`${m.fps}fps`)
      if (m.hasAudio) infoParts.push("audio")
      rows.push([
        m.id,
        m.kind,
        m.name,
        m.kind === "image" ? "still" : `${m.frames}f`,
        m.kind === "image" ? "-" : formatTimecode(m.frames, project.fps),
        infoParts.join(" "),
      ])
    }
    console.log(
      padTable(rows)
        .split("\n")
        .map((l) => `  ${l}`)
        .join("\n"),
    )
  }

  console.log("\nTracks & Clips:")
  const mediaName = new Map(project.media.map((m) => [m.id, m.name]))
  for (const track of project.tracks) {
    const flagStr = formatTrackFlags(track)
    const metaParts = [
      track.kind,
      `flags:${flagStr}`,
      track.gain !== 0 ? `${track.gain > 0 ? "+" : ""}${track.gain}dB` : null,
    ].filter(Boolean)
    console.log(`  [${track.id}] ${track.name} (${metaParts.join(", ")})`)

    const clips = project.clips
      .filter((c) => c.track === track.id)
      .sort((a, b) => a.start - b.start)

    if (clips.length === 0) {
      console.log("    (empty)")
      continue
    }

    const rows = [["CLIP", "MEDIA", "START", "END", "DUR", "IN", "LINK", "AUDIO"]]
    for (const c of clips) {
      const end = c.start + c.dur
      const audioBits: string[] = []
      if (c.gain !== 0) audioBits.push(`${c.gain > 0 ? "+" : ""}${c.gain}dB`)
      if (c.fadeIn > 0) audioBits.push(`fi:${c.fadeIn}f`)
      if (c.fadeOut > 0) audioBits.push(`fo:${c.fadeOut}f`)
      if (c.muted) audioBits.push("M")
      rows.push([
        c.id,
        `${c.media}(${mediaName.get(c.media) ?? "?"})`,
        `${c.start}f (${formatTimecode(c.start, project.fps)})`,
        `${end}f (${formatTimecode(end, project.fps)})`,
        `${c.dur}f (${formatTimecode(c.dur, project.fps)})`,
        `${c.in}f`,
        c.link ?? "-",
        audioBits.join(" ") || "-",
      ])
    }
    console.log(
      padTable(rows)
        .split("\n")
        .map((l) => `    ${l}`)
        .join("\n"),
    )
  }

  if (project.motion?.length) {
    console.log("\nMotion:")
    for (const m of project.motion) console.log(`  ${m.id} · ${m.kind} · ${m.start}..${m.start + m.dur}f${m.hidden ? " · hidden" : ""} ${m.text ?? ""}`)
  }

  if (project.annotations.length > 0) {
    console.log("\nAnnotations:")
    const rows = [["ID", "STATUS", "RANGE", "AUTHOR", "TEXT"]]
    for (const a of project.annotations) {
      rows.push([
        a.id,
        a.status,
        `${a.start}..${a.end}f (${formatTimecode(a.start, project.fps)})`,
        a.author,
        a.text,
      ])
    }
    console.log(
      padTable(rows)
        .split("\n")
        .map((l) => `  ${l}`)
        .join("\n"),
    )
  }
}

function usage(): string {
  return `splice — CLI for the Splice video editor

Global flags:
  --project, -p <id>   Project id (defaults to cwd project.json or ~/Splice/<id>/)
  --author <agent|ryan> Author for ops/undo/redo (default: agent)
  --json               Output JSON
  --url <url>          Server URL (default: .splice-url, SPLICE_URL/SPLICE_PORT, or 127.0.0.1:4740)

Commands:
  splice projects
  splice new [name]
  splice show
  splice import <path>...
  splice add <media> --at <t> [--track V1] [--audio-track A1] [--in <t>] [--dur <t>] [--video-only|--audio-only]
  splice move <clip> --at <t> [--track X] [--unlinked]
  splice trim <clip> [--in <t>] [--dur <t>] [--start <t>] [--unlinked]
  splice split <clip> --at <t> [--new-id <id>] [--unlinked]
  splice rm <clip> [--ripple] [--unlinked]
  splice fade <clip> [--in <t>] [--out <t>] [--unlinked]
  splice gain <clip|track> <dB>       (redirects to linked audio partner if given a video clip)
  splice mute <clip|track> [on|off]   (audio only; redirects to linked audio partner if given a video clip)
  splice link <clipA> <clipB>
  splice unlink <clip>
  splice solo <track> [on|off]
  splice hide <track> [on|off]
  splice lock <track> [on|off]
  splice track add <video|audio> [--name X]
  splice track rm <track>
  splice ops <file.json|-> [--rev <expected revision>] [--dry-run]
  splice brief [--note <id>]              Drawing bounds, source frames, layers, mix and feedback
  splice changes [--since <revision>]     Most recent 30 timeline edits
  splice check [--file render.mp4]        Timeline, captions, black/frozen picture, silence and loudness
  splice strip [--note <id> | --from <t> --to <t>] [--count 6] [--before <revision> | --take <layer id>] [-o strip.jpg]
  splice motion --help                    Titles, captions, camera moves, callouts and keyframes
  splice undo
  splice redo
  splice wait [--note <id>] [--timeout 300]  Wait for open feedback or a decision (seconds)
  splice notes [--open|--ready]
  splice note ready <id> "What changed"
  splice note reopen <id> [reason]
  splice note show <id>
  splice note done <id>
  splice frame <t> [--before <revision> | --take <layer id>] [-o out.jpg]
  splice export [--wait] [--from <t>] [--to <t>]

Times <t> accept frames (120), seconds (4.5s), or timecode (1:05.5).`
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2))
  const asJson = flags.json === true
  const baseUrl = getServerUrl(flags)
  const cmd = positionals[0]

  if (!cmd || flags.help) {
    console.log(cmd === "motion" ? motionHelp : usage())
    return
  }

  if (flags["dry-run"] !== undefined && flags["dry-run"] !== true) throw new Error("Use --dry-run without a value")
  if (flags["dry-run"] !== undefined && cmd !== "ops" && cmd !== "motion") throw new Error("--dry-run is for ops or motion")
  if (flags.rev !== undefined && cmd !== "ops") throw new Error("--rev is only supported for ops")

  switch (cmd) {
    case "projects": {
      const data = await apiRequest<{
        projects: Array<{
          id: string
          name: string
          rev: number
          fps: number
          width: number
          height: number
          mediaCount: number
          clipCount: number
          duration: number
        }>
      }>(baseUrl, "GET", "/api/projects")
      if (asJson) {
        console.log(JSON.stringify(data, null, 2))
      } else if (data.projects.length === 0) {
        console.log("No projects.")
      } else {
        const rows = [["ID", "NAME", "REV", "FORMAT", "CLIPS", "MEDIA", "DUR"]]
        for (const p of data.projects) {
          rows.push([
            p.id,
            p.name,
            String(p.rev),
            `${p.width}x${p.height}@${p.fps}`,
            String(p.clipCount),
            String(p.mediaCount),
            formatTimecode(p.duration, p.fps),
          ])
        }
        console.log(padTable(rows))
      }
      return
    }

    case "new": {
      const name = positionals.slice(1).join(" ").trim() || undefined
      const data = await apiRequest<{ project: Project }>(
        baseUrl,
        "POST",
        "/api/projects",
        name ? { name } : {},
      )
      if (asJson) {
        console.log(JSON.stringify(data, null, 2))
      } else {
        const p = data.project
        console.log(`Created ${p.id} (${p.name}) at ${path.join(getSpliceHome(), p.id)}`)
      }
      return
    }

    case "show": {
      const id = resolveProjectId(flags)
      const project = await fetchProject(baseUrl, id)
      if (asJson) {
        console.log(JSON.stringify({ project }, null, 2))
      } else {
        printProjectSummary(project)
      }
      return
    }

    case "import": {
      const id = resolveProjectId(flags)
      const paths = positionals.slice(1)
      if (paths.length === 0) {
        throw new Error("Usage: splice import <path>...")
      }
      const imported: Media[] = []
      let latestProject: Project | null = null
      for (const p of paths) {
        const abs = path.resolve(p)
        const data = await apiRequest<{ media: Media[]; project: Project }>(
          baseUrl,
          "POST",
          `/api/p/${encodeURIComponent(id)}/media`,
          { path: abs },
        )
        imported.push(...data.media)
        latestProject = data.project
      }
      if (asJson) {
        console.log(JSON.stringify({ media: imported, project: latestProject }, null, 2))
      } else {
        for (const m of imported) {
          const fps = latestProject?.fps ?? 30
          const dur = m.kind === "image" ? "still" : `${m.frames}f (${formatTimecode(m.frames, fps)})`
          console.log(`Imported ${m.id}  ${m.kind}  ${m.name}  ${dur}${m.hasAudio ? "  [audio]" : ""}`)
        }
      }
      return
    }

    case "add": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const mediaArg = positionals[1]
      if (!mediaArg) {
        throw new Error(
          "Usage: splice add <media> --at <t> [--track V1] [--audio-track A1] [--in <t>] [--dur <t>] [--video-only|--audio-only]",
        )
      }
      const videoOnly = flags["video-only"] === true
      const audioOnly = flags["audio-only"] === true
      if (videoOnly && audioOnly) {
        throw new Error("Cannot combine --video-only and --audio-only")
      }

      const project = await fetchProject(baseUrl, id)
      const media = project.media.find((m) => m.id === mediaArg || m.name === mediaArg)
      if (!media) {
        throw new Error(`Unknown media "${mediaArg}"`)
      }

      if (typeof flags.at !== "string") {
        throw new Error("Missing required flag --at <t>")
      }
      const start = parseTime(flags.at, project.fps)
      const inFrame = typeof flags.in === "string" ? parseTime(flags.in, project.fps) : 0
      const dur =
        typeof flags.dur === "string"
          ? parseTime(flags.dur, project.fps)
          : media.kind === "image"
            ? Math.round(5 * project.fps)
            : media.frames - inFrame

      const explicitTrack = typeof flags.track === "string" ? flags.track : undefined
      const explicitAudioTrack = typeof flags["audio-track"] === "string" ? flags["audio-track"] : undefined
      const explicitTrackObj = explicitTrack ? project.tracks.find((t) => t.id === explicitTrack) : undefined

      // Decide whether to add a linked pair or a single clip
      const addAudioOnly = audioOnly || media.kind === "audio" || explicitTrackObj?.kind === "audio"
      const addVideoOnly = videoOnly || media.kind === "image" || (media.kind === "video" && !media.hasAudio)
      const addPair = !addAudioOnly && !addVideoOnly && media.kind === "video" && media.hasAudio

      const ops: Op[] = []

      if (addPair) {
        const videoTrackId = explicitTrack ?? findDefaultVideoTrack(project)
        const audioDest = explicitAudioTrack
          ? { id: explicitAudioTrack, create: false }
          : findFirstFreeAudioTrack(project, start, dur)

        if (audioDest.create) {
          ops.push({
            op: "track.add",
            track: { id: audioDest.id, kind: "audio", name: audioDest.id, muted: false, gain: 0 },
          })
        }

        const linkId = genLinkId()
        const videoClip: Clip = {
          id: typeof flags.id === "string" ? flags.id : genClipId(),
          track: videoTrackId,
          media: media.id,
          start,
          in: inFrame,
          dur,
          gain: 0,
          fadeIn: 0,
          fadeOut: 0,
          muted: false,
          link: linkId,
        }
        const audioClip: Clip = {
          id: genClipId(),
          track: audioDest.id,
          media: media.id,
          start,
          in: inFrame,
          dur,
          gain: 0,
          fadeIn: 0,
          fadeOut: 0,
          muted: false,
          link: linkId,
        }
        ops.push({ op: "clip.add", clip: videoClip }, { op: "clip.add", clip: audioClip })

        const next = await postOps(baseUrl, id, author, ops, project.rev)
        if (asJson) {
          console.log(
            JSON.stringify(
              { clip: videoClip, audioClip, clips: [videoClip, audioClip], link: linkId, project: next },
              null,
              2,
            ),
          )
        } else {
          console.log(
            `Added linked pair ${videoClip.id} (${videoClip.track}) + ${audioClip.id} (${audioClip.track}) link=${linkId} at ${start}f..${start + dur}f (${formatTimecode(start, next.fps)}..${formatTimecode(start + dur, next.fps)}) rev=${next.rev}`,
          )
        }
        return
      }

      let trackId: string
      if (addAudioOnly) {
        if (explicitAudioTrack) {
          trackId = explicitAudioTrack
        } else if (explicitTrack) {
          trackId = explicitTrack
        } else {
          const dest = findFirstFreeAudioTrack(project, start, dur)
          if (dest.create) {
            ops.push({
              op: "track.add",
              track: { id: dest.id, kind: "audio", name: dest.id, muted: false, gain: 0 },
            })
          }
          trackId = dest.id
        }
      } else {
        trackId = explicitTrack ?? findDefaultVideoTrack(project)
      }

      const clip: Clip = {
        id: typeof flags.id === "string" ? flags.id : genClipId(),
        track: trackId,
        media: media.id,
        start,
        in: inFrame,
        dur,
        gain: 0,
        fadeIn: 0,
        fadeOut: 0,
        muted: false,
      }
      ops.push({ op: "clip.add", clip })

      const next = await postOps(baseUrl, id, author, ops, project.rev)
      if (asJson) {
        console.log(JSON.stringify({ clip, project: next }, null, 2))
      } else {
        console.log(
          `Added ${clip.id} on ${clip.track} at ${clip.start}f..${clip.start + clip.dur}f (${formatTimecode(clip.start, next.fps)}..${formatTimecode(clip.start + clip.dur, next.fps)}) rev=${next.rev}`,
        )
      }
      return
    }

    case "move": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const clipId = positionals[1]
      if (!clipId || typeof flags.at !== "string") {
        throw new Error("Usage: splice move <clip> --at <t> [--track X] [--unlinked]")
      }
      const unlinked = flags.unlinked === true
      const project = await fetchProject(baseUrl, id)
      const clip = project.clips.find((c) => c.id === clipId)
      if (!clip) throw new Error(`Unknown clip "${clipId}"`)

      const newStart = parseTime(flags.at, project.fps)
      const delta = newStart - clip.start
      const partners = unlinked ? [] : findLinkedPartners(project, clip)

      const primaryPatch: Partial<Omit<Clip, "id">> = { start: newStart }
      if (typeof flags.track === "string") primaryPatch.track = flags.track

      const ops: Op[] = [
        { op: "clip.set", id: clip.id, patch: primaryPatch },
        ...partners.map(
          (p): Op => ({
            op: "clip.set",
            id: p.id,
            patch: { start: p.start + delta },
          }),
        ),
      ]
      const next = await postOps(baseUrl, id, author, ops, project.rev)
      if (asJson) {
        console.log(JSON.stringify({ project: next }, null, 2))
      } else {
        const moved = [clip.id, ...partners.map((p) => p.id)]
        const c = next.clips.find((x) => x.id === clip.id)
        console.log(
          `Moved ${moved.join(" + ")} to ${c?.start}f (${formatTimecode(c?.start ?? 0, next.fps)}) rev=${next.rev}`,
        )
      }
      return
    }

    case "trim": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const clipId = positionals[1]
      if (!clipId) {
        throw new Error("Usage: splice trim <clip> [--in <t>] [--dur <t>] [--start <t>] [--unlinked]")
      }
      const unlinked = flags.unlinked === true
      const project = await fetchProject(baseUrl, id)
      const clip = project.clips.find((c) => c.id === clipId)
      if (!clip) throw new Error(`Unknown clip "${clipId}"`)

      const patch: Partial<Omit<Clip, "id">> = {}
      if (typeof flags.in === "string") patch.in = parseTime(flags.in, project.fps)
      if (typeof flags.dur === "string") patch.dur = parseTime(flags.dur, project.fps)
      if (typeof flags.start === "string") patch.start = parseTime(flags.start, project.fps)
      if (Object.keys(patch).length === 0) {
        throw new Error("Specify at least one of --in, --dur, or --start")
      }

      const partners = unlinked ? [] : findLinkedPartners(project, clip)
      const deltaIn = patch.in !== undefined ? patch.in - clip.in : undefined
      const deltaDur = patch.dur !== undefined ? patch.dur - clip.dur : undefined
      const deltaStart = patch.start !== undefined ? patch.start - clip.start : undefined

      const ops: Op[] = [
        { op: "clip.set", id: clip.id, patch },
        ...partners.map((p): Op => {
          const pPatch: Partial<Omit<Clip, "id">> = {}
          if (deltaIn !== undefined) pPatch.in = p.in + deltaIn
          if (deltaDur !== undefined) pPatch.dur = p.dur + deltaDur
          if (deltaStart !== undefined) pPatch.start = p.start + deltaStart
          return { op: "clip.set", id: p.id, patch: pPatch }
        }),
      ]

      const next = await postOps(baseUrl, id, author, ops, project.rev)
      if (asJson) {
        console.log(JSON.stringify({ project: next }, null, 2))
      } else {
        const trimmed = [clip.id, ...partners.map((p) => p.id)]
        const c = next.clips.find((x) => x.id === clip.id)
        console.log(
          `Trimmed ${trimmed.join(" + ")}: start=${c?.start}f in=${c?.in}f dur=${c?.dur}f rev=${next.rev}`,
        )
      }
      return
    }

    case "split": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const clipId = positionals[1]
      if (!clipId || typeof flags.at !== "string") {
        throw new Error("Usage: splice split <clip> --at <t> [--new-id <id>] [--unlinked]")
      }
      const unlinked = flags.unlinked === true
      const project = await fetchProject(baseUrl, id)
      const clip = project.clips.find((c) => c.id === clipId)
      if (!clip) throw new Error(`Unknown clip "${clipId}"`)

      const at = parseTime(flags.at, project.fps)
      const newId = typeof flags["new-id"] === "string" ? flags["new-id"] : genClipId()

      const partners = unlinked
        ? []
        : findLinkedPartners(project, clip).filter((p) => at > p.start && at < p.start + p.dur)

      const ops: Op[] = [{ op: "clip.split", id: clip.id, at, newId }]
      const partnerSplits: Array<{ leftId: string; rightId: string }> = []

      for (const p of partners) {
        const pRightId = genClipId()
        partnerSplits.push({ leftId: p.id, rightId: pRightId })
        ops.push({ op: "clip.split", id: p.id, at, newId: pRightId })
      }

      // Right halves automatically get deterministic link id (<link>@<at>) from the reducer.

      const next = await postOps(baseUrl, id, author, ops, project.rev)
      const left = next.clips.find((c) => c.id === clip.id)
      const right = next.clips.find((c) => c.id === newId)
      const partnerResults = partnerSplits.map((ps) => ({
        left: next.clips.find((c) => c.id === ps.leftId),
        right: next.clips.find((c) => c.id === ps.rightId),
      }))

      if (asJson) {
        console.log(
          JSON.stringify(
            {
              left,
              right,
              ...(partnerResults.length > 0 ? { partners: partnerResults } : {}),
              project: next,
            },
            null,
            2,
          ),
        )
      } else {
        const partnerDesc =
          partnerResults.length > 0
            ? ` (and linked ${partnerResults.map((pr) => `${pr.left?.id}->${pr.right?.id}`).join(", ")})`
            : ""
        console.log(
          `Split ${clip.id} at ${at}f -> ${left?.id} [${left?.start}..${(left?.start ?? 0) + (left?.dur ?? 0)}f] + ${right?.id} [${right?.start}..${(right?.start ?? 0) + (right?.dur ?? 0)}f]${partnerDesc} rev=${next.rev}`,
        )
      }
      return
    }

    case "rm": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const clipId = positionals[1]
      if (!clipId) {
        throw new Error("Usage: splice rm <clip> [--ripple] [--unlinked]")
      }
      const ripple = flags.ripple === true
      const unlinked = flags.unlinked === true
      const project = await fetchProject(baseUrl, id)
      const clip = project.clips.find((c) => c.id === clipId)
      if (!clip) throw new Error(`Unknown clip "${clipId}"`)

      const partners = unlinked ? [] : findLinkedPartners(project, clip)
      const targets = [clip, ...partners]
      const ops: Op[] = targets.map((c) => ({
        op: "clip.remove",
        id: c.id,
        ...(ripple ? { ripple: true } : {}),
      }))

      const next = await postOps(baseUrl, id, author, ops, project.rev)
      if (asJson) {
        console.log(JSON.stringify({ removed: targets.map((c) => c.id), project: next }, null, 2))
      } else {
        console.log(
          `Removed ${targets.map((c) => c.id).join(" + ")}${ripple ? " (ripple)" : ""} rev=${next.rev}`,
        )
      }
      return
    }

    case "gain": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const target = positionals[1]
      const dbRaw = positionals[2]
      if (!target || dbRaw === undefined) {
        throw new Error("Usage: splice gain <clip|track> <dB>")
      }
      const gain = Number.parseFloat(dbRaw)
      if (!Number.isFinite(gain)) {
        throw new Error(`Invalid gain dB value "${dbRaw}"`)
      }
      const project = await fetchProject(baseUrl, id)
      const clip = project.clips.find((c) => c.id === target)
      const track = project.tracks.find((t) => t.id === target)

      let actualTarget = target
      let redirectedFrom: string | undefined
      let op: Op

      if (clip) {
        const clipTrack = project.tracks.find((t) => t.id === clip.track)
        if (clipTrack?.kind === "video") {
          const audioPartner = findLinkedAudioPartner(project, clip)
          if (audioPartner) {
            actualTarget = audioPartner.id
            redirectedFrom = clip.id
          }
        }
        op = { op: "clip.set", id: actualTarget, patch: { gain } }
      } else if (track) {
        op = { op: "track.set", id: target, patch: { gain } }
      } else {
        throw new Error(`Unknown clip or track "${target}"`)
      }

      const next = await postOps(baseUrl, id, author, [op], project.rev)
      if (asJson) {
        console.log(
          JSON.stringify(
            {
              target: actualTarget,
              ...(redirectedFrom ? { redirectedFrom } : {}),
              project: next,
            },
            null,
            2,
          ),
        )
      } else if (redirectedFrom) {
        console.log(
          `Set gain on linked audio partner ${actualTarget} (for video clip ${redirectedFrom}) to ${gain} dB rev=${next.rev}`,
        )
      } else {
        console.log(`Set gain on ${actualTarget} to ${gain} dB rev=${next.rev}`)
      }
      return
    }

    case "fade": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const clipId = positionals[1]
      if (!clipId) {
        throw new Error("Usage: splice fade <clip> [--in <t>] [--out <t>] [--unlinked]")
      }
      const unlinked = flags.unlinked === true
      const project = await fetchProject(baseUrl, id)
      const clip = project.clips.find((c) => c.id === clipId)
      if (!clip) throw new Error(`Unknown clip "${clipId}"`)

      const patch: Partial<Omit<Clip, "id">> = {}
      if (typeof flags.in === "string") patch.fadeIn = parseTime(flags.in, project.fps)
      if (typeof flags.out === "string") patch.fadeOut = parseTime(flags.out, project.fps)
      if (Object.keys(patch).length === 0) {
        throw new Error("Specify at least one of --in or --out")
      }

      const partners = unlinked ? [] : findLinkedPartners(project, clip)
      const targets = [clip, ...partners]
      const ops: Op[] = targets.map((c) => ({ op: "clip.set", id: c.id, patch }))
      const next = await postOps(baseUrl, id, author, ops, project.rev)
      if (asJson) {
        console.log(JSON.stringify({ project: next }, null, 2))
      } else {
        const c = next.clips.find((x) => x.id === clip.id)
        console.log(
          `Set fades on ${targets.map((x) => x.id).join(" + ")}: fadeIn=${c?.fadeIn}f fadeOut=${c?.fadeOut}f rev=${next.rev}`,
        )
      }
      return
    }

    case "mute": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const target = positionals[1]
      if (!target) {
        throw new Error("Usage: splice mute <clip|track> [on|off]")
      }
      const stateVal = parseOnOff(positionals[2])
      const project = await fetchProject(baseUrl, id)
      const clip = project.clips.find((c) => c.id === target)
      const track = project.tracks.find((t) => t.id === target)

      let actualTarget = target
      let redirectedFrom: string | undefined
      let muted: boolean
      let op: Op

      if (clip) {
        let targetClip = clip
        const clipTrack = project.tracks.find((t) => t.id === clip.track)
        if (clipTrack?.kind === "video") {
          const audioPartner = findLinkedAudioPartner(project, clip)
          if (audioPartner) {
            targetClip = audioPartner
            actualTarget = audioPartner.id
            redirectedFrom = clip.id
          }
        }
        muted = stateVal !== undefined ? stateVal : !targetClip.muted
        op = { op: "clip.set", id: targetClip.id, patch: { muted } }
      } else if (track) {
        muted = stateVal !== undefined ? stateVal : !track.muted
        op = { op: "track.set", id: track.id, patch: { muted } }
      } else {
        throw new Error(`Unknown clip or track "${target}"`)
      }

      const next = await postOps(baseUrl, id, author, [op], project.rev)
      if (asJson) {
        console.log(
          JSON.stringify(
            {
              target: actualTarget,
              muted,
              ...(redirectedFrom ? { redirectedFrom } : {}),
              project: next,
            },
            null,
            2,
          ),
        )
      } else if (redirectedFrom) {
        console.log(
          `Set linked audio partner ${actualTarget} (for video clip ${redirectedFrom}) muted=${muted ? "on" : "off"} rev=${next.rev}`,
        )
      } else {
        console.log(`Set ${actualTarget} muted=${muted ? "on" : "off"} rev=${next.rev}`)
      }
      return
    }

    case "link": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const clipAId = positionals[1]
      const clipBId = positionals[2]
      if (!clipAId || !clipBId) {
        throw new Error("Usage: splice link <clipA> <clipB>")
      }
      if (clipAId === clipBId) {
        throw new Error("Cannot link a clip to itself")
      }
      const project = await fetchProject(baseUrl, id)
      const clipA = project.clips.find((c) => c.id === clipAId)
      const clipB = project.clips.find((c) => c.id === clipBId)
      if (!clipA) throw new Error(`Unknown clip "${clipAId}"`)
      if (!clipB) throw new Error(`Unknown clip "${clipBId}"`)

      const linkId = clipA.link ?? clipB.link ?? genLinkId()
      const ops: Op[] = [
        { op: "clip.set", id: clipA.id, patch: { link: linkId } },
        { op: "clip.set", id: clipB.id, patch: { link: linkId } },
      ]
      const next = await postOps(baseUrl, id, author, ops, project.rev)
      if (asJson) {
        console.log(JSON.stringify({ link: linkId, clips: [clipA.id, clipB.id], project: next }, null, 2))
      } else {
        console.log(`Linked ${clipA.id} + ${clipB.id} (link=${linkId}) rev=${next.rev}`)
      }
      return
    }

    case "unlink": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const clipId = positionals[1]
      if (!clipId) {
        throw new Error("Usage: splice unlink <clip>")
      }
      const project = await fetchProject(baseUrl, id)
      const clip = project.clips.find((c) => c.id === clipId)
      if (!clip) throw new Error(`Unknown clip "${clipId}"`)
      if (!clip.link) {
        if (asJson) {
          console.log(JSON.stringify({ unlinked: [], project }, null, 2))
        } else {
          console.log(`Clip ${clip.id} is not linked.`)
        }
        return
      }

      const partners = findLinkedPartners(project, clip)
      // If it was a pair, clear link on both so no orphan single-clip link remains;
      // if 3+ clips shared the link, detach only the named clip.
      const toClear = partners.length === 1 ? [clip, partners[0]] : [clip]
      const ops: Op[] = toClear.map((c) => ({
        op: "clip.set",
        id: c.id,
        patch: { link: "" },
      }))
      const next = await postOps(baseUrl, id, author, ops, project.rev)
      if (asJson) {
        console.log(JSON.stringify({ unlinked: toClear.map((c) => c.id), project: next }, null, 2))
      } else {
        console.log(`Unlinked ${toClear.map((c) => c.id).join(" + ")} rev=${next.rev}`)
      }
      return
    }

    case "solo":
    case "hide":
    case "lock": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const trackId = positionals[1]
      if (!trackId) {
        throw new Error(`Usage: splice ${cmd} <track> [on|off]`)
      }
      const stateVal = parseOnOff(positionals[2])
      const project = await fetchProject(baseUrl, id)
      const track = project.tracks.find((t) => t.id === trackId)
      if (!track) throw new Error(`Unknown track "${trackId}"`)

      const field = cmd === "solo" ? "solo" : cmd === "hide" ? "hidden" : "locked"
      const nextVal = stateVal !== undefined ? stateVal : !Boolean(track[field])
      const next = await postOps(baseUrl, id, author, [
        { op: "track.set", id: track.id, patch: { [field]: nextVal } },
      ], project.rev)
      if (asJson) {
        console.log(JSON.stringify({ track: track.id, [field]: nextVal, project: next }, null, 2))
      } else {
        console.log(`Set ${track.id} ${field}=${nextVal ? "on" : "off"} rev=${next.rev}`)
      }
      return
    }

    case "track": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const sub = positionals[1]
      if (sub === "add") {
        const kind = positionals[2]
        if (kind !== "video" && kind !== "audio") {
          throw new Error("Usage: splice track add <video|audio> [--name X]")
        }
        const project = await fetchProject(baseUrl, id)
        const trackId = nextTrackId(project, kind)
        const name = typeof flags.name === "string" && flags.name.trim() ? flags.name.trim() : trackId
        const track: Track = { id: trackId, kind, name, muted: false, gain: 0 }
        // Video tracks stack on top (index 0); audio tracks append below existing tracks
        const op: Op =
          kind === "video" ? { op: "track.add", track, index: 0 } : { op: "track.add", track }
        const next = await postOps(baseUrl, id, author, [op], project.rev)
        if (asJson) {
          console.log(JSON.stringify({ track, project: next }, null, 2))
        } else {
          console.log(`Added ${kind} track ${track.id} (${track.name}) rev=${next.rev}`)
        }
        return
      }
      if (sub === "rm") {
        const trackId = positionals[2]
        if (!trackId) {
          throw new Error("Usage: splice track rm <track>")
        }
        const next = await postOps(baseUrl, id, author, [{ op: "track.remove", id: trackId }])
        if (asJson) {
          console.log(JSON.stringify({ removed: trackId, project: next }, null, 2))
        } else {
          console.log(`Removed track ${trackId} rev=${next.rev}`)
        }
        return
      }
      throw new Error("Usage: splice track <add|rm> ...")
    }

    case "wait":
      return waitForFeedback(baseUrl, resolveProjectId(flags), flags)
    case "brief":
    case "strip":
    case "check":
    case "changes":
    case "motion": {
      const id = resolveProjectId(flags)
      const project = await fetchProject(baseUrl, id)
      const base = `/api/p/${encodeURIComponent(id)}`
      if (cmd === "brief") return printBrief(project, await apiRequest<NoteFiles>(baseUrl, "GET", `${base}/annotations`), flags)
      if (cmd === "strip") return strip(project, baseUrl, flags)
      if (cmd === "check") {
        const findings = preflight(project)
        const render = typeof flags.file === "string" ? await inspectRender(flags.file) : undefined
        if (asJson) console.log(JSON.stringify({ rev: project.rev, findings, render }, null, 2))
        else {
          console.log(`r${project.rev} · ${findings.length} timeline item(s) to review`)
          for (const f of findings) console.log(`${formatTimecode(f.frame, project.fps)} (${f.frame}f)  ${f.detail}`)
          if (render) {
            console.log(`\n${render.path} · ${render.video ? "video" : "no picture"} · ${render.audio ? "audio" : "no sound track"}`)
            if (render.audio) console.log(`${render.lufs ?? "—"} LUFS · peak ${render.truePeakDb ?? "—"} dBTP · range ${render.rangeLu ?? "—"} LU`)
            for (const e of render.events) console.log(`${e.from}s…${e.to === null ? "end" : `${e.to}s`}  ${e.kind}`)
          }
        }
        return
      }
      if (cmd === "changes") {
        const data = await apiRequest<{ rev: number; changes: CutChange[] }>(baseUrl, "GET", `${base}/changes`)
        const since = Number(flags.since ?? 0)
        if (!Number.isSafeInteger(since) || since < 0) throw new Error("--since expects a revision")
        const changes = data.changes.filter((c) => c.rev > since)
        if (asJson) console.log(JSON.stringify({ rev: data.rev, changes }, null, 2))
        else {
          console.log(`r${data.rev} · recent timeline batches (up to 30)`)
          for (const c of changes) console.log(`r${c.rev}  ${c.author}  ${c.frames.slice(0, 6).join(", ")}f  ${c.summary}`)
        }
        return
      }
      const { "dry-run": preview, ...motionFlags } = flags
      const ops = await motionCommand(project, positionals.slice(1), motionFlags)
      if (!ops.length) return
      const author = getAuthor(flags)
      const next = await postOps(baseUrl, id, author, ops, project.rev, preview === true)
      if (preview) {
        // The exact output is accepted by `ops -`, including the revision guard.
        console.log(JSON.stringify({ author, baseRev: project.rev, ops }, null, 2))
        return
      }
      const layers = ops.map((o) => o.op === "motion.add" ? o.layer.id : "id" in o ? o.id : "")
      if (asJson) console.log(JSON.stringify({ layers, project: next }, null, 2))
      else console.log(`${ops.length} layer edit(s) · ${layers.slice(0, 8).join(", ")} · r${next.rev}`)
      return
    }

    case "ops": {
      const id = resolveProjectId(flags)
      const defaultAuthor = getAuthor(flags)
      const source = positionals[1]
      if (!source) {
        throw new Error("Usage: splice ops <file.json|->")
      }
      const rawText =
        source === "-"
          ? await new Response(Bun.stdin.stream()).text()
          : fs.readFileSync(path.resolve(source), "utf8")
      const parsed = JSON.parse(rawText) as Op[] | { author?: Author; ops: Op[]; baseRev?: number }
      const author: Author =
        !Array.isArray(parsed) && parsed.author ? parsed.author : defaultAuthor
      const ops: Op[] = Array.isArray(parsed) ? parsed : parsed.ops
      const baseRev = flags.rev !== undefined ? Number(flags.rev) : Array.isArray(parsed) ? undefined : parsed.baseRev
      if (baseRev !== undefined && (!Number.isSafeInteger(baseRev) || baseRev < 0)) throw new Error("Expected a nonnegative revision")
      const dryRun = flags["dry-run"] === true
      const next = await postOps(baseUrl, id, author, ops, baseRev, dryRun)
      if (asJson) {
        console.log(JSON.stringify({ dryRun, project: next }, null, 2))
      } else {
        console.log(`${dryRun ? "Validated without saving" : "Applied"} ${ops.length} op(s) as ${author} rev=${next.rev}`)
      }
      return
    }

    case "undo": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const data = await apiRequest<{ project: Project }>(
        baseUrl,
        "POST",
        `/api/p/${encodeURIComponent(id)}/undo`,
        { author },
      )
      if (asJson) {
        console.log(JSON.stringify(data, null, 2))
      } else {
        console.log(`Undid latest batch for ${author} rev=${data.project.rev}`)
      }
      return
    }

    case "redo": {
      const id = resolveProjectId(flags)
      const author = getAuthor(flags)
      const data = await apiRequest<{ project: Project }>(
        baseUrl,
        "POST",
        `/api/p/${encodeURIComponent(id)}/redo`,
        { author },
      )
      if (asJson) {
        console.log(JSON.stringify(data, null, 2))
      } else {
        console.log(`Redid batch for ${author} rev=${data.project.rev}`)
      }
      return
    }

    case "notes":
    case "note": {
      const id = resolveProjectId(flags)
      const sub = cmd === "note" ? positionals[1] : "list"
      const noteId = positionals[2]
      const project = await fetchProject(baseUrl, id)
      if (sub === "list" || sub === "show") {
        const files = await apiRequest<NoteFiles>(baseUrl, "GET", `/api/p/${encodeURIComponent(id)}/annotations`)
        if (files.rev !== project.rev) throw new Error("Cut changed while reading notes. Refresh and retry.")
        if (sub === "show") {
          const n = project.annotations.find((a) => a.id === noteId)
          if (!n) throw new Error(`Unknown note "${noteId}"`)
          if (asJson) console.log(JSON.stringify({ rev: project.rev, annotation: noteContext(project, n, files) }, null, 2))
          else printBrief(project, files, { note: n.id })
          return
        }
        const annotations = project.annotations
          .filter((a) => (!flags.open || a.status === "open") && (!flags.ready || a.status === "sent"))
          .sort((a, b) => Number(b.priority === "urgent") - Number(a.priority === "urgent") || a.start - b.start)
          .map((a) => ({
            ...a, strokeCount: a.strokes.length, hasDrawing: !!a.strokes.length,
            snapshot: files.snapshots[a.id] ?? null, original: files.originals[a.id] ?? null,
          }))
        if (asJson) console.log(JSON.stringify({ rev: project.rev, annotations }, null, 2))
        else if (!annotations.length) console.log(flags.open ? "No open notes." : "No notes.")
        else {
          const rows = [["ID", "STATUS", "RANGE", "STROKES", "SNAPSHOT", "REQUEST / LATEST"]]
          for (const a of annotations) {
            const latest = a.review?.at(-1)?.text
            rows.push([
              a.id, `${a.priority === "urgent" ? "! " : ""}${a.status === "sent" ? "ready" : a.status}`,
              `${a.start}..${a.end}f (${formatTimecode(a.start, project.fps)})`, String(a.strokeCount),
              a.snapshot ?? "-", [a.text, latest].filter(Boolean).join(" / ").replace(/\r?\n/g, " ").slice(0, 160),
            ])
          }
          console.log(padTable(rows))
          console.log(`\nr${project.rev} · Inspect the snapshot and 'brief --note <id>' before editing. Verify, then 'note ready <id> "What changed"'.`)
        }
        return
      }
      if (!noteId || !["ready", "reopen", "done"].includes(sub)) throw new Error("Usage: splice note <show|ready|reopen|done> <id> [summary]")
      const author = getAuthor(flags)
      const n = project.annotations.find((a) => a.id === noteId)
      if (!n) throw new Error(`Unknown note "${noteId}"`)
      const text = positionals.slice(3).join(" ").trim()
      if (sub === "ready" && !text) throw new Error("Describe what changed: splice note ready <id> \"Summary\"")
      const status = sub === "ready" ? "sent" : sub === "done" ? "done" : "open"
      if (n.status === "done" && sub === "ready") throw new Error("This note is already closed. Reopen it first.")
      const review = [...(n.review ?? []), { author, time: Date.now(), rev: project.rev + 1, status, text } as ReviewEvent]
      const next = await postOps(baseUrl, id, author, [
        { op: "annotation.set", id: noteId, patch: { status, review } },
      ], project.rev)
      if (asJson) console.log(JSON.stringify({ project: next }, null, 2))
      else console.log(`Note ${noteId} · ${sub === "ready" ? "ready for review" : status} · r${next.rev}`)
      return
    }

    case "frame": {
      const id = resolveProjectId(flags)
      const tArg = positionals[1]
      if (!tArg) {
        throw new Error("Usage: splice frame <t> [-o out.jpg]")
      }
      const project = await fetchProject(baseUrl, id)
      const frame = parseTime(tArg, project.fps)
      const outPath = path.resolve(
        typeof flags.out === "string" ? flags.out : `frame-${frame}.jpg`,
      )

      const res = await fetch(frameUrl(baseUrl, id, frame, flags))
      if (!res.ok) {
        const text = await res.text()
        let msg = text
        try {
          const parsed = JSON.parse(text) as { error?: string }
          if (parsed.error) msg = parsed.error
        } catch {}
        throw new Error(`HTTP ${res.status}: ${msg}`)
      }
      const bytes = new Uint8Array(await res.arrayBuffer())
      const key = res.headers.get("x-frame-key") ?? ""
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      fs.writeFileSync(outPath, bytes)

      if (asJson) {
        console.log(JSON.stringify({ frame, path: outPath, key, bytes: bytes.length }, null, 2))
      } else {
        console.log(`Saved frame ${frame} -> ${outPath} (${bytes.length} bytes, key=${key})`)
      }
      return
    }

    case "export": {
      const id = resolveProjectId(flags)
      const wait = flags.wait === true
      const body: Record<string, unknown> = {}
      if (typeof flags.from === "string" || typeof flags.to === "string") {
        const project = await fetchProject(baseUrl, id)
        const from = typeof flags.from === "string" ? parseTime(flags.from, project.fps) : 0
        const to =
          typeof flags.to === "string" ? parseTime(flags.to, project.fps) : projectDuration(project)
        body.range = [from, to]
      }

      let status = await apiRequest<{
        state: "idle" | "running" | "done" | "error"
        done: number
        total: number
        path?: string
        error?: string
      }>(baseUrl, "POST", `/api/p/${encodeURIComponent(id)}/export`, body)

      if (wait) {
        while (status.state === "running") {
          if (!asJson) {
            process.stderr.write(`\rExporting: ${status.done}/${status.total} frames...`)
          }
          await Bun.sleep(500)
          status = await apiRequest(baseUrl, "GET", `/api/p/${encodeURIComponent(id)}/export`)
        }
        if (!asJson) process.stderr.write("\n")
      }

      if (asJson) {
        console.log(JSON.stringify(status, null, 2))
      } else {
        if (status.state === "done") {
          console.log(`Export complete: ${status.path ?? "(unknown path)"} (${status.done}/${status.total} frames)`)
        } else if (status.state === "error") {
          throw new Error(`Export failed: ${status.error ?? "unknown error"}`)
        } else {
          console.log(`Export ${status.state}: ${status.done}/${status.total} frames -> ${status.path ?? ""}`)
        }
      }
      if (status.state === "error") {
        process.exit(1)
      }
      return
    }

    default:
      throw new Error(`Unknown command "${cmd}". Run "splice --help" for usage.`)
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err)
  if (process.argv.includes("--json")) {
    console.error(JSON.stringify({ error: msg }))
  } else {
    console.error(`Error: ${msg}`)
  }
  process.exit(1)
})