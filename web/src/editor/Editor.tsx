import { createEffect, createMemo, createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import { initKeys, typingIn } from "../kit"
import { isTransportKey, matchShortcut, modules, panels, type Panel } from "../modules"
import { ContextMenu, contextMenuOpen, popoverOpen } from "../modules/menu"
import { navigate } from "../router"
import { Icon } from "../ui"
import { createEditor, type Editor, type Tool } from "./state"
import { TopBar } from "./TopBar"
import { Viewer } from "./Viewer"

/** A panel group with a thin tab header, as Premiere docks them. */
function Group(props: { editor: Editor; list: Panel[]; title?: (p: Panel) => string; class?: string }) {
  const list = createMemo(() => props.list.filter((p) => !p.visible || p.visible(props.editor)))
  const [active, setActive] = createSignal(list()[0]?.id ?? "")
  createEffect(() => {
    if (!list().some((p) => p.id === active())) setActive(list()[0]?.id ?? "")
  })
  // every group answers showPanel: the one holding the panel switches to it
  const prev = props.editor.ui.showPanel
  props.editor.ui.showPanel = (id: string) => {
    if (list().some((p) => p.id === id)) setActive(id)
    prev(id)
  }
  return (
    <section class={`pn ${props.class ?? ""}`}>
      <div class="pn-tabs" role="tablist">
        <For each={list()}>
          {(p) => (
            <button type="button" role="tab" class="pn-tab" data-panel-tab={p.id} aria-selected={active() === p.id ? "true" : "false"} onClick={() => setActive(p.id)}>
              {props.title ? props.title(p) : p.title}
            </button>
          )}
        </For>
      </div>
      <For each={list()}>
        {(p) => (
          <div class="pn-body" role="tabpanel" data-panel={p.id} hidden={active() !== p.id}>
            <p.component editor={props.editor} active={active() === p.id} />
          </div>
        )}
      </For>
    </section>
  )
}

const TOOLS: { id: Tool; icon: string; label: string; key: string }[] = [
  { id: "select", icon: "select", label: "Selection Tool", key: "V" },
  { id: "razor", icon: "razor", label: "Razor Tool", key: "C" },
  { id: "hand", icon: "hand", label: "Hand Tool", key: "H" },
  { id: "zoom", icon: "zoom", label: "Zoom Tool", key: "Z" },
]

function Tools(props: { editor: Editor }) {
  return (
    <div class="tools" role="toolbar" aria-label="Tools" aria-orientation="vertical">
      <For each={TOOLS}>
        {(t) => (
          <button
            class="tool"
            type="button"
            aria-pressed={props.editor.tool() === t.id ? "true" : "false"}
            aria-label={t.label}
            data-tip={`${t.label} (${t.key})`}
            onClick={() => props.editor.setTool(t.id)}
          >
            <Icon name={t.icon} />
          </button>
        )}
      </For>
    </div>
  )
}

/** A divider you drag; `axis` is the direction it moves in. Sizes are kept in localStorage. */
function Divider(props: { axis: "x" | "y"; get: () => number; set: (v: number) => void; min: number; max: () => number; store: string; invert?: boolean }) {
  function down(e: PointerEvent) {
    if (e.button !== 0) return
    e.preventDefault()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const p0 = props.axis === "x" ? e.clientX : e.clientY
    const v0 = props.get()
    const move = (ev: PointerEvent) => {
      const d = (props.axis === "x" ? ev.clientX : ev.clientY) - p0
      props.set(Math.round(Math.min(props.max(), Math.max(props.min, v0 + (props.invert ? -d : d)))))
    }
    const up = () => {
      el.removeEventListener("pointermove", move)
      el.removeEventListener("pointerup", up)
      el.removeEventListener("pointercancel", up)
      localStorage.setItem(props.store, String(props.get()))
    }
    el.addEventListener("pointermove", move)
    el.addEventListener("pointerup", up)
    el.addEventListener("pointercancel", up)
  }
  return <div class="split" data-axis={props.axis} onPointerDown={down} aria-hidden="true" />
}

// Panel sizes are kept per browser. The keys changed with the Notes layout, so everyone starts from the new default once.
const KEYS = { upper: "splice-l2-upper-h", notes: "splice-l2-notes-w", project: "splice-l2-project-w" }
const stored = (k: string) => Number(localStorage.getItem(k)) || 0

/** Program monitor chrome around the picture: tab, time bar, transport and a little padding. */
const MONITOR_CHROME = 26 + 26 + 36 + 8

export function EditorScreen(props: { id: string }) {
  const editor = createEditor(props.id)
  const [fileDrag, setFileDrag] = createSignal(false)
  const [win, setWin] = createSignal({ w: window.innerWidth, h: window.innerHeight })
  const [savedUpper, setUpperH] = createSignal(stored(KEYS.upper))
  const [savedNotes, setNotesW] = createSignal(stored(KEYS.notes))
  const [savedProject, setProjW] = createSignal(stored(KEYS.project))
  // Defaults: Notes takes about 55% of the top row and the Program monitor the
  // rest, with the top row as tall as the monitor's picture needs at that width.
  const notesW = () => savedNotes() || Math.round(win().w * 0.55)
  const upperH = () => {
    if (savedUpper()) return savedUpper()
    const monitorW = win().w - notesW() - 5
    const aspect = (editor.project.width || 16) / (editor.project.height || 9)
    const fit = Math.round((monitorW - 8) / aspect + MONITOR_CHROME)
    return Math.max(220, Math.min(win().h - 32 - 260, fit))
  }
  const projW = () => savedProject() || Math.round(win().w * 0.25)
  const onResize = () => setWin({ w: window.innerWidth, h: window.innerHeight })
  for (const k of ["splice-upper-h", "splice-ec-w", "splice-proj-w"]) localStorage.removeItem(k)
  let root!: HTMLDivElement
  let dragDepth = 0

  const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files")

  function onDragEnter(e: DragEvent) {
    if (!hasFiles(e)) return
    e.preventDefault()
    dragDepth++
    setFileDrag(true)
  }
  function onDragOver(e: DragEvent) {
    if (!hasFiles(e)) return
    e.preventDefault()
    e.dataTransfer!.dropEffect = "copy"
  }
  function onDragLeave(e: DragEvent) {
    if (!hasFiles(e)) return
    dragDepth = Math.max(0, dragDepth - 1)
    if (!dragDepth) setFileDrag(false)
  }
  function onDrop(e: DragEvent) {
    if (!hasFiles(e)) return
    e.preventDefault()
    dragDepth = 0
    setFileDrag(false)
    const files = Array.from(e.dataTransfer!.files)
    if (files.length) {
      void editor.importFiles(files)
      editor.ui.showPanel("project")
    }
  }

  function onKey(e: KeyboardEvent) {
    if (typingIn(e)) {
      if (e.key === "Escape") (e.target as HTMLElement).blur()
      return
    }
    if (contextMenuOpen() || document.querySelector("dialog[open]")) return
    const s = matchShortcut(editor, e)
    if (!s) return
    // with the Clip… popover open only the transport keys reach the editor
    if (popoverOpen() && !isTransportKey(e)) return
    e.preventDefault()
    s.run(editor, e)
  }
  // Space must not also click the button that has focus.
  function onKeyUp(e: KeyboardEvent) {
    if (e.key === " " && !typingIn(e) && (e.target as HTMLElement).closest?.("button")) e.preventDefault()
  }
  // the editor has its own context menus; text fields keep the browser's
  function onContext(e: MouseEvent) {
    const t = e.target as HTMLElement
    if (t.closest("input, textarea, [contenteditable='true']")) return
    e.preventDefault()
  }

  onMount(() => {
    editor.start()
    for (const m of modules()) {
      const cleanup = m.setup?.(editor)
      if (cleanup) onCleanup(cleanup)
    }
    window.addEventListener("keydown", onKey)
    window.addEventListener("keyup", onKeyUp)
    window.addEventListener("dragenter", onDragEnter)
    window.addEventListener("dragover", onDragOver)
    window.addEventListener("dragleave", onDragLeave)
    window.addEventListener("drop", onDrop)
    window.addEventListener("resize", onResize)
    initKeys(root)
  })
  onCleanup(() => {
    window.removeEventListener("keydown", onKey)
    window.removeEventListener("keyup", onKeyUp)
    window.removeEventListener("dragenter", onDragEnter)
    window.removeEventListener("dragover", onDragOver)
    window.removeEventListener("dragleave", onDragLeave)
    window.removeEventListener("drop", onDrop)
    window.removeEventListener("resize", onResize)
    editor.dispose()
  })

  const upper = panels("upper")
  const lower = panels("lower")
  const timeline = panels("timeline")
  const meters = panels("meters")
  const programTitle = () => `Program: ${editor.project.name || "Untitled"}`

  return (
    <div
      ref={root}
      class="editor"
      style={{ "--upper-h": `${upperH()}px`, "--notes-w": `${notesW()}px`, "--proj-w": `${projW()}px` }}
      onContextMenu={onContext}
    >
      <Switch>
        <Match when={editor.missing()}>
          <div class="page">
            <header class="top">
              <h1>Not found</h1>
              <button class="btn" type="button" onClick={() => navigate("/")}>
                Projects
              </button>
            </header>
          </div>
        </Match>
        <Match when={true}>
          <TopBar editor={editor} />
          <div class="ed-upper">
            <Group editor={editor} list={upper} class="pn-notes" />
            <Divider axis="x" get={notesW} set={setNotesW} min={260} max={() => window.innerWidth - 360} store={KEYS.notes} />
            <section class="pn pn-program">
              <div class="pn-tabs" role="tablist">
                <span class="pn-tab" role="tab" aria-selected="true">
                  {programTitle()}
                </span>
              </div>
              <div class="pn-body">
                <Viewer editor={editor} />
              </div>
            </section>
          </div>
          <Divider axis="y" get={upperH} set={setUpperH} min={200} max={() => window.innerHeight - 240} store={KEYS.upper} />
          <div class="ed-lower">
            <Group editor={editor} list={lower} class="pn-project" title={(p) => (p.id === "project" ? "Project" : p.title)} />
            <Divider axis="x" get={projW} set={setProjW} min={220} max={() => window.innerWidth - 560} store={KEYS.project} />
            <Tools editor={editor} />
            <Group editor={editor} list={timeline} class="pn-timeline" title={() => editor.project.name || "Untitled"} />
            <Show when={meters.length}>
              <Group editor={editor} list={meters} class="pn-meters" title={() => "Meters"} />
            </Show>
          </div>
          <Show when={fileDrag()}>
            <div class="drop-veil">
              <span>Drop to import</span>
            </div>
          </Show>
          <ContextMenu />
        </Match>
      </Switch>
    </div>
  )
}