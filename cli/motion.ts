import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { Annotation, Ease, Motion, MotionKind, Op, Pose, Project } from "../shared/types"
import { chooseTake, takes } from "../shared/takes"
import { formatTimecode, parseTime, projectDuration } from "../shared/time"

type MotionAnimation = NonNullable<Motion["animation"]>
type Keyframe = NonNullable<Motion["keys"]>[number]

export interface StylePreset {
  name: string
  description: string
  color: string
  background: string
  accent: string
  spotlightBackground: string
  font: string
  titleWeight: number
  bodyWeight: number
  captionWeight: number
  radius: number
  stroke: number
  dim: number
  spotlightDim: number
  matteDim: number
  enterSec: number
  exitSec: number
  animation: MotionAnimation
  ease: Ease
}

const MOTION_KINDS: readonly MotionKind[] = [
  "title",
  "lower-third",
  "caption",
  "spotlight",
  "box",
  "ring",
  "arrow",
  "matte",
  "camera",
  "progress",
]

const EASES: readonly Ease[] = ["linear", "hold", "in", "out", "smooth", "spring"]

const ANIMATIONS: readonly MotionAnimation[] = ["fade", "rise", "pop", "slide", "type"]

const SUBCOMMANDS = [
  "choose",
  "list",
  "inspect",
  "show",
  "presets",
  "add",
  "set",
  "rm",
  "restyle",
  "captions",
  "help",
] as const

const GLOBAL_FLAGS = new Set(["project", "author", "url", "json", "help"])

const POSE_KEYS = new Set(["x", "y", "w", "h", "scale", "rotate", "opacity"])
const KEYFRAME_KEYS = new Set(["at", "ease", "x", "y", "w", "h", "scale", "rotate", "opacity"])

const STYLE_PRESETS: Record<string, StylePreset> = {
  editorial: {
    name: "editorial",
    description: "Clean high-contrast studio look: crisp white on charcoal with warm amber accents",
    color: "#f5f5f4",
    background: "#141416",
    accent: "#f59e0b",
    spotlightBackground: "#09090b",
    font: "Helvetica Neue",
    titleWeight: 700,
    bodyWeight: 500,
    captionWeight: 600,
    radius: 14,
    stroke: 5,
    dim: 0.82,
    spotlightDim: 0.68,
    matteDim: 0.88,
    enterSec: 0.25,
    exitSec: 0.2,
    animation: "rise",
    ease: "smooth",
  },
  technical: {
    name: "technical",
    description: "Developer/CLI look: Menlo monospace, deep slate plates, electric cyan accents",
    color: "#e6edf3",
    background: "#0d1117",
    accent: "#38bdf8",
    spotlightBackground: "#070a0f",
    font: "Menlo",
    titleWeight: 700,
    bodyWeight: 400,
    captionWeight: 400,
    radius: 8,
    stroke: 4,
    dim: 0.88,
    spotlightDim: 0.72,
    matteDim: 0.92,
    enterSec: 0.18,
    exitSec: 0.15,
    animation: "slide",
    ease: "out",
  },
  minimal: {
    name: "minimal",
    description: "Light editorial look: dark ink on warm paper plates with cobalt accents",
    color: "#18181b",
    background: "#fafaf9",
    accent: "#2563eb",
    spotlightBackground: "#09090b",
    font: "Helvetica Neue",
    titleWeight: 600,
    bodyWeight: 400,
    captionWeight: 500,
    radius: 18,
    stroke: 4,
    dim: 0.92,
    spotlightDim: 0.58,
    matteDim: 0.9,
    enterSec: 0.3,
    exitSec: 0.25,
    animation: "fade",
    ease: "smooth",
  },
  punch: {
    name: "punch",
    description: "Bold social/launch look: heavy type, jet black plates, vivid red accents, spring motion",
    color: "#ffffff",
    background: "#09090b",
    accent: "#ff3b30",
    spotlightBackground: "#050507",
    font: "Helvetica Neue",
    titleWeight: 800,
    bodyWeight: 700,
    captionWeight: 700,
    radius: 10,
    stroke: 6,
    dim: 0.86,
    spotlightDim: 0.74,
    matteDim: 0.94,
    enterSec: 0.15,
    exitSec: 0.15,
    animation: "pop",
    ease: "spring",
  },
}

const STYLE_NAMES = Object.keys(STYLE_PRESETS)

const KIND_DESCRIPTIONS: Record<MotionKind, string> = {
  title: "Centered headline card (text + optional subtitle)",
  "lower-third": "Bottom-left speaker/topic bar (text + optional subtitle)",
  caption: "Bottom-center subtitle strip (text + optional subtitle)",
  spotlight: "Dims frame outside focus box (x, y, w, h, dim, radius)",
  box: "Outlined highlight rectangle around a region (x, y, w, h, stroke)",
  ring: "Outlined callout circle/ellipse around a region (x, y, w, h, stroke)",
  arrow: "Pointer pointing right at rotate=0, centered at (x, y), rotated clockwise in degrees",
  matte: "Solid/translucent plate or cover card (x, y, w, h, background, dim)",
  camera: "Virtual zoom/pan/rotate around focal (x, y); defaults to eased push-in/hold/out",
  progress: "Timeline progress bar along bottom edge (defaults to full timeline)",
}

export const motionHelp = `splice motion — add, inspect, style and keyframe motion layers

Subcommands:
  splice motion list [--kind <kind>] [--note <id>] [--at <t>]
  splice motion inspect <id>
  splice motion presets [--style <name>] [--kind <kind>]
  splice motion add <kind> [text] [subtitle] [--at <t>] [--dur <t>|--to <t>] [--note <id>] [--style <name>] [fields...]
  splice motion choose <note> <take name>
  splice motion set <id> [--style <name>] [fields...]
  splice motion rm <id>...
  splice motion restyle <style> [--kind <kind>] [--ids <id1,id2>]
  splice motion captions <file.srt> [--style <name>] [--offset <t>] [--replace on|off] [style fields...]

Kinds:
  title, lower-third, caption, spotlight, box, ring, arrow, matte, camera, progress

Use --dry-run on an edit to validate it and print a revision-locked batch for splice ops.
Styles (--style):
  <file.json>          Partial preset, e.g. {"extends":"technical","accent":"#39ff87"}
  editorial (default)  Helvetica Neue, white on charcoal, amber accent, smooth rise
  technical            Menlo, light slate on dark slate, cyan accent, crisp slide
  minimal              Helvetica Neue, dark ink on warm paper, cobalt accent, soft fade
  punch                Helvetica Neue 800, white on black, vivid red accent, spring pop

Fields (all non-global flags take values):
  --at / --start <t>         Timeline start (frames, 2.5s, or 1:05.5)
  --dur <t> | --to <t>       Duration or exclusive end time
  --note <id>                Derive timing and bbox/focal/arrow pose from review note
  --take <name>              Group alternatives by note; first take visible, rest queued
  --id <id>                  Explicit layer id on add (default: m_<hex>)
  --index <n>                Stack index on add (0 = bottom)
  --hidden <on|off>          Hide/show layer
  --text / --title <str>     Primary text (<= 2000 chars)
  --subtitle / --sub <str>   Secondary text for title, lower-third, caption (<= 2000 chars)
  --x <n>  --y <n>           Normalized center (-4..5; camera focal point stays steady)
  --w <n>  --h <n>           Normalized width/height (0.001..8)
  --scale <n>                Scale multiplier (0.01..20)
  --rotate / --rot <deg>     Clockwise degrees (-3600..3600; arrow points right at 0)
  --opacity <n>              Layer opacity (0..1)
  --color <#rrggbb>          Foreground/shape hex color
  --background / --bg <#hex> Plate or spotlight surround hex color
  --accent <#rrggbb>         Accent hex color
  --font <family>            System font (Helvetica Neue, Menlo, ...)
  --size <px>                1080-high design pixels (1..600)
  --weight <100..900>        Integer font weight
  --radius <px>              Corner radius in 1080 design px (0..1080)
  --stroke <px>              Stroke width in 1080 design px (0..256)
  --dim <0..1>               Plate or spotlight surround opacity
  --enter <t>  --exit <t>    Fade/transition frames (0..dur)
  --animation / --anim <k>   fade | rise | pop | slide | type
  --keys <json|none>         JSON keyframes [{at, ease?, x?, y?, w?, h?, scale?, rotate?, opacity?}]
  --ease <e>                 Camera keyframe ease: linear | hold | in | out | smooth | spring
  --ramp <t>                 Camera push-in/pull-out duration (default ~0.4s)

Examples:
  splice motion add camera --note A --scale 1.6
  splice motion add lower-third "Ryan Vogel" "Founder" --at 2s --dur 4s --style technical
  splice motion add spotlight --note A --dim 0.7
  splice motion add arrow --note B --color "#ff3b30"
  splice motion captions transcript.srt --style editorial --replace on
  splice motion restyle punch`

