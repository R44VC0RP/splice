import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js"
import type { CutChange, Motion } from "../../../shared/types"
import { chooseTake, takes } from "../../../shared/takes"
import { preflight } from "../../../shared/preflight"
import { json } from "../api"
import type { Editor } from "../editor/state"
import type { Module, PanelProps, RulerProps } from "../modules"
import { timecode } from "../time"
import { Icon, IconButton } from "../ui"
import "./cuts.css"

function seek(ed: Editor, frame: number) {
  ed.transport.pause()
  ed.setSkim(null)
  ed.transport.seek(frame)
}

// The prior cut is a reference, not a second transport. Only request the
// paused playhead, never flood the renderer while playing or skimming.
function Reference(props: { editor: Editor; change: CutChange }) {
  const ed = props.editor
  const tr = ed.transport
  const [image, setImage] = createSignal<{ url: string; frame: number; rev: number }>()
  const [failed, setFailed] = createSignal(false)
  createEffect(() => {
    if (tr.playing()) return
    const frame = tr.playhead()
    const rev = props.change.rev
    const img = new Image()
    let stale = false
    const timer = window.setTimeout(() => {
      img.src = `${ed.url.frame(frame)}?before=${rev}`
      img.decode().then(() => {
        if (stale) return
        setFailed(false)
        setImage({ url: img.src, frame, rev })
      }, () => !stale && setFailed(true))
    }, 70)
    onCleanup(() => {
      stale = true
      clearTimeout(timer)
    })
  })
  return (
    <div class="cut-reference">
      <Show when={!failed()} fallback={<span>Earlier frame unavailable</span>}>
        <Show when={image()}>{(ref) => <>
          <img src={ref().url} alt={`Before revision ${ref().rev}, frame ${ref().frame}`} />
          <div class="cut-caption">
            <span>Before r{ref().rev}</span>
            <span class="mono">{timecode(ref().frame, ed.fps())}</span>
          </div>
        </>}</Show>
      </Show>
    </div>
  )
}

function Changes(props: PanelProps) {
  const ed = props.editor
  const [onlyAgent, setOnlyAgent] = createSignal(false)
  const [picked, setPicked] = createSignal<number>()
  const [checks, setChecks] = createSignal(false)
  const [data] = createResource(
    () => (props.active && ed.loaded() && !checks() ? ed.project.rev : false),
    () => json<{ changes: CutChange[] }>(`/api/p/${ed.id}/changes`),
  )
  const changes = createMemo(() => data.error ? [] : (data.latest?.changes ?? []).filter((c) => !onlyAgent() || c.author === "agent"))
  const selected = () => changes().find((c) => c.rev === picked()) ?? changes()[0]
  const findings = createMemo(() => checks() && props.active ? preflight(ed.project) : [])
  function jump(c: CutChange, offset = 0) {
    setPicked(c.rev)
    seek(ed, c.frames[offset])
  }
  return (
    <>
      <div class="cut-head">
        <button type="button" class="cut-mode" aria-pressed={!checks()} onClick={() => setChecks(false)}>Recent edits</button>
        <button type="button" class="cut-mode" aria-pressed={checks()} onClick={() => setChecks(true)}>Checks</button>
        <Show when={!checks()}>
          <button type="button" class="btn ghost" aria-pressed={onlyAgent()} onClick={() => setOnlyAgent(!onlyAgent())}>
            <Show when={onlyAgent()}><Icon name="check" /></Show>Agent only
          </button>
        </Show>
        <span class="mono muted cut-rev">r{ed.project.rev}</span>
      </div>
      <Show when={checks()}>
        <div class="cut-list">
          <For each={findings()} fallback={<div class="nt-empty">No timeline issues found.</div>}>{(item) =>
            <div class="cut-row">
              <button type="button" class="cut-jump" onClick={() => seek(ed, item.frame)}>
                <span class="mono">{timecode(item.frame, ed.fps())}</span>
                <span>{item.detail}</span>
              </button>
              <IconButton class="ghost" icon="flag" label="Add note here" onClick={() => ed.ui.addNote(item.frame)} disabled={!ed.duration()} />
            </div>
          }</For>
        </div>
      </Show>
      <Show when={props.active && !checks()}>
        <Show when={selected()} fallback={<div class="nt-empty">{data.error ? "Edit history unavailable." : data.loading ? "" : onlyAgent() ? "No recent agent edits." : "New edits will appear here."}</div>}>
          {(current) => <>
            <Reference editor={ed} change={current()} />
            <div class="cut-list">
              <For each={changes()}>{(c) =>
                <div class="cut-row" classList={{ current: c.rev === current().rev }}>
                  <button class="cut-jump" type="button" onClick={() => jump(c)} aria-pressed={c.rev === current().rev}>
                    <span class="mono">{timecode(c.frames[0], ed.fps())}</span>
                    <span>{c.summary}</span>
                    <span class="muted">{c.author === "agent" ? "Agent" : "You"} · r{c.rev}</span>
                  </button>
                  <Show when={c.frames.length > 1}>
                    <IconButton class="ghost" icon="stepFwd" label="Next edit in this batch" onClick={() => {
                      const i = c.frames.findIndex((f) => f > ed.transport.now())
                      jump(c, Math.max(i, 0))
                    }} />
                  </Show>
                </div>
              }</For>
            </div>
          </>}
        </Show>
      </Show>
    </>
  )
}

