import type { Editor } from "../editor/state"
import { register, type Module } from "../modules"
import { audioModule } from "./audio"
import { cutsModule } from "./cuts"
import { notesModule } from "./notes"
import { projectModule } from "./project"
import { timelineModule } from "./timeline"

/** While skimming, playback starts where the skimmer is. */
function fromSkimmer(ed: Editor) {
  const s = ed.skim()
  if (s !== null && !ed.transport.playing()) ed.transport.seek(s)
}

/**
 * A key on the transport puts the viewer back on the playhead: the skimmer
 * hides until the pointer next moves.
 */
const key = (run: (ed: Editor) => void, skimStart = false) => (ed: Editor) => {
  if (skimStart) fromSkimmer(ed)
  ed.setSkim(null)
  run(ed)
}

// Transport keys, as in Premiere: Space, J/K/L, Left/Right one frame, Shift five, Shift+I/O to the marks, Home/End.
const playbackModule: Module = {
  name: "playback",
  shortcuts: [
    { keys: "space", run: key((ed) => ed.transport.toggle(), true) },
    { keys: "k", run: key((ed) => ed.transport.pause()) },
    { keys: "l", run: key((ed) => ed.transport.shuttle(1), true) },
    { keys: "j", run: key((ed) => ed.transport.shuttle(-1), true) },
    { keys: "arrowleft", run: key((ed) => ed.transport.step(-1)) },
    { keys: "arrowright", run: key((ed) => ed.transport.step(1)) },
    { keys: "shift+arrowleft", run: key((ed) => ed.transport.step(-5)) },
    { keys: "shift+arrowright", run: key((ed) => ed.transport.step(5)) },
    { keys: "shift+i", run: key((ed) => (ed.transport.pause(), ed.transport.seek(ed.marks().in ?? 0))) },
    { keys: "shift+o", run: key((ed) => (ed.transport.pause(), ed.transport.seek(ed.marks().out ?? Math.max(0, ed.duration() - 1)))) },
    { keys: "home", run: key((ed) => (ed.transport.pause(), ed.transport.seek(0))) },
    { keys: "end", run: key((ed) => (ed.transport.pause(), ed.transport.seek(Math.max(0, ed.duration() - 1)))) },
  ],
}

const editingModule: Module = {
  name: "editing",
  shortcuts: [
    { keys: "mod+z", run: (ed: Editor) => ed.undo() },
    { keys: ["mod+shift+z", "mod+y"], run: (ed: Editor) => ed.redo() },
    { keys: "escape", run: (ed: Editor) => ed.select(null) },
  ],
}

// Order matters for shortcuts: the first module whose shortcut matches wins, so
// a note being written (I, O, Cmd+Z, Esc, Enter) comes before the timeline and editing.
register(projectModule, notesModule, cutsModule, timelineModule, audioModule, playbackModule, editingModule)