import { batch, createEffect, createMemo, createSignal, For, Index, onCleanup, onMount, Show, untrack } from "solid-js"
import type { Clip, Media, Op, Project, Track } from "../../../shared/types"
import { uid } from "../api"
import type { Editor } from "../editor/state"
import { setText, toast, tok } from "../kit"
import { clipOverlays, rulerOverlays, timelineButtons, trackKind, type ClipOverlayProps, type ClipView, type Module, type PanelProps, type TimelineView } from "../modules"
import { clamp, formatDb, parseTimecode, timecode } from "../time"
import { HotTimecode, Icon } from "../ui"
import { drag } from "./dnd"
import { cutOps, editPoints, endOf, gapAt, liftOps, moveOps, partnersOf, rippleDeleteOps, rippleGapOps, rippleTrimOps, withPartners, type Move } from "./edits"
import { closePopover, openMenu, openPopover, type MenuItem } from "./menu"
import { forgetThumbs, nearestThumb, onThumb, requestThumbs, setThumbThrottle, thumb } from "./thumbs"

// The timeline, laid out and behaving like Premiere Pro's: video tracks above
// a divider (V1 nearest it) and audio tracks below (A1 nearest it), each half
// scrolling on its own; a time ruler with the render bar; track headers with
// source patching, lock, targeting, eye, mute and solo. Horizontal scrolling
// is ours, so one transform per half moves every clip. No scroll bars: the
// wheel and trackpad scroll, Alt+wheel or a pinch zooms, and so do + - \ and
// the Zoom tool.

const RULER_H = 34
const RENDER_H = 4
const NAME_H = 17
const SNAP_PX = 8
const MAX_PPF = 24
const MIN_H = 24
const MAX_H = 240
const PAD = 52 // room past the outer track to drop onto a new one

// The volume line, as Premiere draws it: +6 dB at the top of the clip body, 0 dB a third of the way down, silence at the bottom.
const ZERO = 1 / 3
const TOP_A = Math.pow(10, 6 / 20)
function gainToY(db: number, h: number) {
  const a = Math.pow(10, db / 20)
  const y = a >= 1 ? ZERO * (1 - (a - 1) / (TOP_A - 1)) : ZERO + (1 - ZERO) * (1 - a)
  return clamp(y, 0, 1) * h
}
function yToGain(y: number, h: number) {
  const r = clamp(y / h, 0, 1)
  const a = r <= ZERO ? 1 + (1 - r / ZERO) * (TOP_A - 1) : 1 - (r - ZERO) / (1 - ZERO)
  if (a <= 0.001) return -60
  return clamp(Math.round(20 * Math.log10(a) * 10) / 10, -60, 6)
}

function nearestTarget(targets: number[], f: number, thr: number): number | null {
  let best: number | null = null
  let bd = thr
  for (const t of targets) {
    const d = Math.abs(t - f)
    if (d <= bd) {
      bd = d
      best = t
    }
  }
  return best
}

/** Major and minor tick spacing in frames, so full timecode labels fit between major ticks. */
function ticks(ppf: number, fps: number) {
  const base = Math.max(1, Math.round(fps))
  const cands = [1, 2, 5, 10, 15, 30].filter((n) => n < base)
  for (const s of [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200]) cands.push(s * base)
  const major = cands.find((c) => c * ppf >= 112) ?? cands[cands.length - 1]
  let minor = major
  for (const d of [10, 5, 4, 2]) {
    if (major % d === 0 && (major / d) * ppf >= 9) {
      minor = major / d
      break
    }
  }
  return { major, minor }
}

// ---------------------------------------------------------------- shared state

interface LaneBox {
  id: string // a track id, or "new:video" / "new:audio" for an empty half
  kind: Track["kind"]
  top: number
  h: number
  track?: Track
}

interface Area {
  kind: Track["kind"]
  lanes: () => LaneBox[]
  inner: () => number
  /** Do its tracks need more room than it has (then it scrolls vertically)? */
  scrolls: () => boolean
  laneOf: (tid: string) => LaneBox | undefined
  /** The lane under a clientY, "new" past the outer edge, or undefined. */
  laneAt: (clientY: number) => LaneBox | "new" | undefined
  el: () => HTMLDivElement
}

/** What a drag is about to do, drawn on the lanes: shaded cover (overwrite) or insert arrows. */
interface Feedback {
  mode: "overwrite" | "insert"
  /** Destination spans per track. */
  spans: { track: string; start: number; end: number }[]
  /** New clips from the Project panel, drawn as ghosts. */
  ghosts?: { track: string; start: number; dur: number; name: string; kind: Track["kind"] }[]
}

interface TL {
  ed: Editor
  ppf: () => number
  scrollLeft: () => number
  viewW: () => number
  areas: Record<Track["kind"], Area>
  frameAt: (clientX: number) => number
  snapFrames: (exclude: Set<string>) => number[]
  setSnapAt: (f: number | null) => void
  dragging: () => boolean
  setDragging: (v: boolean) => void
  feedback: () => Feedback | null
  setFeedback: (f: Feedback | null) => void
  razor: () => { frame: number; ids: Set<string> } | null
  tip: (text: string | null, x?: number, y?: number) => void
}

/** Things shortcuts need from the mounted timeline. */
interface Controller {
  zoomBy: (k: number) => void
  fitToggle: () => void
  resizeAll: (grow: boolean) => void
}
const controllers = new WeakMap<Editor, Controller>()

const linkedName = (ed: Editor, c: Clip, kind: Track["kind"] | undefined) => {
  const m = ed.mediaById(c.media)
  const name = m?.name ?? "Missing media"
  return c.link && partnersOf(ed.plain(), c).length ? `${name} [${kind === "audio" ? "A" : "V"}]` : name
}

/** Tracks to add for "new:video" / "new:audio" destinations: their ops, the project with them added, and the ids they got. */
function withNewTracks(p: Project, dests: string[]): { ops: Op[]; project: Project; map: Map<string, string> } {
  const ops: Op[] = []
  const map = new Map<string, string>()
  const project: Project = { ...p, tracks: [...p.tracks] }
  for (const d of new Set(dests)) {
    if (!d.startsWith("new:")) continue
    const kind = d.slice(4) as Track["kind"]
    const count = project.tracks.filter((t) => t.kind === kind).length
    const track: Track = { id: uid("t"), kind, name: trackKind(kind)?.name(count + 1) ?? kind, muted: false, gain: 0 }
    // a video track goes on top of the video tracks, an audio track below the audio tracks
    const index = kind === "video" ? Math.max(0, project.tracks.findIndex((x) => x.kind === "video")) : project.tracks.length
    ops.push({ op: "track.add", track, index })
    project.tracks.splice(index, 0, track)
    map.set(d, track.id)
  }
  return { ops, project, map }
}

// ---------------------------------------------------------------- clip

