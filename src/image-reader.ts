import { existsSync, statSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'

import { ToolError } from './errors.js'
import { readImageMetadata } from './image-metadata.js'
import {
  createWorkDir,
  download,
  FFMPEG_NOT_FOUND_HINT,
  FFMPEG_PROGRAM,
  HTTP_URL,
  resolveLocalPath,
} from './media-files.js'
import { runModelPrompt } from './model-prompt.js'
import { runSubprocess, stderrDetail } from './subprocess.js'
import { hasContent, removeTempPath } from './temp-file.js'
import { type IVisionModel } from './vision-model.js'

// An image described by a vision model, so the calling agent gets the answer without the image in its context.

export const DEFAULT_IMAGE_PROMPT =
  'Describe this image in detail. Include any text, numbers, diagrams, tables, ' +
  'layout, colors, and notable visual elements. If it is a chart or diagram, ' +
  'explain what it depicts.'

// The extension of each image type a read takes, for a caller that holds bytes and their MIME type.
export const IMAGE_MIME_TO_EXTENSION: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
}

// The role the model answers in: a request about the images attached to it.
const VISION_SYSTEM_PROMPT = 'Answer the request about the attached images.'
const SUPPORTED_IMAGE_EXTENSIONS: readonly string[] = Object.values(IMAGE_MIME_TO_EXTENSION).concat('.jpeg')
// Desktop's bound for one vision call (image-reader.service.ts), inside the 180 s Antigravity gives a tool call
// (measured, develop-mcp-servers).
const VISION_TIMEOUT_MS = 120_000
// Desktop's values (image-reader.service.ts): a larger image is scaled down to this longest edge before the vision
// call, and the scaling gets this long.
const MAX_VISION_IMAGE_EDGE = 1080
const IMAGE_RESIZE_TIMEOUT_MS = 60_000
// ffmpeg's -q:v scale runs from 2 (best) to 31 (worst).
const IMAGE_RESIZE_JPEG_QUALITY = 2
// SVG has no raster header to parse, and GIF is always treated as animated.
const UNSCALED_EXTENSIONS: readonly string[] = ['.gif', '.svg']

export interface IVisionRequest extends IVisionModel {
  readonly prompt: string
  readonly signal?: AbortSignal
  // Each step as it starts, for the tool call's progress notifications.
  readonly onProgress?: (message: string) => void
}

export interface IMediaSource {
  // A path or an http(s) URL, reported back in the result.
  readonly source: string
  // The folder a relative path is in; without it only absolute paths are taken.
  readonly directory?: string
}

export interface IImageReading {
  readonly source: string
  readonly model: string
  readonly reply: string
}

// The image at a path or URL. A download is written to a private temporary folder for the vision call and removed
// with it.
export const readImage = async (request: IVisionRequest & IMediaSource): Promise<IImageReading> => {
  const { source, directory, model, signal, onProgress } = request

  if (HTTP_URL.test(source)) {
    onProgress?.('Downloading image...')
    const { buffer, extension } = await download(source, 'Image', signal, urlImageExtension)

    return readImageBytes(buffer, extension, request)
  }

  const path = validImagePath(source, directory)

  return { source: path, model, reply: await withWorkDir((workDir) => describeImages([path], request, workDir)) }
}

// Image bytes a caller already holds, with the extension of their type (IMAGE_MIME_TO_EXTENSION): written to a private
// temporary folder for the vision call and removed with it, so the bytes never persist. `source` names where they
// came from in the result. An extension outside that set is refused before anything is written, since it is part of
// the file's path. Async, so the refusal rejects like every other failure.
export const readImageBytes = async (
  bytes: Uint8Array,
  extension: string,
  request: IVisionRequest & { readonly source: string }
): Promise<IImageReading> => {
  if (!SUPPORTED_IMAGE_EXTENSIONS.includes(extension)) {
    throw new ToolError(
      `Unsupported image extension "${extension}" for "${request.source}". ` +
        `Supported: ${SUPPORTED_IMAGE_EXTENSIONS.join(', ')}.`,
      'VALIDATION_ERROR'
    )
  }

  return await withWorkDir(async (workDir) => {
    const path = join(workDir, `source${extension}`)
    writeFileSync(path, bytes)

    return { source: request.source, model: request.model, reply: await describeImages([path], request, workDir) }
  })
}

// Several images in one vision call, which sees them in this order. The paths are absolute. Async, so a refused path
// rejects like every other failure.
export const readImages = async (paths: readonly string[], request: IVisionRequest): Promise<string> => {
  if (paths.length === 0) {
    throw new ToolError('readImages needs at least one image path.', 'VALIDATION_ERROR')
  }

  const absolutePaths = paths.map((path) => validImagePath(path, undefined))

  return await withWorkDir((workDir) => describeImages(absolutePaths, request, workDir))
}

