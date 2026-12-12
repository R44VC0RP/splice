# Splice

A web video editor where a person and an OpenCode agent edit the same timeline
live. Every preview frame and the final export are rendered by fframes, so the
preview is the final picture at lower resolution.

## Layout

| Folder | What | Stack |
| --- | --- | --- |
| `shared/` | Types for the project, operations and wire protocol (`types.ts` is the contract) | TypeScript |
| `engine/` | Render engine: loads a project, renders any frame to JPEG, exports mp4 | Rust, fframes 1.2.0, Skia on Metal |
| `server/` | Owns projects, applies operations, imports media, keeps the frame cache, talks to the engine and to OpenCode | Bun, TypeScript |
| `web/` | The editor UI | Vite, SolidJS, TypeScript, Otto "Keys" kit in `web/public/keys` |
| `cli/` | `splice` command the agent uses to read and edit a project | Bun, TypeScript |

## Rules of the design

1. The server owns the project. Nothing else writes `project.json`.
2. Every change is an operation (`Op` in `shared/types.ts`) posted with an
   author (`ryan` or `agent`). The server applies a batch atomically, bumps
   `rev`, appends to `oplog.jsonl` and broadcasts the whole new project to every
   client over the WebSocket. Clients never apply ops themselves; while
   dragging they show a local preview and post the op on release.
3. Undo is per author: undoing reverts that author's latest batch only.
4. All timeline positions and lengths are integer frames at the project fps.
5. Frames come only from the engine. The server caches each rendered JPEG on
   disk under a key that hashes everything visible in that frame, so an edit
   only invalidates the frames it changes. The UI shows which frames are cached.
6. Audio plays in the browser with Web Audio from per-media audio proxies, using
   the same gain and fades the engine uses for export.
7. Tracks work as in Premiere Pro. A clip on a video track is picture only and
   never sounds; a clip on an audio track is sound only (its media may be a
   video file with audio). Dropping a video that has audio makes two clips with
   the same `link` id, one on a video track and one on an audio track; clients
   apply moves, trims, cuts and deletes to both unless told otherwise. `muted`
   and `solo` affect sound only, `hidden` hides a video track's picture, and
   the server rejects clip ops on a `locked` track.
8. Features are modules. A module adds ops, server routes, CLI commands, track
   types and UI panels through the registries (`server/src/modules.ts`,
   `web/src/modules.ts`) without editing the core. Timeline, audio and
   annotations are the first modules.

## Projects on disk

`~/Splice/<project id>/`: `project.json`, `oplog.jsonl`, `media/` (originals),
`proxies/` (audio proxies, peaks, thumbnails), `cache/frames/` (JPEGs),
`annotations/` (frame snapshots), `AGENTS.md` (instructions for an agent working
in that folder with the `splice` CLI). There is no agent chat in the editor.

## Ports

Server `127.0.0.1:4740` (serves the built UI and `/api`). The server starts the
engine on a free localhost port. Never bind to `0.0.0.0`.

## Server API

- `GET /api/projects`, `POST /api/projects {name?}`
- `GET /api/p/:id` gives `{ project }`
- `POST /api/p/:id/ops {author, ops}` gives `{ project }` or 400 `{ error }`
- `POST /api/p/:id/undo {author}`, `POST /api/p/:id/redo {author}`
- `POST /api/p/:id/media` multipart upload (field `file`, repeated), or JSON `{path}` to import a local file
- `GET /api/p/:id/media/:mid/audio` browser-playable audio proxy, `/peaks` waveform JSON, `/thumb?frame=N` JPEG
- `GET /api/p/:id/frame/:n` JPEG of timeline frame n at preview size (renders on a cache miss)
- `POST /api/p/:id/export {range?}` starts a final render, `GET /api/p/:id/export` gives its status
- `POST /api/p/:id/transcribe` audio body, gives `{ text }` (dictation)
- `WS /api/p/:id/ws` messages are `ServerMsg` and `ClientMsg` in `shared/types.ts`

## Engine API (localhost HTTP, started by the server)

- `POST /load {dir, project}` gives `{ frames }`
- `GET /frame/:n?scale=0.5&quality=80` JPEG
- `POST /export {out, from?, to?}` starts a job, `GET /export` gives `{ state, done, total, error? }`
- `GET /health`

## Working here

- Rust builds go through cargo-gc: `cargo gc build --release`.
- Commit only your own folder's files; the coordinator serialises commits.
- No test files unless asked. Verify by running the real thing.