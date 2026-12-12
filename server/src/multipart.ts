import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { OpError } from "./errors"

export interface StreamedFilePart {
  fieldName: string
  filename: string
  tempPath: string
  bytes: number
}

function extractBoundary(contentType: string): string | null {
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i)
  return match ? (match[1] ?? match[2] ?? null) : null
}

function parseContentDisposition(header: string): { name?: string; filename?: string } {
  const nameMatch = header.match(/;\s*name="([^"]*)"/i)
  let filename: string | undefined
  const fnStarMatch = header.match(/;\s*filename\*=(?:UTF-8''|utf-8'')([^;\s]+)/i)
  if (fnStarMatch) {
    try {
      filename = decodeURIComponent(fnStarMatch[1])
    } catch {
      filename = fnStarMatch[1]
    }
  } else {
    const fnMatch = header.match(/;\s*filename="([^"]*)"/i)
    if (fnMatch) filename = fnMatch[1]
  }
  return { name: nameMatch?.[1], filename }
}

/**
 * Stream a multipart/form-data request body straight to temp files on disk
 * without buffering the full upload in memory.
 */
export async function streamMultipartFiles(
  req: Request,
  tempDir: string,
  targetField = "file",
): Promise<StreamedFilePart[]> {
  const ct = req.headers.get("content-type") ?? ""
  const boundary = extractBoundary(ct)
  if (!boundary) {
    throw new OpError("Missing multipart boundary in Content-Type header")
  }
  if (!req.body) {
    throw new OpError("Empty multipart request body")
  }

  fs.mkdirSync(tempDir, { recursive: true })

  const delimFirst = Buffer.from(`--${boundary}`)
  const delimNext = Buffer.from(`\r\n--${boundary}`)
  const headerEndSeq = Buffer.from("\r\n\r\n")
  const keepTail = delimNext.length + 4 // safe overlap window so boundaries split across chunks are matched

  const reader = req.body.getReader()
  const parts: StreamedFilePart[] = []

  type State = "preamble" | "headers" | "body" | "done"
  let state: State = "preamble"
  let buf: Buffer = Buffer.alloc(0)

  let curFd: number | null = null
  let curPart: StreamedFilePart | null = null

  const closeCurrentPart = () => {
    if (curFd !== null) {
      fs.closeSync(curFd)
      curFd = null
    }
    if (curPart) {
      parts.push(curPart)
      curPart = null
    }
  }

  const cleanupAll = () => {
    if (curFd !== null) {
      try {
        fs.closeSync(curFd)
      } catch {}
      curFd = null
    }
    if (curPart) {
      try {
        fs.unlinkSync(curPart.tempPath)
      } catch {}
      curPart = null
    }
    for (const p of parts) {
      try {
        fs.unlinkSync(p.tempPath)
      } catch {}
    }
  }

  try {
    while (state !== "done") {
      const { done, value } = await reader.read()
      if (value && value.byteLength > 0) {
        buf = buf.length === 0 ? Buffer.from(value) : Buffer.concat([buf, Buffer.from(value)])
      }

      // Process as much of `buf` as possible
      let progress = true
      while (progress) {
        if ((state as State) === "done") break
        progress = false

        if (state === "preamble") {
          const idx = buf.indexOf(delimFirst)
          if (idx === -1) {
            if (done) throw new OpError("Malformed multipart body: boundary not found")
            if (buf.length > keepTail) {
              buf = buf.subarray(buf.length - keepTail)
            }
            break
          }
          const after = idx + delimFirst.length
          if (buf.length < after + 2) {
            if (done) throw new OpError("Truncated multipart body")
            break
          }
          if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
            // Immediate "--" closing boundary (empty form)
            state = "done"
            break
          }
          if (buf[after] === 0x0d && buf[after + 1] === 0x0a) {
            buf = buf.subarray(after + 2)
            state = "headers"
            progress = true
          } else {
            throw new OpError("Malformed multipart boundary line")
          }
        } else if (state === "headers") {
          const endIdx = buf.indexOf(headerEndSeq)
          if (endIdx === -1) {
            if (buf.length > 64 * 1024) {
              throw new OpError("Multipart part headers too large")
            }
            if (done) throw new OpError("Truncated multipart headers")
            break
          }
          const rawHeaders = buf.subarray(0, endIdx).toString("utf8")
          buf = buf.subarray(endIdx + 4)

          let disposition = ""
          for (const line of rawHeaders.split("\r\n")) {
            const colon = line.indexOf(":")
            if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === "content-disposition") {
              disposition = line.slice(colon + 1).trim()
            }
          }

          const { name, filename } = parseContentDisposition(disposition)
          if (name === targetField && filename !== undefined) {
            const tempPath = path.join(tempDir, `.upload-${crypto.randomBytes(8).toString("hex")}.tmp`)
            curFd = fs.openSync(tempPath, "w")
            curPart = {
              fieldName: name,
              filename: path.basename(filename || "upload.bin"),
              tempPath,
              bytes: 0,
            }
          }
          state = "body"
          progress = true
        } else if (state === "body") {
          const bIdx = buf.indexOf(delimNext)
          if (bIdx !== -1) {
            // Flush bytes before boundary
            if (bIdx > 0 && curFd !== null && curPart) {
              fs.writeSync(curFd, buf, 0, bIdx)
              curPart.bytes += bIdx
            }
            closeCurrentPart()

            const after = bIdx + delimNext.length
            if (buf.length < after + 2) {
              if (done) {
                state = "done"
                break
              }
              // Keep from boundary start so next chunk finishes the 2-byte trailer
              buf = buf.subarray(bIdx)
              // Re-enter with curFd=null (already closed), write nothing next time
              break
            }
            if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
              state = "done"
              break
            }
            if (buf[after] === 0x0d && buf[after + 1] === 0x0a) {
              buf = buf.subarray(after + 2)
              state = "headers"
              progress = true
            } else {
              throw new OpError("Malformed multipart closing delimiter")
            }
          } else {
            if (done) {
              throw new OpError("Truncated multipart body: missing closing boundary")
            }
            // Safely flush everything except the tail overlap window
            if (buf.length > keepTail) {
              const flushLen = buf.length - keepTail
              if (curFd !== null && curPart) {
                fs.writeSync(curFd, buf, 0, flushLen)
                curPart.bytes += flushLen
              }
              buf = buf.subarray(flushLen)
            }
            break
          }
        }
      }

      if (done && state !== "done") {
        throw new OpError("Unexpected EOF in multipart upload")
      }
    }

    return parts
  } catch (err) {
    cleanupAll()
    throw err
  } finally {
    try {
      reader.releaseLock()
    } catch {}
  }
}