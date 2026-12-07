import { createServer } from 'node:http'

import { describe, expect, it, onTestFinished } from 'vitest'

import { type IBrowserLogin, runBrowserLogin } from '../src/browser-login.js'
import { mockOpeningBrowser } from '../src/testing/browsers.js'
import { OPEN_WATCHDOG_MS, ownStart } from '../src/testing/owned-start.js'
import { boundPort } from '../src/testing/listeners.js'

const LABEL = 'test login'

const login = (overrides: Partial<IBrowserLogin<string>>): Promise<string> =>
  runBrowserLogin({
    label: LABEL,
    port: 0,
    startUrl: (origin) => `${origin}/start`,
    handle: (_request, response) => {
      response.end('done')

      return 'the-result'
    },
    progress: () => undefined,
    opened: () => undefined,
    signal: new AbortController().signal,
    ...overrides,
  })

describe('[browser-login] runBrowserLogin', () => {
  it(
    'should say it opened the browser, then end with the value the handler returns for the page',
    { timeout: OPEN_WATCHDOG_MS },
    async () => {
      // Arrange
      const browser = mockOpeningBrowser(onTestFinished)
      const titles: string[] = []
      const paths: string[] = []

      const start = ownStart(onTestFinished, (signal, said) =>
        login({
          signal,
          progress: (title) => titles.push(title),
          opened: () => said('opened'),
          handle: (request, response) => {
            paths.push(request.url ?? '')
            response.end('done')

            return 'the-result'
          },
        })
      )

      await start.opened
      const [url = ''] = browser.opened

      // Act
      const page = await fetch(url).then((response) => response.text())

      // Assert
      expect({ result: await start.result, page, paths }).toStrictEqual({
        result: 'the-result',
        page: 'done',
        paths: ['/start'],
      })

      expect(titles).toStrictEqual([`Waiting for the test login in the browser: ${url}`])
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/start$/u)
    }
  )

  it('should end with the error the handler throws', { timeout: OPEN_WATCHDOG_MS }, async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)

    const start = ownStart(onTestFinished, (signal, said) =>
      login({
        signal,
        opened: () => said('opened'),
        handle: (_request, response) => {
          response.writeHead(400).end()
          throw new Error('the browser came back without a code')
        },
      })
    )

    await start.opened

    // Act
    await fetch(browser.opened[0] ?? '')

    // Assert
    await expect(start.result).rejects.toThrow('the browser came back without a code')
  })

  it('should end as aborted when the signal fires while it waits', { timeout: OPEN_WATCHDOG_MS }, async () => {
    // Arrange
    mockOpeningBrowser(onTestFinished)
    const start = ownStart(onTestFinished, (signal, said) => login({ signal, opened: () => said('opened') }))
    await start.opened

    // Act
    const stopped = start.stop()

    // Assert
    await expect(stopped).rejects.toMatchObject({ code: 'ABORTED', message: 'The test login was aborted' })
  })

  it('should end as aborted at once, without opening a browser, when the signal already fired', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)

    // Act
    const attempt = login({ signal: AbortSignal.abort() })

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: 'ABORTED' })
    expect(browser.opened).toStrictEqual([])
  })

  it('should fail with a connection error when the port is taken', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)
    const taken = createServer().listen(0, '127.0.0.1')
    onTestFinished(() => new Promise<void>((resolve) => taken.close(() => resolve())))
    const port = await boundPort(taken)

    // Act
    const attempt = login({ port })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'CONNECTION_ERROR',
      message: expect.stringMatching(/^Cannot listen on 127\.0\.0\.1 for the test login: /u),
    })

    expect(browser.opened).toStrictEqual([])
  })
})
