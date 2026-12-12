import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import type { Media } from "../../shared/types"
import { OpError } from "./errors"

export const AUDIO_PROXY_VERSION = 2

export interface MediaInfo {
  bytes: number
  added: number
  audio?: {
    sampleRate: number
    channels: number
    streams: number
  }
  video?: {
    codec: string
    pixFmt: string
  }
}

export interface ProbeResult {
  kind: "video" | "audio" | "image"
  seconds: number
  width?: number
  height?: number
  fps?: number
  hasAudio: boolean
  audioStreamCount: number
  audioSampleRate?: number
  audioChannels?: number
  videoCodec?: string
  videoPixFmt?: string
  /** True when video provably has no alpha channel (matches engine fully_occludes) */
  opaqueVideo: boolean
}

interface FFProbeSideData {
  side_data_type?: string
  rotation?: number
}

interface FFProbeStream {
  codec_type?: string
  codec_name?: string
  pix_fmt?: string
  width?: number
  height?: number
  sample_rate?: string
  channels?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  duration?: string
  nb_frames?: string
  tags?: Record<string, string>
  side_data_list?: FFProbeSideData[]
  disposition?: {
    attached_pic?: number
  }
}

interface FFProbeOutput {
  streams?: FFProbeStream[]
  format?: {
    format_name?: string
    duration?: string
  }
}

const IMAGE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".bmp",
  ".tif",
  ".tiff",
  ".heic",
  ".avif",
])

const IMAGE_CODECS = new Set([
  "png",
  "webp",
  "bmp",
  "tiff",
  "avif",
])

/**
 * Pixel formats guaranteed to have AV_PIX_FMT_FLAG_ALPHA == 0 in FFmpeg.
 * Used conservatively to mirror engine/src/scene.rs `fully_occludes`.
 */
const OPAQUE_PIX_FMTS = new Set([
  "yuv420p",
  "yuvj420p",
  "yuv422p",
  "yuvj422p",
  "yuv444p",
  "yuvj444p",
  "yuv420p10le",
  "yuv420p10be",
  "yuv422p10le",
  "yuv422p10be",
  "yuv444p10le",
  "yuv444p10be",
  "yuv420p12le",
  "yuv422p12le",
  "yuv444p12le",
  "nv12",
  "nv21",
  "p010le",
  "p016le",
  "rgb24",
  "bgr24",
  "gray",
  "gray16le",
  "uyvy422",
  "yuyv422",
])

function parseFraction(rate?: string): number | undefined {
  if (!rate || rate === "0/0") return undefined
  const parts = rate.split("/")
  if (parts.length === 2) {
    const num = Number.parseFloat(parts[0])
    const den = Number.parseFloat(parts[1])
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      const val = num / den
      return Math.abs(val - Math.round(val)) < 0.001 ? Math.round(val) : Math.round(val * 1000) / 1000
    }
    return undefined
  }
  const n = Number.parseFloat(rate)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function parsePositiveFloat(v?: string): number | undefined {
  if (!v) return undefined
  const n = Number.parseFloat(v)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function getStreamRotation(vs: FFProbeStream): number {
  if (Array.isArray(vs.side_data_list)) {
    for (const sd of vs.side_data_list) {
      if (typeof sd.rotation === "number" && Number.isFinite(sd.rotation)) {
        return sd.rotation
      }
    }
  }
  if (vs.tags?.rotate !== undefined) {
    const parsed = Number.parseFloat(vs.tags.rotate)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function isOpaqueVideo(vs: FFProbeStream): boolean {
  if (vs.tags?.alpha_mode === "1") return false
  const pixFmt = (vs.pix_fmt ?? "").toLowerCase()
  return OPAQUE_PIX_FMTS.has(pixFmt)
}

/**
 * Fallback duration probe for streams missing container duration metadata
 * (e.g. non-seekable MediaRecorder WebM or raw .h264 Annex-B).
 */
async function probeDurationFromPackets(
  filePath: string,
  streamSelector: "v:0" | "a:0",
  fps?: number,
): Promise<number> {
  const proc = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "quiet",
      "-select_streams",
      streamSelector,
      "-show_entries",
      "packet=pts_time,dts_time,duration_time",
      "-of",
      "csv=p=0",
      filePath,
    ],
    { stdout: "pipe", stderr: "ignore" },
  )

  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let leftover = ""
  let packetCount = 0
  let minStart = Infinity
  let maxEnd = 0

  const handleLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    packetCount++
    const [ptsStr, dtsStr, durStr] = trimmed.split(",")
    const pts = ptsStr && ptsStr !== "N/A" ? Number.parseFloat(ptsStr) : NaN
    const dts = dtsStr && dtsStr !== "N/A" ? Number.parseFloat(dtsStr) : NaN
    const dur = durStr && durStr !== "N/A" ? Number.parseFloat(durStr) : 0
    const t = Number.isFinite(pts) ? pts : dts
    if (Number.isFinite(t)) {
      if (t < minStart) minStart = t
      const end = t + (Number.isFinite(dur) && dur > 0 ? dur : 0)
      if (end > maxEnd) maxEnd = end
    }
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    leftover += decoder.decode(value, { stream: true })
    let nl: number
    while ((nl = leftover.indexOf("\n")) !== -1) {
      handleLine(leftover.slice(0, nl))
      leftover = leftover.slice(nl + 1)
    }
  }
  if (leftover.trim()) handleLine(leftover)
  await proc.exited

  if (maxEnd > 0) {
    if (minStart < Infinity && minStart > 0 && maxEnd > minStart) {
      return maxEnd - minStart
    }
    return maxEnd
  }
  if (packetCount > 0) {
    const rate = fps && Number.isFinite(fps) && fps > 0 ? fps : 30
    return packetCount / rate
  }
  return 0
}

