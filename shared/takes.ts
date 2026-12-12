import type { Motion, Op, Project } from "./types"

/** Layers with the same note and take name form a single treatment. Choosing
 * one is an ordinary, undoable batch; every renderer just sees visibility. */
export function chooseTake(p: Project, note: string, name: string | null): Op[] {
  const ops: Op[] = []
  for (const m of p.motion ?? []) {
    if (!m.take || m.note !== note) continue
    const hidden = m.take !== name
    if (!!m.hidden !== hidden) ops.push({ op: "motion.set", id: m.id, patch: { hidden } })
  }
  return ops
}

export function takes(p: Project) {
  const groups = new Map<string, Map<string, Motion[]>>()
  for (const m of p.motion ?? []) {
    if (!m.note || !m.take) continue
    if (!groups.has(m.note)) groups.set(m.note, new Map())
    const options = groups.get(m.note)!
    if (!options.has(m.take)) options.set(m.take, [])
    options.get(m.take)!.push(m)
  }
  return groups
}

/** Isolated scene for rendering an option without changing the edit. */
export function withTake(p: Project, note: string, name: string): Project {
  return {
    ...p,
    motion: p.motion?.map((m) => m.note === note && m.take ? { ...m, hidden: m.take !== name } : m),
  }
}