function ClipEl(props: { clip: Clip; tl: TL; area: Area }) {
  const tl = props.tl
  const ed = tl.ed
  const c = () => ed.shown(props.clip)
  const lane = () => props.area.laneOf(c().track)
  const media = () => ed.mediaById(c().media)
  const track = () => ed.trackById(c().track)
  // while dragged past the outer track a clip's track is "new:video" / "new:audio"
  const kind = (): Track["kind"] | undefined => {
    const tid = c().track
    return tid.startsWith("new:") ? (tid.slice(4) as Track["kind"]) : track()?.kind
  }
  const left = () => c().start * tl.ppf()
  const width = () => Math.max(1, c().dur * tl.ppf())
  const h = () => (lane()?.h ?? 44) - 1
  const nameH = () => (ed.prefs.names && h() >= 30 ? NAME_H : 0)
  const bodyH = () => Math.max(0, h() - nameH())
  const selected = () => ed.isSelected(props.clip.id)
  const isAudio = () => kind() === "audio"
  const Q = 96
  const view = createMemo<ClipView>(
    () => {
      const l = left()
      const w = width()
      const s = tl.scrollLeft()
      const from = clamp(Math.floor((s - l) / Q) * Q - Q * 2, 0, w)
      const to = clamp(Math.ceil((s + tl.viewW() - l) / Q) * Q + Q * 2, 0, w)
      return { ppf: tl.ppf(), visibleFrom: from, visibleTo: to, height: bodyH(), width: w }
    },
    undefined as unknown as ClipView,
    { equals: (a, b) => a.ppf === b.ppf && a.visibleFrom === b.visibleFrom && a.visibleTo === b.visibleTo && a.height === b.height && a.width === b.width },
  )
  const ppf = () => tl.ppf()
  const fadeInW = () => Math.min(width(), c().fadeIn * ppf())
  const fadeOutW = () => Math.min(width(), c().fadeOut * ppf())
  const overlays = clipOverlays()
  const flash = () => ed.flash[props.clip.id]
  const razorX = () => {
    const r = tl.razor()
    return r && r.ids.has(props.clip.id) ? (r.frame - c().start) * ppf() : null
  }
  const headEdge = () => c().in === 0
  const tailEdge = () => {
    const m = media()
    return !!m && m.frames > 0 && c().in + c().dur >= m.frames
  }

  let stopGesture: ((commit: boolean) => void) | null = null
  onCleanup(() => stopGesture?.(false))

  function onPointerDown(e: PointerEvent) {
    if (e.button !== 0 || ed.tool() !== "select") return
    e.stopPropagation()
    stopGesture?.(false)
    if (track()?.locked) return
    const el = e.currentTarget as HTMLDivElement
    const zone = (e.target as HTMLElement).closest("[data-zone]")?.getAttribute("data-zone") ?? "move"
    const alone = e.altKey
    ed.selectClip(props.clip.id, alone)
    const p = ed.plain()
    const self = p.clips.find((x) => x.id === props.clip.id)
    if (!self) return
    const groupIds = alone || !ed.prefs.linked ? [self.id] : withPartners(p, [self.id])
    const group = groupIds.map((gid) => p.clips.find((x) => x.id === gid)!).filter((x) => x && !ed.trackById(x.track)?.locked)
    const except = new Set(group.map((g) => g.id))
    const x0 = e.clientX
    const y0 = e.clientY
    const targets = tl.snapFrames(except)
    let moved = false
    let insert = e.metaKey
    let last: { dx: number; to: string } = { dx: 0, to: self.track }
    let lastEv: PointerEvent = e

    const neighbours = (g: Clip) => {
      const others = p.clips.filter((o) => o.track === g.track && !except.has(o.id))
      const prevEnd = others.filter((o) => endOf(o) <= g.start).reduce((m, o) => Math.max(m, endOf(o)), 0)
      const nextStart = others.filter((o) => o.start >= endOf(g)).reduce((m, o) => Math.min(m, o.start), Infinity)
      return { prevEnd, nextStart }
    }

    /**
     * Destination track of each member: only the dragged clip changes track
     * (its linked partner keeps its own, as in Premiere); past the outer track
     * it goes to a new track of its kind ("new:video" / "new:audio").
     */
    const destTracks = (to: string): Map<string, string> => {
      const out = new Map(group.map((g) => [g.id, g.track]))
      out.set(self.id, to)
      return out
    }

    const fitFades = (g: Clip, dur: number): Partial<Clip> => {
      const out: Partial<Clip> = {}
      const fi = Math.min(g.fadeIn, dur)
      const fo = Math.min(g.fadeOut, dur - fi)
      if (fi !== g.fadeIn) out.fadeIn = fi
      if (fo !== g.fadeOut) out.fadeOut = fo
      return out
    }

    const update = (ev: PointerEvent) => {
      lastEv = ev
      if (!ed.clipById(self.id)) return finish(false)
      const dxPx = ev.clientX - x0
      if (!moved && Math.abs(dxPx) < 3 && Math.abs(ev.clientY - y0) < 3) return
      moved = true
      tl.setDragging(true)
      ed.setSkim(null)
      const pp = tl.ppf()
      let dx = Math.round(dxPx / pp)
      const snapOn = ed.prefs.snap
      const thr = SNAP_PX / pp
      let snapped: number | null = null
      const patches = new Map<string, Partial<Clip>>()
      if (zone === "move") {
        const minStart = Math.min(...group.map((g) => g.start))
        dx = Math.max(dx, -minStart)
        if (snapOn) {
          const a = nearestTarget(targets, self.start + dx, thr)
          const b = nearestTarget(targets, endOf(self) + dx, thr)
          if (a !== null && (b === null || Math.abs(a - self.start - dx) <= Math.abs(b - endOf(self) - dx))) {
            dx = a - self.start
            snapped = a
          } else if (b !== null) {
            dx = b - endOf(self)
            snapped = b
          }
          if (minStart + dx < 0) {
            dx = -minStart
            snapped = null
          }
        }
        const area = tl.areas[kind() ?? "video"]
        const hit = area.laneAt(ev.clientY)
        let to = last.to
        if (hit === "new") to = `new:${kind()}`
        else if (hit?.track && hit.track.kind === kind() && !hit.track.locked) to = hit.id
        last = { dx, to }
        const dest = destTracks(to)
        const moves: Move[] = group.map((g) => ({ id: g.id, track: dest.get(g.id)!, start: g.start + dx }))
        for (const m of moves) patches.set(m.id, { start: m.start, track: m.track })
        tl.setFeedback({ mode: insert ? "insert" : "overwrite", spans: moves.map((m) => ({ track: m.track, start: m.start, end: m.start + p.clips.find((x) => x.id === m.id)!.dur })) })
      } else if (zone === "trim-l") {
        let lo = -Infinity
        let hi = Infinity
        for (const g of group) {
          const n = neighbours(g)
          lo = Math.max(lo, Math.max(0, g.start - g.in, n.prevEnd) - g.start)
          hi = Math.min(hi, g.dur - 1)
        }
        let d = clamp(dx, lo, hi)
        if (snapOn) {
          const t = nearestTarget(targets, self.start + d, thr)
          if (t !== null && t - self.start >= lo && t - self.start <= hi) {
            d = t - self.start
            snapped = t
          }
        }
        for (const g of group) patches.set(g.id, { start: g.start + d, in: g.in + d, dur: g.dur - d, ...fitFades(g, g.dur - d) })
      } else if (zone === "trim-r") {
        let lo = -Infinity
        let hi = Infinity
        for (const g of group) {
          const m = ed.mediaById(g.media)
          const n = neighbours(g)
          lo = Math.max(lo, 1 - g.dur)
          const mediaEnd = m && m.frames > 0 && m.kind !== "image" ? g.start + (m.frames - g.in) : Infinity
          hi = Math.min(hi, Math.min(mediaEnd, n.nextStart) - endOf(g))
        }
        let d = clamp(dx, lo, hi)
        if (snapOn) {
          const t = nearestTarget(targets, endOf(self) + d, thr)
          if (t !== null && t - endOf(self) >= lo && t - endOf(self) <= hi) {
            d = t - endOf(self)
            snapped = t
          }
        }
        for (const g of group) patches.set(g.id, { dur: g.dur + d, ...fitFades(g, g.dur + d) })
      } else if (zone === "fade-in") {
        patches.set(self.id, { fadeIn: clamp(self.fadeIn + dx, 0, self.dur - self.fadeOut) })
      } else if (zone === "fade-out") {
        patches.set(self.id, { fadeOut: clamp(self.fadeOut - dx, 0, self.dur - self.fadeIn) })
      } else if (zone === "gain") {
        const r = el.getBoundingClientRect()
        const gain = yToGain(ev.clientY - r.top - nameH(), bodyH())
        patches.set(self.id, { gain })
        tl.tip(formatDb(gain), ev.clientX, ev.clientY)
      }
      batch(() => {
        for (const [id, patch] of patches) ed.setPreview(id, patch)
        tl.setSnapAt(snapped)
      })
    }

    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", update)
      window.removeEventListener("pointerup", up)
      window.removeEventListener("pointercancel", cancel)
      window.removeEventListener("keydown", key, true)
      window.removeEventListener("keyup", key, true)
      stopGesture = null
      batch(() => {
        tl.setDragging(false)
        tl.setSnapAt(null)
        tl.setFeedback(null)
        tl.tip(null)
      })
      if (!moved) return
      const live = group.filter((g) => ed.clipById(g.id))
      const clear = () => batch(() => group.forEach((g) => ed.setPreview(g.id, undefined!)))
      if (!commit || live.length !== group.length) return clear()
      if (zone === "move") {
        const moves: Move[] = group.map((g) => {
          const pv = ed.preview[g.id] ?? {}
          return { id: g.id, track: pv.track ?? g.track, start: pv.start ?? g.start }
        })
        if (moves.every((m, i) => m.track === group[i].track && m.start === group[i].start)) return clear()
        // a drop past the outer track adds that track in the same batch (one undo removes both)
        const made = withNewTracks(p, moves.map((m) => m.track))
        const plan = moveOps(made.project, moves.map((m) => ({ ...m, track: made.map.get(m.track) ?? m.track })), insert ? "insert" : "overwrite")
        if ("error" in plan) {
          clear()
          void ed.run(plan)
          return
        }
        void ed.ops([...made.ops, ...plan.ops])
        return
      }
      const list = group
        .map((g) => {
          const pv = ed.preview[g.id] ?? {}
          const patch: Partial<Clip> = {}
          for (const [k, v] of Object.entries(pv)) if ((g as any)[k] !== v) (patch as any)[k] = v
          return { op: "clip.set" as const, id: g.id, patch }
        })
        .filter((o) => Object.keys(o.patch).length)
      if (!list.length) return clear()
      void ed.ops(list)
    }
    const up = () => finish(true)
    const cancel = () => finish(false)
    const key = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && ev.type === "keydown") {
        ev.stopPropagation()
        ev.preventDefault()
        return finish(false)
      }
      if (ev.key === "Meta" && zone === "move") {
        insert = ev.type === "keydown"
        if (moved) update(lastEv)
      }
    }
    stopGesture = finish
    window.addEventListener("pointermove", update)
    window.addEventListener("pointerup", up)
    window.addEventListener("pointercancel", cancel)
    window.addEventListener("keydown", key, true)
    window.addEventListener("keyup", key, true)
  }

  function onContext(e: MouseEvent) {
    if (!ed.isSelected(props.clip.id)) ed.selectClip(props.clip.id, e.altKey)
    openMenu(e, clipMenu(ed, props.clip.id, Math.round(tl.frameAt(e.clientX)), { clientX: e.clientX, clientY: e.clientY }))
  }

  const overlayProps = (): ClipOverlayProps => ({ editor: ed, clip: c(), media: media(), track: track(), view })

  return (
    <Show when={lane()}>
      {(l) => (
        <div
          class="clip"
          data-kind={kind()}
          data-clip={props.clip.id}
          data-flash={flash() ? flash() % 2 : undefined}
          classList={{
            selected: selected(),
            muted: isAudio() && (c().muted || !!track()?.muted),
            off: !!track()?.hidden,
            locked: !!track()?.locked,
            dragging: tl.dragging() && !!ed.preview[props.clip.id],
            narrow: width() < 24,
            short: nameH() === 0,
          }}
          style={{ transform: `translate(${left()}px, ${l().top + (kind() === "video" ? 1 : 0)}px)`, width: `${width()}px`, height: `${h()}px` }}
          onPointerDown={onPointerDown}
          onContextMenu={onContext}
        >
          <Show when={nameH() > 0}>
            <div class="clip-name">
              <span>{linkedName(ed, c(), kind())}</span>
            </div>
          </Show>
          <div class="clip-body" style={{ top: `${nameH()}px` }}>
            <For each={overlays}>{(O) => <O {...overlayProps()} />}</For>
            <Show when={isAudio() && fadeInW() > 0}>
              <svg class="clip-fade" style={{ left: "0", width: `${fadeInW()}px` }} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                <path class="cut" d="M0,0 L100,0 L0,100 Z" />
                <path class="ramp" d="M0,100 L100,0" vector-effect="non-scaling-stroke" />
              </svg>
            </Show>
            <Show when={isAudio() && fadeOutW() > 0}>
              <svg class="clip-fade" style={{ right: "0", width: `${fadeOutW()}px` }} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                <path class="cut" d="M0,0 L100,0 L100,100 Z" />
                <path class="ramp" d="M0,0 L100,100" vector-effect="non-scaling-stroke" />
              </svg>
            </Show>
            <Show when={isAudio() && bodyH() >= 8}>
              <div
                class="clip-gain"
                data-zone="gain"
                data-tip={formatDb(c().gain)}
                style={{ transform: `translateY(${gainToY(c().gain, bodyH())}px)` }}
                onDblClick={() => c().gain !== 0 && void ed.ops([{ op: "clip.set", id: props.clip.id, patch: { gain: 0 } }])}
              />
            </Show>
          </div>
          <Show when={headEdge()}>
            <i class="clip-end head" />
          </Show>
          <Show when={tailEdge()}>
            <i class="clip-end tail" />
          </Show>
          <Show when={isAudio()}>
            <div class="clip-handle fade-in" data-zone="fade-in" data-tip="Fade in" style={{ transform: `translateX(${fadeInW()}px)` }} />
            <div class="clip-handle fade-out" data-zone="fade-out" data-tip="Fade out" style={{ transform: `translateX(${-fadeOutW()}px)` }} />
          </Show>
          <div class="clip-edge left" data-zone="trim-l" />
          <div class="clip-edge right" data-zone="trim-r" />
          <Show when={razorX() !== null}>
            <i class="clip-razor" style={{ transform: `translateX(${razorX()}px)` }} />
          </Show>
        </div>
      )}
    </Show>
  )
}

