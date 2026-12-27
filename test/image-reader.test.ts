import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { readImage, readImageBytes, readImages } from '../src/image-reader.js'
import { boundPort } from '../src/testing/listeners.js'
import {
  createCliStubs,
  ECHO_OPENCODE,
  FAILING,
  FRAME_FFMPEG,
  type ICliStubs,
  PNG_BYTES,
} from '../src/testing/media-cli-stubs.js'

// A provider-prefixed model runs through opencode, whose --file arguments name the files the model saw.
const VISION = { prompt: 'Read it.', model: 'openai/gpt-6-astra', variant: 'medium' }

// A PNG whose header says 2000x1000: over the 1080 px edge the reader scales down to. Only the header is read.
const oversizedPng = (): Buffer => {
  const header = Buffer.alloc(33)
  PNG_BYTES.copy(header, 0, 0, 16)
  header.writeUInt32BE(2000, 16)
  header.writeUInt32BE(1000, 20)

  return header
}

// opencode whose run replies with the permission bits of the folder its first --file is in.
// The folder's mode as the stub reports it: 700 on POSIX; Windows keeps no permission bits and Node reports a writable
// folder as 666 (measured on windows-latest).
const PRIVATE_FOLDER_MODE = process.platform === 'win32' ? '666' : '700'

const FOLDER_MODE_OPENCODE = `const args = process.argv.slice(2)
if (args[0] === 'run') {
  const folder = require('node:path').dirname(args[args.indexOf('--file') + 1])
  const text = (require('node:fs').statSync(folder).mode & 0o777).toString(8)
  process.stdout.write(JSON.stringify({ type: 'text', part: { text } }) + '\\n')
}`

// opencode whose run hangs until the caller's abort kills it; the session delete after it exits at once.
const HANGING_RUN_OPENCODE = `if (process.argv[2] === 'run') {
  setTimeout(() => {}, 60_000)
}`

const attachedFiles = (stubs: ICliStubs): string[] => {
  const args = stubs.calls('opencode')[0] ?? []

  return args.flatMap((arg, index) => (args[index - 1] === '--file' ? [arg] : []))
}

const fixtureRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-image-reader-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  return root
}

describe('[image-reader] readImageBytes - the private folder of the bytes', () => {
  it('should send the bytes from a folder only the user can read and remove it once the model answered', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', FOLDER_MODE_OPENCODE)

    // Act
    const reading = await readImageBytes(PNG_BYTES, '.png', { ...VISION, source: 'capture.png' })

    // Assert
    const [attached = ''] = attachedFiles(stubs)
    expect(reading).toStrictEqual({ source: 'capture.png', model: VISION.model, reply: PRIVATE_FOLDER_MODE })
    expect(basename(attached)).toBe('source.png')
    expect(existsSync(dirname(attached))).toBe(false)
  })

  it('should remove the folder when the vision call fails', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', FAILING)

    // Act
    const attempt = readImageBytes(PNG_BYTES, '.png', { ...VISION, source: 'capture.png' })

    // Assert
    await expect(attempt).rejects.toThrow(/Vision subprocess exited with code 1/u)
    expect(existsSync(dirname(attachedFiles(stubs)[0] ?? ''))).toBe(false)
  })

  it('should remove the folder when the vision call is cancelled', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', HANGING_RUN_OPENCODE)
    const controller = new AbortController()
    const running = readImageBytes(PNG_BYTES, '.png', { ...VISION, source: 'capture.png', signal: controller.signal })

    onTestFinished(async () => {
      controller.abort()
      await running.catch(() => undefined)
    })

    await stubs.whenCalled('opencode', running)

    // Act
    controller.abort()

    // Assert
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    expect(existsSync(dirname(attachedFiles(stubs)[0] ?? ''))).toBe(false)
  })
})

describe('[image-reader] readImage - oversized images', () => {
  it('should send a scaled-down copy of an image over the edge limit, never the original', async () => {
    // Arrange
    const root = await fixtureRoot()
    const original = join(root, 'screen.png')
    await writeFile(original, oversizedPng())
    const stubs = createCliStubs(onTestFinished)
    stubs.install('ffmpeg', FRAME_FFMPEG)
    stubs.install('opencode', ECHO_OPENCODE)

    // Act
    const reading = await readImage({ ...VISION, source: 'screen.png', directory: root })

    // Assert
    const [attached = ''] = attachedFiles(stubs)
    expect(reading.source).toBe(original)

    expect(stubs.calls('ffmpeg')[0]).toStrictEqual([
      '-v',
      'error',
      '-i',
      original,
      '-vf',
      'scale=1080:1080:force_original_aspect_ratio=decrease',
      '-frames:v',
      '1',
      '-y',
      attached,
    ])

    expect(attached.endsWith(`${sep}resized-1.png`)).toBe(true)
  })

  it('should fail without calling the model when the image cannot be scaled down', async () => {
    // Arrange
    const root = await fixtureRoot()
    await writeFile(join(root, 'screen.png'), oversizedPng())
    const stubs = createCliStubs(onTestFinished)
    stubs.install('ffmpeg', FAILING)
    stubs.install('opencode', ECHO_OPENCODE)

    // Act
    const attempt = readImage({ ...VISION, source: join(root, 'screen.png') })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'EXTERNAL_API_ERROR',
      message: expect.stringContaining('ffmpeg failed to downscale image'),
    })

    expect(stubs.calls('opencode')).toStrictEqual([])
  })
})

