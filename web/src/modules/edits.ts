import type { Clip, Media, Op, Project } from "../../../shared/types"
import { uid } from "../api"

// Premiere-style edits as batches of the existing ops. The server applies a
// batch op by op and checks every step, so each batch is planned on a local
// copy of the project and ordered so no two clips ever overlap on the way:
// things shrink or leave before anything grows into the room, shifts to the
// right run rightmost first and shifts to the left leftmost first.
//
// Linked clips (AGENTS.md rule 7): a clip's partners share its `link` id. A
// cut through both halves gives the right-hand halves a new shared link id, so
// each piece keeps exactly one partner; the pieces of a half cut alone keep the
// original link and stay with the uncut partner. Inserts and ripples move every track that holds a
// partner of something that moves, so linked pairs stay in sync.

export const endOf = (c: Pick<Clip, "start" | "dur">) => c.start + c.dur

/** Result of planning an edit: the ops, or why it can't be done. */
export type Plan = { ops: Op[] } | { error: string }

interface Split {
  link?: string
  at: number
  id: string
}

// ---------------------------------------------------------------- a local copy to plan on

function clone(p: Project): Project {
  return { ...p, clips: p.clips.map((c) => ({ ...c })) }
}

/** Apply a clip op to a planning copy (the same rules as the server, without the checks). */
function apply(p: Project, o: Op) {
  if (o.op === "clip.add") p.clips.push({ ...o.clip })
  else if (o.op === "clip.set") {
    const c = p.clips.find((x) => x.id === o.id)
    if (c) {
      Object.assign(c, o.patch)
      if ("link" in o.patch && !o.patch.link) delete c.link
    }
  } else if (o.op === "clip.remove") p.clips = p.clips.filter((x) => x.id !== o.id)
  else if (o.op === "clip.split") {
    const c = p.clips.find((x) => x.id === o.id)
    if (!c) return
    const left = o.at - c.start
    const image = p.media.find((m) => m.id === c.media)?.kind === "image"
    // the server links the right half as `<link>@<at>`
    p.clips.push({ ...c, id: o.newId!, start: o.at, in: image ? c.in : c.in + left, dur: c.dur - left, fadeIn: 0, fadeOut: Math.min(c.fadeOut, c.dur - left), ...(c.link ? { link: `${c.link}@${o.at}` } : {}) })
    c.dur = left
    c.fadeIn = Math.min(c.fadeIn, left)
    c.fadeOut = 0
  }
}

class Planner {
  p: Project
  ops: Op[] = []
  splits: Split[] = []
  constructor(p: Project) {
    this.p = clone(p)
  }
  push(...list: Op[]) {
    for (const o of list) {
      apply(this.p, o)
      this.ops.push(o)
    }
  }
  /** Give the right halves of linked clips cut at one point a new link id of their own; a right half cut alone gets its original link back. */
  relink() {
    const groups = new Map<string, string[]>()
    for (const s of this.splits) {
      if (!s.link) continue
      const k = `${s.link}@${s.at}`
      groups.set(k, [...(groups.get(k) ?? []), s.id])
    }
    for (const [key, ids] of groups) {
      // one half cut alone: both pieces stay with the uncut partner
      const link = ids.length < 2 ? key.slice(0, key.lastIndexOf("@")) : uid("l")
      for (const id of ids) this.push({ op: "clip.set", id, patch: { link } })
    }
    this.splits = []
  }
  split(c: Clip, at: number) {
    const id = uid("c")
    this.push({ op: "clip.split", id: c.id, at, newId: id })
    this.splits.push({ link: c.link, at, id })
    return id
  }
}

// ---------------------------------------------------------------- queries

function onTrack(p: Project, track: string, except?: Set<string>) {
  return p.clips.filter((c) => c.track === track && !except?.has(c.id)).sort((a, b) => a.start - b.start)
}

const kindOf = (p: Project, track: string) => p.tracks.find((t) => t.id === track)?.kind

