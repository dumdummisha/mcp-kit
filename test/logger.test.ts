import { afterEach, describe, expect, it, vi } from 'vitest'

import { Logger } from '../src/logger.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('[logger] Logger', () => {
  it('should write each level to stderr with its context and a trace, never to stdout', () => {
    // Arrange
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => written.push(String(text)) > 0)
    const stdout = vi.spyOn(process.stdout, 'write')
    const logger = new Logger('fetcher')
    const error = new Error('boom')

    // Act
    logger.log('started')
    logger.warn('slow', 'after 3 s')
    logger.error('failed', error)
    logger.warn('odd', { status: 500 })

    // Assert
    expect(written).toStrictEqual([
      'INFO  [fetcher] started\n',
      'WARN  [fetcher] slow after 3 s\n',
      `ERROR [fetcher] failed ${error.stack}\n`,
      'WARN  [fetcher] odd { status: 500 }\n',
    ])

    expect(stdout).not.toHaveBeenCalled()
  })
})