describe('[image-reader] readImage - downloads', () => {
  it('should name a cancelled download by its URL without the query string and fragment', async () => {
    // Arrange - a host that sends its headers and then stalls the body
    let markRequested: () => void = () => undefined

    const requested = new Promise<void>((resolve) => {
      markRequested = resolve
    })

    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'image/png' })
      response.flushHeaders()
      markRequested()
    })

    server.listen(0, '127.0.0.1')
    const port = await boundPort(server)

    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        })
    )

    const controller = new AbortController()

    const running = readImage({
      ...VISION,
      source: `http://127.0.0.1:${port}/attachment.png?X-Signature=secret-token#page=2`,
      signal: controller.signal,
    })

    onTestFinished(async () => {
      controller.abort()
      await running.catch(() => undefined)
    })

    await requested

    // Act
    controller.abort()

    // Assert
    await expect(running).rejects.toMatchObject({
      code: 'ABORTED',
      message: `Image download from "http://127.0.0.1:${port}/attachment.png" was cancelled.`,
    })
  })

  it.for([
    {
      path: '/forbidden.png',
      code: 'FORBIDDEN',
      message: (origin: string) => `Image host returned 403 Forbidden for "${origin}/forbidden.png".`,
    },
    {
      path: '/moved.png',
      code: 'FORBIDDEN',
      message: (origin: string) => `Image host returned 403 Forbidden for "${origin}/moved.png".`,
    },
    {
      path: '/empty.png',
      code: 'EXTERNAL_API_ERROR',
      message: (origin: string) => `Downloaded image from "${origin}/empty.png" was empty.`,
    },
    {
      path: '/notes',
      code: 'VALIDATION_ERROR',
      message: (origin: string) =>
        `Could not determine a supported image type for "${origin}/notes" (url extension "(none)", content-type ` +
        '"text/plain"). Supported: .png, .jpg, .gif, .webp, .bmp, .svg, .jpeg.',
    },
  ])('should name the URL without the query string and fragment when $path fails', async ({ path, code, message }) => {
    // Arrange - a host that refuses, redirects to the refusal, sends nothing, or sends no image type
    const server = createServer((request, response) => {
      const routes: Record<string, () => void> = {
        '/forbidden.png': () => response.writeHead(403).end('no'),
        '/moved.png': () => response.writeHead(302, { location: '/forbidden.png?X-Signature=other-token' }).end(),
        '/empty.png': () => response.writeHead(200, { 'content-type': 'image/png' }).end(),
        '/notes': () => response.writeHead(200, { 'content-type': 'text/plain' }).end('text'),
      }

      routes[new URL(request.url ?? '/', 'http://host').pathname]?.()
    })

    server.listen(0, '127.0.0.1')
    const origin = `http://127.0.0.1:${await boundPort(server)}`
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))

    // Act
    const attempt = readImage({ ...VISION, source: `${origin}${path}?X-Signature=secret-token#page=2` })

    // Assert
    await expect(attempt).rejects.toMatchObject({ code, message: message(origin) })
  })

  it('should name a URL with user info that fetch refuses without the user info, query or fetch message', async () => {
    // Act
    const attempt = readImage({ ...VISION, source: 'http://user:secret-password@127.0.0.1:9/a.png?X-Signature=token' })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'CONNECTION_ERROR',
      message: 'Image download from "http://127.0.0.1:9/a.png" could not connect.',
    })
  })
})

describe('[image-reader] Sources the reader refuses', () => {
  it('should refuse a download URL that does not parse without quoting it', async () => {
    // Act
    const attempt = readImage({ ...VISION, source: 'https://[bad?X-Signature=secret-token' })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Image download URL is not a valid URL.',
    })
  })

  it('should refuse a relative path when no folder was named', async () => {
    // Act
    const attempt = readImage({ ...VISION, source: 'screen.png' })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: '"screen.png" is a relative path; pass the absolute path of the file.',
    })
  })

  it('should refuse image bytes whose extension is not an image type before writing them', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', ECHO_OPENCODE)

    // Act
    const attempt = readImageBytes(PNG_BYTES, '/../escaped.png', { ...VISION, source: 'capture.png' })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringMatching(/^Unsupported image extension "\/\.\.\/escaped\.png" for "capture\.png"\./u),
    })

    expect(stubs.calls('opencode')).toStrictEqual([])
  })

  it('should refuse an empty list of images', async () => {
    // Act
    const attempt = readImages([], VISION)

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })
})
