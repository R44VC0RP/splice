import { batch, createEffect, createMemo, createSignal, untrack } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import type { Clip, Media, Op, Project, Ranges, ServerMsg, Track } from "../../../shared/types"
import { projectDuration } from "../../../shared/time"
import * as api from "../api"
import { toast } from "../kit"
import { trackKind } from "../modules"
import { partnersOf, placeOps, type Item, type Plan } from "../modules/edits"
import { createExports } from "./exports"
import { createFrames } from "./frames"
import { STATS } from "./stats"
import { createTransport } from "./transport"

/** Selected clips: a clip and its linked partners. */
export type Selection = { kind: "clips"; ids: string[] } | null

/** Premiere's tools: Selection (V), Razor (C), Hand (H), Zoom (Z). */
export type Tool = "select" | "razor" | "hand" | "zoom"

/** Timeline display and behaviour settings, kept for every project. */
export interface Prefs {
  snap: boolean
  linked: boolean
  thumbs: boolean
  thumbMode: "head" | "headtail" | "continuous"
  waves: boolean
  names: boolean
  skim: boolean
  /** Project panel: rows with small previews, or a grid of large ones. */
  projectSize: "small" | "large"
  projectSort: { by: "name" | "duration" | "added"; dir: 1 | -1 }
}

const PREFS: Prefs = {
  snap: true,
  linked: true,
  thumbs: true,
  thumbMode: "head",
  waves: true,
  names: true,
  skim: true,
  projectSize: "small",
  projectSort: { by: "added", dir: -1 },
}

/** Settings kept under a new key; the old one's choices carry over, except skimming, which is on again. */
function loadPrefs(): Prefs {
  const saved = localStorage.getItem("splice-prefs-2")
  if (saved) return readJson("splice-prefs-2", PREFS)
  const old = readJson<Partial<Prefs>>("splice-prefs", {})
  const keep = Object.fromEntries((["snap", "linked", "thumbs", "thumbMode", "waves", "names"] as const).filter((k) => k in old).map((k) => [k, old[k]]))
  return { ...PREFS, ...keep }
}

/** Per project, in this browser: targeted tracks, source patching and track heights. */
interface Local {
  targets: string[] | null
  patch: { video?: string | null; audio?: string | null }
  heights: Record<string, number>
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null")
    return v && typeof v === "object" ? { ...fallback, ...v } : fallback
  } catch {
    return fallback
  }
}

export interface Upload {
  id: string
  name: string
  progress: number
}

const EMPTY: Project = { id: "", name: "", rev: -1, fps: 30, width: 1920, height: 1080, media: [], tracks: [], clips: [], annotations: [] }

/** Picture frames an edit changed, or "all" when the change is global. Audio-only changes (gain, fades, mute) change no pictures. */
function dirtyRanges(a: Project, b: Project): Ranges | "all" {
  if (a.rev < 0) return "all"
  if (a.width !== b.width || a.height !== b.height || a.fps !== b.fps) return "all"
  const shape = (p: Project) => p.tracks.filter((t) => t.kind === "video").map((t) => `${t.id}:${t.hidden ? 1 : 0}`).join(",")
  if (shape(a) !== shape(b)) return "all"
  const video = new Set(b.tracks.filter((t) => t.kind === "video").map((t) => t.id))
  const pic = (c: Clip) => (video.has(c.track) ? `${c.track}|${c.media}|${c.start}|${c.in}|${c.dur}` : "")
  const out: Ranges = []
  const am = new Map(a.clips.map((c) => [c.id, c]))
  const bm = new Map(b.clips.map((c) => [c.id, c]))
  const span = (c: Clip) => {
    if (video.has(c.track)) out.push([c.start, c.start + c.dur - 1])
  }
  for (const [id, ca] of am) {
    const cb = bm.get(id)
    if (!cb) span(ca)
    else if (pic(ca) !== pic(cb)) {
      span(ca)
      span(cb)
    }
  }
  for (const [id, cb] of bm) if (!am.has(id)) span(cb)
  const oldLayers = new Map((a.motion ?? []).map((m, i) => [m.id, { m, i }]))
  for (const [i, m] of (b.motion ?? []).entries()) {
    const old = oldLayers.get(m.id)
    oldLayers.delete(m.id)
    if (old?.i === i && JSON.stringify(old.m) === JSON.stringify(m)) continue
    if (old && !old.m.hidden) out.push([old.m.start, old.m.start + old.m.dur - 1])
    if (!m.hidden) out.push([m.start, m.start + m.dur - 1])
  }
  for (const { m } of oldLayers.values()) if (!m.hidden) out.push([m.start, m.start + m.dur - 1])
  return out
}

