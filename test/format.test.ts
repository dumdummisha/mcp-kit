import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { fillTemplate, formatBytes, shownPath, sleep } from '../src/format.js'

describe('[format] shownPath', () => {
  it.for([
    ['/Users/ada', '~'],
    ['/Users/ada/.misha-example/api-key', '~/.misha-example/api-key'],
    ['/Users/adam/file', '/Users/adam/file'],
    ['/tmp/file', '/tmp/file'],
  ])('should show %s as %s', ([path, shown]) => {
    expect(shownPath(path ?? '', '/Users/ada')).toBe(shown)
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
