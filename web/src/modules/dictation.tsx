import { createEffect, createSignal, onCleanup } from "solid-js"
import type { Editor } from "../editor/state"
import { toast } from "../kit"
import { Icon } from "../ui"

// Dictation into the note field: record with MediaRecorder (a live level
// meter from an AnalyserNode), post the audio to /api/p/:id/transcribe and
// hand the text to whichever field is listening.

export interface DictationTarget {
  /** Is this field the one dictation should go to right now? */
  active: () => boolean
  put: (text: string) => void
  /** The active target with the highest priority gets the text. */
  priority: number
}

export interface Dictation {
  recording: () => boolean
  transcribing: () => boolean
  /** Current input level, 0..1. Read it from requestAnimationFrame, it is not reactive. */
  level: () => number
  start: (put?: (text: string) => void) => Promise<void>
  stop: () => void
  toggle: (put?: (text: string) => void) => void
  addTarget: (t: DictationTarget) => () => void
}

const shared = new WeakMap<Editor, Dictation>()

export function dictation(ed: Editor): Dictation {
  const existing = shared.get(ed)
  if (existing) return existing
  const [recording, setRecording] = createSignal(false)
  const [transcribing, setTranscribing] = createSignal(false)
  const targets: DictationTarget[] = []
  let rec: MediaRecorder | null = null
  let stream: MediaStream | null = null
  let source: MediaStreamAudioSourceNode | null = null
  let analyser: AnalyserNode | null = null
  let buf: Float32Array<ArrayBuffer> | null = null
  let put: ((text: string) => void) | null = null
  let chunks: Blob[] = []
  let starting = false

  function level() {
    if (!analyser || !buf) return 0
    analyser.getFloatTimeDomainData(buf)
    let sum = 0
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
    const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9)
    return Math.max(0, Math.min(1, (db + 60) / 60))
  }

  function release() {
    stream?.getTracks().forEach((t) => t.stop())
    source?.disconnect()
    stream = null
    source = null
    analyser = null
    buf = null
  }

  async function start(to?: (text: string) => void) {
    if (rec || starting) return
    starting = true
    put = to ?? targets.filter((t) => t.active()).sort((a, b) => b.priority - a.priority)[0]?.put ?? null
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error("Dictation needs the https address"), { name: "Insecure" })
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
      const ctx = ed.transport.audio()
      if (ctx.state === "suspended") void ctx.resume()
      source = ctx.createMediaStreamSource(stream)
      analyser = ctx.createAnalyser()
      analyser.fftSize = 1024
      buf = new Float32Array(analyser.fftSize)
      source.connect(analyser)
      const type = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find((t) => MediaRecorder.isTypeSupported(t)) ?? ""
      const r = new MediaRecorder(stream, type ? { mimeType: type } : undefined)
      chunks = []
      r.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data)
      }
      r.onstop = () => void finish(r.mimeType || type)
      r.start(250)
      rec = r
      setRecording(true)
    } catch (e) {
      release()
      const name = (e as { name?: string })?.name
      toast(
        name === "NotAllowedError" || name === "SecurityError"
          ? "Microphone access was denied"
          : name === "NotFoundError"
            ? "No microphone found"
            : (e as Error)?.message || "Can't start the microphone",
      )
    } finally {
      starting = false
    }
  }

  function stop() {
    if (rec && rec.state !== "inactive") rec.stop()
    else release()
    setRecording(false)
  }

  async function finish(type: string) {
    const blob = new Blob(chunks, { type: type || "audio/webm" })
    const to = put
    rec = null
    release()
    if (blob.size < 800) return
    setTranscribing(true)
    try {
      const res = await fetch(`/api/p/${encodeURIComponent(ed.id)}/transcribe`, {
        method: "POST",
        headers: { "content-type": blob.type || "application/octet-stream" },
        body: blob,
      })
      const body = await res.json().catch(() => ({}))
      if (res.status === 503) toast("Dictation is unavailable right now")
      else if (!res.ok) toast(body?.error ?? `Transcription failed (${res.status})`)
      else if (typeof body?.text === "string" && body.text.trim()) to?.(body.text.trim())
    } catch {
      toast("Transcription failed")
    } finally {
      setTranscribing(false)
    }
  }

  const d: Dictation = {
    recording,
    transcribing,
    level,
    start,
    stop,
    toggle: (to) => (recording() ? stop() : void start(to)),
    addTarget(t) {
      targets.push(t)
      return () => {
        const i = targets.indexOf(t)
        if (i >= 0) targets.splice(i, 1)
      }
    },
  }
  shared.set(ed, d)
  return d
}

/** Append dictated text to a field's text. */
export function appendText(current: string, text: string) {
  return current.trim() ? `${current.replace(/\s+$/, "")} ${text}` : text
}

/** The mic key: toggles recording into `put`, with a level meter while it records. */
export function MicKey(props: { editor: Editor; put: (text: string) => void }) {
  const d = dictation(props.editor)
  let meter!: HTMLDivElement
  let raf = 0
  createEffect(() => {
    cancelAnimationFrame(raf)
    if (d.recording()) {
      const tick = () => {
        meter.style.setProperty("--value", d.level().toFixed(3))
        raf = requestAnimationFrame(tick)
      }
      tick()
    } else meter?.style.setProperty("--value", "0")
  })
  onCleanup(() => cancelAnimationFrame(raf))
  return (
    <span class="mic">
      <button
        class="btn icon"
        type="button"
        aria-label={d.recording() ? "Stop dictation" : "Dictate"}
        aria-pressed={d.recording() ? "true" : "false"}
        data-tip={d.recording() ? "Stop (or let go of D)" : "Dictate (hold D)"}
        data-loading={d.transcribing() ? "" : undefined}
        onClick={() => d.toggle(props.put)}
      >
        <span class="label">
          <Icon name="mic" />
        </span>
      </button>
      <span ref={meter} class="progress meter" hidden={!d.recording()} aria-hidden="true">
        <i />
      </span>
    </span>
  )
}