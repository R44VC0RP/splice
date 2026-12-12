// The contract between server, web, cli and engine. Positions and lengths are
// integer frames at Project.fps unless a name says otherwise.

export type Author = "ryan" | "agent"

export interface Media {
  id: string
  name: string // original file name
  file: string // file name inside the project's media/ folder
  kind: "video" | "audio" | "image"
  frames: number // length in project frames (images: 0, meaning any length)
  seconds: number
  width?: number
  height?: number
  fps?: number
  hasAudio: boolean
}

export interface Track {
  id: string
  kind: "video" | "audio"
  name: string
  muted: boolean // audio only: a muted track keeps its picture
  gain: number // dB, applies to every clip on the track
  solo?: boolean // audio tracks: when any track is soloed, only soloed tracks sound
  hidden?: boolean // video tracks: not drawn in preview or export (the eye button)
  locked?: boolean // clips on a locked track cannot be added, changed or removed
}

export interface Clip {
  id: string
  track: string
  media: string
  start: number // first timeline frame
  in: number // first source frame used (in project frames)
  dur: number // length on the timeline
  gain: number // dB
  fadeIn: number // frames
  fadeOut: number // frames
  muted: boolean // audio only
  link?: string // clips sharing a link id are the video and audio of one source and move, trim and cut together
}

export interface Stroke {
  points: [number, number][] // 0..1 of the frame, x then y
}

/** A frame-local adjustment layer. Coordinates are fractions of the sequence;
 * sizes for typography/strokes/radii are in 1080-high design pixels. */
export type MotionKind = "title" | "lower-third" | "caption" | "spotlight" | "box" | "ring" | "arrow" | "matte" | "camera" | "progress"
export type Ease = "linear" | "hold" | "in" | "out" | "smooth" | "spring"

export interface Pose {
  x?: number // center, default .5
  y?: number // center, default .5
  w?: number // fraction of width, default .3
  h?: number // fraction of height, default .16
  scale?: number // multiplier, default 1
  rotate?: number // clockwise degrees
  opacity?: number // 0..1
}

export interface Motion extends Pose {
  id: string
  kind: MotionKind
  start: number
  dur: number
  note?: string // originating review request
  take?: string // alternate treatment within this note
  hidden?: boolean
  text?: string
  subtitle?: string
  color?: string // #rrggbb, foreground or shape
  background?: string // #rrggbb, plate or spotlight surround
  accent?: string // #rrggbb
  font?: string // system family
  size?: number
  weight?: number // 100..900
  radius?: number
  stroke?: number
  dim?: number // 0..1, plate or spotlight opacity
  enter?: number // ease from transparent over this many frames
  exit?: number
  animation?: "fade" | "rise" | "pop" | "slide" | "type"
  keys?: (Pose & { at: number; ease?: Ease })[] // relative frames, ease arriving at this key
}

export interface ReviewEvent {
  author: Author
  rev: number
  time: number
  status: Annotation["status"] // sent = ready for review
  text: string
}

export interface Annotation {
  id: string
  start: number // timeline frame range the note is about
  end: number
  strokes: Stroke[]
  text: string // typed or dictated
  author: Author
  status: "open" | "sent" | "done"
  created: number // epoch ms
  priority?: "normal" | "urgent"
  reference?: { frame: number; rev: number } // clean still captured when written
  review?: ReviewEvent[]
}

export interface Project {
  id: string
  name: string
  rev: number
  fps: number
  width: number
  height: number
  media: Media[]
  tracks: Track[] // top of the list draws on top
  clips: Clip[]
  annotations: Annotation[]
  motion?: Motion[] // bottom to top; camera acts on media below graphics
}

// Operations. `clip.set` covers move, trim, gain, fades and mute.
export type Op =
  | { op: "project.set"; patch: Partial<Pick<Project, "name" | "fps" | "width" | "height">> }
  | { op: "media.remove"; id: string }
  | { op: "track.add"; track: Track; index?: number }
  | { op: "track.set"; id: string; patch: Partial<Omit<Track, "id" | "kind">> }
  | { op: "track.remove"; id: string }
  | { op: "clip.add"; clip: Clip }
  | { op: "clip.set"; id: string; patch: Partial<Omit<Clip, "id">> }
  | { op: "clip.split"; id: string; at: number; newId?: string } // at = timeline frame
  | { op: "clip.remove"; id: string; ripple?: boolean } // ripple closes the gap on that track
  | { op: "motion.add"; layer: Motion; index?: number }
  | { op: "motion.set"; id: string; patch: Partial<Omit<Motion, "id">> }
  | { op: "motion.remove"; id: string }
  | { op: "annotation.add"; annotation: Annotation }
  | { op: "annotation.set"; id: string; patch: Partial<Omit<Annotation, "id">> }
  | { op: "annotation.remove"; id: string }

export interface CutChange {
  rev: number
  time: number
  author: Author
  summary: string
  frames: number[] // entry points of the edits in this batch
}

export interface OpBatch {
  author: Author
  ops: Op[]
  baseRev?: number // reject stale edits atomically
}

// [first, last] inclusive runs of timeline frames that are in the frame cache.
export type Ranges = [number, number][]

export type ServerMsg =
  | { type: "state"; project: Project; by?: Author; ops?: Op[] }
  | { type: "cache"; cached: Ranges; total: number }
  | { type: "export"; state: "idle" | "running" | "done" | "error"; done: number; total: number; path?: string; error?: string }

export type ClientMsg = { type: "playhead"; frame: number } // steers cache filling