function Takes(props: PanelProps) {
  const ed = props.editor
  const groups = createMemo(() => props.active ? takes(ed.project) : new Map<string, Map<string, Motion[]>>())
  const [busy, setBusy] = createSignal(false)
  return (
    <div class="cut-list">
      <For each={[...groups().keys()]}>{(id) => {
        const options = () => groups().get(id)!
        const note = () => ed.project.annotations.find((n) => n.id === id)
        const layers = () => Array.from(options().values()).flat()
        const selected = () => layers().find((m) => !m.hidden)?.take
        const current = () => options().get(selected() ?? "") ?? layers()
        const start = () => Math.min(...current().map((m) => m.start))
        const end = () => Math.max(...current().map((m) => m.start + m.dur))
        const poster = (name = selected()) => {
          const items = options().get(name ?? "") ?? layers()
          const frame = note()?.reference?.frame ?? note()?.start
          if (frame !== undefined && items.some((m) => frame > m.start && frame < m.start + m.dur - 1)) return frame
          // A take may land at a different moment. Never show an empty gap
          // between its layers or an invisible first frame of a fade.
          const layer = items[0]
          return layer.start + Math.floor(layer.dur / 2)
        }
        async function choose(name: string | null) {
          if (busy()) return
          const ops = chooseTake(ed.project, id, name)
          const frame = poster(name ?? selected())
          ed.transport.pause()
          if (!ops.length) return seek(ed, frame)
          setBusy(true)
          try {
            if (await ed.ops(ops, ed.project.rev)) seek(ed, frame)
          } finally {
            setBusy(false)
          }
        }
        return (
          <section class="cut-takes">
            <div class="cut-head">
              <button type="button" class="cut-jump" onClick={() => seek(ed, poster())}>
                <span class="mono">{timecode(poster(), ed.fps())}</span>
                <span>{note()?.text || "Drawing"}</span>
              </button>
              <button type="button" class="btn ghost" disabled={busy() || !selected()} onClick={() => choose(null)}>Bypass</button>
              <button type="button" class="btn" onClick={() => {
                seek(ed, start())
                ed.transport.setLoop({ start: start(), end: end(), repeat: false })
                void ed.transport.play()
              }}><Icon name="play" />Replay</button>
            </div>
            <div class="cut-grid">
              <For each={[...options().keys()]}>{(name) => {
                const items = () => options().get(name)!
                const active = () => selected() === name
                return (
                  <button type="button" class="cut-take" aria-pressed={active()} disabled={busy()}
                    aria-label={`Use ${name}`} onClick={() => choose(name)}>
                    <img loading="lazy" alt="" src={`${ed.url.frame(poster(name))}?take=${items()[0].id}&rev=${ed.project.rev}`} />
                    <span class="cut-take-name">
                      <Show when={active()}><Icon name="check" /></Show>
                      <span>{name}</span>
                    </span>
                    <span class="muted">{items().map((m) => m.kind).join(" + ")}</span>
                  </button>
                )
              }}</For>
            </div>
          </section>
        )
      }}</For>
    </div>
  )
}

