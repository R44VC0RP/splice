import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createProject, listProjects, type ProjectSummary } from "./api"
import { initKeys, toast, typingIn } from "./kit"
import { navigate } from "./router"

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" })

function ago(ms?: number) {
  if (!ms) return ""
  const s = Math.round((ms - Date.now()) / 1000)
  const a = Math.abs(s)
  if (a < 45) return "Just now"
  if (a < 3600) return rtf.format(Math.round(s / 60), "minute")
  if (a < 86400) return rtf.format(Math.round(s / 3600), "hour")
  if (a < 86400 * 7) return rtf.format(Math.round(s / 86400), "day")
  return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })
}

export function Projects() {
  const [list, setList] = createSignal<ProjectSummary[] | null>(null)
  const [failed, setFailed] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  let root!: HTMLDivElement

  async function load() {
    try {
      setList(await listProjects())
      setFailed(false)
    } catch {
      setFailed(true)
      setList([])
    }
  }

  async function create() {
    if (busy()) return
    setBusy(true)
    try {
      const p = await createProject()
      navigate(`/p/${p.id}`)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  function onKey(e: KeyboardEvent) {
    if (typingIn(e)) return
    // N, or Cmd/Ctrl+N where the browser lets a page have it (installed windows)
    if (e.key.toLowerCase() === "n" && !e.altKey && !e.shiftKey) {
      e.preventDefault()
      void create()
    }
  }

  onMount(() => {
    document.title = "Splice"
    void load()
    initKeys(root)
    window.addEventListener("keydown", onKey)
    window.addEventListener("focus", load)
  })
  onCleanup(() => {
    window.removeEventListener("keydown", onKey)
    window.removeEventListener("focus", load)
  })

  return (
    <div class="page projects" ref={root}>
      <header class="top">
        <h1>Projects</h1>
        <div class="row tight">
          <button class="btn primary lg" type="button" data-loading={busy() ? "" : undefined} onClick={create} data-tip="New project (N)">
            <span class="label">New project</span>
          </button>
        </div>
      </header>
      <main>
        <Show when={list()} fallback={<div class="skeleton" style={{ height: "40px" }} />}>
          {(rows) => (
            <Show when={rows().length} fallback={<p class="muted small">{failed() ? "Can't reach the Splice server" : "No projects yet"}</p>}>
              <ul class="list project-list">
                <For each={rows()}>
                  {(p) => (
                    <li>
                      <a
                        class="project-row"
                        href={`/p/${p.id}`}
                        onClick={(e) => {
                          if (e.metaKey || e.ctrlKey || e.shiftKey) return
                          e.preventDefault()
                          navigate(`/p/${p.id}`)
                        }}
                      >
                        <span class="project-name">{p.name}</span>
                        <span class="muted small">{ago(p.changed)}</span>
                      </a>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          )}
        </Show>
      </main>
    </div>
  )
}