function changedClips(a: Project, b: Project): string[] {
  const am = new Map(a.clips.map((c) => [c.id, JSON.stringify(c)]))
  return b.clips.filter((c) => am.get(c.id) !== JSON.stringify(c)).map((c) => c.id)
}

export function createEditor(id: string) {
  const [project, setProject] = createStore<Project>(structuredClone(EMPTY))
  const [loaded, setLoaded] = createSignal(false)
  const [missing, setMissing] = createSignal(false)
  const [selection, setSelection] = createSignal<Selection>(null)
  const [preview, setPreview] = createStore<Record<string, Partial<Clip>>>({})
  const [trackPreview, setTrackPreview] = createStore<Record<string, Partial<Track>>>({})
  const [uploads, setUploads] = createStore<Upload[]>([])
  const exports = createExports(id)
  const [cache, setCache] = createSignal<{ cached: Ranges; total: number }>({ cached: [], total: 0 })
  const [flash, setFlash] = createStore<Record<string, number>>({})
  const [connected, setConnected] = createSignal(false)
  let plain: Project = EMPTY

  // ---- in and out marks on the timeline (I, O, X) ----
  const [marks, setMarks] = createSignal<{ in: number | null; out: number | null }>({ in: null, out: null })
  const markIn = (f: number) => setMarks((r) => ({ in: f, out: r.out !== null && r.out < f ? null : r.out }))
  const markOut = (f: number) => setMarks((r) => ({ in: r.in !== null && r.in > f ? null : r.in, out: f }))
  const clearMarks = () => setMarks({ in: null, out: null })

  /** Hooks the layout and modules fill in so others can call them. */
  const ui = {
    showPanel: (_id: string) => {},
    /** Open the note editor for a new note at a frame (the annotations module). */
    addNote: (_frame?: number) => {},
  }

  // ---- settings ----
  const [prefs, setPrefsStore] = createStore<Prefs>(loadPrefs())
  const setPref = <K extends keyof Prefs>(k: K, v: Prefs[K]) => {
    setPrefsStore(k, v as any)
    localStorage.setItem("splice-prefs-2", JSON.stringify({ ...prefs, projectSort: { ...prefs.projectSort } }))
  }
  const [tool, setTool] = createSignal<Tool>("select")

  // ---- targeting, source patching and track heights (Premiere's track header state) ----
  const localKey = `splice-tl:${id}`
  const [local, setLocalStore] = createStore<Local>(readJson<Local>(localKey, { targets: null, patch: {}, heights: {} }))
  createEffect(() => localStorage.setItem(localKey, JSON.stringify({ targets: local.targets ? [...local.targets] : null, patch: { ...local.patch }, heights: { ...local.heights } })))
  /** Video tracks top to bottom (V1, nearest the divider, last) and audio tracks top to bottom (A1 first). */
  const videoTracks = createMemo(() => project.tracks.filter((t) => t.kind === "video"))
  const audioTracks = createMemo(() => project.tracks.filter((t) => t.kind === "audio"))
  /** V1, V2… counted up from the divider; A1, A2… counted down from it. */
  function trackLabel(t: Track) {
    if (t.kind === "video") {
      const v = videoTracks()
      return `V${v.length - v.findIndex((x) => x.id === t.id)}`
    }
    return `A${audioTracks().findIndex((x) => x.id === t.id) + 1}`
  }
  const nearest = (kind: Track["kind"]) => (kind === "video" ? videoTracks().at(-1) : audioTracks()[0])
  /** Targeted tracks: V1 and A1 until Ryan changes it. */
  const targets = createMemo(() => {
    const ids = local.targets ?? [nearest("video")?.id, nearest("audio")?.id].filter((x): x is string => !!x)
    return new Set(ids.filter((tid) => project.tracks.some((t) => t.id === tid)))
  })
  const toggleTarget = (tid: string) => {
    const s = new Set(targets())
    if (s.has(tid)) s.delete(tid)
    else s.add(tid)
    setLocalStore("targets", [...s])
  }
  /** The track a source's video (or audio) goes to with , and . — null when that kind is patched off. */
  function patched(kind: Track["kind"]): string | null {
    const want = local.patch[kind]
    if (want === null) return null
    if (want && project.tracks.some((t) => t.id === want && t.kind === kind)) return want
    return nearest(kind)?.id ?? null
  }
  const setPatch = (kind: Track["kind"], tid: string | null) => setLocalStore("patch", kind, tid)
  const trackHeight = (t: Track) => local.heights[t.id] ?? trackKind(t.kind)?.height ?? 44
  const setTrackHeight = (tid: string, h: number | undefined) => setLocalStore("heights", tid, h!)

  const fps = () => project.fps || 30
  const duration = createMemo(() => projectDuration(project))
  const transport = createTransport({ fps, duration })

  /** Is frame n in the server's frame cache? Binary search over the cache ranges. */
  function serverHas(n: number) {
    const r = cache().cached
    let lo = 0
    let hi = r.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (n < r[mid][0]) hi = mid - 1
      else if (n > r[mid][1]) lo = mid + 1
      else return true
    }
    return false
  }
  const frames = createFrames(id, () => duration(), STATS)

  createEffect(() => {
    // A discontinuity (pause, seek, loop, rate change) needs the latest cut.
    transport.playing()
    transport.anchor()
    frames.clearQueued()
  })

  // Skimming: the frame under the pointer on the timeline, picture only.
  const [skim, setSkim] = createSignal<number | null>(null)
  const skimOn = () => prefs.skim
  function setSkimming(on: boolean) {
    setPref("skim", on)
    if (!on) setSkim(null)
  }
  createEffect(() => {
    if (transport.playing()) setSkim(null)
  })
  // a shorter timeline (a delete, a trim, another client) pulls the playhead back onto its last frame
  createEffect(() => {
    const last = Math.max(0, duration() - 1)
    untrack(() => {
      if (transport.now() > last && !transport.isPlaying()) transport.seek(last)
    })
  })
  /** Where frame-based actions apply: the skimmer while skimming, else the playhead. */
  const at = () => skim() ?? transport.now()

  function applyProject(p: Project, opts: { by?: string; force?: boolean } = {}) {
    if (!p || typeof p.rev !== "number") return
    if (!opts.force && loaded() && p.rev <= project.rev) return
    const before = plain
    plain = p
    const ranges = dirtyRanges(before, p)
    const at = transport.now()
    const playout = ranges !== "all" && ranges.length && transport.isPlaying() && transport.rate() === 1
      && JSON.stringify(before.clips) === JSON.stringify(p.clips)
      ? { at, until: at + Math.round(p.fps * 0.34) } : undefined
    frames.invalidate(ranges, playout)
    batch(() => {
      setProject(reconcile(structuredClone(p), { key: "id", merge: false }))
      setLoaded(true)
      const sel = selection()
      if (sel?.kind === "clips") {
        const ids = sel.ids.filter((cid) => p.clips.some((c) => c.id === cid))
        if (ids.length !== sel.ids.length) setSelection(ids.length ? { kind: "clips", ids } : null)
      }
      if (opts.by === "agent" && before.rev >= 0) {
        for (const cid of changedClips(before, p)) setFlash(cid, (n) => (n ?? 0) + 1)
        window.setTimeout(() => setFlash(reconcile({})), 1800)
      }
    })
  }

  async function refetch() {
    try {
      applyProject(await api.getProject(id), { force: true })
    } catch (e) {
      if (e instanceof api.ApiError && e.status === 404) setMissing(true)
    }
  }

  // ---- live connection ----
  let ws: WebSocket | null = null
  let closed = false
  let backoff = 500
  let reconnectTimer = 0
  let everOpen = false

  function connect() {
    if (closed) return
    const sock = new WebSocket(api.urls.ws(id))
    ws = sock
    sock.onopen = () => {
      backoff = 500
      setConnected(true)
      if (everOpen) void refetch()
      everOpen = true
      sendPlayhead(transport.now(), true)
    }
    sock.onmessage = (ev) => {
      let msg: ServerMsg
      try {
        msg = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (msg.type === "state") applyProject(msg.project, { by: msg.by })
      else if (msg.type === "cache") setCache({ cached: msg.cached, total: msg.total })
      else if (msg.type === "export") exports.receive(msg)
    }
    sock.onclose = () => {
      if (ws === sock) ws = null
      setConnected(false)
      if (closed) return
      reconnectTimer = window.setTimeout(connect, backoff)
      backoff = Math.min(backoff * 2, 8000)
    }
    sock.onerror = () => sock.close()
  }

  // Playhead to the server (steers cache filling), at most 4 a second.
  let lastSent = -1
  let lastSentAt = 0
  let sendTimer = 0
  function sendPlayhead(f: number, force = false) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    if (!force && f === lastSent) return
    const wait = 250 - (performance.now() - lastSentAt)
    if (wait > 0 && !force) {
      if (!sendTimer) sendTimer = window.setTimeout(() => ((sendTimer = 0), sendPlayhead(transport.now())), wait)
      return
    }
    lastSent = f
    lastSentAt = performance.now()
    ws.send(JSON.stringify({ type: "playhead", frame: f }))
  }
  transport.onFrame((n) => sendPlayhead(n))

  // ---- edits ----
  /**
   * Post one batch. A local preview of a clip or track in the batch stays on
   * screen until the server's state that includes the batch has been applied
   * (or the batch was rejected), so an echo never makes anything jump back.
   */
  async function ops(list: Op[], baseRev?: number): Promise<boolean> {
    const clips = list.flatMap((o) => (o.op === "clip.set" ? [o.id] : []))
    const tracks = list.flatMap((o) => (o.op === "track.set" ? [o.id] : []))
    const settle = () =>
      batch(() => {
        for (const cid of clips) setPreview(cid, undefined!)
        for (const tid of tracks) setTrackPreview(tid, undefined!)
      })
    if (!list.length) return true
    // a batch about something that no longer exists (deleted here or by another client) is dropped quietly
    if (!targetsExist(list)) {
      settle()
      return false
    }
    try {
      const p = await api.postOps(id, list, baseRev)
      if (p) applyProject(p)
      return true
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
      return false
    } finally {
      settle()
    }
  }

  async function undo(redo = false) {
    try {
      const p = await api.undo(id, redo)
      if (p) applyProject(p)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    }
  }

  function targetsExist(list: Op[]) {
    const made = new Set<string>()
    for (const o of list) {
      if (o.op === "clip.add") made.add(o.clip.id)
      else if (o.op === "track.add") made.add(o.track.id)
      else if (o.op === "annotation.add") made.add(o.annotation.id)
      else if (o.op === "clip.set" || o.op === "clip.split" || o.op === "clip.remove") {
        if (!made.has(o.id) && !clipById(o.id)) return false
        if (o.op === "clip.split" && o.newId) made.add(o.newId)
      } else if (o.op === "track.set" || o.op === "track.remove") {
        if (!made.has(o.id) && !trackById(o.id)) return false
      } else if (o.op === "annotation.set" || o.op === "annotation.remove") {
        if (!made.has(o.id) && !project.annotations.some((a) => a.id === o.id)) return false
      } else if (o.op === "media.remove" && !mediaById(o.id)) return false
    }
    return true
  }

  const mediaById = (mid: string): Media | undefined => project.media.find((m) => m.id === mid)
  const trackById = (tid: string): Track | undefined => project.tracks.find((t) => t.id === tid)
  const clipById = (cid: string): Clip | undefined => project.clips.find((c) => c.id === cid)

  /** The clip as drawn: the server's clip plus any local drag preview. */
  function shown(c: Clip): Clip {
    const p = preview[c.id]
    return p ? { ...c, ...p } : c
  }

  function shownTrack(t: Track): Track {
    const p = trackPreview[t.id]
    return p ? { ...t, ...p } : t
  }

  /** Default length of a new clip from this media. */
  function clipLength(m: Media) {
    return m.frames > 0 ? m.frames : Math.round(5 * fps())
  }

  // ---- selection ----
  const selectedIds = createMemo(() => {
    const s = selection()
    return s?.kind === "clips" ? s.ids : []
  })
  const isSelected = (cid: string) => selectedIds().includes(cid)
  /** Select a clip, with its linked partners unless Linked Selection is off or `alone` (Alt). */
  function selectClip(cid: string, alone = false) {
    const c = clipById(cid)
    if (!c) return
    const ids = [cid, ...(prefs.linked && !alone ? partnersOf(plain, c).map((q) => q.id) : [])]
    setSelection({ kind: "clips", ids })
  }
  const selectedClips = () => selectedIds().map(clipById).filter((c): c is Clip => !!c)

  /** Post a planned edit, or say why it can't be done. */
  async function run(plan: Plan): Promise<boolean> {
    if ("error" in plan) {
      toast(plan.error)
      return false
    }
    return ops(plan.ops)
  }

  /**
   * Put media on the timeline at a frame: its picture on a video track and
   * its sound on an audio track, linked. Tracks that don't exist yet ("new")
   * are added in the same batch, so it is one undo.
   */
  async function putMedia(mids: string[], where: { start: number; video?: string | null; audio?: string | null; mode: "overwrite" | "insert" }) {
    const media = mids.map(mediaById).filter((m): m is Media => !!m)
    if (!media.length) return false
    const pre: Op[] = []
    const p: Project = { ...plain, tracks: [...plain.tracks] }
    const ensure = (kind: Track["kind"], want: string | null | undefined) => {
      if (want === null) return undefined
      if (want && want !== "new" && p.tracks.some((t) => t.id === want && t.kind === kind)) return want
      const count = p.tracks.filter((t) => t.kind === kind).length
      if (want !== "new" && count) return undefined
      const track: Track = { id: api.uid("t"), kind, name: trackKind(kind)?.name(count + 1) ?? kind, muted: false, gain: 0 }
      const index = kind === "video" ? p.tracks.findIndex((t) => t.kind === "video") : p.tracks.length
      const at = index < 0 ? 0 : index
      pre.push({ op: "track.add", track, index: at })
      p.tracks.splice(at, 0, track)
      return track.id
    }
    const video = media.some((m) => m.kind !== "audio") ? ensure("video", where.video === undefined ? patched("video") ?? "" : where.video) : undefined
    const audio = media.some((m) => m.hasAudio) ? ensure("audio", where.audio === undefined ? patched("audio") ?? "" : where.audio) : undefined
    const items: Item[] = media.map((m) => ({ media: m, in: 0, dur: clipLength(m) }))
    const plan = placeOps(p, items, { video, audio }, Math.max(0, Math.round(where.start)), where.mode)
    if ("error" in plan) {
      toast(plan.error)
      return false
    }
    const ok = await ops([...pre, ...plan.ops])
    if (ok && plan.ids?.length) setSelection({ kind: "clips", ids: plan.ids })
    return ok
  }

  // ---- import ----
  const queue: { file: File; up: Upload }[] = []
  let running = 0
  // Sizes of the files imported from this browser, by media id (the project does not record them).
  // file facts from the server, fetched once per media and kept for the session
  const [mediaInfo, setMediaInfo] = createStore<Record<string, api.MediaInfo>>({})
  const infoAsked = new Map<string, Promise<api.MediaInfo | null>>()
  localStorage.removeItem(`splice-sizes:${id}`) // file sizes used to be remembered here
  function loadMediaInfo(mid: string): Promise<api.MediaInfo | null> {
    let p = infoAsked.get(mid)
    if (!p) {
      p = api.getMediaInfo(id, mid).then(
        (info) => (setMediaInfo(mid, info), info),
        () => (infoAsked.delete(mid), null),
      )
      infoAsked.set(mid, p)
    }
    return p
  }
  /** The project item a file is already in: the same name and the same size in bytes. */
  async function alreadyHere(file: File): Promise<Media | undefined> {
    for (const m of project.media) {
      if (m.name !== file.name) continue
      if ((await loadMediaInfo(m.id))?.bytes === file.size) return m
    }
    return undefined
  }
  /** An item the Project panel should show and select (a re-import, Reveal in Project). */
  const [projectFocus, setProjectFocus] = createSignal<{ media: string; n: number } | null>(null)
  const revealInProject = (mid: string) => setProjectFocus((f) => ({ media: mid, n: (f?.n ?? 0) + 1 }))
  /** Items selected in the Project panel: the source that , and . place, and what lights the source patch. */
  const [picked, setPicked] = createSignal<string[]>([])
  async function importFiles(files: File[]) {
    const seen = new Set<string>()
    for (const file of files) {
      const sig = `${file.name}|${file.size}`
      if (seen.has(sig) || queue.some((q) => q.file.name === file.name && q.file.size === file.size)) continue
      seen.add(sig)
      const dup = await alreadyHere(file)
      if (dup) {
        toast(`${file.name} is already in the project`)
        revealInProject(dup.id)
        continue
      }
      const up: Upload = { id: api.uid("u"), name: file.name, progress: 0 }
      setUploads(uploads.length, up)
      queue.push({ file, up })
      pumpUploads()
    }
  }
  function pumpUploads() {
    while (running < 3 && queue.length) {
      const { file, up } = queue.shift()!
      running++
      const set = (p: number) => {
        const i = uploads.findIndex((u) => u.id === up.id)
        if (i >= 0) setUploads(i, "progress", p)
      }
      const { done } = api.uploadFile(id, file, set)
      done
        .then((body) => {
          if (body?.project) applyProject(body.project)
          else void refetch()
        })
        .catch((e) => toast(`${file.name}: ${e instanceof Error ? e.message : e}`))
        .finally(() => {
          running--
          setUploads((list) => list.filter((u) => u.id !== up.id))
          pumpUploads()
        })
    }
  }

  function trackKindOf(t: Track) {
    return trackKind(t.kind)
  }

  function start() {
    void refetch()
    connect()
    exports.load()
  }

  function dispose() {
    closed = true
    clearTimeout(reconnectTimer)
    clearTimeout(sendTimer)
    ws?.close()
    transport.dispose()
    frames.dispose()
  }

  return {
    id,
    project,
    plain: () => plain,
    loaded,
    missing,
    connected,
    fps,
    duration,
    transport,
    frames,
    serverHas,
    skim,
    setSkim,
    skimOn,
    setSkimming,
    at,
    marks,
    markIn,
    markOut,
    clearMarks,
    prefs,
    setPref,
    tool,
    setTool,
    videoTracks,
    audioTracks,
    trackLabel,
    targets,
    toggleTarget,
    patched,
    setPatch,
    trackHeight,
    setTrackHeight,
    projectFocus,
    revealInProject,
    picked,
    setPicked,
    ui,
    select: setSelection,
    selectedIds,
    selectedClips,
    isSelected,
    selectClip,
    preview,
    setPreview,
    setTrackPreview,
    shownTrack,
    shown,
    flash,
    uploads,
    exports,
    cache,
    ops,
    run,
    putMedia,
    undo: () => undo(false),
    redo: () => undo(true),
    mediaById,
    trackById,
    clipById,
    trackKindOf,
    clipLength,
    importFiles,
    mediaInfo,
    loadMediaInfo,
    start,
    dispose,
    url: {
      audio: (mid: string) => api.urls.audio(id, mid),
      peaks: (mid: string) => api.urls.peaks(id, mid),
      thumb: (mid: string, frame: number) => api.urls.thumb(id, mid, frame),
      frame: (n: number) => api.urls.frame(id, n),
    },
  }
}

export type Editor = ReturnType<typeof createEditor>
