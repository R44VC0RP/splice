import type { Clip, Media, Op, Project, Track } from "../../../shared/types"
import { genId, maxTimelineFrames } from "../config"
import { NotFoundError, OpError } from "../errors"
import { getOrBuildMediaInfo } from "../media"
import type { OpHandlerResult, ServerModule, UndoExpectation } from "./types"

function assertNonEmptyString(val: unknown, label: string): asserts val is string {
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new OpError(`${label} must be a non-empty string`)
  }
}

function assertSafeInt(
  val: unknown,
  label: string,
  min = -Infinity,
  max = Number.MAX_SAFE_INTEGER,
): asserts val is number {
  if (typeof val !== "number" || !Number.isSafeInteger(val) || val < min || val > max) {
    const bounds =
      min > -Infinity && max < Number.MAX_SAFE_INTEGER
        ? ` between ${min} and ${max}`
        : min > -Infinity
          ? ` >= ${min}`
          : ""
    throw new OpError(`${label} must be a safe integer${bounds}`)
  }
}

function assertFiniteNumber(val: unknown, label: string): asserts val is number {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new OpError(`${label} must be a finite number`)
  }
}

function assertBoolean(val: unknown, label: string): asserts val is boolean {
  if (typeof val !== "boolean") {
    throw new OpError(`${label} must be a boolean`)
  }
}

function assertOptionalBoolean(val: unknown, label: string): void {
  if (val !== undefined && typeof val !== "boolean") {
    throw new OpError(`${label} must be a boolean`)
  }
}

function assertTrackUnlocked(track: Track): void {
  if (track.locked) {
    throw new OpError(`Track "${track.id}" is locked`)
  }
}

function validateTrack(track: Track): void {
  assertNonEmptyString(track.id, "track.id")
  if (track.kind !== "video" && track.kind !== "audio") {
    throw new OpError(`track.kind must be "video" or "audio", got "${String(track.kind)}"`)
  }
  if (typeof track.name !== "string") {
    throw new OpError("track.name must be a string")
  }
  assertBoolean(track.muted, "track.muted")
  assertFiniteNumber(track.gain, "track.gain")
  assertOptionalBoolean(track.solo, "track.solo")
  assertOptionalBoolean(track.hidden, "track.hidden")
  assertOptionalBoolean(track.locked, "track.locked")
}

function normalizeTrackCopy(track: Track): Track {
  const out: Track = {
    id: track.id,
    kind: track.kind,
    name: track.name,
    muted: track.muted,
    gain: track.gain,
  }
  if (track.solo !== undefined) out.solo = track.solo
  if (track.hidden !== undefined) out.hidden = track.hidden
  if (track.locked !== undefined) out.locked = track.locked
  return out
}

function validateClip(project: Project, clip: Clip, ignoreClipId?: string): Media {
  assertNonEmptyString(clip.id, "clip.id")
  if (!ignoreClipId && project.clips.some((c) => c.id === clip.id)) {
    throw new OpError(`Duplicate clip id "${clip.id}"`)
  }

  const track = project.tracks.find((t) => t.id === clip.track)
  if (!track) {
    throw new OpError(`Unknown track id "${clip.track}"`)
  }
  assertTrackUnlocked(track)

  const media = project.media.find((m) => m.id === clip.media)
  if (!media) {
    throw new OpError(`Unknown media id "${clip.media}"`)
  }

  if (track.kind === "video" && media.kind !== "video" && media.kind !== "image") {
    throw new OpError(
      `Video track "${track.id}" only accepts video or image media (got ${media.kind} media "${media.id}")`,
    )
  }
  if (track.kind === "audio" && (media.kind === "image" || !media.hasAudio)) {
    throw new OpError(
      `Audio track "${track.id}" only accepts media with audio (media "${media.id}" is ${media.kind} without audio)`,
    )
  }

  const maxFrames = maxTimelineFrames(project.fps)
  assertSafeInt(clip.start, "clip.start", 0, maxFrames)
  assertSafeInt(clip.in, "clip.in", 0, maxFrames)
  assertSafeInt(clip.dur, "clip.dur", 1, maxFrames)
  assertFiniteNumber(clip.gain, "clip.gain")
  assertSafeInt(clip.fadeIn, "clip.fadeIn", 0, clip.dur)
  assertSafeInt(clip.fadeOut, "clip.fadeOut", 0, clip.dur)
  assertBoolean(clip.muted, "clip.muted")

  if (clip.link !== undefined) {
    if (typeof clip.link !== "string" || clip.link.trim().length === 0) {
      throw new OpError("clip.link must be a non-empty string when present")
    }
  }

  const clipEnd = clip.start + clip.dur
  if (!Number.isSafeInteger(clipEnd) || clipEnd > maxFrames) {
    throw new OpError(
      `Clip "${clip.id}" end (${clipEnd}) exceeds maximum timeline length of 24 hours (${maxFrames} frames at ${project.fps} fps)`,
    )
  }

  if (media.kind === "video" || media.kind === "audio") {
    if (clip.in + clip.dur > media.frames) {
      throw new OpError(
        `Clip "${clip.id}" runs past media "${media.id}" length (${clip.in} + ${clip.dur} > ${media.frames} frames)`,
      )
    }
  }

  for (const other of project.clips) {
    if (other.id === ignoreClipId || other.track !== clip.track) continue
    const otherEnd = other.start + other.dur
    if (clip.start < otherEnd && other.start < clipEnd) {
      throw new OpError(
        `Clip "${clip.id}" [${clip.start}, ${clipEnd}) overlaps clip "${other.id}" [${other.start}, ${otherEnd}) on track "${clip.track}"`,
      )
    }
  }

  return media
}