function clipMenu(ed: Editor, id: string, frame: number, at: { clientX: number; clientY: number }): MenuItem[] {
  const p = ed.plain()
  const clip = p.clips.find((c) => c.id === id)
  if (!clip) return []
  const group = ed.selectedClips().length ? ed.selectedClips() : [clip]
  const audio = group.filter((g) => ed.trackById(g.track)?.kind === "audio")
  const allMuted = audio.length > 0 && audio.every((a) => a.muted)
  const linked = group.some((g) => g.link && partnersOf(p, g).length)
  const candidate = linkCandidate(ed, clip)
  const now = ed.transport.now()
  const inside = group.some((g) => g.start < now && now < endOf(g))
  return [
    { label: "Cut at Playhead", keys: "⌘K", disabled: !inside, run: () => void ed.run(cutOps(p, group, now)) },
    { label: "Ripple Delete", keys: "⇧⌫", run: () => void ed.run(rippleDeleteOps(p, group.map((g) => g.id))) },
    { label: "Delete", keys: "⌫", run: () => void ed.run(liftOps(p, group.map((g) => g.id))) },
    { separator: true },
    {
      label: allMuted ? "Unmute Audio" : "Mute Audio",
      disabled: !audio.length,
      run: () => void ed.ops(audio.map((a) => ({ op: "clip.set" as const, id: a.id, patch: { muted: !allMuted } }))),
    },
    linked
      ? { label: "Unlink", run: () => void ed.ops(group.filter((g) => g.link).map((g) => ({ op: "clip.set" as const, id: g.id, patch: { link: "" } }))).then(() => ed.select({ kind: "clips", ids: [clip.id] })) }
      : {
          label: "Link",
          disabled: !candidate,
          run: () => {
            if (!candidate) return
            const link = clip.link ?? candidate.link ?? `l${Math.random().toString(36).slice(2, 10)}`
            void ed.ops([
              { op: "clip.set", id: clip.id, patch: { link } },
              { op: "clip.set", id: candidate.id, patch: { link } },
            ]).then(() => ed.selectClip(clip.id))
          },
        },
    { separator: true },
    { label: "Clip…", run: () => openPopover(at, () => <ClipTimes editor={ed} ids={group.map((g) => g.id)} />) },
    { label: "Add Note Here", keys: "N", run: () => ed.ui.addNote(frame) },
    {
      label: "Reveal in Project",
      run: () => {
        ed.ui.showPanel("project")
        ed.revealInProject(clip.media)
      },
    },
  ]
}

/** An unlinked clip of the other kind that sits over this one (same media, overlapping): what Link would pair it with. */
function linkCandidate(ed: Editor, clip: Clip): Clip | undefined {
  const p = ed.plain()
  const k = ed.trackById(clip.track)?.kind
  const over = p.clips.filter((q) => q.id !== clip.id && !q.link && ed.trackById(q.track)?.kind !== k && q.start < endOf(clip) && endOf(q) > clip.start)
  if (clip.link && partnersOf(p, clip).length) return undefined
  return over.find((q) => q.media === clip.media) ?? over[0]
}

/** Clip…: exact start, in point and duration as hot-text, for a clip and its linked partner. */
function ClipTimes(props: { editor: Editor; ids: string[] }) {
  const ed = props.editor
  const group = () => props.ids.map(ed.clipById).filter((c): c is Clip => !!c)
  const main = () => group().find((c) => ed.trackById(c.track)?.kind === "video") ?? group()[0]
  const fps = () => ed.fps()
  /** Change every clip of the group by the same amount; a new start overwrites what it lands on, like a move. */
  function set(field: "start" | "in" | "dur", v: number) {
    const ref = main()
    if (!ref) return
    const d = v - ref[field]
    if (!d) return
    if (field === "start") {
      void ed.run(moveOps(ed.plain(), group().map((c) => ({ id: c.id, track: c.track, start: Math.max(0, c.start + d) })), "overwrite"))
      return
    }
    // as far as every clip of the group can go: the source it has, and for a longer duration the next clip on its track
    let lo = -Infinity
    let media = Infinity
    let room = Infinity
    for (const c of group()) {
      const m = ed.mediaById(c.media)
      media = Math.min(media, m && m.kind !== "image" ? m.frames - c.in - c.dur : Infinity)
      if (field === "in") lo = Math.max(lo, -c.in)
      else {
        lo = Math.max(lo, 1 - c.dur)
        const next = ed.project.clips.filter((x) => x.track === c.track && x.start >= c.start + c.dur && !props.ids.includes(x.id)).reduce((v, x) => Math.min(v, x.start), Infinity)
        room = Math.min(room, next - c.start - c.dur)
      }
    }
    const dd = Math.max(lo, Math.min(d, media, room))
    if (dd < d) toast(room < media ? "The next clip is in the way" : "Not enough media")
    if (!dd) return
    void ed.ops(group().map((c) => ({ op: "clip.set" as const, id: c.id, patch: field === "in" ? { in: c.in + dd } : { dur: c.dur + dd } })))
  }
  return (
    <Show when={main()} fallback={<p class="pop-gone">This clip is gone</p>}>
      {(c) => (
        <div class="pop">
          <div class="pop-head">
            <span class="pop-title">{ed.mediaById(c().media)?.name ?? "Clip"}</span>
            <button class="pop-close" type="button" aria-label="Close" data-tip="Close (Esc)" onClick={closePopover}>
              <Icon name="close" />
            </button>
          </div>
          <div class="pop-row">
            <span>Start</span>
            <HotTimecode label="Start" value={c().start} fps={fps()} onCommit={(v) => set("start", v)} />
          </div>
          <div class="pop-row">
            <span>In</span>
            <HotTimecode label="In" value={c().in} fps={fps()} onCommit={(v) => set("in", v)} />
          </div>
          <div class="pop-row">
            <span>Duration</span>
            <HotTimecode label="Duration" value={c().dur} fps={fps()} min={1} onCommit={(v) => set("dur", v)} />
          </div>
        </div>
      )}
    </Show>
  )
}

// ---------------------------------------------------------------- track header

