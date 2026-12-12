import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"

export const HOST = "127.0.0.1"
export const PREVIEW_SCALE = 0.5
export const PREVIEW_QUALITY = 80

export const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024 * 1024 // 64 GiB
export const MAX_TIMELINE_SECONDS = 24 * 3600 // 24 hours

export function maxTimelineFrames(fps: number): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? Math.min(fps, 1000) : 30
  return Math.floor(safeFps * MAX_TIMELINE_SECONDS)
}

export function getPort(): number {
  const raw = process.env.SPLICE_PORT
  if (!raw) return 4740
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`Invalid SPLICE_PORT: ${raw}`)
  }
  return parsed
}

export function getSpliceHome(): string {
  const raw = process.env.SPLICE_HOME
  if (raw && raw.trim()) {
    return path.resolve(raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw)
  }
  return path.join(os.homedir(), "Splice")
}

export function getEngineBin(): string {
  if (process.env.SPLICE_ENGINE) {
    return path.resolve(process.env.SPLICE_ENGINE)
  }
  return path.resolve(import.meta.dir, "../../engine/target/release/splice-engine")
}

export function getWebDist(): string {
  return path.resolve(process.env.SPLICE_WEB_DIST || path.join(import.meta.dir, "../../web/dist"))
}

function parsePositiveNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === "") return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return fallback
  return n
}

export function getCacheMaxBytes(): number {
  return parsePositiveNumberEnv("SPLICE_CACHE_MAX_BYTES", 8 * 1024 * 1024 * 1024)
}

export function getCacheOrphanMs(): number {
  return parsePositiveNumberEnv("SPLICE_CACHE_ORPHAN_MS", 10 * 60 * 1000)
}

export function getFillAheadSec(): number {
  return parsePositiveNumberEnv("SPLICE_FILL_AHEAD_SEC", 60)
}

export function getFillBehindSec(): number {
  return parsePositiveNumberEnv("SPLICE_FILL_BEHIND_SEC", 10)
}

export function getHistoryMax(): number {
  const n = Math.floor(parsePositiveNumberEnv("SPLICE_HISTORY_MAX", 200))
  return n > 0 ? n : 200
}

export interface AllowedHosts {
  exact: Set<string> // host:port exact matches (e.g. "127.0.0.1:4740", "localhost:4740")
  hostnames: Set<string> // bare hostnames matched with any port (e.g. "splice.example.com")
}

export function getAllowedHosts(port: number): AllowedHosts {
  const exact = new Set<string>([`127.0.0.1:${port}`, `localhost:${port}`])
  const hostnames = new Set<string>()
  const raw = process.env.SPLICE_ALLOWED_HOSTS ?? ""
  for (const part of raw.split(",")) {
    const entry = part.trim().toLowerCase()
    if (!entry) continue
    if (entry.includes(":")) {
      exact.add(entry)
    } else {
      hostnames.add(entry)
    }
  }
  return { exact, hostnames }
}

export function isHostAllowed(hostHeader: string | null, allowed: AllowedHosts): boolean {
  if (!hostHeader) return false
  const h = hostHeader.trim().toLowerCase()
  if (!h) return false
  if (allowed.exact.has(h)) return true
  // Strip optional :port for bare allowed hostnames (IPv6 bracket hosts not matched here)
  const colonIdx = h.lastIndexOf(":")
  const bare = colonIdx > 0 && !h.includes("]") ? h.slice(0, colonIdx) : h
  return allowed.hostnames.has(bare)
}

export function isOriginAllowed(originHeader: string | null, allowed: AllowedHosts): boolean {
  if (originHeader === null) return true // No Origin header (curl, CLI, engine)
  const raw = originHeader.trim()
  if (!raw || raw === "null") return false
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
  return isHostAllowed(parsed.host, allowed)
}

export function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(3).toString("hex")}`
}

export function slugify(text: string, fallback = "untitled"): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
  return slug || fallback
}