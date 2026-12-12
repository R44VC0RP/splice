# splice-engine

Runtime render server for Splice (fframes 1.2.0, Skia on Metal).

## Build

```sh
cargo gc build --release
```

## Run

```sh
./target/release/splice-engine --port 4741
```

Binds `127.0.0.1:<port>` only.

## Endpoints

- `GET /health` -> `{"ok":true}`
- `POST /load` -> `{"dir":"<abs dir>","project":{...}}` -> `{"frames":N}`
- `GET /frame/<n>?scale=0.5&quality=80` -> `image/jpeg`
- `POST /export` -> `{"out":"<abs .mp4>","from":0,"to":N}` -> export status JSON
- `GET /export` -> `{"state":"idle"|"running"|"done"|"error","done":n,"total":n,"error"?:string}`