function TrackHead(props: { tl: TL; lane: LaneBox }) {
  const ed = props.tl.ed
  const t = () => (props.lane.track ? ed.shownTrack(props.lane.track) : undefined)
  const kind = () => props.lane.kind
  const label = () => (t() ? ed.trackLabel(t()!) : kind() === "video" ? "V1" : "A1")
  const [renaming, setRenaming] = createSignal(false)
  const set = (patch: Partial<Track>) => t() && ed.ops([{ op: "track.set", id: t()!.id, patch }])
  const patchedHere = () => !!t() && ed.patched(kind()) === t()!.id
  const sourceOn = () => ed.picked().length > 0
  const name = () => t()?.name ?? ""
  const showName = () => props.lane.h >= 48 || renaming()

  function resizeDown(e: PointerEvent) {
    if (e.button !== 0 || !t()) return
    e.preventDefault()
    e.stopPropagation()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const y0 = e.clientY
    const h0 = props.lane.h
    const dir = kind() === "video" ? -1 : 1
    const move = (ev: PointerEvent) => ed.setTrackHeight(t()!.id, clamp(Math.round(h0 + dir * (ev.clientY - y0)), MIN_H, MAX_H))
    const up = () => {
      el.removeEventListener("pointermove", move)
      el.removeEventListener("pointerup", up)
      el.removeEventListener("pointercancel", up)
    }
    el.addEventListener("pointermove", move)
    el.addEventListener("pointerup", up)
    el.addEventListener("pointercancel", up)
  }

  function menu(e: MouseEvent) {
    const tr = t()
    if (!tr) return e.preventDefault()
    const empty = !ed.project.clips.some((c) => c.track === tr.id)
    const all = ed.project.tracks
    const idx = all.findIndex((x) => x.id === tr.id)
    const add = (index: number) => {
      const count = all.filter((x) => x.kind === tr.kind).length
      void ed.ops([{ op: "track.add", track: { id: `t${Math.random().toString(36).slice(2, 9)}`, kind: tr.kind, name: `${tr.kind === "video" ? "V" : "A"}${count + 1}`, muted: false, gain: 0 }, index }])
    }
    openMenu(e, [
      ...(tr.kind === "audio"
        ? [
            {
              label: "Volume",
              slider: {
                value: tr.gain,
                min: -60,
                max: 12,
                step: 0.5,
                reset: 0,
                format: formatDb,
                onInput: (v: number) => ed.setTrackPreview(tr.id, { gain: v }),
                onChange: (v: number) => void set({ gain: v }),
              },
            },
            { separator: true },
            { label: tr.muted ? "Unmute Track" : "Mute Track", run: () => void set({ muted: !tr.muted }) },
            { label: tr.solo ? "Unsolo Track" : "Solo Track", run: () => void set({ solo: !tr.solo }) },
          ]
        : [{ label: tr.hidden ? "Show Track Output" : "Hide Track Output", run: () => void set({ hidden: !tr.hidden }) }]),
      { label: tr.locked ? "Unlock Track" : "Lock Track", run: () => void set({ locked: !tr.locked }) },
      { separator: true },
      { label: "Rename…", run: () => setRenaming(true) },
      { label: "Add Track Above", run: () => add(idx) },
      { label: "Add Track Below", run: () => add(idx + 1) },
      { label: "Delete Track", danger: true, disabled: !empty, run: () => void ed.ops([{ op: "track.remove", id: tr.id }]) },
    ])
  }

  return (
    <div
      class="th"
      data-kind={kind()}
      classList={{ placeholder: !t(), locked: !!t()?.locked }}
      style={{ top: `${props.lane.top}px`, height: `${props.lane.h}px` }}
      onDblClick={(e) => {
        if (!t() || (e.target as HTMLElement).closest("button, input")) return
        const def = ed.trackKindOf(t()!)?.height ?? 44
        ed.setTrackHeight(t()!.id, props.lane.h > def ? undefined : Math.round(def * 2.5))
      }}
      onContextMenu={menu}
    >
      <button
        class="th-patch"
        type="button"
        classList={{ on: patchedHere() && sourceOn(), patched: patchedHere() }}
        aria-label={patchedHere() ? `Source ${kind()} patched to ${label()}` : `Patch source ${kind()} to ${label()}`}
        data-tip={patchedHere() ? "Source patching (click to turn off)" : "Patch the source here"}
        disabled={!t()}
        onClick={() => t() && ed.setPatch(kind(), patchedHere() ? null : t()!.id)}
      >
        <Show when={patchedHere()}>{kind() === "video" ? "V1" : "A1"}</Show>
      </button>
      <button
        class="th-btn"
        type="button"
        aria-pressed={t()?.locked ? "true" : "false"}
        aria-label={`${t()?.locked ? "Unlock" : "Lock"} ${label()}`}
        data-tip="Toggle Track Lock"
        disabled={!t()}
        onClick={() => set({ locked: !t()?.locked })}
      >
        <Icon name={t()?.locked ? "lock" : "unlock"} />
      </button>
      <button
        class="th-target"
        type="button"
        aria-pressed={t() && ed.targets().has(t()!.id) ? "true" : "false"}
        aria-label={`Target ${label()}`}
        data-tip="Toggle Track Targeting"
        disabled={!t()}
        onClick={() => t() && ed.toggleTarget(t()!.id)}
      >
        {label()}
      </button>
      <Show
        when={kind() === "audio"}
        fallback={
          <button
            class="th-btn"
            type="button"
            aria-pressed={t()?.hidden ? "false" : "true"}
            classList={{ off: !!t()?.hidden }}
            aria-label={`${t()?.hidden ? "Show" : "Hide"} ${label()}`}
            data-tip="Toggle Track Output"
            disabled={!t()}
            onClick={() => set({ hidden: !t()?.hidden })}
          >
            <Icon name={t()?.hidden ? "eyeOff" : "eye"} />
          </button>
        }
      >
        <button class="th-ms mute" type="button" aria-pressed={t()?.muted ? "true" : "false"} aria-label={`Mute ${label()}`} data-tip="Mute Track" disabled={!t()} onClick={() => set({ muted: !t()?.muted })}>
          M
        </button>
        <button class="th-ms solo" type="button" aria-pressed={t()?.solo ? "true" : "false"} aria-label={`Solo ${label()}`} data-tip="Solo Track" disabled={!t()} onClick={() => set({ solo: !t()?.solo })}>
          S
        </button>
      </Show>
      <Show when={showName()}>
        <Show
          when={renaming()}
          fallback={
            <span class="th-name" title={name()}>
              {name() !== label() ? name() : ""}
            </span>
          }
        >
          <input
            class="th-rename"
            type="text"
            value={name()}
            aria-label="Track name"
            spellcheck={false}
            ref={(el) => queueMicrotask(() => (el.focus(), el.select()))}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
              if (e.key === "Escape") {
                e.currentTarget.value = name()
                e.currentTarget.blur()
              }
            }}
            onBlur={(e) => {
              const v = e.currentTarget.value.trim()
              setRenaming(false)
              if (v && v !== name()) void set({ name: v })
            }}
          />
        </Show>
      </Show>
      <div class="th-resize" data-edge={kind() === "video" ? "up" : "down"} onPointerDown={resizeDown} />
    </div>
  )
}

// ---------------------------------------------------------------- timeline

