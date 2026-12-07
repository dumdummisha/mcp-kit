import { mkdirSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import { ToolError } from './errors.js'
import { fetchWithDeadline, statusErrorCode } from './http.js'
import { PRIVATE_DIRECTORY_MODE } from './private-files.js'
import { tempPath } from './temp-file.js'

// Where the media readers (image-reader.ts, video-reader.ts) get their files from, a download or a local path, the
// work directory they use, and the ffmpeg both run.

// Desktop's bounds for a media download (media-files.utils.ts), kept as they were.
const DOWNLOAD_TIMEOUT_MS = { Image: 30_000, Video: 60_000 }
// Many image hosts reject a request without a User-Agent (Wikimedia returns 400).
const DOWNLOAD_USER_AGENT = 'mcp-kit-media-reader/1.0'

export const HTTP_URL = /^https?:\/\//u

export const FFMPEG_PROGRAM = 'ffmpeg'
export const FFMPEG_NOT_FOUND_HINT = 'Install ffmpeg (https://ffmpeg.org) and put it on the PATH.'

export type MediaKind = keyof typeof DOWNLOAD_TIMEOUT_MS

// A relative path is relative to the folder the caller names: MCP gives a tool call no folder of its own, and the
// server's working directory is whatever its client started it in. Without a folder only absolute paths are taken.
export const resolveLocalPath = (path: string, directory: string | undefined): string => {
  if (isAbsolute(path)) {
    return path
  }

  if (directory === undefined) {
    throw new ToolError(`"${path}" is a relative path; pass the absolute path of the file.`, 'VALIDATION_ERROR')
  }

  return resolve(directory, path)
}

// The bytes at a URL and the file extension `toExtension` gives them from the URL and the response's content type. Every
// message names the URL as downloadLabel gives it, and `toExtension` gets that form too, since its errors name it.
export const download = (
  url: string,
  kind: MediaKind,
  signal: AbortSignal | undefined,
  toExtension: (url: string, contentType: string | null) => string
): Promise<{ buffer: Buffer; extension: string }> => {
  const named = downloadLabel(url, kind)

  return fetchWithDeadline(
    url,
    { redirect: 'follow', headers: { 'User-Agent': DOWNLOAD_USER_AGENT } },
    { label: `${kind} download from "${named}"`, timeoutMs: DOWNLOAD_TIMEOUT_MS[kind], signal },
    async (response) => {
      if (!response.ok) {
        throw new ToolError(
          `${kind} host returned ${response.status} ${response.statusText} for "${named}".`,
          statusErrorCode(response.status)
        )
      }

      const extension = toExtension(named, response.headers.get('content-type'))
      const buffer = Buffer.from(await response.arrayBuffer())

      if (buffer.length === 0) {
        throw new ToolError(`Downloaded ${kind.toLowerCase()} from "${named}" was empty.`, 'EXTERNAL_API_ERROR')
      }

      return { buffer, extension }
    }
  )
}

// The URL a download's messages name: without the query string and fragment, where a signed URL carries its
// credentials, and without any user info, since the message reaches the calling model. A redirect is named by the URL
// the caller gave, in this form. A URL that does not parse is refused without quoting it, for the same reason.
const downloadLabel = (url: string, kind: MediaKind): string => {
  const parsed = URL.parse(url)

  if (parsed === null) {
    throw new ToolError(`${kind} download URL is not a valid URL.`, 'VALIDATION_ERROR')
  }

  return `${parsed.origin}${parsed.pathname}`
}

// A fresh folder in the system's temporary folder, readable by the user only, since what goes in it (an attachment, the
// frames of a video) may be private. The caller removes it with removeTempPath.
export const createWorkDir = (prefix: string): string => {
  const dir = tempPath(prefix)
  mkdirSync(dir, { mode: PRIVATE_DIRECTORY_MODE })

  return dir
}