export const timelineModule: ServerModule = {
  name: "timeline",
  cli: ["show", "add", "move", "trim", "split", "rm", "link", "unlink", "solo", "hide", "lock", "track"],
  ops: {
    "project.set"(project, op): OpHandlerResult {
      if (!op.patch || typeof op.patch !== "object" || Array.isArray(op.patch)) {
        throw new OpError("project.set requires a patch object")
      }
      const next: Project = { ...project }
      const prevPatch: Partial<Pick<Project, "name" | "fps" | "width" | "height">> = {}
      const expectations: UndoExpectation[] = []

      if ("name" in op.patch) {
        if (typeof op.patch.name !== "string") throw new OpError("project.name must be a string")
        prevPatch.name = project.name
        next.name = op.patch.name
        expectations.push({ kind: "project.field", field: "name", expected: next.name })
      }
      if ("fps" in op.patch) {
        assertFiniteNumber(op.patch.fps, "project.fps")
        if (op.patch.fps <= 0 || op.patch.fps > 1000) {
          throw new OpError("project.fps must be > 0 and <= 1000")
        }
        if (op.patch.fps !== project.fps) {
          if (project.clips.length > 0 || project.motion?.length) {
            throw new OpError(
              `Cannot change project fps from ${project.fps} to ${op.patch.fps} while clips or graphics exist on the timeline`,
            )
          }
          const newFps = op.patch.fps
          next.media = project.media.map((m) =>
            m.kind === "image" ? m : { ...m, frames: Math.round(m.seconds * newFps) },
          )
        }
        prevPatch.fps = project.fps
        next.fps = op.patch.fps
        expectations.push({ kind: "project.field", field: "fps", expected: next.fps })
      }
      if ("width" in op.patch) {
        assertSafeInt(op.patch.width, "project.width", 1, 16384)
        prevPatch.width = project.width
        next.width = op.patch.width
        expectations.push({ kind: "project.field", field: "width", expected: next.width })
      }
      if ("height" in op.patch) {
        assertSafeInt(op.patch.height, "project.height", 1, 16384)
        prevPatch.height = project.height
        next.height = op.patch.height
        expectations.push({ kind: "project.field", field: "height", expected: next.height })
      }

      return {
        project: next,
        inverse: [{ op: "project.set", patch: prevPatch }],
        expectations,
      }
    },

    "media.remove"(project, op): OpHandlerResult {
      const idx = project.media.findIndex((m) => m.id === op.id)
      if (idx === -1) {
        throw new OpError(`Unknown media id "${op.id}"`)
      }
      const usedBy = project.clips.find((c) => c.media === op.id)
      if (usedBy) {
        throw new OpError(`Cannot remove media "${op.id}": still referenced by clip "${usedBy.id}"`)
      }
      const removed = project.media[idx]
      const media = project.media.filter((m) => m.id !== op.id)
      return {
        project: { ...project, media },
        inverse: [],
        removedMedia: [{ media: { ...removed }, index: idx }],
      }
    },

    "track.add"(project, op): OpHandlerResult {
      if (!op.track || typeof op.track !== "object") {
        throw new OpError("track.add requires a track object")
      }
      validateTrack(op.track)
      if (project.tracks.some((t) => t.id === op.track.id)) {
        throw new OpError(`Duplicate track id "${op.track.id}"`)
      }
      const added = normalizeTrackCopy(op.track)
      const tracks = [...project.tracks]
      if (op.index !== undefined) {
        assertSafeInt(op.index, "track.add index", 0)
        const clamped = Math.min(op.index, tracks.length)
        tracks.splice(clamped, 0, added)
      } else {
        tracks.push(added)
      }
      return {
        project: { ...project, tracks },
        inverse: [{ op: "track.remove", id: added.id }],
        expectations: [
          { kind: "track.field", id: added.id, field: "name", expected: added.name },
          { kind: "track.field", id: added.id, field: "muted", expected: added.muted },
          { kind: "track.field", id: added.id, field: "gain", expected: added.gain },
          { kind: "track.field", id: added.id, field: "solo", expected: Boolean(added.solo) },
          { kind: "track.field", id: added.id, field: "hidden", expected: Boolean(added.hidden) },
          { kind: "track.field", id: added.id, field: "locked", expected: Boolean(added.locked) },
        ],
      }
    },

    "track.set"(project, op): OpHandlerResult {
      const idx = project.tracks.findIndex((t) => t.id === op.id)
      if (idx === -1) {
        throw new OpError(`Unknown track id "${op.id}"`)
      }
      if (!op.patch || typeof op.patch !== "object" || Array.isArray(op.patch)) {
        throw new OpError("track.set requires a patch object")
      }
      const existing = project.tracks[idx]
      const updated: Track = normalizeTrackCopy(existing)
      const prevPatch: Partial<Omit<Track, "id" | "kind">> = {}
      const expectations: UndoExpectation[] = []

      if ("name" in op.patch && op.patch.name !== undefined) {
        if (typeof op.patch.name !== "string") throw new OpError("track.name must be a string")
        prevPatch.name = existing.name
        updated.name = op.patch.name
        expectations.push({ kind: "track.field", id: op.id, field: "name", expected: updated.name })
      }
      if ("muted" in op.patch && op.patch.muted !== undefined) {
        assertBoolean(op.patch.muted, "track.muted")
        prevPatch.muted = existing.muted
        updated.muted = op.patch.muted
        expectations.push({ kind: "track.field", id: op.id, field: "muted", expected: updated.muted })
      }
      if ("gain" in op.patch && op.patch.gain !== undefined) {
        assertFiniteNumber(op.patch.gain, "track.gain")
        prevPatch.gain = existing.gain
        updated.gain = op.patch.gain
        expectations.push({ kind: "track.field", id: op.id, field: "gain", expected: updated.gain })
      }
      if ("solo" in op.patch && op.patch.solo !== undefined) {
        assertBoolean(op.patch.solo, "track.solo")
        prevPatch.solo = Boolean(existing.solo)
        updated.solo = op.patch.solo
        expectations.push({ kind: "track.field", id: op.id, field: "solo", expected: updated.solo })
      }
      if ("hidden" in op.patch && op.patch.hidden !== undefined) {
        assertBoolean(op.patch.hidden, "track.hidden")
        prevPatch.hidden = Boolean(existing.hidden)
        updated.hidden = op.patch.hidden
        expectations.push({ kind: "track.field", id: op.id, field: "hidden", expected: updated.hidden })
      }
      if ("locked" in op.patch && op.patch.locked !== undefined) {
        assertBoolean(op.patch.locked, "track.locked")
        prevPatch.locked = Boolean(existing.locked)
        updated.locked = op.patch.locked
        expectations.push({ kind: "track.field", id: op.id, field: "locked", expected: updated.locked })
      }

      const tracks = project.tracks.map((t, i) => (i === idx ? updated : t))
      return {
        project: { ...project, tracks },
        inverse: [{ op: "track.set", id: op.id, patch: prevPatch }],
        expectations,
      }
    },

    "track.remove"(project, op): OpHandlerResult {
      const idx = project.tracks.findIndex((t) => t.id === op.id)
      if (idx === -1) {
        throw new OpError(`Unknown track id "${op.id}"`)
      }
      const removedTrack = project.tracks[idx]
      const removedClips = project.clips.filter((c) => c.track === op.id)
      if (removedTrack.locked && removedClips.length > 0) {
        throw new OpError(`Track "${removedTrack.id}" is locked`)
      }
      const tracks = project.tracks.filter((t) => t.id !== op.id)
      const clips = project.clips.filter((c) => c.track !== op.id)

      const inverse: Op[] = [
        { op: "track.add", track: normalizeTrackCopy(removedTrack), index: idx },
        ...removedClips.map((c): Op => ({ op: "clip.add", clip: { ...c } })),
      ]

      return {
        project: { ...project, tracks, clips },
        inverse,
        deletedEntities: [
          { kind: "track", id: op.id },
          ...removedClips.map((c) => ({ kind: "clip" as const, id: c.id })),
        ],
      }
    },

    "clip.add"(project, op): OpHandlerResult {
      if (!op.clip || typeof op.clip !== "object") {
        throw new OpError("clip.add requires a clip object")
      }
      const clip: Clip = { ...op.clip }
      if (clip.link === "" || clip.link === null) {
        delete clip.link
      }
      validateClip(project, clip)
      return {
        project: { ...project, clips: [...project.clips, clip] },
        inverse: [{ op: "clip.remove", id: clip.id }],
        expectations: [{ kind: "clip.match", id: clip.id, expected: { ...clip } }],
      }
    },

    "clip.set"(project, op): OpHandlerResult {
      const idx = project.clips.findIndex((c) => c.id === op.id)
      if (idx === -1) {
        throw new OpError(`Unknown clip id "${op.id}"`)
      }
      if (!op.patch || typeof op.patch !== "object" || Array.isArray(op.patch)) {
        throw new OpError("clip.set requires a patch object")
      }
      const existing = project.clips[idx]
      const existingTrack = project.tracks.find((t) => t.id === existing.track)
      if (existingTrack) {
        assertTrackUnlocked(existingTrack)
      }

      const updated: Clip = { ...existing, ...op.patch, id: existing.id }
      // Clearing link via "", null, or explicit undefined in patch removes the link property
      if ("link" in op.patch) {
        const rawLink = (op.patch as { link?: string | null }).link
        if (rawLink === undefined || rawLink === null || rawLink === "") {
          delete updated.link
        } else if (typeof rawLink !== "string" || rawLink.trim().length === 0) {
          throw new OpError("clip.link must be a non-empty string or empty to unlink")
        } else {
          updated.link = rawLink
        }
      }

      validateClip(project, updated, existing.id)

      const prevPatch: Partial<Omit<Clip, "id">> = {}
      const expectations: UndoExpectation[] = []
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
      ]
      for (const k of keys) {
        if (k in op.patch && op.patch[k] !== undefined) {
          ;(prevPatch as Record<string, unknown>)[k] = existing[k]
          expectations.push({
            kind: "clip.field",
            id: op.id,
            field: k,
            expected: updated[k],
          })
        }
      }
      if ("link" in op.patch) {
        prevPatch.link = existing.link ?? ""
        expectations.push({
          kind: "clip.field",
          id: op.id,
          field: "link",
          expected: updated.link ?? "",
        })
      }

      const clips = project.clips.map((c, i) => (i === idx ? updated : c))
      return {
        project: { ...project, clips },
        inverse: [{ op: "clip.set", id: op.id, patch: prevPatch }],
        expectations,
      }
    },

    "clip.split"(project, op): OpHandlerResult {
      const idx = project.clips.findIndex((c) => c.id === op.id)
      if (idx === -1) {
        throw new OpError(`Unknown clip id "${op.id}"`)
      }
      const clip = project.clips[idx]
      const track = project.tracks.find((t) => t.id === clip.track)
      if (track) {
        assertTrackUnlocked(track)
      }

      const maxFrames = maxTimelineFrames(project.fps)
      assertSafeInt(op.at, "clip.split at", 0, maxFrames)
      const clipEnd = clip.start + clip.dur
      if (op.at <= clip.start || op.at >= clipEnd) {
        throw new OpError(
          `Split frame ${op.at} must be strictly inside clip "${clip.id}" [${clip.start}, ${clipEnd})`,
        )
      }

      const rightId = op.newId ?? genId("c")
      assertNonEmptyString(rightId, "clip.split newId")
      if (project.clips.some((c) => c.id === rightId)) {
        throw new OpError(`Duplicate clip id "${rightId}"`)
      }

      const media = project.media.find((m) => m.id === clip.media)
      const leftDur = op.at - clip.start
      const rightDur = clipEnd - op.at

      // Left half keeps clip.link; right half gets a deterministic link id (<link>@<at>)
      // so splitting both halves of a linked pair at the same frame produces two linked pairs.
      // Fades stay on the outer ends.
      const rightLink = clip.link ? `${clip.link}@${op.at}` : undefined
      const leftClip: Clip = {
        ...clip,
        dur: leftDur,
        fadeIn: Math.min(clip.fadeIn, leftDur),
        fadeOut: 0,
      }
      const rightClip: Clip = {
        ...clip,
        id: rightId,
        start: op.at,
        in: media?.kind === "image" ? clip.in : clip.in + leftDur,
        dur: rightDur,
        fadeIn: 0,
        fadeOut: Math.min(clip.fadeOut, rightDur),
        ...(rightLink ? { link: rightLink } : {}),
      }

      const clips = project.clips.flatMap((c, i) => (i === idx ? [leftClip, rightClip] : [c]))
      const inverse: Op[] = [
        { op: "clip.remove", id: rightId },
        {
          op: "clip.set",
          id: clip.id,
          patch: { dur: clip.dur, fadeIn: clip.fadeIn, fadeOut: clip.fadeOut },
        },
      ]
      const expectations: UndoExpectation[] = [
        { kind: "clip.field", id: clip.id, field: "dur", expected: leftClip.dur },
        { kind: "clip.field", id: clip.id, field: "fadeIn", expected: leftClip.fadeIn },
        { kind: "clip.field", id: clip.id, field: "fadeOut", expected: leftClip.fadeOut },
        { kind: "clip.match", id: rightId, expected: { ...rightClip } },
      ]

      return {
        project: { ...project, clips },
        inverse,
        expectations,
        resolvedOp: { op: "clip.split", id: op.id, at: op.at, newId: rightId },
      }
    },

    "clip.remove"(project, op): OpHandlerResult {
      const idx = project.clips.findIndex((c) => c.id === op.id)
      if (idx === -1) {
        throw new OpError(`Unknown clip id "${op.id}"`)
      }
      const removed = project.clips[idx]
      const track = project.tracks.find((t) => t.id === removed.track)
      if (track) {
        assertTrackUnlocked(track)
      }

      const removedEnd = removed.start + removed.dur

      if (!op.ripple) {
        const clips = project.clips.filter((c) => c.id !== op.id)
        return {
          project: { ...project, clips },
          inverse: [{ op: "clip.add", clip: { ...removed } }],
          deletedEntities: [{ kind: "clip", id: op.id }],
        }
      }

      // Shift later clips on the same track left by removed.dur.
      const shifted: Clip[] = []
      const clips: Clip[] = []
      const expectations: UndoExpectation[] = []
      for (const c of project.clips) {
        if (c.id === op.id) continue
        if (c.track === removed.track && c.start >= removedEnd) {
          shifted.push(c)
          const nextStart = c.start - removed.dur
          clips.push({ ...c, start: nextStart })
          expectations.push({
            kind: "clip.field",
            id: c.id,
            field: "start",
            expected: nextStart,
          })
        } else {
          clips.push(c)
        }
      }

      // Inverse shifts rightmost clips back first so no transient overlap occurs,
      // then re-adds the removed clip.
      shifted.sort((a, b) => b.start - a.start)
      const inverse: Op[] = [
        ...shifted.map(
          (orig): Op => ({
            op: "clip.set",
            id: orig.id,
            patch: { start: orig.start },
          }),
        ),
        { op: "clip.add", clip: { ...removed } },
      ]

      return {
        project: { ...project, clips },
        inverse,
        expectations,
        deletedEntities: [{ kind: "clip", id: op.id }],
      }
    },
  },
  routes: [
    {
      method: "GET",
      pattern: "/api/p/:id/media/:mid/info",
      async handler({ params, server }) {
        const project = await server.getProject(params.id)
        const media = project.media.find((m) => m.id === params.mid)
        if (!media) throw new NotFoundError(`Unknown media id "${params.mid}"`)
        const info = await getOrBuildMediaInfo(server.projectDir(params.id), media)
        return Response.json(info)
      },
    },
  ],
}