function Timeline(props: PanelProps) {
  const ed = props.editor
  const tr = ed.transport
  let root!: HTMLDivElement
  let rulerEl!: HTMLDivElement
  let ruler!: HTMLCanvasElement
  let vEl!: HTMLDivElement
  let aEl!: HTMLDivElement
  let vLanesEl!: HTMLDivElement
  let aLanesEl!: HTMLDivElement
  let overlay!: HTMLDivElement
  let tcEl!: HTMLSpanElement
  const [ppf, setPpf] = createSignal(80 / 30)
  const [scrollLeft, setScrollLeftRaw] = createSignal(0)
  const [viewW, setViewW] = createSignal(0)
  const [vH, setVH] = createSignal(160)
  const [aH, setAH] = createSignal(160)
  const [split, setSplit] = createSignal(Number(localStorage.getItem("splice-tl-split")) || 0.5)
  const [headW, setHeadW] = createSignal(Number(localStorage.getItem("splice-tl-head-w")) || 196)
  const [snapAt, setSnapAt] = createSignal<number | null>(null)
  const [dragging, setDragging] = createSignal(false)
  const [feedback, setFeedback] = createSignal<Feedback | null>(null)
  const [razor, setRazor] = createSignal<{ frame: number; ids: Set<string> } | null>(null)
  const [tipState, setTip] = createSignal<{ text: string; x: number; y: number } | null>(null)
  const [scrubbing, setScrubbing] = createSignal(false)
  const [typingTc, setTypingTc] = createSignal(false)

  const fps = () => ed.fps()
  const minPpf = () => Math.min(0.01, fitPpf())
  const fitPpf = () => {
    const d = Math.max(ed.duration(), Math.round(fps() * 10))
    return Math.max(0.0005, (viewW() - 24) / d)
  }
  /** Frames the timeline spans: the sequence and some room after it, and never less than what is on screen. */
  const totalFrames = () => Math.max(ed.duration() + Math.round(fps() * 5), (scrollLeft() + viewW()) / ppf())
  const contentW = () => totalFrames() * ppf()

  function setScrollLeft(v: number) {
    const max = Math.max(0, contentW() - viewW() * 0.5)
    setScrollLeftRaw(clamp(v, 0, Math.max(max, untrack(scrollLeft))))
  }

  // ---- lanes ----
  function lanesFor(kind: Track["kind"], areaH: number): { lanes: LaneBox[]; inner: number; scrolls: boolean } {
    const list = kind === "video" ? ed.videoTracks() : ed.audioTracks()
    const boxes: LaneBox[] = list.length
      ? list.map((t) => ({ id: t.id, kind, top: 0, h: ed.trackHeight(t), track: t }))
      : [{ id: `new:${kind}`, kind, top: 0, h: 44 }]
    const content = boxes.reduce((s, b) => s + b.h, 0)
    const scrolls = content + PAD > areaH
    const inner = scrolls ? content + PAD : areaH
    let y = kind === "video" ? inner - content : 0
    for (const b of boxes) {
      b.top = y
      y += b.h
    }
    return { lanes: boxes, inner, scrolls }
  }
  const vLayout = createMemo(() => lanesFor("video", vH()))
  const aLayout = createMemo(() => lanesFor("audio", aH()))
  const makeArea = (kind: Track["kind"], layout: () => { lanes: LaneBox[]; inner: number; scrolls: boolean }, el: () => HTMLDivElement): Area => ({
    kind,
    lanes: () => layout().lanes,
    inner: () => layout().inner,
    scrolls: () => layout().scrolls,
    laneOf: (tid) => layout().lanes.find((l) => l.id === tid) ?? (tid === `new:${kind}` ? newLane(areas[kind]) : undefined),
    laneAt: (clientY) => {
      const r = el().getBoundingClientRect()
      const y = clientY - r.top
      if (y < 0 || y > r.height) return undefined
      const l = layout().lanes
      const inside = l.find((b) => y >= b.top && y < b.top + b.h)
      if (inside) return inside
      if (kind === "video" && y < l[0].top) return "new"
      if (kind === "audio" && y >= l[l.length - 1].top + l[l.length - 1].h) return "new"
      return undefined
    },
    el,
  })
  const areas: Record<Track["kind"], Area> = {
    video: makeArea("video", vLayout, () => vLanesEl),
    audio: makeArea("audio", aLayout, () => aLanesEl),
  }

  const frameAt = (clientX: number) => (clientX - overlay.getBoundingClientRect().left + scrollLeft()) / ppf()
  const snapFrames = (exclude: Set<string>) => {
    const out = [0, tr.now()]
    for (const c of ed.project.clips) if (!exclude.has(c.id)) out.push(c.start, endOf(c))
    const m = ed.marks()
    if (m.in !== null) out.push(m.in)
    if (m.out !== null) out.push(m.out + 1)
    for (const a of ed.project.annotations) out.push(a.start, a.end)
    return out
  }

  const tl: TL = {
    ed,
    ppf,
    scrollLeft,
    viewW,
    areas,
    frameAt,
    snapFrames,
    setSnapAt,
    dragging,
    setDragging,
    feedback,
    setFeedback,
    razor,
    tip: (text, x = 0, y = 0) => setTip(text === null ? null : { text, x, y }),
  }

  // what a module drawing on the ruler gets to work with
  const view: TimelineView = {
    ppf,
    scrollLeft,
    viewW,
    frameAt,
    snap: (f, extra = []) => {
      if (!ed.prefs.snap) return f
      const t = nearestTarget([...snapFrames(new Set()), ...extra], f, SNAP_PX / ppf())
      return t ?? f
    },
    setSnapAt,
  }

  // ---- zoom ----
  function zoomTo(next: number, anchorPx?: number) {
    const p = clamp(next, minPpf(), MAX_PPF)
    const old = ppf()
    if (p === old) return
    const ax = anchorPx ?? clamp(tr.now() * old - scrollLeft(), 0, viewW())
    const frame = (scrollLeft() + ax) / old
    batch(() => {
      setPpf(p)
      setScrollLeftRaw(Math.max(0, frame * p - ax))
    })
  }
  let beforeFit: { ppf: number; scroll: number } | null = null
  function fit() {
    batch(() => {
      setPpf(clamp(fitPpf(), minPpf(), MAX_PPF))
      setScrollLeftRaw(0)
    })
  }
  controllers.set(ed, {
    zoomBy: (k) => zoomTo(ppf() * k),
    fitToggle: () => {
      const fitted = Math.abs(ppf() - fitPpf()) < 1e-6 && scrollLeft() === 0
      if (fitted && beforeFit) {
        const b = beforeFit
        beforeFit = null
        batch(() => {
          setPpf(b.ppf)
          setScrollLeftRaw(b.scroll)
        })
      } else {
        beforeFit = { ppf: ppf(), scroll: scrollLeft() }
        fit()
      }
    },
    // one step along minimised, normal, expanded
    resizeAll: (grow) => {
      for (const t of ed.project.tracks) {
        const def = ed.trackKindOf(t)?.height ?? 44
        const h = ed.trackHeight(t)
        const next = grow ? (h < def ? def : Math.round(def * 2.5)) : h > def ? def : MIN_H
        ed.setTrackHeight(t.id, next === def ? undefined : next)
      }
    },
  })
  onCleanup(() => controllers.delete(ed))

  // first zoom: fit what is there; fit again when the first clip lands in an empty sequence
  let fitted = false
  let lastDuration = 0
  createEffect(() => {
    const d = ed.duration()
    if (!ed.loaded() || viewW() < 100) return
    untrack(() => {
      if (!fitted) {
        if (d > 0) fit()
        else setPpf(80 / fps())
      } else if (lastDuration === 0 && d > 0) fit()
      fitted = true
      lastDuration = d
    })
  })
  setThumbThrottle(() => tr.isPlaying())

  // ---- wheel: horizontal scroll, Option zooms at the pointer, Shift scrolls tracks (Premiere on macOS) ----
  function onWheel(e: WheelEvent) {
    const unit = e.deltaMode === 1 ? 16 : 1
    const overHeads = (e.target as HTMLElement).closest(".tl-heads")
    if (e.altKey || e.ctrlKey) {
      e.preventDefault()
      const ax = clamp(e.clientX - overlay.getBoundingClientRect().left, 0, viewW())
      const dy = clamp((e.deltaY || e.deltaX) * unit, -60, 60)
      zoomTo(ppf() * Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.006)), ax)
      return
    }
    const area = (e.target as HTMLElement).closest(".tl-area") as HTMLElement | null
    if (e.shiftKey || overHeads) {
      if (!area) return
      e.preventDefault()
      area.scrollTop += (e.deltaY || e.deltaX) * unit
      return
    }
    e.preventDefault()
    const d = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit
    setScrollLeft(scrollLeft() + d)
  }

  // ---- ruler: ticks, timecode, in/out and the render bar ----
  createEffect(() => {
    const w = viewW()
    const s = scrollLeft()
    const p = ppf()
    const f = fps()
    const { cached } = ed.cache()
    const end = ed.duration()
    const m = ed.marks()
    if (!ruler || w <= 0) return
    const dpr = window.devicePixelRatio || 1
    const cw = Math.round(w * dpr)
    const ch = Math.round(RULER_H * dpr)
    if (ruler.width !== cw || ruler.height !== ch) {
      ruler.width = cw
      ruler.height = ch
    }
    const g = ruler.getContext("2d")!
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, w, RULER_H)
    const x = (fr: number) => fr * p - s
    // in and out: the range shaded, a bracket at each end
    if (m.in !== null || m.out !== null) {
      const a = m.in ?? 0
      const b = m.out !== null ? m.out + 1 : end
      g.fillStyle = tok("--tl-inout")
      g.fillRect(x(a), 18, (b - a) * p, RULER_H - 18 - RENDER_H)
      g.fillStyle = tok("--tl-text-hi")
      if (m.in !== null) g.fillRect(Math.round(x(m.in)), 18, 2, RULER_H - 18 - RENDER_H)
      if (m.out !== null) g.fillRect(Math.round(x(m.out + 1)) - 2, 18, 2, RULER_H - 18 - RENDER_H)
    }
    const { major, minor } = ticks(p, f)
    const first = Math.floor(s / p / minor) * minor
    g.font = `500 12px "Mona Sans", "Helvetica Neue", sans-serif`
    g.textAlign = "center"
    g.textBaseline = "alphabetic"
    const label = tok("--tl-text")
    const tick = tok("--tl-tick")
    for (let fr = first; x(fr) < w + 60; fr += minor) {
      const tx = Math.round(x(fr)) + 0.5
      const isMajor = fr % major === 0
      g.fillStyle = tick
      const th = isMajor ? 10 : 5
      g.fillRect(tx - 0.5, RULER_H - RENDER_H - 1 - th, 1, th)
      if (isMajor) {
        g.fillStyle = label
        g.fillText(timecode(fr, f), tx, 14)
      }
    }
    // render bar: yellow where the engine renders on demand, green where frames are rendered (cached)
    const ry = RULER_H - RENDER_H
    if (end > 0) {
      g.fillStyle = tok("--tl-render")
      g.fillRect(Math.max(0, x(0)), ry, Math.max(0, Math.min(w, x(end)) - Math.max(0, x(0))), RENDER_H - 1)
      g.fillStyle = tok("--tl-rendered")
      for (const [a, z] of cached) {
        const x0 = x(a)
        const x1 = x(Math.min(z + 1, end))
        if (x1 < 0 || x0 > w) continue
        const l = Math.max(0, x0)
        g.fillRect(l, ry, Math.max(1, Math.min(w, x1) - l), RENDER_H - 1)
      }
    }
  })

  // ruler: click moves the playhead, dragging scrubs with picture
  function onRulerDown(e: PointerEvent) {
    if (e.button !== 0 || (e.target as HTMLElement).closest("[data-flag]")) return
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    setScrubbing(true)
    ed.setSkim(null)
    tr.pause()
    const seekTo = (ev: PointerEvent) => {
      let f = Math.max(0, Math.round(frameAt(ev.clientX)))
      if (ed.prefs.snap && ev.shiftKey) f = nearestTarget(snapFrames(new Set()), f, SNAP_PX / ppf()) ?? f
      tr.seek(f)
    }
    seekTo(e)
    const up = () => {
      setScrubbing(false)
      el.removeEventListener("pointermove", seekTo)
      el.removeEventListener("pointerup", up)
      el.removeEventListener("pointercancel", up)
    }
    el.addEventListener("pointermove", seekTo)
    el.addEventListener("pointerup", up)
    el.addEventListener("pointercancel", up)
  }
  function rulerMenu(e: MouseEvent) {
    if ((e.target as HTMLElement).closest("[data-flag]")) return
    const f = Math.max(0, Math.round(frameAt(e.clientX)))
    const m = ed.marks()
    openMenu(e, [
      { label: "Mark In", keys: "I", run: () => ed.markIn(f) },
      { label: "Mark Out", keys: "O", run: () => ed.markOut(f) },
      { label: "Clear In and Out", keys: "X", disabled: m.in === null && m.out === null, run: () => ed.clearMarks() },
      { separator: true },
      { label: "Add Note Here", keys: "N", run: () => ed.ui.addNote(f) },
    ])
  }

  // ---- skimming (an option in the wrench menu, off by default) ----
  function skimMove(e: PointerEvent) {
    const tool = ed.tool()
    if (!ed.skimOn() || tr.playing() || dragging() || scrubbing() || e.buttons !== 0 || e.pointerType === "touch" || (tool !== "select" && tool !== "razor")) {
      if (ed.skim() !== null) ed.setSkim(null)
      return
    }
    // with the Razor the skimmed frame is the one the cut line is on
    ed.setSkim(tool === "razor" ? Math.max(0, razorFrame(e.clientX)) : Math.max(0, Math.floor(frameAt(e.clientX))))
  }
  const skimLeave = () => ed.skim() !== null && ed.setSkim(null)

  // ---- playhead, skimmer: written straight to the DOM, no Solid work per frame ----
  let headEl!: HTMLDivElement
  let lineEl!: HTMLDivElement
  let skimHead!: HTMLDivElement
  let skimLine!: HTMLDivElement
  let lastTc = -1
  function placePlayhead(f: number) {
    const x = f * ppf() - scrollLeft()
    const t = `translateX(${x}px)`
    headEl.style.transform = t
    lineEl.style.transform = t
    const out = x < -8 || x > viewW() + 8
    headEl.hidden = out
    lineEl.hidden = out
    if (f !== lastTc && tcEl && !typingTc()) {
      lastTc = f
      setText(tcEl, timecode(f, fps()))
    }
  }
  const offFrame = tr.onFrame((f) => {
    placePlayhead(f)
    const x = f * ppf()
    const s = scrollLeft()
    const w = viewW()
    // a seek, step or jump that lands off the view brings the playhead into the middle of it
    if (!tr.isPlaying()) {
      if (x < s || x > s + w) setScrollLeft(x - w / 2)
      return
    }
    // Premiere's page scroll: when the playhead runs off the view, the next page comes in
    if (tr.rate() > 0 && (x > s + w || x < s)) setScrollLeft(x)
    else if (tr.rate() < 0 && (x < s || x > s + w)) setScrollLeft(x - w)
  })
  onCleanup(offFrame)
  createEffect(() => {
    ppf()
    scrollLeft()
    viewW()
    fps()
    untrack(() => {
      lastTc = -1
      placePlayhead(tr.now())
    })
  })
  createEffect(() => {
    const s = ed.skim()
    const x = s === null ? 0 : s * ppf() - scrollLeft()
    for (const el of [skimHead, skimLine]) {
      el.hidden = s === null
      if (s !== null) el.style.transform = `translateX(${x}px)`
    }
  })

  // ---- the timecode at the top left: drag to scrub, click to type a time ----
  function tcDown(e: PointerEvent) {
    if (e.button !== 0) return
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const x0 = e.clientX
    const f0 = tr.now()
    let moved = false
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) < 3) return
      moved = true
      tr.pause()
      tr.seek(f0 + Math.round((ev.clientX - x0) / (ev.shiftKey ? 1 : 4)) * (ev.shiftKey ? 10 : 1))
    }
    const up = () => {
      el.removeEventListener("pointermove", move)
      el.removeEventListener("pointerup", up)
      if (!moved) setTypingTc(true)
    }
    el.addEventListener("pointermove", move)
    el.addEventListener("pointerup", up)
  }

  // ---- tools on the lanes: razor, hand, zoom; and empty-space clicks ----
  function laneTarget(e: { clientY: number; target: EventTarget | null }) {
    const clipEl = (e.target as HTMLElement).closest?.(".clip") as HTMLElement | null
    return clipEl?.dataset.clip ? ed.clipById(clipEl.dataset.clip) : undefined
  }
  function razorFrame(clientX: number) {
    let f = Math.round(frameAt(clientX))
    if (ed.prefs.snap) {
      const t = nearestTarget([tr.now(), ...editPoints(ed.plain())], f, SNAP_PX / ppf())
      if (t !== null) f = t
    }
    return f
  }
  function razorIds(c: Clip | undefined, f: number, shift: boolean, alt: boolean): Set<string> {
    const p = ed.plain()
    const unlocked = (x: Clip) => !ed.trackById(x.track)?.locked
    if (shift) return new Set(p.clips.filter((x) => unlocked(x) && x.start < f && f < endOf(x)).map((x) => x.id))
    if (!c || !unlocked(c)) return new Set()
    const ids = alt || !ed.prefs.linked ? [c.id] : withPartners(p, [c.id])
    return new Set(ids.filter((id) => {
      const x = p.clips.find((q) => q.id === id)
      return !!x && unlocked(x) && x.start < f && f < endOf(x)
    }))
  }
  function lanesMove(e: PointerEvent) {
    skimMove(e)
    if (ed.tool() !== "razor") return
    const c = laneTarget(e)
    const f = razorFrame(e.clientX)
    const ids = razorIds(c, f, e.shiftKey, e.altKey)
    setRazor(ids.size ? { frame: f, ids } : null)
  }
  function lanesDown(e: PointerEvent) {
    if (e.button !== 0) return
    const t = ed.tool()
    if (t === "razor") {
      const c = laneTarget(e)
      const f = razorFrame(e.clientX)
      const ids = razorIds(c, f, e.shiftKey, e.altKey)
      if (!ids.size) return
      const p = ed.plain()
      void ed.run(cutOps(p, p.clips.filter((x) => ids.has(x.id)), f))
      setRazor(null)
      return
    }
    if (t === "zoom") {
      const ax = clamp(e.clientX - overlay.getBoundingClientRect().left, 0, viewW())
      zoomTo(ppf() * (e.altKey ? 0.5 : 2), ax)
      return
    }
    if (t === "hand") {
      const area = (e.target as HTMLElement).closest(".tl-area") as HTMLElement | null
      const x0 = e.clientX
      const y0 = e.clientY
      const s0 = scrollLeft()
      const top0 = area?.scrollTop ?? 0
      root.classList.add("panning")
      const move = (ev: PointerEvent) => {
        setScrollLeft(s0 - (ev.clientX - x0))
        if (area) area.scrollTop = top0 - (ev.clientY - y0)
      }
      const up = () => {
        root.classList.remove("panning")
        window.removeEventListener("pointermove", move)
        window.removeEventListener("pointerup", up)
      }
      window.addEventListener("pointermove", move)
      window.addEventListener("pointerup", up)
      return
    }
    // selection tool on empty track space: deselect
    if (!(e.target as HTMLElement).closest(".clip")) ed.select(null)
  }
  function lanesMenu(e: MouseEvent, area: Area) {
    if ((e.target as HTMLElement).closest(".clip")) return
    const hit = area.laneAt(e.clientY)
    const f = Math.floor(frameAt(e.clientX))
    if (!hit || hit === "new" || !hit.track) return e.preventDefault()
    const gap = gapAt(ed.plain(), hit.id, f)
    openMenu(e, [
      { label: "Ripple Delete", disabled: !gap || !!hit.track.locked, run: () => gap && void ed.run(rippleGapOps(ed.plain(), hit.id, gap)) },
      { separator: true },
      { label: "Add Note Here", keys: "N", run: () => ed.ui.addNote(f) },
    ])
  }

  // ---- Project panel items dragged onto the timeline ----
  function dropPlan(e: DragEvent) {
    const mids = drag.media
    if (!mids?.length) return null
    const media = mids.map(ed.mediaById).filter((m): m is Media => !!m)
    if (!media.length) return null
    const kindArea = (e.target as HTMLElement).closest?.(".tl-area") as HTMLElement | null
    const kind = (kindArea?.dataset.kind ?? "video") as Track["kind"]
    const hit = areas[kind].laneAt(e.clientY)
    if (!hit) return null
    const pic = media.some((m) => m.kind !== "audio")
    const snd = media.some((m) => m.hasAudio)
    // the lane under the pointer takes its kind; the other kind goes the same number of tracks from the divider
    const vList = [...ed.videoTracks()].reverse()
    const aList = ed.audioTracks()
    const index = (l: LaneBox | "new", list: Track[]) => (l === "new" || !l.track ? (list.length ? list.length : 0) : list.findIndex((t) => t.id === l.id))
    const i = kind === "video" ? index(hit, vList) : index(hit, aList)
    const pick = (list: Track[], k: Track["kind"]): string | null | undefined => {
      if (k === kind) return hit === "new" || !(hit as LaneBox).track ? "new" : (hit as LaneBox).id
      // onto a new track, the other half goes to its patched track; otherwise the same distance from the divider
      return (hit !== "new" && list[i]?.id) || ed.patched(k) || "new"
    }
    const video = pic ? pick(vList, "video") : null
    const audio = snd ? pick(aList, "audio") : null
    const dur = media.reduce((s, m) => s + ed.clipLength(m), 0)
    let start = Math.max(0, Math.round(frameAt(e.clientX)))
    if (ed.prefs.snap) {
      const t = snapFrames(new Set())
      const thr = SNAP_PX / ppf()
      const a = nearestTarget(t, start, thr)
      const b = nearestTarget(t, start + dur, thr)
      if (a !== null) start = a
      else if (b !== null && b - dur >= 0) start = b - dur
    }
    const lockedDest = [video, audio].some((tid) => tid && tid !== "new" && ed.trackById(tid)?.locked)
    return { mids: media.map((m) => m.id), media, start, video, audio, dur, insert: e.metaKey, lockedDest }
  }
  function onDragOver(e: DragEvent) {
    const plan = dropPlan(e)
    if (!plan || plan.lockedDest) {
      if (feedback()?.ghosts) setFeedback(null)
      if (drag.media) e.dataTransfer!.dropEffect = "none"
      return
    }
    e.preventDefault()
    e.dataTransfer!.dropEffect = "copy"
    if (ed.skim() !== null) ed.setSkim(null)
    const ghosts: NonNullable<Feedback["ghosts"]> = []
    const spans: Feedback["spans"] = []
    let at = plan.start
    for (const m of plan.media) {
      const d = ed.clipLength(m)
      if (m.kind !== "audio" && plan.video) {
        ghosts.push({ track: plan.video, start: at, dur: d, name: m.name, kind: "video" })
        if (plan.video !== "new") spans.push({ track: plan.video, start: at, end: at + d })
      }
      if (m.hasAudio && plan.audio) {
        ghosts.push({ track: plan.audio, start: at, dur: d, name: m.name, kind: "audio" })
        if (plan.audio !== "new") spans.push({ track: plan.audio, start: at, end: at + d })
      }
      at += d
    }
    setFeedback({ mode: plan.insert ? "insert" : "overwrite", spans, ghosts })
  }
  function onDrop(e: DragEvent) {
    const plan = dropPlan(e)
    setFeedback(null)
    if (!plan || plan.lockedDest) return
    e.preventDefault()
    drag.media = null
    void ed.putMedia(plan.mids, { start: plan.start, video: plan.video, audio: plan.audio, mode: plan.insert ? "insert" : "overwrite" })
  }
  function onDragLeave(e: DragEvent) {
    const to = e.relatedTarget as Node | null
    if (!to || !root.contains(to)) setFeedback(null)
  }
  drag.clear = () => setFeedback(null)

  // ---- the divider between video and audio, the header edge ----
  function splitDown(e: PointerEvent) {
    e.preventDefault()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const box = (el.parentElement as HTMLElement).getBoundingClientRect()
    const move = (ev: PointerEvent) => setSplit(clamp((ev.clientY - box.top) / box.height, 0.12, 0.88))
    const up = () => {
      el.removeEventListener("pointermove", move)
      el.removeEventListener("pointerup", up)
      localStorage.setItem("splice-tl-split", String(split()))
    }
    el.addEventListener("pointermove", move)
    el.addEventListener("pointerup", up)
  }
  function headEdgeDown(e: PointerEvent) {
    e.preventDefault()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const x0 = e.clientX
    const w0 = headW()
    const move = (ev: PointerEvent) => setHeadW(clamp(Math.round(w0 + ev.clientX - x0), 150, 360))
    const up = () => {
      el.removeEventListener("pointermove", move)
      el.removeEventListener("pointerup", up)
      localStorage.setItem("splice-tl-head-w", String(headW()))
    }
    el.addEventListener("pointermove", move)
    el.addEventListener("pointerup", up)
  }

  // the wrench: Timeline Display Settings
  function wrench(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const p = ed.prefs
    openMenu({ clientX: r.left, clientY: r.bottom + 4 }, [
      { label: "Show Video Thumbnails", checked: p.thumbs, run: () => ed.setPref("thumbs", !p.thumbs) },
      { label: "Video Head Thumbnails", checked: p.thumbMode === "head", disabled: !p.thumbs, run: () => ed.setPref("thumbMode", "head") },
      { label: "Video Head and Tail Thumbnails", checked: p.thumbMode === "headtail", disabled: !p.thumbs, run: () => ed.setPref("thumbMode", "headtail") },
      { label: "Continuous Video Thumbnails", checked: p.thumbMode === "continuous", disabled: !p.thumbs, run: () => ed.setPref("thumbMode", "continuous") },
      { separator: true },
      { label: "Show Audio Waveform", checked: p.waves, run: () => ed.setPref("waves", !p.waves) },
      { label: "Show Clip Names", checked: p.names, run: () => ed.setPref("names", !p.names) },
      { separator: true },
      { label: "Expand All Tracks", keys: "⇧=", run: () => controllers.get(ed)?.resizeAll(true) },
      { label: "Minimize All Tracks", keys: "⇧-", run: () => controllers.get(ed)?.resizeAll(false) },
    ])
  }

  const vClips = createMemo(() => ed.project.clips.filter((c) => ed.trackById(c.track)?.kind === "video"))
  const aClips = createMemo(() => ed.project.clips.filter((c) => ed.trackById(c.track)?.kind === "audio"))
  const buttons = timelineButtons()
  const rulers = rulerOverlays()

  onMount(() => {
    const ro = new ResizeObserver(() => {
      batch(() => {
        setViewW(Math.max(0, vLanesEl.clientWidth))
        setVH(vEl.clientHeight)
        setAH(aEl.clientHeight)
      })
    })
    ro.observe(vEl)
    ro.observe(aEl)
    ro.observe(vLanesEl)
    root.addEventListener("wheel", onWheel, { passive: false })
    // the video half starts scrolled to the bottom, where V1 is
    requestAnimationFrame(() => (vEl.scrollTop = vEl.scrollHeight))
    onCleanup(() => {
      ro.disconnect()
      root.removeEventListener("wheel", onWheel)
    })
  })
  // keep V1 against the divider when the video half's size or tracks change
  createEffect(() => {
    vLayout()
    queueMicrotask(() => vEl && (vEl.scrollTop = vEl.scrollHeight))
  })

  function AreaEl(ap: { area: Area; clips: () => Clip[]; ref: (el: HTMLDivElement) => void; lanesRef: (el: HTMLDivElement) => void }) {
    const a = ap.area
    return (
      <div ref={ap.ref} class="tl-area" data-kind={a.kind} style={{ "overflow-y": a.scrolls() ? "auto" : "clip" }}>
        <div class="tl-area-inner" style={{ height: `${a.inner()}px` }}>
          <div class="tl-heads" style={{ width: `${headW()}px` }}>
            <Index each={a.lanes()}>{(l) => <TrackHead tl={tl} lane={l()} />}</Index>
          </div>
          <div
            ref={ap.lanesRef}
            class="tl-lanes"
            onPointerDown={lanesDown}
            onPointerMove={lanesMove}
            onPointerLeave={() => {
              skimLeave()
              setRazor(null)
            }}
            onContextMenu={(e) => lanesMenu(e, a)}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
          >
            <Index each={a.lanes()}>
              {(l) => <div class="tl-lane" classList={{ locked: !!l().track?.locked, off: !!l().track?.hidden }} style={{ top: `${l().top}px`, height: `${l().h}px` }} />}
            </Index>
            <Show when={newZoneShown(a)}>
              {(_) => {
                const z = () => newLane(a)
                return (
                  <div class="tl-newzone" style={{ top: `${z().top}px`, height: `${z().h - 1}px` }}>
                    <span>New {a.kind} track</span>
                  </div>
                )
              }}
            </Show>
            <div class="tl-layer" style={{ transform: `translateX(${-scrollLeft()}px)` }}>
              <For each={ap.clips()}>{(c) => <ClipEl clip={c} tl={tl} area={a} />}</For>
              <Show when={feedback()}>
                {(fb) => (
                  <>
                    <For each={fb().spans.filter((s) => a.laneOf(s.track))}>
                      {(s) => {
                        const l = a.laneOf(s.track)!
                        return fb().mode === "overwrite" ? (
                          <For each={covered(ed, s)}>
                            {(cv) => <div class="tl-cover" style={{ left: `${cv.start * ppf()}px`, width: `${(cv.end - cv.start) * ppf()}px`, top: `${l.top}px`, height: `${l.h - 1}px` }} />}
                          </For>
                        ) : (
                          <div class="tl-insert" style={{ left: `${s.start * ppf()}px`, top: `${l.top}px`, height: `${l.h - 1}px` }} />
                        )
                      }}
                    </For>
                    <For each={(fb().ghosts ?? []).filter((g) => g.kind === a.kind)}>
                      {(g) => {
                        const l = g.track === "new" ? newLane(a) : a.laneOf(g.track)
                        return (
                          <Show when={l}>
                            <div class="clip-ghost" data-kind={g.kind} style={{ left: `${g.start * ppf()}px`, width: `${Math.max(2, g.dur * ppf())}px`, top: `${l!.top}px`, height: `${l!.h - 1}px` }}>
                              <span>{g.name}</span>
                            </div>
                          </Show>
                        )
                      }}
                    </For>
                  </>
                )}
              </Show>
            </div>
          </div>
        </div>
      </div>
    )
  }
  /** Is a drag about to make a new track in this half? */
  const newZoneShown = (a: Area) => {
    const fb = feedback()
    if (!fb) return false
    return fb.spans.some((s) => s.track === `new:${a.kind}`) || !!fb.ghosts?.some((g) => g.track === "new" && g.kind === a.kind)
  }
  /** Where a new track would go: above the top video track, below the last audio track (or the empty half's placeholder). */
  const newLane = (a: Area): LaneBox => {
    const l = a.lanes()
    if (l.length === 1 && !l[0].track) return l[0]
    return a.kind === "video" ? { id: "new:video", kind: "video", top: Math.max(0, l[0].top - 44), h: 44 } : { id: "new:audio", kind: "audio", top: l[l.length - 1].top + l[l.length - 1].h, h: 44 }
  }

  return (
    <div
      ref={root}
      class="tl"
      data-tool={ed.tool()}
      style={{ "--head-w": `${headW()}px`, "--ruler-h": `${RULER_H}px`, "--split": `${split()}` }}
    >
      <div class="tl-top">
        <div class="tl-corner">
          <Show
            when={typingTc()}
            fallback={
              <span
                ref={(el) => {
                  tcEl = el
                  el.textContent = timecode(tr.now(), fps())
                }}
                class="tl-tc mono"
                role="spinbutton"
                tabIndex={0}
                aria-label="Playhead position"
                data-tip="Playhead position: drag, or click to type"
                onPointerDown={tcDown}
              />
            }
          >
            <input
              class="tl-tc-input mono"
              type="text"
              aria-label="Go to time"
              value={timecode(tr.now(), fps())}
              spellcheck={false}
              ref={(el) => queueMicrotask(() => (el.focus(), el.select()))}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const f = parseTimecode(e.currentTarget.value, fps())
                  if (f === null) {
                    e.currentTarget.setAttribute("aria-invalid", "true")
                    return
                  }
                  tr.pause()
                  tr.seek(f)
                  setTypingTc(false)
                } else if (e.key === "Escape") {
                  e.stopPropagation()
                  setTypingTc(false)
                }
              }}
              onBlur={() => setTypingTc(false)}
            />
          </Show>
          <div class="tl-btns">
            <button class="tl-btn" type="button" aria-pressed={ed.prefs.snap ? "true" : "false"} aria-label="Snap in Timeline" data-tip="Snap in Timeline (S)" onClick={() => ed.setPref("snap", !ed.prefs.snap)}>
              <Icon name="magnet" />
            </button>
            <button class="tl-btn" type="button" aria-pressed={ed.prefs.linked ? "true" : "false"} aria-label="Linked Selection" data-tip="Linked Selection" onClick={() => ed.setPref("linked", !ed.prefs.linked)}>
              <Icon name="link" />
            </button>
            <button class="tl-btn" type="button" aria-pressed={ed.prefs.skim ? "true" : "false"} aria-label="Skimming" data-tip="Skimming: show the frame under the pointer" onClick={() => ed.setSkimming(!ed.prefs.skim)}>
              <Icon name="skim" />
            </button>
            <For each={buttons}>{(B) => <B editor={ed} />}</For>
            <button class="tl-btn" type="button" aria-label="Timeline Display Settings" data-tip="Timeline Display Settings" onClick={wrench}>
              <Icon name="wrench" />
            </button>
          </div>
        </div>
        <div ref={rulerEl} class="tl-ruler" onPointerDown={onRulerDown} onPointerMove={skimMove} onPointerLeave={skimLeave} onContextMenu={rulerMenu}>
          <canvas ref={ruler} class="tl-ruler-canvas" style={{ width: `${viewW()}px` }} />
          <div class="tl-ruler-layer" style={{ transform: `translateX(${-scrollLeft()}px)` }}>
            <For each={rulers}>{(R) => <R editor={ed} tl={view} />}</For>
          </div>
          <div ref={skimHead} class="tl-skim-head" hidden />
          <div ref={headEl} class="tl-playhead-head" />
        </div>
      </div>
      <div class="tl-mid">
        <AreaEl area={areas.video} clips={vClips} ref={(el) => (vEl = el)} lanesRef={(el) => (vLanesEl = el)} />
        <div class="tl-split" onPointerDown={splitDown} aria-hidden="true" />
        <AreaEl area={areas.audio} clips={aClips} ref={(el) => (aEl = el)} lanesRef={(el) => (aLanesEl = el)} />
        <div ref={overlay} class="tl-overlay" style={{ width: `${viewW()}px` }}>
          <Show when={snapAt() !== null}>
            <div class="tl-snap" style={{ transform: `translateX(${snapAt()! * ppf() - scrollLeft()}px)` }} />
          </Show>
          <div ref={skimLine} class="tl-skim" hidden />
          <div ref={lineEl} class="tl-playhead" />
        </div>
      </div>
      <div class="tl-head-edge" onPointerDown={headEdgeDown} />
      <Show when={tipState()}>{(t) => <div class="tl-tip mono" style={{ left: `${t().x + 12}px`, top: `${t().y - 28}px` }}>{t().text}</div>}</Show>
    </div>
  )
}