function Layers(props: PanelProps) {
  const ed = props.editor
  const [filter, setFilter] = createSignal("")
  const [here, setHere] = createSignal(false)
  const at = () => ed.transport.playhead()
  const active = (m: Motion) => at() >= m.start && at() < m.start + m.dur
  const layers = createMemo(() => {
    if (!props.active) return []
    const query = filter().trim().toLowerCase()
    return (ed.project.motion ?? []).filter((m) =>
      (!here() || active(m)) && (!query || [m.kind, m.text, m.subtitle, m.id, m.note, m.take].join(" ").toLowerCase().includes(query)),
    ).sort((a, b) => a.start - b.start)
  })
  return (
    <>
      <div class="cut-head">
        <input class="input" type="search" aria-label="Search layers" placeholder="Search layers and captions" value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} />
        <button class="cut-mode" type="button" aria-pressed={here()} onClick={() => setHere(!here())}>At playhead</button>
        <span class="cut-rev mono muted">{layers().length}</span>
      </div>
      <div class="cut-list">
        <For each={layers()} fallback={<div class="nt-empty">{ed.project.motion?.length ? "No matching layers." : "No graphics or captions in this cut."}</div>}>
          {(m) => {
            const poster = () => m.start + Math.floor(m.dur / 2)
            return (
              <div class="cut-row" classList={{ current: !m.hidden && active(m), off: !!m.hidden }}>
                <IconButton class="ghost" icon={m.hidden ? "eyeOff" : "eye"} label={`${m.hidden ? "Show" : "Hide"} ${m.kind}`} onClick={() =>
                  ed.ops(m.note && m.take ? chooseTake(ed.project, m.note, m.hidden ? m.take : null)
                    : [{ op: "motion.set", id: m.id, patch: { hidden: !m.hidden } }], ed.project.rev)} />
                <button class="cut-jump" type="button" data-tip={`${m.id} · ${m.dur} frames`} onClick={() => seek(ed, poster())}>
                  <span class="mono">{timecode(m.start, ed.fps())}</span>
                  <span class="cut-kind">{m.kind}</span>
                  <span>{m.text ?? m.take ?? (m.keys?.length ? `${m.keys.length} keyframes` : "")}</span>
                </button>
                <div class="cut-track">
                  <button type="button" aria-label={`Play ${m.kind}`} class="cut-span" style={{
                    width: "100%",
                    background: m.accent ?? m.color ?? "var(--clip-v)",
                  }} disabled={m.hidden} data-tip={m.hidden ? "Hidden" : `Play ${m.dur} frames`} onClick={() => {
                    seek(ed, m.start)
                    ed.transport.setLoop({ start: m.start, end: m.start + m.dur, repeat: false })
                    void ed.transport.play()
                  }} />
                  <For each={m.keys}>{(k) =>
                    <button type="button" class="cut-key" style={{ left: `${100 * k.at / Math.max(1, m.dur - 1)}%` }}
                      data-tip={`${k.ease ?? "smooth"} · ${k.at}f`} aria-label={`Key at frame ${m.start + k.at}`} onClick={() => seek(ed, m.start + k.at)} />
                  }</For>
                </div>
                <IconButton class="ghost" icon="flag" label={`Note on ${m.kind}`} onClick={() => ed.ui.addNote(active(m) ? ed.transport.now() : poster())} />
              </div>
            )
          }}
        </For>
      </div>
    </>
  )
}

function LayerRanges({ editor, tl }: RulerProps) {
  const shown = createMemo(() => {
    const from = tl.scrollLeft() / tl.ppf()
    const to = from + tl.viewW() / tl.ppf()
    return (editor.project.motion ?? []).filter((m) => !m.hidden && m.start <= to && m.start + m.dur > from)
  })
  return <For each={shown()}>{(m) =>
    <i class="cut-range" style={{ left: `${m.start * tl.ppf()}px`, width: `${Math.max(1, m.dur * tl.ppf() - 1)}px` }} />
  }</For>
}

export const cutsModule: Module = {
  name: "cuts",
  panels: [
    { id: "takes", title: "Takes", area: "upper", component: Takes, order: 1,
      visible: (ed) => !!ed.project.motion?.some((m) => m.take) },
    { id: "changes", title: "Changes", area: "upper", component: Changes, order: 1 },
    { id: "layers", title: "Layers", area: "upper", component: Layers, order: 2 },
  ],
  rulerOverlay: LayerRanges,
}