const MAX_TIMELINE_SECONDS = 24 * 3600

function maxTimelineFrames(fps: number): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? Math.min(fps, 1000) : 30
  return Math.floor(safeFps * MAX_TIMELINE_SECONDS)
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

function round2(v: number): number {
  return Math.round(v * 100) / 100
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000
}

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  let curr = new Array<number>(n + 1)
  for (let i = 1; i <= m; i++) {
    curr[0] = i
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    ;[prev, curr] = [curr, prev]
  }
  return prev[n]
}

function suggest(input: string, candidates: Iterable<string>): string | null {
  const low = input.toLowerCase()
  let best: string | null = null
  let bestDist = Infinity
  for (const c of candidates) {
    const cl = c.toLowerCase()
    if (cl === low) return c
    const d = levenshtein(low, cl)
    if (d < bestDist) {
      bestDist = d
      best = c
    }
  }
  const threshold = Math.max(2, Math.ceil(input.length * 0.5))
  return best !== null && bestDist <= threshold ? best : null
}

function validateFlags(
  flags: Record<string, string | boolean>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  const allKnown = [...allowed, ...GLOBAL_FLAGS]
  for (const key of Object.keys(flags)) {
    if (allowed.has(key) || GLOBAL_FLAGS.has(key)) continue
    const hint = suggest(key, allKnown)
    const didYouMean = hint ? ` (did you mean --${hint}?)` : ""
    throw new Error(`Unknown flag --${key} for "${context}"${didYouMean}`)
  }
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key]
  if (val === undefined) return undefined
  if (typeof val !== "string") {
    throw new Error(`Flag --${key} expects a value`)
  }
  return val
}

function getAliasStringFlag(
  flags: Record<string, string | boolean>,
  primary: string,
  alias: string,
): string | undefined {
  const a = getStringFlag(flags, primary)
  const b = getStringFlag(flags, alias)
  if (a !== undefined && b !== undefined) {
    throw new Error(`Cannot specify both --${primary} and --${alias}`)
  }
  return a ?? b
}

function parseBoolFlag(val: string | boolean | undefined, label: string): boolean | undefined {
  if (val === undefined) return undefined
  if (typeof val === "boolean") return val
  const low = val.trim().toLowerCase()
  if (low === "true" || low === "on" || low === "1" || low === "yes") return true
  if (low === "false" || low === "off" || low === "0" || low === "no") return false
  throw new Error(`Invalid value "${val}" for ${label} (expected on|off or true|false)`)
}

function parseStrictNumber(raw: string, label: string, min: number, max: number): number {
  const trimmed = raw.trim()
  if (!/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid number "${raw}" for ${label}`)
  }
  const n = Number(trimmed)
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${label} must be between ${min} and ${max} (got ${raw})`)
  }
  return n
}

function parseStrictInt(raw: string, label: string, min: number, max: number): number {
  const trimmed = raw.trim()
  if (!/^[-+]?\d+$/.test(trimmed)) {
    throw new Error(`${label} must be an integer between ${min} and ${max} (got "${raw}")`)
  }
  const n = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max} (got ${raw})`)
  }
  return n
}

function parseHexColor(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (!/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    throw new Error(`Invalid hex color "${raw}" for ${label} (expected #rrggbb, e.g. #f59e0b)`)
  }
  return trimmed.toLowerCase()
}

function parseKind(raw: string): MotionKind {
  const low = raw.trim().toLowerCase()
  if ((MOTION_KINDS as readonly string[]).includes(low)) {
    return low as MotionKind
  }
  const hint = suggest(low, MOTION_KINDS)
  const didYouMean = hint ? ` (did you mean "${hint}"?)` : ""
  throw new Error(`Unknown motion kind "${raw}"${didYouMean}. Valid kinds: ${MOTION_KINDS.join(", ")}`)
}

function parseStyle(raw: string): StylePreset {
  const low = raw.trim().toLowerCase()
  if (/\.json$/i.test(raw)) {
    // A portable style sheet can be a partial preset or the output of
    // `motion presets --style NAME --json` checked into a project.
    const data = JSON.parse(fs.readFileSync(path.resolve(raw), "utf8"))
    if (Array.isArray(data?.styles) && data.styles.length !== 1) throw new Error("Expected one style in the file")
    const spec = data?.styles?.[0] ?? data
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("Expected a JSON style object")
    const base = spec.extends ?? "editorial"
    if (typeof base !== "string" || !Object.hasOwn(STYLE_PRESETS, base)) throw new Error(`Unknown base style: ${base}`)
    const style = { ...STYLE_PRESETS[base], name: path.basename(raw, ".json") }
    for (const [field, value] of Object.entries(spec)) {
      if (field === "extends") continue
      if (!Object.hasOwn(style, field)) throw new Error(`Unknown style property: ${field}`)
      if (typeof value !== typeof style[field as keyof StylePreset]) throw new Error(`Invalid type for style.${field}`)
      const label = `style.${field}`
      if (["color", "background", "accent", "spotlightBackground"].includes(field)) parseHexColor(String(value), label)
      if (field.endsWith("Weight")) parseStrictInt(String(value), label, 100, 900)
      if (["dim", "spotlightDim", "matteDim"].includes(field)) parseStrictNumber(String(value), label, 0, 1)
      if (field === "radius" || field === "stroke") parseStrictNumber(String(value), label, 0, field === "radius" ? 1080 : 256)
      if (field.endsWith("Sec")) parseStrictNumber(String(value), label, 0, 86400)
      if (field === "animation") style.animation = parseAnimation(String(value))
      else if (field === "ease") style.ease = parseEase(String(value))
      else Object.assign(style, { [field]: value })
    }
    return style
  }
  if (Object.hasOwn(STYLE_PRESETS, low)) return STYLE_PRESETS[low]
  const hint = suggest(low, STYLE_NAMES)
  const didYouMean = hint ? ` (did you mean "${hint}"?)` : ""
  throw new Error(`Unknown style "${raw}"${didYouMean}. Valid styles: ${STYLE_NAMES.join(", ")}`)
}

function parseAnimation(raw: string): MotionAnimation {
  const low = raw.trim().toLowerCase()
  if ((ANIMATIONS as readonly string[]).includes(low)) {
    return low as MotionAnimation
  }
  const hint = suggest(low, ANIMATIONS)
  const didYouMean = hint ? ` (did you mean "${hint}"?)` : ""
  throw new Error(`Unknown animation "${raw}"${didYouMean}. Valid animations: ${ANIMATIONS.join(", ")}`)
}

function parseEase(raw: string, label = "--ease"): Ease {
  const low = raw.trim().toLowerCase()
  if ((EASES as readonly string[]).includes(low)) {
    return low as Ease
  }
  const hint = suggest(low, EASES)
  const didYouMean = hint ? ` (did you mean "${hint}"?)` : ""
  throw new Error(`Unknown ease "${raw}" for ${label}${didYouMean}. Valid eases: ${EASES.join(", ")}`)
}

function validatePoseNumber(val: unknown, field: keyof Pose, label: string): number {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`${label} must be a finite number`)
  }
  const bounds: Record<keyof Pose, [number, number]> = {
    x: [-4, 5],
    y: [-4, 5],
    w: [0.001, 8],
    h: [0.001, 8],
    scale: [0.01, 20],
    rotate: [-3600, 3600],
    opacity: [0, 1],
  }
  const [min, max] = bounds[field]
  if (val < min || val > max) {
    throw new Error(`${label} must be between ${min} and ${max} (got ${val})`)
  }
  return val
}