/** Parts of other clips a span would overwrite on its track. */
function covered(ed: Editor, s: { track: string; start: number; end: number }) {
  return ed.project.clips
    .filter((c) => c.track === s.track && !ed.preview[c.id] && c.start < s.end && endOf(c) > s.start)
    .map((c) => ({ start: Math.max(c.start, s.start), end: Math.min(endOf(c), s.end) }))
}

// ---------------------------------------------------------------- video thumbnails

// Video clips show a thumbnail at the head (and the tail), or, as an option, a
// continuous strip. The strip's spacing in media frames comes from a fixed
// ladder (each step 1.33x or 1.5x the last) so the same frames are reused as
// you zoom; it is drawn into canvas tiles in media coordinates, redrawn only
// when a tile's content changes. A thumbnail that has not arrived yet shows
// the nearest one already loaded, so nothing goes blank.
const STRIP_TILE = 512
const LADDER = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024, 1536, 2048, 3072, 4096, 6144, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 98304, 131072]

function cover(g: CanvasRenderingContext2D, b: ImageBitmap, dx: number, dw: number, hh: number) {
  const r = dw / hh
  let sw = b.width
  let sh = b.height
  if (sw / sh > r) sw = sh * r
  else sh = sw / r
  g.drawImage(b, (b.width - sw) / 2, (b.height - sh) / 2, sw, sh, dx, 0, dw, hh)
}