/** The other half (or halves) of a linked clip: same link id, on a track of the other kind, overlapping it if any do. */
export function partnersOf(p: Project, c: Clip): Clip[] {
  if (!c.link) return []
  const k = kindOf(p, c.track)
  const same = p.clips.filter((q) => q.id !== c.id && q.link === c.link && kindOf(p, q.track) !== k)
  if (same.length <= 1) return same
  const over = same.filter((q) => q.start < endOf(c) && endOf(q) > c.start)
  if (over.length) return over
  return [same.reduce((b, q) => (Math.abs(q.start - c.start) < Math.abs(b.start - c.start) ? q : b))]
}

/** Clip ids plus their linked partners. */
export function withPartners(p: Project, ids: string[]): string[] {
  const out = new Set(ids)
  for (const id of ids) {
    const c = p.clips.find((x) => x.id === id)
    if (c) for (const q of partnersOf(p, c)) out.add(q.id)
  }
  return [...out]
}

/** Every track that has to move with these when clips from `from` on shift: tracks of the partners of whatever moves. */
function syncClosure(p: Project, seed: Iterable<string>, from: number, except: Set<string>) {
  const set = new Set(seed)
  let grew = true
  while (grew) {
    grew = false
    for (const c of p.clips) {
      if (!set.has(c.track) || except.has(c.id) || endOf(c) <= from) continue
      for (const q of partnersOf(p, c)) {
        if (!except.has(q.id) && !set.has(q.track)) {
          set.add(q.track)
          grew = true
        }
      }
    }
  }
  return [...set]
}

function lockedIn(p: Project, tracks: Iterable<string>) {
  for (const t of tracks) {
    const tr = p.tracks.find((x) => x.id === t)
    if (tr?.locked) return `Track ${tr.name} is locked`
  }
  return null
}

function fitFades(c: Clip, dur: number): Partial<Clip> {
  const out: Partial<Clip> = {}
  const fi = Math.min(c.fadeIn, dur)
  const fo = Math.min(c.fadeOut, Math.max(0, dur - fi))
  if (fi !== c.fadeIn) out.fadeIn = fi
  if (fo !== c.fadeOut) out.fadeOut = fo
  return out
}

// ---------------------------------------------------------------- building blocks

/** Overwrite: make room for [s, e) on a track by trimming, splitting or removing what is there. */
function clearRange(pl: Planner, track: string, s: number, e: number, except: Set<string>) {
  for (const c of onTrack(pl.p, track, except)) {
    const cs = c.start
    const ce = endOf(c)
    if (ce <= s || cs >= e) continue
    if (cs >= s && ce <= e) pl.push({ op: "clip.remove", id: c.id })
    else if (cs < s && ce > e) {
      // a hole in the middle: split at the far edge, then shorten the near part
      pl.split(c, e)
      pl.push({ op: "clip.set", id: c.id, patch: { dur: s - cs, ...fitFades(c, s - cs) } })
    } else if (cs < s) pl.push({ op: "clip.set", id: c.id, patch: { dur: s - cs, ...fitFades(c, s - cs) } })
    else {
      const dur = ce - e
      pl.push({ op: "clip.set", id: c.id, patch: { start: e, in: c.in + (e - cs), dur, ...fitFades(c, dur) } })
    }
  }
}

/** Insert: open a gap of d frames at `at` on these tracks (and the tracks their linked partners are on). */
function openGap(pl: Planner, seed: string[], at: number, d: number, except: Set<string>): string | null {
  const tracks = syncClosure(pl.p, seed, at, except)
  const locked = lockedIn(pl.p, tracks)
  if (locked) return locked
  const moving: { id: string; start: number }[] = []
  for (const t of tracks) {
    for (const c of onTrack(pl.p, t, except)) {
      if (c.start < at && endOf(c) > at) moving.push({ id: pl.split(c, at), start: at })
      else if (c.start >= at) moving.push({ id: c.id, start: c.start })
    }
  }
  pl.relink()
  moving.sort((a, b) => b.start - a.start)
  for (const m of moving) pl.push({ op: "clip.set", id: m.id, patch: { start: m.start + d } })
  return null
}