export async function probeVideoOpaque(filePath: string): Promise<boolean> {
  if (!fs.existsSync(filePath)) return false
  try {
    const proc = Bun.spawn(
      [
        "ffprobe",
        "-v",
        "quiet",
        "-select_streams",
        "v:0",
        "-print_format",
        "json",
        "-show_streams",
        filePath,
      ],
      { stdout: "pipe", stderr: "ignore" },
    )
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    if (exitCode !== 0) return false
    const data = JSON.parse(stdout) as FFProbeOutput
    const vs = data.streams?.[0]
    if (!vs) return false
    return isOpaqueVideo(vs)
  } catch {
    return false
  }
}

export async function probeAudioStreamCount(filePath: string): Promise<number> {
  if (!fs.existsSync(filePath)) return 0
  try {
    const proc = Bun.spawn(
      [
        "ffprobe",
        "-v",
        "quiet",
        "-select_streams",
        "a",
        "-show_entries",
        "stream=index",
        "-of",
        "csv=p=0",
        filePath,
      ],
      { stdout: "pipe", stderr: "ignore" },
    )
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    if (exitCode !== 0) return 1
    const count = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean).length
    return count
  } catch {
    return 1
  }
}

export async function ffprobeFile(filePath: string): Promise<ProbeResult> {
  const proc = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "quiet",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      filePath,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  if (exitCode !== 0) {
    throw new OpError(`ffprobe failed for "${path.basename(filePath)}": ${stderr.trim() || `exit ${exitCode}`}`)
  }

  let data: FFProbeOutput
  try {
    data = JSON.parse(stdout) as FFProbeOutput
  } catch {
    throw new OpError(`ffprobe returned invalid JSON for "${path.basename(filePath)}"`)
  }

  const streams = data.streams ?? []
  const audioStreams = streams.filter((s) => s.codec_type === "audio")
  const videoStreams = streams.filter(
    (s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1,
  )

  const ext = path.extname(filePath).toLowerCase()
  const formatName = (data.format?.format_name ?? "").toLowerCase()
  const formatDur = parsePositiveFloat(data.format?.duration)

  if (videoStreams.length > 0) {
    const vs = videoStreams[0]
    const codec = (vs.codec_name ?? "").toLowerCase()
    const nbFrames = vs.nb_frames ? Number.parseInt(vs.nb_frames, 10) : undefined
    const streamDur = parsePositiveFloat(vs.duration)
    const dur = formatDur ?? streamDur

    const rotMod = ((Math.round(getStreamRotation(vs)) % 360) + 360) % 360
    const swapped = rotMod === 90 || rotMod === 270
    const displayWidth = swapped ? vs.height : vs.width
    const displayHeight = swapped ? vs.width : vs.height

    const looksLikeImage =
      audioStreams.length === 0 &&
      (IMAGE_EXTS.has(ext) ||
        IMAGE_CODECS.has(codec) ||
        formatName.includes("image2") ||
        formatName.includes("_pipe") ||
        (codec === "mjpeg" && (nbFrames === 1 || dur === undefined)) ||
        (codec === "gif" && nbFrames === 1))

    if (looksLikeImage) {
      return {
        kind: "image",
        seconds: 0,
        width: displayWidth,
        height: displayHeight,
        hasAudio: false,
        audioStreamCount: 0,
        opaqueVideo: false,
      }
    }

    const fps = parseFraction(vs.avg_frame_rate) ?? parseFraction(vs.r_frame_rate)
    let seconds = dur ?? 0
    if (seconds <= 0) {
      seconds = await probeDurationFromPackets(filePath, "v:0", fps)
      if (seconds <= 0 && audioStreams.length > 0) {
        seconds = await probeDurationFromPackets(filePath, "a:0")
      }
    }

    const as0 = audioStreams[0]
    const audioSampleRate = as0?.sample_rate ? Number.parseInt(as0.sample_rate, 10) : undefined
    const audioChannels = typeof as0?.channels === "number" ? as0.channels : undefined

    return {
      kind: "video",
      seconds,
      width: displayWidth,
      height: displayHeight,
      fps,
      hasAudio: audioStreams.length > 0,
      audioStreamCount: audioStreams.length,
      ...(audioSampleRate && Number.isFinite(audioSampleRate) ? { audioSampleRate } : {}),
      ...(audioChannels && Number.isFinite(audioChannels) ? { audioChannels } : {}),
      ...(vs.codec_name ? { videoCodec: vs.codec_name } : {}),
      ...(vs.pix_fmt ? { videoPixFmt: vs.pix_fmt } : {}),
      opaqueVideo: isOpaqueVideo(vs),
    }
  }

  if (audioStreams.length > 0) {
    const as = audioStreams[0]
    let seconds = formatDur ?? parsePositiveFloat(as.duration) ?? 0
    if (seconds <= 0) {
      seconds = await probeDurationFromPackets(filePath, "a:0")
    }
    const audioSampleRate = as.sample_rate ? Number.parseInt(as.sample_rate, 10) : undefined
    const audioChannels = typeof as.channels === "number" ? as.channels : undefined
    return {
      kind: "audio",
      seconds,
      hasAudio: true,
      audioStreamCount: audioStreams.length,
      ...(audioSampleRate && Number.isFinite(audioSampleRate) ? { audioSampleRate } : {}),
      ...(audioChannels && Number.isFinite(audioChannels) ? { audioChannels } : {}),
      opaqueVideo: false,
    }
  }

  throw new OpError(`Unsupported media file "${path.basename(filePath)}": no video, audio, or image stream`)
}

function buildAmixArgs(audioStreamCount: number): string[] {
  if (audioStreamCount <= 1) return []
  const inputs = Array.from({ length: audioStreamCount }, (_, i) => `[0:a:${i}]`).join("")
  return [
    "-filter_complex",
    `${inputs}amix=inputs=${audioStreamCount}:duration=longest:dropout_transition=0:normalize=0[aout]`,
    "-map",
    "[aout]",
  ]
}

export function audioProxyVersionPath(proxyPath: string): string {
  return `${proxyPath}.ver`
}

export function isAudioProxyCurrent(proxyPath: string): boolean {
  if (!fs.existsSync(proxyPath)) return false
  const verPath = audioProxyVersionPath(proxyPath)
  if (!fs.existsSync(verPath)) return false
  try {
    const v = Number.parseInt(fs.readFileSync(verPath, "utf8").trim(), 10)
    return v === AUDIO_PROXY_VERSION
  } catch {
    return false
  }
}

export async function generateAudioProxy(
  mediaPath: string,
  proxyPath: string,
  audioStreamCount = 1,
): Promise<void> {
  const tmpPath = `${proxyPath}.${crypto.randomBytes(3).toString("hex")}.tmp.m4a`
  const mixArgs = buildAmixArgs(audioStreamCount)
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-v",
      "error",
      "-y",
      "-i",
      mediaPath,
      "-vn",
      ...mixArgs,
      "-c:a",
      "aac",
      "-b:a",
      "256k",
      "-ac",
      "2",
      "-ar",
      "48000",
      "-movflags",
      "+faststart",
      tmpPath,
    ],
    { stdout: "ignore", stderr: "pipe" },
  )

  const [stderr, exitCode] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  if (exitCode !== 0) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {}
    throw new Error(`ffmpeg audio proxy failed: ${stderr.trim() || `exit ${exitCode}`}`)
  }

  fs.renameSync(tmpPath, proxyPath)
  const verTmp = `${audioProxyVersionPath(proxyPath)}.${crypto.randomBytes(3).toString("hex")}.tmp`
  fs.writeFileSync(verTmp, `${AUDIO_PROXY_VERSION}\n`, "utf8")
  fs.renameSync(verTmp, audioProxyVersionPath(proxyPath))
}