function Thumbs(props: ClipOverlayProps) {
  const ed = props.editor
  let box!: HTMLDivElement
  const show = () => props.track?.kind === "video" && !!props.media && props.media.kind !== "audio" && ed.prefs.thumbs && props.view().height >= 12
  const [arrived, setArrived] = createSignal(0)
  const off = onThumb((mid) => {
    if (mid === props.media?.id) setArrived((n) => n + 1)
  })
  onCleanup(off)
  const tiles = new Map<string, { cv: HTMLCanvasElement; key: string }>()
  let requested: { mid: string; frame: number }[] = []

  function canvas(key: string) {
    let t = tiles.get(key)
    if (!t) {
      const cv = document.createElement("canvas")
      cv.className = "clip-thumb"
      t = { cv, key: "" }
      tiles.set(key, t)
      box.appendChild(cv)
    }
    return t
  }
  function size(cv: HTMLCanvasElement, w: number, h: number) {
    const dpr = window.devicePixelRatio || 1
    const cw = Math.max(1, Math.round(w * dpr))
    const ch = Math.max(1, Math.round(h * dpr))
    if (cv.width !== cw || cv.height !== ch) {
      cv.width = cw
      cv.height = ch
    }
    cv.style.width = `${w}px`
    cv.style.height = `${h}px`
    return cv.getContext("2d")!
  }
  const pick = (mid: string, frame: number) => {
    const exact = thumb(mid, frame)
    const near = exact ? undefined : nearestThumb(mid, frame)
    return { bmp: exact ?? near?.[1], used: exact ? frame : near ? near[0] : -1 }
  }

  createEffect(() => {
    const v = props.view()
    const c = props.clip
    const m = props.media
    const on = show()
    const modeName = ed.prefs.thumbMode
    arrived()
    untrack(() => {
      if (!on || !m) {
        for (const t of tiles.values()) t.cv.remove()
        tiles.clear()
        forgetThumbs(requested)
        requested = []
        return
      }
      const h = v.height
      const aspect = m.width && m.height ? m.width / m.height : 16 / 9
      const tw = Math.max(8, Math.round(h * aspect))
      const want: { mid: string; frame: number; url: string }[] = []
      const used = new Set<string>()
      const lastFrame = Math.max(0, m.frames - 1)
      if (modeName !== "continuous" || m.kind === "image") {
        const ends: [string, number, number][] = [["head", m.kind === "image" ? 0 : c.in, 0]]
        if (modeName === "headtail" && v.width > tw * 2 + 4) ends.push(["tail", m.kind === "image" ? 0 : Math.min(lastFrame, c.in + c.dur - 1), v.width - tw])
        for (const [k, frame, x] of ends) {
          const w = Math.min(tw, v.width)
          const t = canvas(k)
          used.add(k)
          const got = pick(m.id, frame)
          if (got.used !== frame) want.push({ mid: m.id, frame, url: ed.url.thumb(m.id, frame) })
          const key = `${w}|${h}|${got.used}|${window.devicePixelRatio}`
          if (t.key !== key) {
            const g = size(t.cv, w, h)
            g.clearRect(0, 0, t.cv.width, t.cv.height)
            if (got.bmp) cover(g, got.bmp, 0, t.cv.width, t.cv.height)
            t.key = key
          }
          t.cv.style.transform = `translateX(${x}px)`
        }
      } else {
        const ppf = v.ppf
        const step = LADDER.find((s) => s * ppf >= tw) ?? LADDER[LADDER.length - 1]
        const slotW = step * ppf
        const offPx = c.in * ppf
        const lo = offPx + v.visibleFrom
        const hi = offPx + Math.min(v.visibleTo, v.width)
        const slots: { x: number; w: number; bmp?: ImageBitmap; used: number }[] = []
        const headSlot = Math.floor(offPx / slotW)
        for (let k = Math.max(0, Math.floor(lo / slotW)); k * slotW < hi; k++) {
          const frame = Math.min(lastFrame, k === headSlot ? c.in : k * step)
          const got = pick(m.id, frame)
          if (got.used !== frame) want.push({ mid: m.id, frame, url: ed.url.thumb(m.id, frame) })
          slots.push({ x: k * slotW, w: slotW, bmp: got.bmp, used: got.used })
        }
        const first = Math.max(0, Math.floor(lo / STRIP_TILE))
        const last = Math.ceil(hi / STRIP_TILE)
        const dpr = window.devicePixelRatio || 1
        for (let i = first; i < last; i++) {
          const k = `s${i}`
          const mine = slots.filter((s) => s.x < (i + 1) * STRIP_TILE && s.x + s.w > i * STRIP_TILE)
          const key = `${ppf}|${step}|${h}|${dpr}|${mine.map((s) => s.used).join(",")}`
          const t = canvas(k)
          used.add(k)
          if (t.key !== key) {
            const g = size(t.cv, STRIP_TILE + 1, h)
            g.clearRect(0, 0, t.cv.width, t.cv.height)
            for (const s of mine) if (s.bmp) cover(g, s.bmp, (s.x - i * STRIP_TILE) * dpr, s.w * dpr, t.cv.height)
            t.key = key
          }
          t.cv.style.transform = `translateX(${i * STRIP_TILE - offPx}px)`
        }
      }
      for (const [k, t] of tiles) {
        if (!used.has(k)) {
          t.cv.remove()
          tiles.delete(k)
        }
      }
      forgetThumbs(requested.filter((r) => !want.some((w) => w.frame === r.frame)))
      requested = want
      requestThumbs(want)
    })
  })
  onCleanup(() => forgetThumbs(requested))
  return <div ref={box} class="clip-thumbs" />
}