// The vision call on images already validated, each one over MAX_VISION_IMAGE_EDGE scaled down into workDir first.
// The video reader sends its frames through it.
export const describeImages = async (
  paths: readonly string[],
  { prompt, model, variant, signal, onProgress }: IVisionRequest,
  workDir: string
): Promise<string> => {
  const attachments: string[] = []

  for (const [index, path] of paths.entries()) {
    attachments.push((await downscaleOversized(path, join(workDir, `resized-${index + 1}`), signal)) ?? path)
  }

  onProgress?.(`Sending ${attachments.length === 1 ? 'the image' : `${attachments.length} images`} to ${model}...`)

  return runModelPrompt({
    purpose: 'Vision',
    prompt,
    systemPrompt: VISION_SYSTEM_PROMPT,
    model,
    variant,
    files: attachments,
    timeoutMs: VISION_TIMEOUT_MS,
    signal,
  })
}

// Runs `read` in a fresh private temporary folder, which goes whether it succeeds or not.
const withWorkDir = async <TResult>(read: (workDir: string) => Promise<TResult>): Promise<TResult> => {
  const workDir = createWorkDir('mcp-kit-image')

  try {
    return await read(workDir)
  } finally {
    removeTempPath(workDir)
  }
}

const validImagePath = (path: string, directory: string | undefined): string => {
  const absolute = resolveLocalPath(path, directory)

  if (!existsSync(absolute)) {
    throw new ToolError(`Image not found: "${absolute}".`, 'NOT_FOUND')
  }

  if (!statSync(absolute).isFile()) {
    throw new ToolError(`Path is not a file: "${absolute}".`, 'VALIDATION_ERROR')
  }

  const extension = extname(absolute).toLowerCase()

  if (!SUPPORTED_IMAGE_EXTENSIONS.includes(extension)) {
    throw new ToolError(
      `Unsupported image type "${extension || '(none)'}" for "${absolute}". ` +
        `Supported: ${SUPPORTED_IMAGE_EXTENSIONS.join(', ')}.`,
      'VALIDATION_ERROR'
    )
  }

  return absolute
}

const urlImageExtension = (url: string, contentType: string | null): string => {
  const fromUrl = extname(new URL(url).pathname).toLowerCase()

  if (SUPPORTED_IMAGE_EXTENSIONS.includes(fromUrl)) {
    return fromUrl
  }

  const baseType = contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
  const fromContentType = IMAGE_MIME_TO_EXTENSION[baseType]

  if (fromContentType !== undefined) {
    return fromContentType
  }

  throw new ToolError(
    `Could not determine a supported image type for "${url}" ` +
      `(url extension "${fromUrl || '(none)'}", content-type "${baseType || '(none)'}"). ` +
      `Supported: ${SUPPORTED_IMAGE_EXTENSIONS.join(', ')}.`,
    'VALIDATION_ERROR'
  )
}

// The path of a scaled-down copy, `resizedStem` plus its extension, or null when the image is sent as it is. The
// oversized original is never sent instead: a missing or failing ffmpeg fails the read.
const downscaleOversized = async (
  path: string,
  resizedStem: string,
  signal: AbortSignal | undefined
): Promise<string | null> => {
  if (UNSCALED_EXTENSIONS.includes(extname(path).toLowerCase())) {
    return null
  }

  const { format, width, height, isAnimated } = readImageMetadata(path)

  if (Math.max(width, height) <= MAX_VISION_IMAGE_EDGE || isAnimated) {
    return null
  }

  // JPEG stays JPEG; any other raster becomes lossless PNG so screenshot text stays crisp.
  const isJpeg = format === 'jpeg'
  const resizedPath = `${resizedStem}${isJpeg ? '.jpg' : '.png'}`

  const { exitCode, stderr } = await runSubprocess({
    command: FFMPEG_PROGRAM,
    args: [
      '-v',
      'error',
      '-i',
      path,
      '-vf',
      `scale=${MAX_VISION_IMAGE_EDGE}:${MAX_VISION_IMAGE_EDGE}:force_original_aspect_ratio=decrease`,
      '-frames:v',
      '1',
      ...(isJpeg ? ['-q:v', IMAGE_RESIZE_JPEG_QUALITY.toString()] : []),
      '-y',
      resizedPath,
    ],
    timeoutMs: IMAGE_RESIZE_TIMEOUT_MS,
    label: FFMPEG_PROGRAM,
    notFoundHint: `${FFMPEG_NOT_FOUND_HINT} Or pass an image no larger than ${MAX_VISION_IMAGE_EDGE}px on its longest edge.`,
    signal,
  })

  if (exitCode !== 0 || !hasContent(resizedPath)) {
    throw new ToolError(`ffmpeg failed to downscale image "${path}". ${stderrDetail(stderr)}`, 'EXTERNAL_API_ERROR')
  }

  return resizedPath
}
