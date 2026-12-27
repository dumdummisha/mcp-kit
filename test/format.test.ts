import { join, sep } from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { fillTemplate, formatBytes, shownPath, sleep } from '../src/format.js'

// Built with the platform's separator, as the paths the kit shows are.
const HOME = join(sep, 'Users', 'ada')

describe('[format] shownPath', () => {
  it.for([
    [HOME, '~'],
    [join(HOME, '.misha-example', 'api-key'), join('~', '.misha-example', 'api-key')],
    [join(sep, 'Users', 'adam', 'file'), join(sep, 'Users', 'adam', 'file')],
    [join(sep, 'tmp', 'file'), join(sep, 'tmp', 'file')],
  ])('should show %s as %s', ([path, shown]) => {
    expect(shownPath(path ?? '', HOME)).toBe(shown)
  })
})

describe('[format] formatBytes', () => {
  it.for([
    [0, '0 B'],
    [512, '512.0 B'],
    [1536, '1.5 KB'],
    [5 * 1024 ** 3, '5.0 GB'],
    [2 * 1024 ** 5, '2048.0 TB'],
  ] as const)('should show %d bytes as %s', ([bytes, shown]) => {
    expect(formatBytes(bytes)).toBe(shown)
  })
})

describe('[format] sleep', () => {
  it('should resolve once the time has passed', async () => {
    // Arrange
    vi.useFakeTimers()

    onTestFinished(async () => {
      vi.useRealTimers()
    })

    let isDone = false

    // Act
    const sleeping = sleep(1_000).then(() => {
      isDone = true
    })

    await vi.advanceTimersByTimeAsync(999)
    const isDoneEarly = isDone
    await vi.advanceTimersByTimeAsync(1)
    await sleeping

    // Assert
    expect({ isDoneEarly, isDone }).toStrictEqual({ isDoneEarly: false, isDone: true })
  })
})

describe('[format] fillTemplate', () => {
  it('should fill each placeholder once, keep values verbatim and leave unknown placeholders', () => {
    // Act
    const filled = fillTemplate('{{a}} and {{b}} and {{missing}}', { a: '$& {{b}}', b: 'two' })

    // Assert
    expect(filled).toBe('$& {{b}} and two and {{missing}}')
  })
})