const inFlightProxyRebuilds = new Map<string, Promise<void>>()

/**
 * Lazily rebuild an audio proxy (and peaks) when missing or built with an older version.
 */
export async function ensureAudioProxyCurrent(projectDir: string, media: Media): Promise<string> {
  const proxiesDir = path.join(projectDir, "proxies")
  const proxyPath = path.join(proxiesDir, `${media.id}.m4a`)
  if (isAudioProxyCurrent(proxyPath)) return proxyPath

  const existing = inFlightProxyRebuilds.get(proxyPath)
  if (existing) {
    await existing
    return proxyPath
  }

  const task = (async () => {
    try {
      const mediaPath = path.join(projectDir, "media", media.file)
      if (!fs.existsSync(mediaPath)) {
        if (fs.existsSync(proxyPath)) return
        throw new Error(`Source media missing for "${media.id}"`)
      }
      fs.mkdirSync(proxiesDir, { recursive: true })
      const streamCount = Math.max(1, await probeAudioStreamCount(mediaPath))
      const peaksPath = path.join(proxiesDir, `${media.id}.peaks.json`)
      await Promise.all([
        generateAudioProxy(mediaPath, proxyPath, streamCount),
        generatePeaks(mediaPath, peaksPath, streamCount),
      ])
    } finally {
      inFlightProxyRebuilds.delete(proxyPath)
    }
  })()

  inFlightProxyRebuilds.set(proxyPath, task)
  await task
  return proxyPath
}