function parseKeysJson(raw: string, fps: number, dur: number): Keyframe[] {
  const trimmed = raw.trim()
  if (trimmed.toLowerCase() === "none") return []

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    throw new Error(
      `Invalid JSON for --keys: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (!Array.isArray(parsed)) {
    throw new Error("--keys must be a JSON array of keyframe objects (e.g. '[{\"at\":0,\"scale\":1}]')")
  }
  if (parsed.length > 4096) {
    throw new Error(`--keys length (${parsed.length}) exceeds maximum of 4096 keyframes`)
  }

  const keys: Keyframe[] = []
  let prevAt = -1

  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i]
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`keys[${i}] must be a JSON object`)
    }
    const obj = item as Record<string, unknown>
    for (const prop of Object.keys(obj)) {
      if (!KEYFRAME_KEYS.has(prop)) {
        const hint = suggest(prop, KEYFRAME_KEYS)
        const didYouMean = hint ? ` (did you mean "${hint}"?)` : ""
        throw new Error(`Unknown keyframe property "${prop}" at keys[${i}]${didYouMean}`)
      }
    }

    if (obj.at === undefined) {
      throw new Error(`keys[${i}] is missing required "at" frame/time`)
    }
    let at: number
    if (typeof obj.at === "number") {
      if (!Number.isSafeInteger(obj.at)) {
        throw new Error(`keys[${i}].at must be an integer frame (got ${obj.at})`)
      }
      at = obj.at
    } else if (typeof obj.at === "string") {
      at = parseTime(obj.at, fps)
    } else {
      throw new Error(`keys[${i}].at must be an integer frame or time string`)
    }

    if (at < 0 || at > dur - 1) {
      throw new Error(`keys[${i}].at (${at}) must be between 0 and ${dur - 1} (dur=${dur})`)
    }
    if (at <= prevAt) {
      throw new Error(
        `keys[${i}].at (${at}) must be strictly increasing (previous keyframe is at ${prevAt})`,
      )
    }
    prevAt = at

    const kf: Keyframe = { at }
    if (obj.ease !== undefined) {
      if (typeof obj.ease !== "string") {
        throw new Error(`keys[${i}].ease must be a string`)
      }
      kf.ease = parseEase(obj.ease, `keys[${i}].ease`)
    }

    let hasPose = false
    for (const field of POSE_KEYS as Set<keyof Pose>) {
      if (obj[field] !== undefined) {
        hasPose = true
        kf[field] = validatePoseNumber(obj[field], field, `keys[${i}].${field}`)
      }
    }
    if (!hasPose) {
      throw new Error(
        `keys[${i}] must include at least one pose field (x, y, w, h, scale, rotate, opacity)`,
      )
    }

    keys.push(kf)
  }

  return keys
}

function genMotionId(usedIds: Set<string>): string {
  for (let i = 0; i < 64; i++) {
    const id = `m_${crypto.randomBytes(3).toString("hex")}`
    if (!usedIds.has(id)) {
      usedIds.add(id)
      return id
    }
  }
  const fallback = `m_${crypto.randomBytes(6).toString("hex")}`
  usedIds.add(fallback)
  return fallback
}

function findNote(project: Project, noteId: string): Annotation {
  const exact = project.annotations.find((a) => a.id === noteId)
  if (exact) return exact
  const ids = project.annotations.map((a) => a.id)
  const hint = suggest(noteId, ids)
  const didYouMean = hint ? ` (did you mean "${hint}"?)` : ""
  const available = ids.length > 0 ? `. Available notes: ${ids.join(", ")}` : ". Project has no notes"
  throw new Error(`Unknown note "${noteId}"${didYouMean}${available}`)
}

function findLayer(project: Project, layerId: string): { layer: Motion; index: number } {
  const layers = project.motion ?? []
  const index = layers.findIndex((m) => m.id === layerId)
  if (index !== -1) return { layer: layers[index], index }
  const ids = layers.map((m) => m.id)
  const hint = suggest(layerId, ids)
  const didYouMean = hint ? ` (did you mean "${hint}"?)` : ""
  const available = ids.length > 0 ? `. Available layers: ${ids.join(", ")}` : ". Project has no motion layers"
  throw new Error(`Unknown motion layer "${layerId}"${didYouMean}${available}`)
}

interface NoteDerived {
  start: number
  dur: number
  hasDrawing: boolean
  pose: Partial<Pose>
  derivedCameraScale?: number
}

function deriveFromNote(project: Project, ann: Annotation, kind: MotionKind): NoteDerived {
  const fps = project.fps > 0 ? project.fps : 30
  // The editor stores a point as [frame, frame+1). Give the move time to
  // land on the drawing and hold, without creating an empty tail on a cut.
  const point = ann.end <= ann.start + 1
  const total = projectDuration(project)
  const length = Math.max(1, Math.round(3 * fps))
  const start = point ? Math.max(0, ann.start - Math.round(0.4 * fps)) : ann.start
  const dur = point ? Math.min(length, total > ann.start ? total - start : length) : ann.end - start

  const allPts: [number, number][] = []
  for (const s of ann.strokes) {
    for (const pt of s.points) {
      if (Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
        allPts.push(pt)
      }
    }
  }

  if (allPts.length === 0) {
    return { start, dur, hasDrawing: false, pose: {} }
  }

  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const [px, py] of allPts) {
    if (px < minX) minX = px
    if (px > maxX) maxX = px
    if (py < minY) minY = py
    if (py > maxY) maxY = py
  }

  const cx = round4(clamp((minX + maxX) / 2, -4, 5))
  const cy = round4(clamp((minY + maxY) / 2, -4, 5))
  const bw = Math.max(0, maxX - minX)
  const bh = Math.max(0, maxY - minY)
  const hasArea = bw >= 0.04 || bh >= 0.04

  if (kind === "camera") {
    const derivedCameraScale = hasArea
      ? round3(clamp(0.6 / Math.max(bw, bh), 1.25, 2.2))
      : 1.5
    return {
      start,
      dur,
      hasDrawing: true,
      pose: { x: cx, y: cy },
      derivedCameraScale,
    }
  }

  if (kind === "box" || kind === "ring" || kind === "spotlight" || kind === "matte") {
    const pose: Partial<Pose> = { x: cx, y: cy }
    if (hasArea) {
      pose.w = round4(clamp(Math.max(bw, 0.04), 0.001, 8))
      pose.h = round4(clamp(Math.max(bh, 0.04), 0.001, 8))
    }
    return { start, dur, hasDrawing: true, pose }
  }

  if (kind === "arrow") {
    const projW = project.width > 0 ? project.width : 1920
    const projH = project.height > 0 ? project.height : 1080
    // If a single open stroke looks directional, place arrow directly along tail -> tip.
    if (ann.strokes.length === 1 && ann.strokes[0].points.length >= 2) {
      const pts = ann.strokes[0].points
      const [x0, y0] = pts[0]
      const [x1, y1] = pts[pts.length - 1]
      const endDist = Math.hypot(x1 - x0, y1 - y0)
      const diag = Math.hypot(bw, bh)
      if (endDist >= 0.03 && diag > 0 && endDist >= 0.35 * diag) {
        const dxPx = (x1 - x0) * projW
        const dyPx = (y1 - y0) * projH
        const deg = round2((Math.atan2(dyPx, dxPx) * 180) / Math.PI)
        const lenNorm = round4(clamp(Math.hypot(dxPx, dyPx) / projW, 0.06, 0.8))
        return {
          start,
          dur,
          hasDrawing: true,
          pose: {
            x: round4(clamp((x0 + x1) / 2, -4, 5)),
            y: round4(clamp((y0 + y1) / 2, -4, 5)),
            w: lenNorm,
            rotate: deg,
          },
        }
      }
    }
    // Otherwise target was circled/boxed: place a pointer outside its edge pointing inward.
    const arrowW = 0.12
    const gap = 0.015
    if (minX >= arrowW + gap + 0.02) {
      return {
        start,
        dur,
        hasDrawing: true,
        pose: {
          x: round4(clamp(minX - arrowW / 2 - gap, -4, 5)),
          y: cy,
          w: arrowW,
          rotate: 0,
        },
      }
    }
    return {
      start,
      dur,
      hasDrawing: true,
      pose: {
        x: round4(clamp(maxX + arrowW / 2 + gap, -4, 5)),
        y: cy,
        w: arrowW,
        rotate: 180,
      },
    }
  }

  if (kind === "title" || kind === "lower-third" || kind === "caption") {
    const pose: Partial<Pose> = { x: cx, y: cy }
    if (bw >= 0.18) {
      pose.w = round4(clamp(bw, 0.18, 0.95))
    }
    return { start, dur, hasDrawing: true, pose }
  }

  if (kind === "progress") {
    return { start, dur, hasDrawing: true, pose: { y: cy } }
  }

  return { start, dur, hasDrawing: true, pose: { x: cx, y: cy } }
}

function defaultEnterExit(
  sec: number,
  fps: number,
  dur: number,
  capRatio = 1 / 3,
): number {
  const desired = Math.max(0, Math.round(sec * fps))
  const cap = Math.floor(dur * capRatio)
  return Math.min(desired, cap)
}

function buildCameraKeys(
  x: number,
  y: number,
  targetScale: number,
  targetRotate: number,
  dur: number,
  fps: number,
  ease: Ease,
  rampFrames?: number,
): Keyframe[] | undefined {
  if (dur <= 1) return undefined
  if (targetScale === 1 && targetRotate === 0) return undefined

  const rotPart = (deg: number): Partial<Pose> => (targetRotate !== 0 ? { rotate: deg } : {})

  if (dur === 2) {
    return [
      { at: 0, x, y, scale: 1, ...rotPart(0) },
      { at: 1, x, y, scale: targetScale, ...rotPart(targetRotate), ease },
    ]
  }
  if (dur === 3) {
    return [
      { at: 0, x, y, scale: 1, ...rotPart(0) },
      { at: 1, x, y, scale: targetScale, ...rotPart(targetRotate), ease },
      { at: 2, x, y, scale: 1, ...rotPart(0), ease },
    ]
  }

  const desiredRamp = rampFrames !== undefined ? rampFrames : Math.max(1, Math.round(0.4 * fps))
  const maxRamp = Math.floor((dur - 1) / 3)
  const inF = Math.max(1, Math.min(desiredRamp, maxRamp))
  const outF = Math.max(1, Math.min(desiredRamp, maxRamp))
  const holdEnd = dur - 1 - outF

  if (holdEnd > inF) {
    return [
      { at: 0, x, y, scale: 1, ...rotPart(0) },
      { at: inF, x, y, scale: targetScale, ...rotPart(targetRotate), ease },
      { at: holdEnd, x, y, scale: targetScale, ...rotPart(targetRotate), ease: "linear" },
      { at: dur - 1, x, y, scale: 1, ...rotPart(0), ease },
    ]
  }

  return [
    { at: 0, x, y, scale: 1, ...rotPart(0) },
    { at: inF, x, y, scale: targetScale, ...rotPart(targetRotate), ease },
    { at: dur - 1, x, y, scale: 1, ...rotPart(0), ease },
  ]
}

function buildKindBase(
  kind: MotionKind,
  style: StylePreset,
  fps: number,
  dur: number,
): Partial<Motion> {
  const enter = defaultEnterExit(style.enterSec, fps, dur)
  const exit = defaultEnterExit(style.exitSec, fps, dur)

  switch (kind) {
    case "title":
      return {
        x: 0.5,
        y: 0.5,
        w: 0.72,
        h: 0.22,
        color: style.color,
        background: style.background,
        accent: style.accent,
        font: style.font,
        size: 76,
        weight: style.titleWeight,
        radius: style.radius,
        dim: style.dim,
        enter,
        exit,
        animation: style.animation,
      }
    case "lower-third":
      return {
        x: 0.27,
        y: 0.85,
        w: 0.44,
        h: 0.13,
        color: style.color,
        background: style.background,
        accent: style.accent,
        font: style.font,
        size: 38,
        weight: style.titleWeight,
        radius: style.radius,
        dim: style.dim,
        enter,
        exit,
        animation: style.animation,
      }
    case "caption": {
      const capEnter = defaultEnterExit(Math.min(style.enterSec, 0.12), fps, dur)
      const capExit = defaultEnterExit(Math.min(style.exitSec, 0.12), fps, dur)
      return {
        x: 0.5,
        y: 0.88,
        w: 0.78,
        h: 0.11,
        color: style.color,
        background: style.background,
        accent: style.accent,
        font: style.font,
        size: 40,
        weight: style.captionWeight,
        radius: Math.min(style.radius, 12),
        dim: style.dim,
        enter: capEnter,
        exit: capExit,
        animation: "fade",
      }
    }
    case "spotlight":
      return {
        x: 0.5,
        y: 0.5,
        w: 0.34,
        h: 0.24,
        color: style.accent,
        background: style.spotlightBackground,
        accent: style.accent,
        radius: style.radius,
        stroke: style.stroke,
        dim: style.spotlightDim,
        enter,
        exit,
        animation: "fade",
      }
    case "box":
      return {
        x: 0.5,
        y: 0.5,
        w: 0.28,
        h: 0.18,
        color: style.accent,
        accent: style.accent,
        radius: Math.min(style.radius, 12),
        stroke: style.stroke,
        dim: 0,
        enter,
        exit,
        animation: style.animation === "rise" ? "pop" : style.animation,
      }
    case "ring":
      return {
        x: 0.5,
        y: 0.5,
        w: 0.18,
        h: 0.18,
        color: style.accent,
        accent: style.accent,
        stroke: style.stroke,
        dim: 0,
        enter,
        exit,
        animation: "pop",
      }
    case "arrow":
      return {
        x: 0.5,
        y: 0.5,
        w: 0.14,
        h: 0.06,
        rotate: 0,
        color: style.accent,
        accent: style.accent,
        stroke: Math.max(style.stroke, 5),
        enter,
        exit,
        animation: "slide",
      }
    case "matte":
      return {
        x: 0.5,
        y: 0.5,
        w: 1,
        h: 1,
        color: style.color,
        background: style.background,
        accent: style.accent,
        radius: 0,
        dim: style.matteDim,
        enter,
        exit,
        animation: "fade",
      }
    case "camera":
      return {
        x: 0.5,
        y: 0.5,
        scale: 1.5,
      }
    case "progress":
      return {
        x: 0.5,
        y: 0.985,
        w: 1,
        h: 0.012,
        color: style.accent,
        background: style.background,
        accent: style.accent,
        radius: 0,
        dim: 0.4,
        enter: 0,
        exit: 0,
      }
  }
}

function buildStylePatchForLayer(
  layer: Motion,
  style: StylePreset,
  fps: number,
): Partial<Omit<Motion, "id">> | null {
  if (layer.kind === "camera") return null

  const enter = defaultEnterExit(style.enterSec, fps, layer.dur)
  const exit = defaultEnterExit(style.exitSec, fps, layer.dur)

  switch (layer.kind) {
    case "title":
    case "lower-third":
      return {
        color: style.color,
        background: style.background,
        accent: style.accent,
        font: style.font,
        weight: style.titleWeight,
        radius: style.radius,
        dim: style.dim,
        enter,
        exit,
        animation: style.animation,
      }
    case "caption": {
      const capEnter = defaultEnterExit(Math.min(style.enterSec, 0.12), fps, layer.dur)
      const capExit = defaultEnterExit(Math.min(style.exitSec, 0.12), fps, layer.dur)
      return {
        color: style.color,
        background: style.background,
        accent: style.accent,
        font: style.font,
        weight: style.captionWeight,
        radius: Math.min(style.radius, 12),
        dim: style.dim,
        enter: capEnter,
        exit: capExit,
        animation: "fade",
      }
    }
    case "spotlight":
      return {
        color: style.accent,
        background: style.spotlightBackground,
        accent: style.accent,
        radius: style.radius,
        stroke: style.stroke,
        dim: style.spotlightDim,
        enter,
        exit,
      }
    case "box":
      return {
        color: style.accent,
        accent: style.accent,
        radius: Math.min(style.radius, 12),
        stroke: style.stroke,
        enter,
        exit,
        animation: style.animation === "rise" ? "pop" : style.animation,
      }
    case "ring":
      return {
        color: style.accent,
        accent: style.accent,
        stroke: style.stroke,
        enter,
        exit,
      }
    case "arrow":
      return {
        color: style.accent,
        accent: style.accent,
        stroke: Math.max(style.stroke, 5),
        enter,
        exit,
      }
    case "matte":
      return {
        color: style.color,
        background: style.background,
        accent: style.accent,
        dim: style.matteDim,
        enter,
        exit,
      }
    case "progress":
      return {
        color: style.accent,
        background: style.background,
        accent: style.accent,
      }
  }
}

function parseFieldOverrides(
  flags: Record<string, string | boolean>,
  fps: number,
): Partial<Omit<Motion, "id" | "start" | "dur" | "kind" | "keys">> {
  const out: Partial<Omit<Motion, "id" | "start" | "dur" | "kind" | "keys">> = {}

  const text = getAliasStringFlag(flags, "text", "title")
  if (text !== undefined) {
    if (text.length > 2000) {
      throw new Error(`--text length (${text.length}) exceeds maximum of 2000 characters`)
    }
    out.text = text
  }

  const subtitle = getAliasStringFlag(flags, "subtitle", "sub")
  if (subtitle !== undefined) {
    if (subtitle.length > 2000) {
      throw new Error(`--subtitle length (${subtitle.length}) exceeds maximum of 2000 characters`)
    }
    out.subtitle = subtitle
  }

  const hidden = parseBoolFlag(flags.hidden, "--hidden")
  if (hidden !== undefined) out.hidden = hidden

  const xRaw = getStringFlag(flags, "x")
  if (xRaw !== undefined) out.x = parseStrictNumber(xRaw, "--x", -4, 5)
  const yRaw = getStringFlag(flags, "y")
  if (yRaw !== undefined) out.y = parseStrictNumber(yRaw, "--y", -4, 5)
  const wRaw = getStringFlag(flags, "w")
  if (wRaw !== undefined) out.w = parseStrictNumber(wRaw, "--w", 0.001, 8)
  const hRaw = getStringFlag(flags, "h")
  if (hRaw !== undefined) out.h = parseStrictNumber(hRaw, "--h", 0.001, 8)
  const scaleRaw = getStringFlag(flags, "scale")
  if (scaleRaw !== undefined) out.scale = parseStrictNumber(scaleRaw, "--scale", 0.01, 20)
  const rotRaw = getAliasStringFlag(flags, "rotate", "rot")
  if (rotRaw !== undefined) out.rotate = parseStrictNumber(rotRaw, "--rotate", -3600, 3600)
  const opRaw = getStringFlag(flags, "opacity")
  if (opRaw !== undefined) out.opacity = parseStrictNumber(opRaw, "--opacity", 0, 1)

  const colorRaw = getStringFlag(flags, "color")
  if (colorRaw !== undefined) out.color = parseHexColor(colorRaw, "--color")
  const bgRaw = getAliasStringFlag(flags, "background", "bg")
  if (bgRaw !== undefined) out.background = parseHexColor(bgRaw, "--background")
  const accentRaw = getStringFlag(flags, "accent")
  if (accentRaw !== undefined) out.accent = parseHexColor(accentRaw, "--accent")

  const fontRaw = getStringFlag(flags, "font")
  if (fontRaw !== undefined) {
    if (!fontRaw.trim()) throw new Error("--font cannot be empty")
    out.font = fontRaw.trim()
  }

  const sizeRaw = getStringFlag(flags, "size")
  if (sizeRaw !== undefined) out.size = parseStrictNumber(sizeRaw, "--size", 1, 600)
  const weightRaw = getStringFlag(flags, "weight")
  if (weightRaw !== undefined) out.weight = parseStrictInt(weightRaw, "--weight", 100, 900)
  const radiusRaw = getStringFlag(flags, "radius")
  if (radiusRaw !== undefined) out.radius = parseStrictNumber(radiusRaw, "--radius", 0, 1080)
  const strokeRaw = getStringFlag(flags, "stroke")
  if (strokeRaw !== undefined) out.stroke = parseStrictNumber(strokeRaw, "--stroke", 0, 256)
  const dimRaw = getStringFlag(flags, "dim")
  if (dimRaw !== undefined) out.dim = parseStrictNumber(dimRaw, "--dim", 0, 1)

  const enterRaw = getStringFlag(flags, "enter")
  if (enterRaw !== undefined) {
    const enter = parseTime(enterRaw, fps)
    if (enter < 0) throw new Error(`--enter must be >= 0 (got ${enter}f)`)
    out.enter = enter
  }
  const exitRaw = getStringFlag(flags, "exit")
  if (exitRaw !== undefined) {
    const exit = parseTime(exitRaw, fps)
    if (exit < 0) throw new Error(`--exit must be >= 0 (got ${exit}f)`)
    out.exit = exit
  }

  const animRaw = getAliasStringFlag(flags, "animation", "anim")
  if (animRaw !== undefined) out.animation = parseAnimation(animRaw)

  return out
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
      row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]))).join("  "),
    )
    .join("\n")
}

function summarizeLayer(m: Motion): string {
  if (m.kind === "camera") {
    const x = m.x ?? 0.5
    const y = m.y ?? 0.5
    let peakScale = m.scale ?? 1
    if (m.keys && m.keys.length > 0) {
      for (const k of m.keys) {
        if (k.scale !== undefined && Math.abs(k.scale - 1) > Math.abs(peakScale - 1)) {
          peakScale = k.scale
        }
      }
    }
    return `focal=(${round3(x)},${round3(y)}) scale=${round3(peakScale)}x`
  }
  if (m.text !== undefined) {
    const combined = m.subtitle ? `${m.text} / ${m.subtitle}` : m.text
    const single = combined.replace(/\r?\n+/g, " ")
    const preview = single.length > 48 ? `${single.slice(0, 45)}...` : single
    return `"${preview}"`
  }
  if (m.kind === "arrow") {
    return `pos=(${round3(m.x ?? 0.5)},${round3(m.y ?? 0.5)}) w=${round3(m.w ?? 0.14)} rot=${round2(m.rotate ?? 0)}°`
  }
  const bits: string[] = []
  if (m.x !== undefined || m.y !== undefined) {
    bits.push(`pos=(${round3(m.x ?? 0.5)},${round3(m.y ?? 0.5)})`)
  }
  if (m.w !== undefined || m.h !== undefined) {
    bits.push(`size=(${round3(m.w ?? 0.3)}x${round3(m.h ?? 0.16)})`)
  }
  if (m.color) bits.push(m.color)
  if (m.dim !== undefined && m.dim > 0) bits.push(`dim=${round2(m.dim)}`)
  return bits.join(" ") || "-"
}

function handleList(project: Project, args: string[], flags: Record<string, string | boolean>): Op[] {
  validateFlags(flags, new Set(["kind", "note", "at"]), "motion list")
  if (args.length > 0) {
    throw new Error(`Unexpected arguments for "motion list": ${args.join(" ")}`)
  }

  const kindFilter = getStringFlag(flags, "kind")
  const parsedKind = kindFilter !== undefined ? parseKind(kindFilter) : undefined
  const noteFilter = getStringFlag(flags, "note")
  const atRaw = getStringFlag(flags, "at")
  const atFrame = atRaw !== undefined ? parseTime(atRaw, project.fps) : undefined

  const layers = project.motion ?? []
  const entries = layers
    .map((layer, index) => ({ index, layer }))
    .filter(({ layer }) => {
      if (parsedKind && layer.kind !== parsedKind) return false
      if (noteFilter && layer.note !== noteFilter) return false
      if (atFrame !== undefined && (atFrame < layer.start || atFrame >= layer.start + layer.dur)) {
        return false
      }
      return true
    })

  if (flags.json === true) {
    console.log(
      JSON.stringify(
        {
          count: entries.length,
          motion: entries.map((e) => ({ index: e.index, ...e.layer })),
        },
        null,
        2,
      ),
    )
    return []
  }

  if (entries.length === 0) {
    const filtered = parsedKind || noteFilter || atFrame !== undefined
    console.log(filtered ? "No matching motion layers." : "No motion layers.")
    return []
  }

  const rows: string[][] = [["#", "ID", "KIND", "RANGE", "DUR", "META", "SUMMARY"]]
  for (const { index, layer: m } of entries) {
    const end = m.start + m.dur
    const meta: string[] = []
    if (m.hidden) meta.push("hidden")
    if (m.take) meta.push(`take:${m.take}`)
    if (m.note) meta.push(`note:${m.note}`)
    if (m.keys && m.keys.length > 0) meta.push(`keys:${m.keys.length}`)
    rows.push([
      String(index),
      m.id,
      m.kind,
      `${m.start}..${end}f (${formatTimecode(m.start, project.fps)}..${formatTimecode(end, project.fps)})`,
      `${m.dur}f`,
      meta.join(" ") || "-",
      summarizeLayer(m),
    ])
  }
  console.log(padTable(rows))
  return []
}

function handleInspect(
  project: Project,
  args: string[],
  flags: Record<string, string | boolean>,
): Op[] {
  validateFlags(flags, new Set(), "motion inspect")
  const layerId = args[0]
  if (!layerId || args.length > 1) {
    throw new Error("Usage: splice motion inspect <id>")
  }
  const { layer: m, index } = findLayer(project, layerId)

  if (flags.json === true) {
    console.log(JSON.stringify({ index, layer: m }, null, 2))
    return []
  }

  const end = m.start + m.dur
  console.log(`Layer:      ${m.id} (index ${index})`)
  console.log(`Kind:       ${m.kind}`)
  console.log(
    `Range:      ${m.start}..${end}f (${formatTimecode(m.start, project.fps)}..${formatTimecode(end, project.fps)}, dur ${m.dur}f)`,
  )
  if (m.note) console.log(`Note:       ${m.note}`)
  if (m.hidden) console.log(`Hidden:     true`)
  if (m.text !== undefined) console.log(`Text:       ${m.text}`)
  if (m.subtitle !== undefined) console.log(`Subtitle:   ${m.subtitle}`)

  const poseBits = (["x", "y", "w", "h", "scale", "rotate", "opacity"] as const)
    .filter((k) => m[k] !== undefined)
    .map((k) => `${k}=${m[k]}`)
  if (poseBits.length > 0) console.log(`Pose:       ${poseBits.join("  ")}`)

  const styleBits = (
    ["color", "background", "accent", "font", "size", "weight", "radius", "stroke", "dim"] as const
  )
    .filter((k) => m[k] !== undefined)
    .map((k) => `${k}=${m[k]}`)
  if (styleBits.length > 0) console.log(`Style:      ${styleBits.join("  ")}`)

  const motionBits = (["enter", "exit", "animation"] as const)
    .filter((k) => m[k] !== undefined)
    .map((k) => `${k}=${k === "enter" || k === "exit" ? `${m[k]}f` : m[k]}`)
  if (motionBits.length > 0) console.log(`Motion:     ${motionBits.join("  ")}`)

  if (m.keys && m.keys.length > 0) {
    console.log(`Keys (${m.keys.length}):`)
    const kRows: string[][] = [["AT", "TIME", "EASE", "POSE"]]
    for (const k of m.keys) {
      const kPose = (["x", "y", "w", "h", "scale", "rotate", "opacity"] as const)
        .filter((f) => k[f] !== undefined)
        .map((f) => `${f}=${k[f]}`)
        .join(" ")
      kRows.push([
        `${k.at}f`,
        formatTimecode(m.start + k.at, project.fps),
        k.ease ?? "-",
        kPose || "-",
      ])
    }
    console.log(
      padTable(kRows)
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
    )
  }
  return []
}

function handlePresets(
  project: Project,
  args: string[],
  flags: Record<string, string | boolean>,
): Op[] {
  validateFlags(flags, new Set(["style", "kind"]), "motion presets")
  if (args.length > 0) {
    throw new Error(`Unexpected arguments for "motion presets": ${args.join(" ")}`)
  }

  const styleFlag = getStringFlag(flags, "style")
  const kindFlag = getStringFlag(flags, "kind")
  const styles = styleFlag ? [parseStyle(styleFlag)] : STYLE_NAMES.map((n) => STYLE_PRESETS[n])
  const kinds = kindFlag ? [parseKind(kindFlag)] : [...MOTION_KINDS]
  const refStyle = styles[0] ?? STYLE_PRESETS.editorial
  const refDur = Math.max(1, Math.round(3 * project.fps))

  const kindInfo = kinds.map((k) => ({
    kind: k,
    description: KIND_DESCRIPTIONS[k],
    defaults: buildKindBase(k, refStyle, project.fps, refDur),
  }))

  if (flags.json === true) {
    console.log(JSON.stringify({ styles, kinds: kindInfo }, null, 2))
    return []
  }

  console.log("Styles:")
  const styleRows: string[][] = [
    ["STYLE", "FONT", "WEIGHTS", "PALETTE (fg / bg / accent)", "ANIM / EASE", "DESCRIPTION"],
  ]
  for (const s of styles) {
    styleRows.push([
      s.name,
      s.font,
      `${s.titleWeight}/${s.bodyWeight}`,
      `${s.color} / ${s.background} / ${s.accent}`,
      `${s.animation} / ${s.ease}`,
      s.description,
    ])
  }
  console.log(
    padTable(styleRows)
      .split("\n")
      .map((l) => `  ${l}`)
      .join("\n"),
  )

  console.log("\nKinds:")
  const kindRows: string[][] = [["KIND", "DEFAULT POSE / SIZE", "NOTES"]]
  for (const info of kindInfo) {
    const d = info.defaults
    const pos = [
      d.x !== undefined && d.y !== undefined ? `(${d.x},${d.y})` : null,
      d.w !== undefined && d.h !== undefined ? `${d.w}x${d.h}` : null,
      d.scale !== undefined ? `scale=${d.scale}` : null,
      d.size !== undefined ? `${d.size}px` : null,
    ]
      .filter(Boolean)
      .join(" ")
    kindRows.push([info.kind, pos || "-", info.description])
  }
  console.log(
    padTable(kindRows)
      .split("\n")
      .map((l) => `  ${l}`)
      .join("\n"),
  )

  return []
}

const ADD_FLAGS = new Set([
  "take",
  "at",
  "start",
  "dur",
  "to",
  "end",
  "note",
  "style",
  "id",
  "index",
  "hidden",
  "text",
  "title",
  "subtitle",
  "sub",
  "x",
  "y",
  "w",
  "h",
  "scale",
  "rotate",
  "rot",
  "opacity",
  "color",
  "background",
  "bg",
  "accent",
  "font",
  "size",
  "weight",
  "radius",
  "stroke",
  "dim",
  "enter",
  "exit",
  "animation",
  "anim",
  "keys",
  "ease",
  "ramp",
])

function handleAdd(project: Project, args: string[], flags: Record<string, string | boolean>): Op[] {
  validateFlags(flags, ADD_FLAGS, "motion add")
  const kindArg = args[0]
  if (!kindArg) {
    throw new Error(
      "Usage: splice motion add <kind> [text] [subtitle] [--at <t>] [--dur <t>|--to <t>] [--note <id>] [--style <name>]",
    )
  }
  const kind = parseKind(kindArg)

  const extraPositionals = args.slice(1)
  const textKinds = new Set<MotionKind>(["title", "lower-third", "caption"])
  let posText: string | undefined
  let posSubtitle: string | undefined
  if (extraPositionals.length > 0) {
    if (!textKinds.has(kind)) {
      throw new Error(
        `Motion kind "${kind}" does not accept positional text (${extraPositionals.join(" ")}); use --text if needed`,
      )
    }
    if (extraPositionals.length > 2) {
      throw new Error(
        `Too many positional arguments for "motion add ${kind}" (expected [text] [subtitle]; quote multi-word strings)`,
      )
    }
    posText = extraPositionals[0]
    posSubtitle = extraPositionals[1]
  }

  const styleRaw = getStringFlag(flags, "style")
  const style = styleRaw !== undefined ? parseStyle(styleRaw) : STYLE_PRESETS.editorial

  const noteId = getStringFlag(flags, "note")
  const note = noteId !== undefined ? findNote(project, noteId) : undefined
  const derived = note ? deriveFromNote(project, note, kind) : undefined

  const atRaw = getAliasStringFlag(flags, "at", "start")
  const durRaw = getStringFlag(flags, "dur")
  const toRaw = getAliasStringFlag(flags, "to", "end")
  if (durRaw !== undefined && toRaw !== undefined) {
    throw new Error("Cannot specify both --dur and --to/--end")
  }

  let start: number
  if (atRaw !== undefined) {
    start = parseTime(atRaw, project.fps)
  } else if (derived !== undefined) {
    start = derived.start
  } else if (kind === "progress") {
    start = 0
  } else {
    throw new Error("Missing timing: pass --at <time> (or --note <id>)")
  }

  const maxFrames = maxTimelineFrames(project.fps)
  if (!Number.isSafeInteger(start) || start < 0 || start > maxFrames) {
    throw new Error(`--at must resolve to a frame between 0 and ${maxFrames} (got ${start})`)
  }

  let dur: number
  if (durRaw !== undefined) {
    dur = parseTime(durRaw, project.fps)
  } else if (toRaw !== undefined) {
    const end = parseTime(toRaw, project.fps)
    dur = end - start
    if (dur < 1) {
      throw new Error(`--to (${end}f) must be greater than start (${start}f)`)
    }
  } else if (derived !== undefined) {
    dur = derived.dur
  } else if (kind === "progress") {
    const total = projectDuration(project)
    dur = total - start
    if (dur < 1) {
      throw new Error("Project has no clip duration; pass --dur <time> for progress bar")
    }
  } else {
    throw new Error("Missing duration: pass --dur <time> or --to <time> (or --note <id>)")
  }

  if (!Number.isSafeInteger(dur) || dur < 1 || start + dur > maxFrames) {
    throw new Error(`--dur must be at least 1 frame and fit within timeline (got ${dur}f)`)
  }

  const overrides = parseFieldOverrides(flags, project.fps)
  if (posText !== undefined && overrides.text !== undefined) {
    throw new Error("Cannot pass both positional text and --text/--title")
  }
  if (posSubtitle !== undefined && overrides.subtitle !== undefined) {
    throw new Error("Cannot pass both positional subtitle and --subtitle/--sub")
  }
  if (posText !== undefined) {
    if (posText.length > 2000) {
      throw new Error(`text length (${posText.length}) exceeds maximum of 2000 characters`)
    }
    overrides.text = posText
  }
  if (posSubtitle !== undefined) {
    if (posSubtitle.length > 2000) {
      throw new Error(`subtitle length (${posSubtitle.length}) exceeds maximum of 2000 characters`)
    }
    overrides.subtitle = posSubtitle
  }

  const usedIds = new Set((project.motion ?? []).map((m) => m.id))
  const explicitId = getStringFlag(flags, "id")
  let id: string
  if (explicitId !== undefined) {
    const trimmedId = explicitId.trim()
    if (!/^[\w-]{1,128}$/.test(trimmedId)) {
      throw new Error(`Invalid --id "${explicitId}" (must be 1..128 word/hyphen characters [A-Za-z0-9_-])`)
    }
    if (usedIds.has(trimmedId)) {
      throw new Error(`Motion layer id "${trimmedId}" already exists`)
    }
    id = trimmedId
  } else {
    id = genMotionId(usedIds)
  }

  const indexRaw = getStringFlag(flags, "index")
  const index = indexRaw !== undefined ? parseStrictInt(indexRaw, "--index", 0, 100000) : undefined

  const base = buildKindBase(kind, style, project.fps, dur)
  const layer: Motion = {
    ...base,
    ...(derived?.pose ?? {}),
    ...(kind === "camera" && derived?.derivedCameraScale !== undefined
      ? { scale: derived.derivedCameraScale }
      : {}),
    ...overrides,
    id,
    kind,
    start,
    dur,
    ...(note ? { note: note.id } : {}),
  }

  const easeRaw = getStringFlag(flags, "ease")
  const rampRaw = getStringFlag(flags, "ramp")
  const keysRaw = getStringFlag(flags, "keys")

  if ((easeRaw !== undefined || rampRaw !== undefined) && kind !== "camera") {
    throw new Error(
      `--ease and --ramp are only used for camera auto-keyframes (for other kinds, pass --keys JSON)`,
    )
  }

  if (keysRaw !== undefined) {
    const parsedKeys = parseKeysJson(keysRaw, project.fps, dur)
    if (parsedKeys.length > 0) {
      layer.keys = parsedKeys
    }
  } else if (kind === "camera") {
    const ease = easeRaw !== undefined ? parseEase(easeRaw) : style.ease
    const rampFrames =
      rampRaw !== undefined
        ? parseTime(rampRaw, project.fps)
        : overrides.enter !== undefined && overrides.enter > 0
          ? overrides.enter
          : undefined
    if (rampFrames !== undefined && rampFrames < 0) {
      throw new Error(`--ramp must be >= 0 (got ${rampFrames}f)`)
    }
    const camKeys = buildCameraKeys(
      layer.x ?? 0.5,
      layer.y ?? 0.5,
      layer.scale ?? 1.5,
      layer.rotate ?? 0,
      dur,
      project.fps,
      ease,
      rampFrames,
    )
    if (camKeys) layer.keys = camKeys
  }

  const take = getStringFlag(flags, "take")?.trim()
  if (take !== undefined) {
    if (!note || !take) throw new Error("Pass --note <id> and --take <name> together")
    if (flags.hidden !== undefined) throw new Error("Use motion choose to select a take")
    const group = takes(project).get(note.id)
    layer.take = take
    layer.hidden = !!group && !group.get(take)?.some((m) => !m.hidden)
  }
  const op: Op = index !== undefined ? { op: "motion.add", layer, index } : { op: "motion.add", layer }
  return [op]
}

const SET_FLAGS = new Set([
  "kind",
  "at",
  "start",
  "dur",
  "to",
  "end",
  "note",
  "style",
  "hidden",
  "text",
  "title",
  "subtitle",
  "sub",
  "x",
  "y",
  "w",
  "h",
  "scale",
  "rotate",
  "rot",
  "opacity",
  "color",
  "background",
  "bg",
  "accent",
  "font",
  "size",
  "weight",
  "radius",
  "stroke",
  "dim",
  "enter",
  "exit",
  "animation",
  "anim",
  "keys",
  "ease",
  "ramp",
])

function handleSet(project: Project, args: string[], flags: Record<string, string | boolean>): Op[] {
  validateFlags(flags, SET_FLAGS, "motion set")
  const layerId = args[0]
  if (!layerId || args.length > 1) {
    throw new Error("Usage: splice motion set <id> [--at <t>] [--dur <t>] [--style <name>] [fields...]")
  }

  const { layer: existing } = findLayer(project, layerId)
  if (existing.take && (flags.hidden !== undefined || flags.note !== undefined)) {
    throw new Error("Use motion choose to switch an entire take on its original note")
  }
  const patch: Partial<Omit<Motion, "id">> = {}

  const kindRaw = getStringFlag(flags, "kind")
  if (kindRaw !== undefined) patch.kind = parseKind(kindRaw)

  const effectiveKind = patch.kind ?? existing.kind

  const atRaw = getAliasStringFlag(flags, "at", "start")
  if (atRaw !== undefined) patch.start = parseTime(atRaw, project.fps)

  const durRaw = getStringFlag(flags, "dur")
  const toRaw = getAliasStringFlag(flags, "to", "end")
  if (durRaw !== undefined && toRaw !== undefined) {
    throw new Error("Cannot specify both --dur and --to/--end")
  }
  const effectiveStart = patch.start ?? existing.start
  if (durRaw !== undefined) {
    patch.dur = parseTime(durRaw, project.fps)
  } else if (toRaw !== undefined) {
    const end = parseTime(toRaw, project.fps)
    const nextDur = end - effectiveStart
    if (nextDur < 1) {
      throw new Error(`--to (${end}f) must be greater than start (${effectiveStart}f)`)
    }
    patch.dur = nextDur
  }

  const effectiveDur = patch.dur ?? existing.dur

  const noteRaw = getStringFlag(flags, "note")
  if (noteRaw !== undefined) {
    const note = findNote(project, noteRaw)
    patch.note = note.id
  }

  const styleRaw = getStringFlag(flags, "style")
  const style = styleRaw !== undefined ? parseStyle(styleRaw) : undefined
  if (style) {
    const stylePatch = buildStylePatchForLayer(
      { ...existing, kind: effectiveKind, dur: effectiveDur },
      style,
      project.fps,
    )
    if (stylePatch) Object.assign(patch, stylePatch)
  }

  const overrides = parseFieldOverrides(flags, project.fps)
  Object.assign(patch, overrides)

  const easeRaw = getStringFlag(flags, "ease")
  const rampRaw = getStringFlag(flags, "ramp")
  const keysRaw = getStringFlag(flags, "keys")

  if ((easeRaw !== undefined || rampRaw !== undefined) && effectiveKind !== "camera") {
    throw new Error("--ease and --ramp are only supported on camera layers")
  }

  // Rebuild only curves generated by `add camera`. A custom path belongs
  // to the caller; never silently replace it on a pose edit.
  const previous = existing.keys?.[1]
  const auto = effectiveKind === "camera" && previous && JSON.stringify(existing.keys) === JSON.stringify(
    buildCameraKeys(existing.x ?? 0.5, existing.y ?? 0.5, existing.scale ?? 1.5,
      existing.rotate ?? 0, existing.dur, project.fps, previous.ease ?? "smooth", previous.at),
  )
  const reshape = auto && [patch.x, patch.y, patch.scale, patch.rotate, patch.dur].some((v) => v !== undefined)
  if (keysRaw !== undefined) {
    patch.keys = parseKeysJson(keysRaw, project.fps, effectiveDur)
  } else if (effectiveKind === "camera" && (reshape || easeRaw !== undefined || rampRaw !== undefined)) {
    const ease = easeRaw !== undefined ? parseEase(easeRaw) : (style?.ease ?? previous?.ease ?? "smooth")
    const rampFrames = rampRaw !== undefined ? parseTime(rampRaw, project.fps) : auto ? previous.at : undefined
    if (rampFrames !== undefined && rampFrames < 0) {
      throw new Error(`--ramp must be >= 0 (got ${rampFrames}f)`)
    }
    const camKeys = buildCameraKeys(
      patch.x ?? existing.x ?? 0.5,
      patch.y ?? existing.y ?? 0.5,
      patch.scale ?? existing.scale ?? 1.5,
      patch.rotate ?? existing.rotate ?? 0,
      effectiveDur,
      project.fps,
      ease,
      rampFrames,
    )
    patch.keys = camKeys ?? []
  }

  if (Object.keys(patch).length === 0) {
    throw new Error(
      "Specify at least one field to update (e.g. --at, --dur, --text, --x, --y, --scale, --style, --keys)",
    )
  }

  return [{ op: "motion.set", id: existing.id, patch }]
}

function handleRm(project: Project, args: string[], flags: Record<string, string | boolean>): Op[] {
  validateFlags(flags, new Set(), "motion rm")
  if (args.length === 0) {
    throw new Error("Usage: splice motion rm <id>...")
  }
  const seen = new Set<string>()
  const ops: Op[] = []
  for (const id of args) {
    findLayer(project, id)
    if (seen.has(id)) continue
    seen.add(id)
    ops.push({ op: "motion.remove", id })
  }
  return ops
}

function handleRestyle(
  project: Project,
  args: string[],
  flags: Record<string, string | boolean>,
): Op[] {
  validateFlags(flags, new Set(["kind", "ids"]), "motion restyle")
  const styleArg = args[0]
  if (!styleArg || args.length > 1) {
    throw new Error("Usage: splice motion restyle <style> [--kind <kind>] [--ids <id1,id2>]")
  }
  const style = parseStyle(styleArg)
  const kindFilter = getStringFlag(flags, "kind")
  const parsedKind = kindFilter !== undefined ? parseKind(kindFilter) : undefined

  const idsRaw = getStringFlag(flags, "ids")
  let idFilter: Set<string> | undefined
  if (idsRaw !== undefined) {
    const parts = idsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    if (parts.length === 0) throw new Error("--ids must list at least one layer id")
    for (const id of parts) findLayer(project, id)
    idFilter = new Set(parts)
  }

  const layers = project.motion ?? []
  const ops: Op[] = []
  for (const layer of layers) {
    if (parsedKind && layer.kind !== parsedKind) continue
    if (idFilter && !idFilter.has(layer.id)) continue
    const patch = buildStylePatchForLayer(layer, style, project.fps)
    if (!patch) continue
    ops.push({ op: "motion.set", id: layer.id, patch })
  }

  if (ops.length === 0) {
    throw new Error("No restylable motion layers matched (camera layers are skipped)")
  }
  return ops
}

interface SrtCue {
  index: number
  startSec: number
  endSec: number
  text: string
}

function parseSrtTimestamp(h: string | undefined, m: string, s: string, ms: string): number {
  const hours = h ? Number.parseInt(h, 10) : 0
  const mins = Number.parseInt(m, 10)
  const secs = Number.parseInt(s, 10)
  const millis = Number.parseInt(ms.padEnd(3, "0").slice(0, 3), 10)
  return hours * 3600 + mins * 60 + secs + millis / 1000
}

function parseSrt(content: string): SrtCue[] {
  const cleaned = content.replace(/^\uFEFF/, "").trim()
  if (!cleaned) return []

  const blocks = cleaned.split(/\r?\n\s*\r?\n/)
  const cues: SrtCue[] = []
  const tsRegex =
    /^(?:(\d{1,2}):)?(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[,.](\d{1,3})(?:\s+.*)?$/

  for (let b = 0; b < blocks.length; b++) {
    const lines = blocks[b]
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0)
    if (lines.length === 0) continue

    let tsIdx = -1
    let match: RegExpMatchArray | null = null
    for (let i = 0; i < Math.min(lines.length, 3); i++) {
      const m = lines[i].trim().match(tsRegex)
      if (m) {
        tsIdx = i
        match = m
        break
      }
    }
    if (!match || tsIdx === -1) continue

    const startSec = parseSrtTimestamp(match[1], match[2], match[3], match[4])
    const endSec = parseSrtTimestamp(match[5], match[6], match[7], match[8])
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue

    const textLines = lines
      .slice(tsIdx + 1)
      .map((l) => l.replace(/<[^>]+>/g, "").trim())
      .filter((l) => l.length > 0)
    if (textLines.length === 0) continue

    const text = textLines.join("\n")
    cues.push({ index: cues.length + 1, startSec, endSec, text })
  }

  return cues
}

const CAPTIONS_FLAGS = new Set([
  "style",
  "offset",
  "replace",
  "x",
  "y",
  "w",
  "h",
  "scale",
  "rotate",
  "rot",
  "opacity",
  "color",
  "background",
  "bg",
  "accent",
  "font",
  "size",
  "weight",
  "radius",
  "stroke",
  "dim",
  "enter",
  "exit",
  "animation",
  "anim",
])

function handleCaptions(
  project: Project,
  args: string[],
  flags: Record<string, string | boolean>,
): Op[] {
  validateFlags(flags, CAPTIONS_FLAGS, "motion captions")
  const fileArg = args[0]
  if (!fileArg || args.length > 1) {
    throw new Error(
      "Usage: splice motion captions <file.srt> [--style <name>] [--offset <t>] [--replace on|off]",
    )
  }

  const absPath = path.resolve(fileArg)
  let raw: string
  try {
    raw = fs.readFileSync(absPath, "utf8")
  } catch (err) {
    throw new Error(
      `Cannot read SRT file "${absPath}": ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const cues = parseSrt(raw)
  if (cues.length === 0) {
    throw new Error(`No valid subtitle cues found in "${absPath}"`)
  }

  const styleRaw = getStringFlag(flags, "style")
  const style = styleRaw !== undefined ? parseStyle(styleRaw) : STYLE_PRESETS.editorial
  const offsetRaw = getStringFlag(flags, "offset")
  const offsetFrames = offsetRaw !== undefined ? parseTime(offsetRaw, project.fps) : 0
  const replace = parseBoolFlag(flags.replace, "--replace") ?? false
  const overrides = parseFieldOverrides(flags, project.fps)

  const ops: Op[] = []
  if (replace) {
    for (const existing of project.motion ?? []) {
      if (existing.kind === "caption") {
        ops.push({ op: "motion.remove", id: existing.id })
      }
    }
  }

  const usedIds = new Set((project.motion ?? []).map((m) => m.id))
  const maxFrames = maxTimelineFrames(project.fps)
  let added = 0

  for (const cue of cues) {
    if (cue.text.length > 2000) {
      throw new Error(`SRT cue #${cue.index} text exceeds 2000 characters (${cue.text.length})`)
    }
    const rawStart = Math.round(cue.startSec * project.fps) + offsetFrames
    const rawEnd = Math.round(cue.endSec * project.fps) + offsetFrames
    if (rawEnd <= 0) continue

    const start = Math.max(0, rawStart)
    const end = Math.min(maxFrames, Math.max(start + 1, rawEnd))
    const dur = end - start
    if (dur < 1 || start >= maxFrames) continue

    const base = buildKindBase("caption", style, project.fps, dur)
    const enterOverride =
      overrides.enter !== undefined ? Math.min(overrides.enter, dur) : base.enter
    const exitOverride = overrides.exit !== undefined ? Math.min(overrides.exit, dur) : base.exit

    const layer: Motion = {
      ...base,
      ...overrides,
      enter: enterOverride,
      exit: exitOverride,
      id: genMotionId(usedIds),
      kind: "caption",
      start,
      dur,
      text: cue.text,
    }
    ops.push({ op: "motion.add", layer })
    added++
  }

  if (added === 0) {
    throw new Error(`All SRT cues in "${absPath}" fell outside valid timeline range`)
  }
  return ops
}

export async function motionCommand(
  project: Project,
  args: string[],
  flags: Record<string, string | boolean>,
): Promise<Op[]> {
  const sub = args[0]?.toLowerCase()
  if (!sub || sub === "help" || flags.help === true) {
    console.log(motionHelp)
    return []
  }

  const rest = args.slice(1)
  switch (sub) {
    case "list":
      return handleList(project, rest, flags)
    case "inspect":
    case "show":
      return handleInspect(project, rest, flags)
    case "presets":
      return handlePresets(project, rest, flags)
    case "add":
      return handleAdd(project, rest, flags)
    case "choose": {
      validateFlags(flags, new Set(), "motion choose")
      const [note, name] = rest
      if (rest.length !== 2 || !takes(project).get(note)?.has(name)) {
        throw new Error("Use motion choose <note> <take name> from motion list")
      }
      const ops = chooseTake(project, note, name)
      if (!ops.length) console.log(flags.json ? JSON.stringify({ project }) : "Already selected.")
      return ops
    }
    case "set":
      return handleSet(project, rest, flags)
    case "rm":
      return handleRm(project, rest, flags)
    case "restyle":
      return handleRestyle(project, rest, flags)
    case "captions":
      return handleCaptions(project, rest, flags)
    default: {
      const hint = suggest(sub, SUBCOMMANDS)
      const didYouMean = hint ? ` (did you mean "${hint}"?)` : ""
      throw new Error(
        `Unknown motion subcommand "${args[0]}"${didYouMean}. Run \`splice motion help\` for usage.`,
      )
    }
  }
}