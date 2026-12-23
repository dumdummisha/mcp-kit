import { existsSync } from 'node:fs'
import { basename, dirname, sep } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import {
  createCliStubs,
  ECHO_OPENCODE,
  FAILING,
  FRAME_FFMPEG,
  HANGING,
  type ICliStubs,
  SHORT_VIDEO_FFPROBE,
} from '../src/testing/media-cli-stubs.js'
import { MAX_FRAMES, MAX_FRAMES_PER_SECOND, MAX_VIDEO_DURATION_SECONDS, readVideoBytes } from '../src/video-reader.js'

const VISION = { prompt: 'What happens?', model: 'openai/gpt-6-astra', variant: 'medium' }
const VIDEO_BYTES = Buffer.from('not decoded: ffprobe and ffmpeg are stubs')

const installStubs = ({
  ffprobe = SHORT_VIDEO_FFPROBE,
  ffmpeg = FRAME_FFMPEG,
  opencode = ECHO_OPENCODE,
}): ICliStubs => {
  const stubs = createCliStubs(onTestFinished)
  stubs.install('ffprobe', ffprobe)
  stubs.install('ffmpeg', ffmpeg)
  stubs.install('opencode', opencode)

  return stubs
}

// ffprobe takes the source as its last argument.
const probedSource = (stubs: ICliStubs): string => stubs.calls('ffprobe')[0]?.at(-1) ?? ''

const expectRemoved = (source: string): void => {
  expect(basename(source)).toBe('source.mov')
  expect(existsSync(dirname(source))).toBe(false)
}

describe('[video-reader] The sampling limits', () => {
  it('should sample a one-second video at MAX_FRAMES_PER_SECOND frames', async () => {
    // Arrange
    const stubs = installStubs({
      ffprobe: `process.stdout.write(JSON.stringify({ streams: [], format: { duration: '1' } }))`,
    })

    // Act
    const reading = await readVideoBytes(VIDEO_BYTES, '.mov', { ...VISION, source: 'recording.mov' })

    // Assert
    expect(reading.frameCount).toBe(MAX_FRAMES_PER_SECOND)
    expect(stubs.calls('ffmpeg')).toHaveLength(MAX_FRAMES_PER_SECOND)
  })

  it('should take videos up to MAX_FRAMES seconds, sampled at one frame per second at that length', () => {
    // Act + Assert
    expect([MAX_FRAMES, MAX_FRAMES_PER_SECOND, MAX_VIDEO_DURATION_SECONDS]).toStrictEqual([100, 10, MAX_FRAMES])
  })
})

describe('[video-reader] readVideoBytes - the source, the frames and their folder', () => {
  it('should send the sampled frames with their timeline and remove the folder once the model answered', async () => {
    // Arrange
    const stubs = installStubs({})

    // Act
    const reading = await readVideoBytes(VIDEO_BYTES, '.mov', { ...VISION, source: 'recording.mov' })

    // Assert
    const run = JSON.parse(reading.reply) as string[]

    expect(reading).toStrictEqual({
      source: 'recording.mov',
      durationSeconds: 0.1,
      frameCount: 1,
      model: VISION.model,
      reply: expect.any(String),
    })

    expect(run.slice(-2)).toStrictEqual([
      '--',
      'What happens?\n\nContext: 1 frames from a 0.1s video, attached in chronological order (frame 1 @ 0.1s).',
    ])

    expect(run.at(-3)?.endsWith(`${sep}frame-001.jpg`)).toBe(true)
    expectRemoved(probedSource(stubs))
  })

  it('should remove the folder when probing fails', async () => {
    // Arrange
    const stubs = installStubs({ ffprobe: FAILING })

    // Act
    const attempt = readVideoBytes(VIDEO_BYTES, '.mov', { ...VISION, source: 'recording.mov' })

    // Assert
    await expect(attempt).rejects.toThrow(/ffprobe could not read/u)
    expectRemoved(probedSource(stubs))
  })

  it('should remove the folder when frame extraction is cancelled', async () => {
    // Arrange
    const stubs = installStubs({ ffmpeg: HANGING })
    const controller = new AbortController()

    const running = readVideoBytes(VIDEO_BYTES, '.mov', {
      ...VISION,
      source: 'recording.mov',
      signal: controller.signal,
    })

    onTestFinished(async () => {
      controller.abort()
      await running.catch(() => undefined)
    })

    await stubs.whenCalled('ffmpeg', running)

    // Act
    controller.abort()

    // Assert
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    expectRemoved(probedSource(stubs))
  })
})