export interface PeaksData {
  perSecond: number
  peaks: number[]
}

export async function generatePeaks(
  mediaPath: string,
  peaksPath: string,
  audioStreamCount = 1,
): Promise<PeaksData> {
  const sampleRate = 8000
  const perSecond = 100
  const samplesPerBucket = sampleRate / perSecond // 80 samples per 10ms bucket
  const mixArgs = buildAmixArgs(audioStreamCount)

  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-v",
      "error",
      "-i",
      mediaPath,
      "-vn",
      ...mixArgs,
      "-ac",
      "1",
      "-ar",
      String(sampleRate),
      "-f",
      "s16le",
      "-",
    ],
    { stdout: "pipe", stderr: "pipe" },
  )

  const peaks: number[] = []
  let bucketMax = 0
  let bucketCount = 0
  let carryByte: number | null = null

  const stderrPromise = new Response(proc.stderr).text()

  const reader = proc.stdout.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value || value.length === 0) continue

    let offset = 0
    if (carryByte !== null) {
      const lo = carryByte
      const hi = value[0]
      carryByte = null
      offset = 1
      let sample = lo | (hi << 8)
      if (sample >= 0x8000) sample -= 0x10000
      const abs = Math.min(1, Math.abs(sample) / 32768)
      if (abs > bucketMax) bucketMax = abs
      bucketCount++
      if (bucketCount === samplesPerBucket) {
        peaks.push(Math.round(bucketMax * 10000) / 10000)
        bucketMax = 0
        bucketCount = 0
      }
    }

    const usableEnd = value.length - ((value.length - offset) % 2)
    for (let i = offset; i < usableEnd; i += 2) {
      let sample = value[i] | (value[i + 1] << 8)
      if (sample >= 0x8000) sample -= 0x10000
      const abs = Math.min(1, Math.abs(sample) / 32768)
      if (abs > bucketMax) bucketMax = abs
      bucketCount++
      if (bucketCount === samplesPerBucket) {
        peaks.push(Math.round(bucketMax * 10000) / 10000)
        bucketMax = 0
        bucketCount = 0
      }
    }

    if (usableEnd < value.length) {
      carryByte = value[value.length - 1]
    }
  }

  if (bucketCount > 0) {
    peaks.push(Math.round(bucketMax * 10000) / 10000)
  }

  const [stderr, exitCode] = await Promise.all([stderrPromise, proc.exited])
  if (exitCode !== 0) {
    throw new Error(`ffmpeg peaks extraction failed: ${stderr.trim() || `exit ${exitCode}`}`)
  }

  const result: PeaksData = { perSecond, peaks }
  const tmpPath = `${peaksPath}.${crypto.randomBytes(3).toString("hex")}.tmp`
  await Bun.write(tmpPath, JSON.stringify(result))
  fs.renameSync(tmpPath, peaksPath)
  return result
}

