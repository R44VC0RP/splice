import type { Component, JSX } from "solid-js"
import type { Clip, Media, Track } from "../../shared/types"
import type { Editor } from "./editor/state"

// Features are modules (AGENTS.md rule 8). A module contributes panels, track
// kinds, clip overlays, ruler and viewer overlays, timeline buttons and
// keyboard shortcuts through this registry, so the core layout never needs
// editing to add one.

export interface PanelProps {
  editor: Editor
  active?: boolean
}

export interface Panel {
  id: string
  title: string
  /**
   * Where it docks: "upper" is left of the Program monitor (Notes), "lower"
   * left of the timeline (Project), "timeline" the timeline itself, "meters"
   * the narrow strip right of it.
   */
  area: "upper" | "lower" | "timeline" | "meters"
  visible?: (ed: Editor) => boolean
  component: Component<PanelProps>
  order?: number
}

/** What a module drawing on the timeline can use: its geometry and snapping. */
export interface TimelineView {
  ppf: () => number
  scrollLeft: () => number
  viewW: () => number
  /** Timeline frame under a clientX, not rounded. */
  frameAt: (clientX: number) => number
  /** Snap a frame to the playhead, clip edges, marks (and `extra`) when snapping is on. */
  snap: (f: number, extra?: number[]) => number
  setSnapAt: (f: number | null) => void
}

export interface RulerProps {
  editor: Editor
  tl: TimelineView
}

export interface TrackKind {
  kind: Track["kind"]
  /** Short name for a new track of this kind, given how many already exist. */
  name: (n: number) => string
  /** Can this media go on a track of this kind? */
  accepts: (m: Media) => boolean
  /** Default lane height in px. */
  height: number
}

/** Geometry for drawing inside a clip: px per frame and the visible part of the clip in clip px. */
export interface ClipView {
  ppf: number
  visibleFrom: number
  visibleTo: number
  /** Height of the clip's body (below its name strip). */
  height: number
  width: number
}

export interface ClipOverlayProps {
  editor: Editor
  clip: Clip // the clip as shown, including any drag preview
  media: Media | undefined
  track: Track | undefined
  view: () => ClipView
}

export interface Shortcut {
  /** e.g. "space", "s", "mod+k", "shift+backspace", "shift+arrowleft" */
  keys: string | string[]
  run: (editor: Editor, e: KeyboardEvent) => void
  when?: (editor: Editor) => boolean
}

export interface ViewerOverlayProps {
  editor: Editor
  /** The picture rectangle inside the viewer, in viewer px. */
  rect: () => { x: number; y: number; w: number; h: number }
}

export interface Module {
  name: string
  panels?: Panel[]
  trackKinds?: TrackKind[]
  clipOverlay?: Component<ClipOverlayProps>
  /** Drawn on the time ruler, in content px (the ruler scrolls it). */
  rulerOverlay?: Component<RulerProps>
  /** Buttons in the timeline's button row, under its timecode. */
  timelineButtons?: Component<{ editor: Editor }>
  shortcuts?: Shortcut[]
  viewerOverlay?: Component<ViewerOverlayProps>
  /** Runs once per open project; return a cleanup. */
  setup?: (editor: Editor) => void | (() => void)
}

const registry: Module[] = []

export function register(...mods: Module[]) {
  for (const m of mods) {
    if (!registry.some((r) => r.name === m.name)) registry.push(m)
  }
}

export function modules(): readonly Module[] {
  return registry
}

export function panels(area: Panel["area"]): Panel[] {
  return registry
    .flatMap((m) => m.panels ?? [])
    .filter((p) => p.area === area)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
}

export function trackKinds(): TrackKind[] {
  return registry.flatMap((m) => m.trackKinds ?? [])
}

export function trackKind(kind: string): TrackKind | undefined {
  return trackKinds().find((k) => k.kind === kind)
}

const pick = <K extends keyof Module>(k: K) => registry.flatMap((m) => (m[k] ? [m[k]!] : [])) as NonNullable<Module[K]>[]

export const clipOverlays = () => pick("clipOverlay")
export const rulerOverlays = () => pick("rulerOverlay")
export const timelineButtons = () => pick("timelineButtons")
export const viewerOverlays = () => pick("viewerOverlay")

/** A key event as a shortcut combo: "mod+shift+z", "space", "arrowleft". */
export function comboOf(e: KeyboardEvent) {
  const parts: string[] = []
  if (e.metaKey || e.ctrlKey) parts.push("mod")
  if (e.altKey) parts.push("alt")
  if (e.shiftKey) parts.push("shift")
  let key = e.key.toLowerCase()
  if (key === " " || key === "spacebar") key = "space"
  if (key === "del") key = "delete"
  // Alt changes what a letter key types on a Mac; read the physical key instead
  if (e.altKey && /^Key[A-Z]$/.test(e.code)) key = e.code.slice(3).toLowerCase()
  parts.push(key)
  return parts.join("+")
}

/** Find the shortcut for a key event, across every module. */
export function matchShortcut(editor: Editor, e: KeyboardEvent): Shortcut | undefined {
  const combo = comboOf(e)
  for (const m of registry) {
    for (const s of m.shortcuts ?? []) {
      const list = Array.isArray(s.keys) ? s.keys : [s.keys]
      if (list.includes(combo) && (!s.when || s.when(editor))) return s
    }
  }
  return undefined
}

/** Keys that move or play the picture; they work everywhere but inside a text field with text in it. */
const TRANSPORT = new Set(["space", "j", "k", "l", "arrowleft", "arrowright", "shift+arrowleft", "shift+arrowright", "arrowup", "arrowdown", "home", "end"])
export const isTransportKey = (e: KeyboardEvent) => TRANSPORT.has(comboOf(e))

export type { JSX }