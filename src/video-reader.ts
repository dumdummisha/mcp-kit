import { existsSync, statSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'

import { ToolError } from './errors.js'
import { describeImages, type IMediaSource, type IVisionRequest } from './image-reader.js'
import {
  createWorkDir,
  download,
  FFMPEG_NOT_FOUND_HINT,
  FFMPEG_PROGRAM,
  HTTP_URL,
  resolveLocalPath,
} from './media-files.js'
import { probeMedia } from './media-probe.js'
import { runSubprocess, stderrDetail } from './subprocess.js'
import { hasContent, removeTempPath } from './temp-file.js'

// A video described by a vision model from frames sampled across it, so the calling agent gets the answer without the
// frames in its context.

// A short video is sampled at MAX_FRAMES_PER_SECOND; a longer one spreads MAX_FRAMES over its length, down to
// MIN_FRAMES_PER_SECOND. One Haiku request takes 400 images, so 100 keeps a call well inside it (desktop's values,
// video-reader.service.ts).
export const MAX_FRAMES = 100
export const MAX_FRAMES_PER_SECOND = 10
const MIN_FRAMES_PER_SECOND = 1
export const MAX_VIDEO_DURATION_SECONDS = MAX_FRAMES / MIN_FRAMES_PER_SECOND
// Full-size frames made a ten-frame vision call time out in desktop, so frames are scaled to this width.
const FRAME_WIDTH = 640
// ffmpeg's -q:v scale runs from 2 (best) to 31 (worst).
const FRAME_QUALITY = 4
// Desktop's bound for one ffprobe or ffmpeg run (video-reader.service.ts).
const FFMPEG_TIMEOUT_MS = 60_000
// The container a downloaded video is written as when its URL names none (desktop's choice).
const DEFAULT_VIDEO_EXTENSION = '.mp4'

export const DEFAULT_VIDEO_PROMPT =
  'These frames are sampled in chronological order from a short video. Describe ' +
  'what happens across the video as a sequence: the setting, any subjects, and ' +
  'how things change from the early to the late frames. Note any visible text.'

export interface IVideoReading {
  readonly source: string
  readonly durationSeconds: number
  readonly frameCount: number
  readonly model: string
  readonly reply: string
}

// The video at a path or URL. A download and every frame live in one private temporary folder, removed with it.
export const readVideo = ({ source, directory, ...request }: IVisionRequest & IMediaSource): Promise<IVideoReading> =>
  readSource(source, request, (workDir) =>
    HTTP_URL.test(source) ? downloadVideo(source, workDir, request.signal) : localVideo(source, directory)
  )

// Video bytes a caller already holds, with the extension of their container: written to the private temporary folder
// the frames go to and removed with it, so the bytes never persist. `source` names where they came from in the result.
export const readVideoBytes = (
  bytes: Uint8Array,
  extension: string,
  { source, ...request }: IVisionRequest & { readonly source: string }
): Promise<IVideoReading> => readSource(source, request, (workDir) => writeSource(workDir, bytes, extension))

const readSource = async (
  source: string,
  request: IVisionRequest,
  resolveVideo: (workDir: string) => string | Promise<string>
): Promise<IVideoReading> => {
  const { model, signal, onProgress } = request
  const workDir = createWorkDir('mcp-kit-video')

  try {
    onProgress?.('Resolving video source...')

    const videoPath = await resolveVideo(workDir)
    const duration = await probeDuration(videoPath, signal)

    if (duration > MAX_VIDEO_DURATION_SECONDS) {
      throw new ToolError(
        `Video is ${duration.toFixed(1)}s long, which exceeds the ${MAX_VIDEO_DURATION_SECONDS}s limit for a video read.`,
        'VALIDATION_ERROR'
      )
    }

    const timestamps = sampleTimestamps(duration)
    const framePaths = await extractFrames(videoPath, timestamps, workDir, signal, onProgress)

    onProgress?.(`Sending ${framePaths.length} frames to ${model}...`)

    const reply = await describeImages(
      framePaths,
      { ...request, prompt: framesPrompt(request.prompt, duration, timestamps), onProgress: undefined },
      workDir
    )

    return { source, durationSeconds: duration, frameCount: framePaths.length, model, reply }
  } finally {
    removeTempPath(workDir)
  }
}

const writeSource = (workDir: string, bytes: Uint8Array, extension: string): string => {
  const path = join(workDir, `source${extension}`)
  writeFileSync(path, bytes)

  return path
}

const downloadVideo = async (url: string, workDir: string, signal: AbortSignal | undefined): Promise<string> => {
  const { buffer, extension } = await download(url, 'Video', signal, videoExtension)

  return writeSource(workDir, buffer, extension)
}

const videoExtension = (url: string): string => extname(new URL(url).pathname).toLowerCase() || DEFAULT_VIDEO_EXTENSION

const localVideo = (source: string, directory: string | undefined): string => {
  const absolute = resolveLocalPath(source, directory)

  if (!existsSync(absolute) || !statSync(absolute).isFile()) {
    throw new ToolError(`Video not found: "${absolute}".`, 'NOT_FOUND')
  }

  return absolute
}

const probeDuration = async (videoPath: string, signal: AbortSignal | undefined): Promise<number> => {
  const { format } = await probeMedia(videoPath, FFMPEG_TIMEOUT_MS, signal)
  const duration = Number.parseFloat(format.duration ?? '')

  if (!Number.isFinite(duration) || duration <= 0) {
    throw new ToolError(
      `Could not determine a valid duration for the video (got "${format.duration ?? ''}").`,
      'VALIDATION_ERROR'
    )
  }

  return duration
}

// Bin centres, so no frame lands on the final timestamp, which may be past the last decodable frame.
const sampleTimestamps = (duration: number): number[] => {
  const count = Math.min(MAX_FRAMES, Math.max(1, Math.ceil(duration * MAX_FRAMES_PER_SECOND)))
  const interval = duration / count

  return Array.from({ length: count }, (_, index) => Number((interval * (index + 0.5)).toFixed(3)))
}

const extractFrames = async (
  videoPath: string,
  timestamps: readonly number[],
  workDir: string,
  signal: AbortSignal | undefined,
  onProgress: ((message: string) => void) | undefined
): Promise<string[]> => {
  const paths: string[] = []

  for (const [index, timestamp] of timestamps.entries()) {
    onProgress?.(`Extracting frame ${index + 1}/${timestamps.length}...`)
    const framePath = join(workDir, `frame-${String(index + 1).padStart(3, '0')}.jpg`)

    const { exitCode, stderr } = await runSubprocess({
      command: FFMPEG_PROGRAM,
      // -ss before -i is ffmpeg's fast input seek.
      args: [
        '-v',
        'error',
        '-ss',
        timestamp.toString(),
        '-i',
        videoPath,
        '-frames:v',
        '1',
        '-vf',
        `scale=${FRAME_WIDTH}:-1`,
        '-q:v',
        FRAME_QUALITY.toString(),
        '-y',
        framePath,
      ],
      timeoutMs: FFMPEG_TIMEOUT_MS,
      label: FFMPEG_PROGRAM,
      notFoundHint: FFMPEG_NOT_FOUND_HINT,
      signal,
    })

    if (exitCode !== 0 || !hasContent(framePath)) {
      throw new ToolError(
        `ffmpeg failed to extract frame at ${timestamp}s. ${stderrDetail(stderr)}`,
        'EXTERNAL_API_ERROR'
      )
    }

    paths.push(framePath)
  }

  return paths
}

const framesPrompt = (basePrompt: string, duration: number, timestamps: readonly number[]): string => {
  const timeline = timestamps.map((timestamp, index) => `frame ${index + 1} @ ${timestamp.toFixed(1)}s`).join(', ')

  return (
    `${basePrompt}\n\n` +
    `Context: ${timestamps.length} frames from a ${duration.toFixed(1)}s video, attached in chronological order ` +
    `(${timeline}).`
  )
}
