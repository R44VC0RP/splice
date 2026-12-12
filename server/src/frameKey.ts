import type { Media, Motion, Project, Ranges } from "../../shared/types"
import { PREVIEW_QUALITY, PREVIEW_SCALE } from "./config"

export interface FrameKeyInfo {
  key: string
  layers: [string, number][]
  /** First video layer [mediaId, srcFrame] if any, for O(1) reverse timeline lookup */
  topVideo?: [string, number]
  /** Animated graphic over a still or blank background (no video source to reverse-map). */
  motionFrame?: number
  /** True when frame is blank or contains only still images (uniform across a clip segment) */
  isUniform: boolean
}

// Project snapshots are immutable. Index once so importing a whole subtitle
// file doesn't make every frame request scan and serialize every cue.
type IndexedLayer = { start: number; end: number; maxEnd: number; order: number; key: string; animated: boolean }
const indices = new WeakMap<Motion[], IndexedLayer[]>()
function motionAt(layers: Motion[], frame: number) {
  let index = indices.get(layers)
  if (!index) {
    index = layers.filter((m) => !m.hidden).map(({ id, note, take, hidden, ...m }, order) => ({
      start: m.start, end: m.start + m.dur, order, maxEnd: 0,
      key: new Bun.CryptoHasher("sha256").update(JSON.stringify(m)).digest("hex").slice(0, 32),
      animated: !!(m.keys?.length || m.enter || m.exit || m.animation || m.kind === "progress"),
    })).sort((a, b) => a.start - b.start)
    let max = 0
    for (const m of index) m.maxEnd = max = Math.max(max, m.end)
    indices.set(layers, index)
  }
  let lo = 0, hi = index.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (index[mid].start <= frame) lo = mid + 1
    else hi = mid
  }
  const active: IndexedLayer[] = []
  for (let i = lo - 1; i >= 0 && index[i].maxEnd > frame; --i) {
    if (index[i].end > frame) active.push(index[i])
  }
  return active.sort((a, b) => a.order - b.order)
}

function fullyOccludes(
  project: Project,
  media: Media | undefined,
  opaqueVideoIds?: ReadonlySet<string>,
): boolean {
  if (!media || media.kind !== "video") return false
  if (!opaqueVideoIds || !opaqueVideoIds.has(media.id)) return false
  if (!media.width || !media.height || !project.width || !project.height) return false
  // Mirrors engine/src/scene.rs:
  // fills_canvas = (img.width as u64) * (h as u64) == (img.height as u64) * (w as u64)
  // fully_occludes = clip.kind == MediaKind::Video && fills_canvas && !img.id.starts_with("vfa:")
  return (
    BigInt(media.width) * BigInt(project.height) ===
    BigInt(media.height) * BigInt(project.width)
  )
}

/**
 * Compute the content-addressed frame key and layer metadata at timeline frame `n`.
 * Hidden video tracks contribute nothing and do not occlude.
 * `muted`, `solo`, `locked`, `link`, and audio tracks never affect the frame key.
 * Stops collecting lower video layers once a covering opaque full-frame video clip
 * mirrors `engine/src/scene.rs`'s `fully_occludes` rule.
 */
export function computeFrameInfo(
  project: Project,
  frame: number,
  scale = PREVIEW_SCALE,
  quality = PREVIEW_QUALITY,
  opaqueVideoIds?: ReadonlySet<string>,
  mediaByIdArg?: ReadonlyMap<string, Media>,
): FrameKeyInfo {
  const mediaById = mediaByIdArg ?? new Map(project.media.map((m) => [m.id, m]))

  const layers: [string, number][] = []
  let topVideo: [string, number] | undefined
  let hasVideoLayer = false

  tracks: for (const track of project.tracks) {
    if (track.kind !== "video" || track.hidden) continue
    for (const clip of project.clips) {
      if (clip.track !== track.id) continue
      if (frame >= clip.start && frame < clip.start + clip.dur) {
        const media = mediaById.get(clip.media)
        const srcFrame = media?.kind === "image" ? 0 : clip.in + (frame - clip.start)
        layers.push([clip.media, srcFrame])
        if (media?.kind !== "image") {
          hasVideoLayer = true
          if (!topVideo) topVideo = [clip.media, srcFrame]
        }
        if (fullyOccludes(project, media, opaqueVideoIds)) break tracks
        break
      }
    }
  }

  const active = project.motion?.length ? motionAt(project.motion, frame) : []
  const animated = active.some((m) => m.animated)
  // Leave existing JPEGs valid wherever no motion is visible.
  const parts: unknown[] = [1, project.width, project.height, project.fps, scale, quality, layers]
  if (active.length) parts.push("motion-v1", active.map((m) => m.key), animated ? frame : null)
  const payload = JSON.stringify(parts)
  const hasher = new Bun.CryptoHasher("sha256")
  hasher.update(payload)
  return {
    key: hasher.digest("hex").slice(0, 32),
    layers,
    topVideo,
    motionFrame: !hasVideoLayer && animated ? frame : undefined,
    isUniform: !hasVideoLayer && !animated,
  }
}

export function computeFrameKey(
  project: Project,
  frame: number,
  scale = PREVIEW_SCALE,
  quality = PREVIEW_QUALITY,
  opaqueVideoIds?: ReadonlySet<string>,
  mediaById?: ReadonlyMap<string, Media>,
): string {
  return computeFrameInfo(project, frame, scale, quality, opaqueVideoIds, mediaById).key
}

/**
 * Merge unsorted/overlapping/adjacent inclusive [first, last] ranges into minimal sorted ranges.
 */
export function mergeRanges(input: Ranges): Ranges {
  if (input.length === 0) return []
  const sorted = input
    .filter(([a, b]) => Number.isInteger(a) && Number.isInteger(b) && a <= b)
    .sort((x, y) => x[0] - y[0] || x[1] - y[1])
  if (sorted.length === 0) return []

  const out: Ranges = [[sorted[0][0], sorted[0][1]]]
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i]
    const last = out[out.length - 1]
    if (start <= last[1] + 1) {
      if (end > last[1]) last[1] = end
    } else {
      out.push([start, end])
    }
  }
  return out
}