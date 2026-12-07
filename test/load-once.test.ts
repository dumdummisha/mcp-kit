import { describe, expect, it } from 'vitest'

import { loadOnce } from '../src/load-once.js'

describe('[load-once] loadOnce', () => {
  it('should share one load between concurrent calls', async () => {
    // Arrange
    let calls = 0

    const once = loadOnce(async () => {
      calls += 1

      return 'value'
    })

    // Act
    const values = await Promise.all([once.load(), once.load()])

    // Assert
    expect({ values, calls }).toStrictEqual({ values: ['value', 'value'], calls: 1 })
  })

  it('should load again on the next call after a load failed', async () => {
    // Arrange
    let calls = 0

    const once = loadOnce(async () => {
      calls += 1

      if (calls === 1) {
        throw new Error('first attempt failed')
      }

      return 'second'
    })

    // Act
    await expect(once.load()).rejects.toThrow('first attempt failed')
    const value = await once.load()

    // Assert
    expect({ value, calls }).toStrictEqual({ value: 'second', calls: 2 })
  })

  it('should expose the attempt in flight as current and nothing before the first load or after a reset', async () => {
    // Arrange
    const once = loadOnce(async () => 'value')
    const before = once.current

    // Act
    const loading = once.load()
    const during = once.current
    await loading
    once.reset()

    // Assert
    expect({ before, isDuringTheLoad: during === loading, after: once.current }).toStrictEqual({
      before: null,
      isDuringTheLoad: true,
      after: null,
    })
  })

  it('should keep the attempt that replaced a reset one when the reset one fails later', async () => {
    // Arrange
    let failFirst = (_error: Error): void => undefined

    const attempts = [
      new Promise<string>((_resolve, reject) => {
        failFirst = reject
      }),
      Promise.resolve('replacement'),
    ]

    const once = loadOnce(() => attempts.shift() ?? Promise.reject(new Error('no more attempts')))
    const first = once.load()
    once.reset()
    const replacement = once.load()

    // Act
    failFirst(new Error('late failure'))
    await expect(first).rejects.toThrow('late failure')

    // Assert
    expect(once.current).toBe(replacement)
    await expect(replacement).resolves.toBe('replacement')
  })
})
