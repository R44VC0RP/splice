import fs from "node:fs"
import path from "node:path"
import { NotFoundError, OpError } from "../errors"
import { AUDIO_PROXY_VERSION, ensureAudioProxyCurrent } from "../media"
import type { ServerModule } from "./types"

function parseRangeHeader(rangeHeader: string, size: number): { start: number; end: number } | null {
  const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/)
  if (!match) return null
  const [, startStr, endStr] = match
  if (startStr === "" && endStr === "") return null

  let start: number
  let end: number

  if (startStr === "") {
    const suffix = Number.parseInt(endStr, 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number.parseInt(startStr, 10)
    end = endStr === "" ? size - 1 : Number.parseInt(endStr, 10)
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (start < 0 || start >= size || start > end) return null
  end = Math.min(end, size - 1)
  return { start, end }
}

export const audioModule: ServerModule = {
  name: "audio",
  cli: ["gain", "fade", "mute"],
  validate(_prev, next, op) {
    if (op.op === "clip.add" || op.op === "clip.set") {
      const id = op.op === "clip.add" ? op.clip.id : op.id
      const clip = next.clips.find((c) => c.id === id)
      if (clip) {
        if (!Number.isFinite(clip.gain)) {
          throw new OpError(`clip.gain must be finite`)
        }
        if (clip.fadeIn < 0 || clip.fadeOut < 0) {
          throw new OpError(`Clip fade lengths cannot be negative`)
        }
      }
    } else if (op.op === "track.add" || op.op === "track.set") {
      const id = op.op === "track.add" ? op.track.id : op.id
      const track = next.tracks.find((t) => t.id === id)
      if (track && !Number.isFinite(track.gain)) {
        throw new OpError(`track.gain must be finite`)
      }
    }
  },
  routes: [
    {
      method: "GET",
      pattern: "/api/p/:id/media/:mid/audio",
      async handler({ req, params, server }) {
        const project = await server.getProject(params.id)
        const media = project.media.find((m) => m.id === params.mid)
        if (!media) throw new NotFoundError(`Unknown media id "${params.mid}"`)
        if (!media.hasAudio) throw new NotFoundError(`Media "${params.mid}" has no audio proxy`)

        const proxyPath = await ensureAudioProxyCurrent(server.projectDir(params.id), media)
        if (!fs.existsSync(proxyPath)) {
          throw new NotFoundError(`Audio proxy missing for media "${params.mid}"`)
        }

        const file = Bun.file(proxyPath)
        const size = file.size
        const stat = fs.statSync(proxyPath)
        const etag = `"v${AUDIO_PROXY_VERSION}-${size}-${Math.round(stat.mtimeMs)}"`
        const rangeHeader = req.headers.get("range")

        if (rangeHeader) {
          const parsed = parseRangeHeader(rangeHeader, size)
          if (!parsed) {
            return new Response(null, {
              status: 416,
              headers: {
                "Content-Range": `bytes */${size}`,
                "Accept-Ranges": "bytes",
              },
            })
          }
          const { start, end } = parsed
          const chunk = file.slice(start, end + 1)
          return new Response(chunk, {
            status: 206,
            headers: {
              "Content-Type": "audio/mp4",
              "Accept-Ranges": "bytes",
              "Content-Range": `bytes ${start}-${end}/${size}`,
              "Content-Length": String(end - start + 1),
              ETag: etag,
              "Cache-Control": "private, max-age=0, must-revalidate",
            },
          })
        }

        return new Response(file, {
          status: 200,
          headers: {
            "Content-Type": "audio/mp4",
            "Accept-Ranges": "bytes",
            "Content-Length": String(size),
            ETag: etag,
            "Cache-Control": "private, max-age=0, must-revalidate",
          },
        })
      },
    },
    {
      method: "GET",
      pattern: "/api/p/:id/media/:mid/peaks",
      async handler({ params, server }) {
        const project = await server.getProject(params.id)
        const media = project.media.find((m) => m.id === params.mid)
        if (!media) throw new NotFoundError(`Unknown media id "${params.mid}"`)
        if (!media.hasAudio) throw new NotFoundError(`Media "${params.mid}" has no waveform peaks`)

        await ensureAudioProxyCurrent(server.projectDir(params.id), media)
        const peaksPath = path.join(server.projectDir(params.id), "proxies", `${media.id}.peaks.json`)
        if (!fs.existsSync(peaksPath)) {
          throw new NotFoundError(`Waveform peaks missing for media "${params.mid}"`)
        }

        return new Response(Bun.file(peaksPath), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "private, max-age=0, must-revalidate",
          },
        })
      },
    },
  ],
}