// ---------------------------------------------------------------- edits from the keyboard

/** Cmd+K: the selected clips under the playhead (or skimmer), else every clip there on the targeted tracks. */
function cutAtPlayhead(ed: Editor) {
  const at = ed.at()
  const p = ed.plain()
  const inside = (c: Clip) => c.start < at && at < endOf(c) && !ed.trackById(c.track)?.locked
  const chosen = ed.selectedClips().filter(inside)
  const t = ed.targets()
  const list = chosen.length ? chosen : p.clips.filter((c) => inside(c) && (!t.size || t.has(c.track)))
  const ids = ed.prefs.linked ? withPartners(p, list.map((c) => c.id)) : list.map((c) => c.id)
  void ed.run(cutOps(p, p.clips.filter((c) => ids.includes(c.id)), at))
}

function deleteSelected(ed: Editor, ripple: boolean) {
  const ids = ed.selectedIds()
  if (!ids.length) return
  const p = ed.plain()
  void ed.run(ripple ? rippleDeleteOps(p, ids) : liftOps(p, ids))
}

/** Q and W: ripple trim the clips under the playhead on the targeted tracks. */
function rippleTrim(ed: Editor, side: "start" | "end") {
  const f = ed.at()
  const p = ed.plain()
  const t = ed.targets()
  const hit = p.clips.filter((c) => c.start < f && f < endOf(c) && (!t.size || t.has(c.track)))
  const ids = ed.prefs.linked ? withPartners(p, hit.map((c) => c.id)) : hit.map((c) => c.id)
  const clips = p.clips.filter((c) => ids.includes(c.id))
  const head = Math.min(...clips.map((c) => c.start))
  void ed.run(rippleTrimOps(p, clips, f, side)).then((ok) => ok && side === "start" && ed.transport.seek(head))
}

function jumpEdit(ed: Editor, dir: 1 | -1) {
  const pts = editPoints(ed.plain(), ed.targets())
  const now = ed.transport.now()
  const next = dir > 0 ? pts.find((p) => p > now) : [...pts].reverse().find((p) => p < now)
  if (next === undefined) return
  ed.transport.pause()
  ed.transport.seek(next)
}

const tool = (t: "select" | "razor" | "hand" | "zoom") => (ed: Editor) => ed.setTool(t)

export const timelineModule: Module = {
  name: "timeline",
  panels: [{ id: "timeline", title: "Timeline", area: "timeline", component: Timeline }],
  trackKinds: [
    {
      kind: "video",
      name: (n) => `V${n}`,
      accepts: (m) => m.kind === "video" || m.kind === "image",
      height: 44,
    },
  ],
  clipOverlay: Thumbs,
  shortcuts: [
    { keys: "v", run: tool("select") },
    { keys: "c", run: tool("razor") },
    { keys: "h", run: tool("hand") },
    { keys: "z", run: tool("zoom") },
    { keys: "s", run: (ed) => ed.setPref("snap", !ed.prefs.snap) },
    { keys: "mod+k", run: cutAtPlayhead },
    { keys: ["backspace", "delete"], run: (ed) => deleteSelected(ed, false) },
    { keys: ["shift+backspace", "shift+delete"], run: (ed) => deleteSelected(ed, true) },
    { keys: "q", run: (ed) => rippleTrim(ed, "start") },
    { keys: "w", run: (ed) => rippleTrim(ed, "end") },
    { keys: "arrowup", run: (ed) => jumpEdit(ed, -1) },
    { keys: "arrowdown", run: (ed) => jumpEdit(ed, 1) },
    { keys: ["=", "+"], run: (ed) => controllers.get(ed)?.zoomBy(1.5) },
    { keys: "-", run: (ed) => controllers.get(ed)?.zoomBy(1 / 1.5) },
    { keys: "\\", run: (ed) => controllers.get(ed)?.fitToggle() },
    { keys: ["shift++", "shift+="], run: (ed) => controllers.get(ed)?.resizeAll(true) },
    { keys: ["shift+_", "shift+-"], run: (ed) => controllers.get(ed)?.resizeAll(false) },
    { keys: "i", run: (ed) => ed.markIn(ed.at()) },
    { keys: "o", run: (ed) => ed.markOut(ed.at()) },
    { keys: "x", run: (ed) => ed.clearMarks() },
  ],
}