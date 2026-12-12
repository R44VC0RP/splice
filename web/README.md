# Splice web

The editor UI: Vite, SolidJS and TypeScript, styled with the Otto "Keys" kit
in `public/keys` (used as is). The server serves the build from `web/dist`.

```sh
bun install
bun run build                       # -> dist/
bunx tsc --noEmit
SPLICE_PORT=4740 bun run dev        # 127.0.0.1:5174, proxies /api (HTTP + WebSocket) to the server
```

## Layout

Dark only. Notes top left, the Program monitor top right (sized to fit its
picture), the Project panel bottom left, then the tools (V, C, H, Z), the
timeline (Premiere Pro's) and the audio meters. Ryan reviews and edits here and
leaves notes for the agent; the agent edits from its own OpenCode session with
the `splice` CLI, and its changes arrive live over the WebSocket. No scroll
bars are drawn anywhere: areas scroll with the wheel, trackpad and keys.

- `src/main.tsx`: routes `/` (projects) and `/p/:id` (editor).
- `src/editor/`: editor state (project store, WebSocket, ops, undo,
  selection, timeline settings), the Web Audio clock (`transport.ts`), the
  frame LRU and request queue (`frames.ts`), the layout, top bar and Program
  monitor.
- `src/modules.ts`: the module registry. A module can add panels (`upper`,
  `lower`, `timeline`, `meters`), track kinds, clip overlays, ruler and
  viewer overlays, timeline buttons, shortcuts and a per-project `setup`.
- `src/modules/`: the built-in modules, registered in `modules/index.ts`:
  project (Project panel), notes (N to write a note, drawing on the Program
  monitor, dictation, flags on the ruler), timeline, audio (playback,
  waveforms, meters), playback and editing keys. `edits.ts` plans Premiere's
  edits (overwrite, insert, ripple, razor) as one atomic batch of ops each,
  linked clips included; `menu.tsx` is the context menu and the small
  popovers.
- `src/app.css`: the editor's own parts. Dense sizes are tokens on `.editor`;
  the timeline's Premiere colours are the `--tl-*`, `--clip-*`, `--note`
  and `--meter-*` tokens.

## Playback and measuring it

Frames are fetched and decoded (`createImageBitmap`) in `src/editor/frameWorker.ts`: about 2 s
read ahead as JPEGs, 0.4 s decoded. One `requestAnimationFrame` loop (`src/editor/transport.ts`)
picks the frame heard at the next display refresh from the AudioContext clock and draws it;
the playhead, skimmer and timecode are written straight to the DOM.

Open a project with `?stats` for a readout in the viewer (frames shown per second, dropped,
late, longest gap, read-ahead, fetch and decode times, and blank canvas checks) and
`window.__spliceStats` in the page (`report()`, `watch`, `mutations`, `seek()`, `meter()` for the
output level after mute and solo).
`?stats=av` also taps the audio output to measure picture against sound on a fixture with a
white frame and a beep on every whole second, and counts clicks (`&click=0.06` sets the
sample-to-sample jump that counts as one).