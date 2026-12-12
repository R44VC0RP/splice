# Splice Server

Bun HTTP + WebSocket server that owns Splice projects on disk, applies Premiere-style timeline operations atomically with per-author persistent undo/redo, imports media via ffmpeg/ffprobe (streaming multipart uploads up to 64 GiB), manages the LRU-bounded content-addressed preview frame cache, transcribes dictation via xAI Grok Voice Transcribe 2.0, and talks to the Rust render engine.

## Run

```bash
bun run server/src/main.ts
```

Environment variables:

- `SPLICE_PORT` — localhost port to bind (default `4740`, always bound to `127.0.0.1`)
- `SPLICE_HOME` — project root directory (default `~/Splice`)
- `SPLICE_ENGINE` — path to `splice-engine` binary (default `engine/target/release/splice-engine`)
- `SPLICE_WEB_DIST` — static UI build directory (default `web/dist`)
- `SPLICE_ALLOWED_HOSTS` — comma-separated extra allowed `Host`/`Origin` names alongside `127.0.0.1:<port>` and `localhost:<port>` (no extra hosts by default)
- `SPLICE_CACHE_MAX_BYTES` — per-project frame cache byte budget before LRU eviction (default `8589934592`, 8 GiB)
- `SPLICE_CACHE_ORPHAN_MS` — grace period in ms before unreferenced frame cache files are deleted (default `600000`, 10 min)
- `SPLICE_FILL_AHEAD_SEC` — cache filler window ahead of playhead in seconds (default `60`)
- `SPLICE_FILL_BEHIND_SEC` — cache filler window behind playhead in seconds (default `10`)
- `SPLICE_HISTORY_MAX` — maximum persisted undo/redo batches per author in `history.json` (default `200`)
- `XAI_API_KEY` — xAI API key for `POST /api/p/:id/transcribe` (returns 503 if unset)

## Typecheck

```bash
cd server && bunx tsc --noEmit
```

## Modules

Feature modules are registered in `server/src/modules.ts` (`timeline`, `audio`, `annotations`, `transcribe`). Each module registers `Op` handlers, validators, and HTTP routes without modifying core routing or the reducer.

- `timeline`: Premiere-style video (picture-only) and audio (sound-only) tracks, linked A/V clips (`Clip.link`), track `solo`/`hidden`/`locked`, automatic one-time migration of unlinked video-with-audio clips on load
- `audio`: audio proxy (AAC 256 kbps stereo 48 kHz, multi-stream mix) & peaks routes, audio-only `muted`/`solo`
- `annotations`: `POST/GET /api/p/:id/annotations/:aid/snapshot` (PNG)
- `transcribe`: `POST /api/p/:id/transcribe` (note dictation)