/** Pull everything from `from` on to the left by d on these tracks (and their partners' tracks), if there is room everywhere. */
function closeGap(pl: Planner, seed: string[], from: number, d: number, except: Set<string>): string | null {
  const tracks = syncClosure(pl.p, seed, from, except)
  const locked = lockedIn(pl.p, tracks)
  if (locked) return locked
  for (const t of tracks) {
    const blocker = onTrack(pl.p, t, except).find((c) => c.start < from && endOf(c) > from - d)
    if (blocker) return `Not enough room on ${pl.p.tracks.find((x) => x.id === t)?.name ?? t} to ripple`
  }
  const moving = tracks.flatMap((t) => onTrack(pl.p, t, except).filter((c) => c.start >= from))
  moving.sort((a, b) => a.start - b.start)
  for (const c of moving) pl.push({ op: "clip.set", id: c.id, patch: { start: c.start - d } })
  return null
}

const done = (pl: Planner, err: string | null = null): Plan => (err ? { error: err } : { ops: pl.ops })

// ---------------------------------------------------------------- edits

export interface Move {
  id: string
  track: string
  start: number
}

/** Move clips (a clip and its partners) to new tracks and starts: overwrite what they land on, or insert and push it right. */
export function moveOps(p: Project, moves: Move[], mode: "overwrite" | "insert"): Plan {
  const pl = new Planner(p)
  const except = new Set(moves.map((m) => m.id))
  const orig = new Map(p.clips.filter((c) => except.has(c.id)).map((c) => [c.id, c]))
  const locked = lockedIn(p, [...moves.map((m) => m.track), ...[...orig.values()].map((c) => c.track)])
  if (locked) return { error: locked }
  if (mode === "overwrite") {
    for (const m of moves) clearRange(pl, m.track, m.start, m.start + orig.get(m.id)!.dur, except)
    pl.relink()
  } else {
    const at = Math.min(...moves.map((m) => m.start))
    const span = Math.max(...moves.map((m) => m.start + orig.get(m.id)!.dur)) - at
    // park the moving clips past everything on their tracks while the rest moves
    for (const m of moves) {
      const c = orig.get(m.id)!
      const last = pl.p.clips.filter((x) => x.track === c.track).reduce((v, x) => Math.max(v, endOf(x)), 0)
      pl.push({ op: "clip.set", id: c.id, patch: { start: last + span } })
    }
    const err = openGap(pl, [...new Set(moves.map((m) => m.track))], at, span, except)
    if (err) return { error: err }
  }
  const dir = moves.length && moves[0].start > orig.get(moves[0].id)!.start ? -1 : 1
  for (const m of [...moves].sort((a, b) => dir * (a.start - b.start))) {
    const c = orig.get(m.id)!
    const patch: Partial<Clip> = {}
    if (m.track !== c.track) patch.track = m.track
    if (m.start !== c.start || mode === "insert") patch.start = m.start
    if (Object.keys(patch).length) pl.push({ op: "clip.set", id: m.id, patch })
  }
  return done(pl)
}

export interface Item {
  media: Media
  in: number
  dur: number
}

/** New clips one after another at `start`, a linked video and audio clip for media with both, overwriting or inserting. */
export function placeOps(p: Project, items: Item[], tracks: { video?: string; audio?: string }, start: number, mode: "overwrite" | "insert"): Plan & { ids?: string[] } {
  const pl = new Planner(p)
  const total = items.reduce((t, i) => t + i.dur, 0)
  const pic = (m: Media) => m.kind !== "audio" && !!tracks.video
  const snd = (m: Media) => m.hasAudio && !!tracks.audio
  const dest = [...new Set([...(items.some((i) => pic(i.media)) ? [tracks.video!] : []), ...(items.some((i) => snd(i.media)) ? [tracks.audio!] : [])])]
  if (!dest.length) return { error: "Nothing to place on these tracks" }
  const locked = lockedIn(p, dest)
  if (locked) return { error: locked }
  if (mode === "overwrite") {
    for (const t of dest) clearRange(pl, t, start, start + total, new Set())
    pl.relink()
  } else {
    const err = openGap(pl, dest, start, total, new Set())
    if (err) return { error: err }
  }
  const ids: string[] = []
  let at = start
  for (const it of items) {
    const both = pic(it.media) && snd(it.media)
    const link = both ? uid("l") : undefined
    const base = { media: it.media.id, start: at, in: it.in, dur: it.dur, gain: 0, fadeIn: 0, fadeOut: 0, muted: false, ...(link ? { link } : {}) }
    if (pic(it.media)) {
      const id = uid("c")
      ids.push(id)
      pl.push({ op: "clip.add", clip: { id, track: tracks.video!, ...base } })
    }
    if (snd(it.media)) {
      const id = uid("c")
      ids.push(id)
      pl.push({ op: "clip.add", clip: { id, track: tracks.audio!, ...base } })
    }
    at += it.dur
  }
  return { ops: pl.ops, ids }
}

