import { createSignal, onMount, Show } from "solid-js"
import { initKeys } from "../kit"
import { openMenu } from "../modules/menu"
import { navigate } from "../router"
import { Icon, IconButton } from "../ui"
import type { Editor } from "./state"

export function TopBar(props: { editor: Editor }) {
  const ed = props.editor
  const [renaming, setRenaming] = createSignal(false)
  let root!: HTMLElement
  onMount(() => initKeys(root))

  async function rename(el: HTMLInputElement) {
    const name = el.value.trim()
    setRenaming(false)
    if (name && name !== ed.project.name) await ed.ops([{ op: "project.set", patch: { name } }])
  }

  function exportMenu(button: HTMLButtonElement) {
    const { right, bottom } = button.getBoundingClientRect()
    const picker = !!window.showSaveFilePicker
    openMenu({ clientX: right, clientY: bottom + 4 }, [
      { label: picker ? "Save as…" : "Download MP4", run: () => ed.exports.start("device", ed.project.name) },
      { label: "Export to project folder", run: () => ed.exports.start("project", ed.project.name) },
      ...(ed.exports.lastFile() ? [
        { separator: true },
        { label: picker ? "Save last export as…" : "Download last export", run: () => ed.exports.start("last", ed.project.name) },
      ] : []),
    ])
  }

  const running = () => ed.exports.status().state === "running"
  const busy = () => running() || ed.exports.saving()
  const pct = () => {
    const x = ed.exports.status()
    return x.total > 0 ? Math.min(1, x.done / x.total) : 0
  }

  return (
    <header ref={root} class="ed-top">
      <IconButton icon="back" label="Projects" tip="All projects" class="ghost" onClick={() => navigate("/")} />
      <div class="ed-name">
        <Show
          when={renaming()}
          fallback={
            <button class="name-btn" type="button" data-tip="Rename" onClick={() => setRenaming(true)}>
              {ed.loaded() ? ed.project.name || "Untitled" : ""}
            </button>
          }
        >
          <input
            class="input name-input"
            type="text"
            value={ed.project.name}
            aria-label="Project name"
            autocomplete="off"
            spellcheck={false}
            ref={(el) => queueMicrotask(() => (el.focus(), el.select()))}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
              if (e.key === "Escape") {
                e.currentTarget.value = ed.project.name
                setRenaming(false)
              }
            }}
            onBlur={(e) => renaming() && rename(e.currentTarget)}
          />
        </Show>
      </div>
      <Show when={ed.loaded() && !ed.connected()}>
        <span class="status small muted">
          <i class="dot" />
          Reconnecting
        </span>
      </Show>
      <div class="row tight ed-actions">
        <IconButton icon="undo" label="Undo" tip="Undo (⌘Z)" onClick={() => ed.undo()} />
        <IconButton icon="redo" label="Redo" tip="Redo (⇧⌘Z)" onClick={() => ed.redo()} />
        <button
          class="btn export-btn"
          type="button"
          aria-haspopup="menu"
          aria-busy={busy()}
          aria-label={ed.exports.saving() ? "Saving" : running() ? `Exporting, ${Math.round(pct() * 100)}%` : "Export"}
          disabled={!ed.duration() || busy()}
          onClick={(e) => exportMenu(e.currentTarget)}
        >
          <span class="swap" data-on={busy() ? "" : undefined}>
            <span>Export <Icon name="down" /></span>
            <span class="export-run">
              <Show when={!ed.exports.saving()} fallback="Saving…">
                <span class="progress" style={{ "--value": pct() }}>
                  <i />
                </span>
                <span class="mono">{String(Math.round(pct() * 100)).padStart(3, " ")}%</span>
              </Show>
            </span>
          </span>
        </button>
      </div>
    </header>
  )
}