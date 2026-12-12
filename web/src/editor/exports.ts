import { createSignal } from "solid-js"
import type { ServerMsg } from "../../../shared/types"
import { json } from "../api"
import { toast } from "../kit"

type ExportState = Omit<Extract<ServerMsg, { type: "export" }>, "type"> & { lastFile?: string }
type Target = FileSystemFileHandle | "download"

declare global {
  interface Window {
    showSaveFilePicker?(options: {
      id: string
      suggestedName: string
      types: { description: string; accept: Record<string, string[]> }[]
      excludeAcceptAllOption: boolean
    }): Promise<FileSystemFileHandle>
  }
}

// The picker must run in the click handler, before starting the server render.
async function pickTarget(name: string): Promise<Target | undefined> {
  if (!window.showSaveFilePicker) return "download"
  const stem = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").trim().replace(/\.mp4$/i, "")
  try {
    return await window.showSaveFilePicker({
      id: "splice-export",
      suggestedName: `${stem || "Export"}.mp4`,
      types: [{ description: "MP4 video", accept: { "video/mp4": [".mp4"] } }],
      excludeAcceptAllOption: true,
    })
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") return
    throw e
  }
}

export function createExports(id: string) {
  const url = `/api/p/${encodeURIComponent(id)}/export`
  const [status, setStatus] = createSignal<ExportState>({ state: "idle", done: 0, total: 0 })
  const [lastFile, setLastFile] = createSignal<string>()
  const [saving, setSaving] = createSignal(false)
  let starting = false
  // Progress is shared with every tab and the CLI. Only this tab's own job
  // may write to the file its user picked.
  let pending: { path: string; target: Target } | undefined

  async function save(file: string, target: Target) {
    const href = `${url}s/${encodeURIComponent(file)}`
    if (target === "download") {
      const link = document.createElement("a")
      link.href = href
      link.download = file
      link.click()
      return
    }
    setSaving(true)
    try {
      const response = await fetch(href)
      if (!response.ok || !response.body) throw new Error("Export unavailable")
      await response.body.pipeTo(await target.createWritable())
      toast(`Saved ${target.name}`)
    } catch (e) {
      toast(`Couldn’t save ${target.name}: ${e instanceof Error ? e.message : e}`)
    } finally {
      setSaving(false)
    }
  }

  function receive(next: ExportState) {
    const prev = status()
    setStatus(next)
    if (next.lastFile) setLastFile(next.lastFile)
    if (next.state !== "done" && next.state !== "error") return
    const target = pending && pending.path === next.path ? pending.target : undefined
    if (target) pending = undefined
    const notify = prev.state === "running" && prev.path === next.path
    if (next.state === "error") {
      if (notify || target) toast(next.error ?? "Export failed")
      return
    }
    const file = next.path?.split("/").pop()
    if (file) setLastFile(file)
    if (file && target) void save(file, target)
    else if (notify && !starting) toast(next.path ? `Exported to ${next.path}` : "Export finished")
  }

  async function start(where: "device" | "project" | "last", name: string) {
    if (starting || saving() || status().state === "running") return
    starting = true
    try {
      const last = lastFile()
      const target = where === "project" ? undefined : await pickTarget(name)
      if (where !== "project" && !target) return
      if (where === "last") {
        if (last && target) await save(last, target)
        return
      }
      const job = await json<ExportState>(url, { method: "POST", body: {} })
      if (target && job.path) pending = { path: job.path, target }
      // The WebSocket can beat the POST response, even to completion.
      receive(job.path && status().path === job.path ? status() : job)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    } finally {
      starting = false
    }
  }

  function load() {
    const initial = status()
    void json<ExportState>(url).then((s) => {
      if (status() === initial) receive(s)
    }).catch(() => {})
  }

  return { status, saving, lastFile, start, load, receive }
}