/** Cut clips at a frame (those it falls inside). */
export function cutOps(p: Project, clips: Clip[], at: number): Plan {
  const pl = new Planner(p)
  const inside = clips.filter((c) => c.start < at && at < endOf(c))
  const locked = lockedIn(p, inside.map((c) => c.track))
  if (locked) return { error: locked }
  for (const c of inside) pl.split(pl.p.clips.find((x) => x.id === c.id)!, at)
  pl.relink()
  return done(pl)
}

/** Delete leaving the gap. */
export function liftOps(p: Project, ids: string[]): Plan {
  const locked = lockedIn(p, p.clips.filter((c) => ids.includes(c.id)).map((c) => c.track))
  if (locked) return { error: locked }
  return { ops: ids.map((id) => ({ op: "clip.remove" as const, id })) }
}

/** Delete and close the gap on the clips' tracks (and their partners' tracks). */
export function rippleDeleteOps(p: Project, ids: string[]): Plan {
  const gone = p.clips.filter((c) => ids.includes(c.id))
  if (!gone.length) return { ops: [] }
  const lifted = liftOps(p, ids)
  if ("error" in lifted) return lifted
  const pl = new Planner(p)
  pl.push(...lifted.ops)
  const s = Math.min(...gone.map((c) => c.start))
  const e = Math.max(...gone.map(endOf))
  return done(pl, closeGap(pl, [...new Set(gone.map((c) => c.track))], e, e - s, new Set()))
}

/** The empty stretch around a frame on a track, if a clip follows it. */
export function gapAt(p: Project, track: string, f: number): { start: number; end: number } | null {
  const clips = onTrack(p, track)
  if (clips.some((c) => c.start <= f && f < endOf(c))) return null
  const prev = clips.filter((c) => endOf(c) <= f).reduce((m, c) => Math.max(m, endOf(c)), 0)
  const next = clips.find((c) => c.start > f)
  return next && next.start > prev ? { start: prev, end: next.start } : null
}

/** Ripple delete a gap on a track. */
export function rippleGapOps(p: Project, track: string, gap: { start: number; end: number }): Plan {
  const pl = new Planner(p)
  return done(pl, closeGap(pl, [track], gap.end, gap.end - gap.start, new Set()))
}

/** Q and W: cut a clip's head (or tail) at frame f and pull the rest of its track left. */
export function rippleTrimOps(p: Project, clips: Clip[], f: number, side: "start" | "end"): Plan {
  const pl = new Planner(p)
  const hit = clips.filter((c) => c.start < f && f < endOf(c))
  const locked = lockedIn(p, hit.map((c) => c.track))
  if (locked) return { error: locked }
  for (const c of hit) {
    const x = side === "start" ? f - c.start : endOf(c) - f
    const dur = c.dur - x
    pl.push({ op: "clip.set", id: c.id, patch: side === "start" ? { in: c.in + x, dur, ...fitFades(c, dur) } : { dur, ...fitFades(c, dur) } })
    const after = onTrack(pl.p, c.track).filter((q) => q.id !== c.id && q.start >= endOf(c))
    for (const q of after) pl.push({ op: "clip.set", id: q.id, patch: { start: q.start - x } })
  }
  return done(pl)
}

/** Clip edges on these tracks (all when none are given), with 0: where Up and Down go. */
export function editPoints(p: Project, tracks?: Set<string>): number[] {
  const s = new Set<number>([0])
  for (const c of p.clips) {
    if (tracks && tracks.size && !tracks.has(c.track)) continue
    s.add(c.start)
    s.add(endOf(c))
  }
  return [...s].sort((a, b) => a - b)
}