export function buildMediaInfoFromProbe(
  mediaPath: string,
  probe: ProbeResult,
  added = Date.now(),
): MediaInfo {
  const bytes = fs.existsSync(mediaPath) ? fs.statSync(mediaPath).size : 0
  const info: MediaInfo = { bytes, added }
  if (probe.hasAudio && probe.audioStreamCount > 0) {
    info.audio = {
      sampleRate: probe.audioSampleRate ?? 0,
      channels: probe.audioChannels ?? 0,
      streams: probe.audioStreamCount,
    }
  }
  if (probe.kind === "video") {
    info.video = {
      codec: probe.videoCodec ?? "",
      pixFmt: probe.videoPixFmt ?? "",
    }
  }
  return info
}

export function writeMediaInfo(infoPath: string, info: MediaInfo): void {
  fs.mkdirSync(path.dirname(infoPath), { recursive: true })
  const tmpPath = `${infoPath}.${crypto.randomBytes(3).toString("hex")}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(info) + "\n", "utf8")
  fs.renameSync(tmpPath, infoPath)
}

const inFlightMediaInfo = new Map<string, Promise<MediaInfo>>()

export async function getOrBuildMediaInfo(projectDir: string, media: Media): Promise<MediaInfo> {
  const infoPath = path.join(projectDir, "proxies", `${media.id}.info.json`)
  if (fs.existsSync(infoPath)) {
    try {
      return JSON.parse(fs.readFileSync(infoPath, "utf8")) as MediaInfo
    } catch {
      // Fall through and rebuild corrupt info file
    }
  }

  const existing = inFlightMediaInfo.get(infoPath)
  if (existing) return existing

  const task = (async () => {
    try {
      const mediaPath = path.join(projectDir, "media", media.file)
      if (!fs.existsSync(mediaPath)) {
        throw new OpError(`Media file missing for "${media.id}"`)
      }
      const stat = fs.statSync(mediaPath)
      const added = Math.round(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs)
      const probe = await ffprobeFile(mediaPath)
      const info = buildMediaInfoFromProbe(mediaPath, probe, added)
      writeMediaInfo(infoPath, info)
      return info
    } finally {
      inFlightMediaInfo.delete(infoPath)
    }
  })()

  inFlightMediaInfo.set(infoPath, task)
  return task
}

const inFlightThumbs = new Map<string, Promise<string>>()

export async function getOrGenerateThumb(
  projectDir: string,
  media: Media,
  fps: number,
  frame: number,
): Promise<string> {
  const safeFrame = Math.max(0, Math.floor(frame))
  const thumbPath = path.join(projectDir, "proxies", `${media.id}.thumb.${safeFrame}.jpg`)
  if (fs.existsSync(thumbPath)) return thumbPath

  const existing = inFlightThumbs.get(thumbPath)
  if (existing) return existing

  const task = (async () => {
    const mediaPath = path.join(projectDir, "media", media.file)
    const tmpPath = `${thumbPath}.${crypto.randomBytes(3).toString("hex")}.tmp.jpg`

    const runFfmpeg = async (args: string[]) => {
      const proc = Bun.spawn(["ffmpeg", "-v", "error", "-y", ...args], {
        stdout: "ignore",
        stderr: "pipe",
      })
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      return { exitCode, stderr }
    }

    if (media.kind === "image") {
      const res = await runFfmpeg([
        "-i",
        mediaPath,
        "-vf",
        "scale=320:-2",
        "-frames:v",
        "1",
        "-q:v",
        "4",
        tmpPath,
      ])
      if (res.exitCode !== 0 || !fs.existsSync(tmpPath)) {
        throw new Error(`Thumbnail generation failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`)
      }
    } else {
      const maxSec = Math.max(0, media.seconds - 0.02)
      const targetSec = Math.min(safeFrame / Math.max(1, fps), maxSec)
      let res = await runFfmpeg([
        "-ss",
        targetSec.toFixed(4),
        "-i",
        mediaPath,
        "-vf",
        "scale=320:-2",
        "-frames:v",
        "1",
        "-q:v",
        "4",
        tmpPath,
      ])
      if (res.exitCode !== 0 || !fs.existsSync(tmpPath) || fs.statSync(tmpPath).size === 0) {
        res = await runFfmpeg([
          "-i",
          mediaPath,
          "-vf",
          "scale=320:-2",
          "-frames:v",
          "1",
          "-q:v",
          "4",
          tmpPath,
        ])
      }
      if (res.exitCode !== 0 || !fs.existsSync(tmpPath)) {
        throw new Error(`Thumbnail generation failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`)
      }
    }

    fs.renameSync(tmpPath, thumbPath)
    return thumbPath
  })()

  inFlightThumbs.set(thumbPath, task)
  try {
    return await task
  } finally {
    inFlightThumbs.delete(thumbPath)
  }
}