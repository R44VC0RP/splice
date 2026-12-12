import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { OpError, ServiceUnavailableError } from "../errors"
import type { ServerModule } from "./types"

async function convertToWav16kMono(inputBytes: Uint8Array): Promise<Uint8Array> {
  const tmpId = crypto.randomBytes(6).toString("hex")
  const inPath = path.join(os.tmpdir(), `splice-stt-in-${tmpId}.bin`)
  const outPath = path.join(os.tmpdir(), `splice-stt-out-${tmpId}.wav`)

  try {
    fs.writeFileSync(inPath, inputBytes)
    const proc = Bun.spawn(
      [
        "ffmpeg",
        "-v",
        "error",
        "-y",
        "-i",
        inPath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        outPath,
      ],
      { stdout: "ignore", stderr: "pipe" },
    )
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
    if (code !== 0 || !fs.existsSync(outPath)) {
      throw new OpError(`Failed to decode audio input: ${stderr.trim() || `ffmpeg exit ${code}`}`)
    }
    return new Uint8Array(fs.readFileSync(outPath))
  } finally {
    try {
      fs.unlinkSync(inPath)
    } catch {}
    try {
      fs.unlinkSync(outPath)
    } catch {}
  }
}

export const agentModule: ServerModule = {
  name: "transcribe",
  routes: [
    {
      method: "POST",
      pattern: "/api/p/:id/transcribe",
      async handler({ req, params, server }) {
        await server.getProject(params.id)

        const apiKey = process.env.XAI_API_KEY?.trim()
        if (!apiKey) {
          return Response.json({ error: "XAI_API_KEY is not set" }, { status: 503 })
        }

        const rawBytes = new Uint8Array(await req.arrayBuffer())
        if (rawBytes.length === 0) {
          throw new OpError("Empty audio body")
        }

        const wavBytes = await convertToWav16kMono(rawBytes)

        // Keep `file` last in the multipart body per xAI Grok Voice Transcribe 2.0 requirements.
        const form = new FormData()
        form.append("model", "grok-voice-transcribe-2.0")
        form.append("format", "false")
        form.append("filler_words", "true")
        form.append("file", new File([Buffer.from(wavBytes)], "dictation.wav", { type: "audio/wav" }))

        let res: Response
        try {
          res = await fetch("https://api.x.ai/v1/stt", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
            },
            body: form,
          })
        } catch (err) {
          throw new ServiceUnavailableError(
            `xAI transcription request failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }

        const bodyText = await res.text()
        if (!res.ok) {
          throw new ServiceUnavailableError(
            `xAI transcription failed (${res.status}): ${bodyText.slice(0, 300)}`,
          )
        }

        let data: { text?: string; words?: Array<{ text?: string }> }
        try {
          data = JSON.parse(bodyText) as { text?: string; words?: Array<{ text?: string }> }
        } catch {
          throw new ServiceUnavailableError("xAI transcription returned invalid JSON")
        }

        const text =
          typeof data.text === "string"
            ? data.text.trim()
            : Array.isArray(data.words)
              ? data.words
                  .map((w) => w.text ?? "")
                  .join(" ")
                  .trim()
              : ""

        return Response.json({ text })
      },
    },
  ],
}