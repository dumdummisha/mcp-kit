import { createServer, type Server } from 'node:http'
import { type AddressInfo } from 'node:net'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ToolError } from '../src/errors.js'
import { fetchWithDeadline, readErrorJson, statusErrorCode } from '../src/http.js'

const LABEL = 'Test API request'
// Far longer than any answer from a local server takes, so only the cases that wait on purpose meet a deadline.
const LONG_TIMEOUT_MS = 30_000
const SHORT_TIMEOUT_MS = 50
// Long enough for the headers to arrive first, so the deadline expires while the body is read.
const STALL_TIMEOUT_MS = 500

const readText = (response: Response): Promise<string> => response.text()

let server: Server
let origin: string

// /hang never answers and /stall sends its headers and half its body, so only the deadline or the caller ends those
// requests; /text answers a body that is not JSON; every other path echoes the method and the x-test header.
beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === '/hang') {
      return
    }

    if (request.url === '/stall') {
      response.writeHead(200, { 'Content-Length': '100' }).write('half a body')

      return
    }

    if (request.url === '/text') {
      response.writeHead(502).end('Bad gateway')

      return
    }

    response.end(`${request.method} ${String(request.headers['x-test'])}`)
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(() => {
  server.closeAllConnections()
  server.close()
})

describe('[http] fetchWithDeadline - the deadline and the caller signal', () => {
  it('should send the request as given and return what the reader makes of the response', async () => {
    const body = await fetchWithDeadline(
      `${origin}/echo`,
      { method: 'POST', headers: { 'X-Test': 'yes' } },
      { label: LABEL, timeoutMs: LONG_TIMEOUT_MS },
      readText
    )

    expect(body).toBe('POST yes')
  })

  it('should fail with TIMEOUT when the server does not answer by the deadline', async () => {
    const response = fetchWithDeadline(`${origin}/hang`, {}, { label: LABEL, timeoutMs: SHORT_TIMEOUT_MS }, readText)

    await expect(response).rejects.toThrow(new ToolError('Test API request timed out.', 'TIMEOUT'))
    await expect(response).rejects.toMatchObject({ code: 'TIMEOUT' })
  })

  it('should fail with TIMEOUT when the body stalls past the deadline after the headers arrived', async () => {
    let isReading = false

    const body = fetchWithDeadline(`${origin}/stall`, {}, { label: LABEL, timeoutMs: STALL_TIMEOUT_MS }, (response) => {
      isReading = true

      return response.text()
    })

    await expect(body).rejects.toMatchObject({ code: 'TIMEOUT', message: 'Test API request timed out.' })
    expect(isReading).toBe(true)
  })

  it('should fail with ABORTED when the caller aborts', async () => {
    const controller = new AbortController()

    const response = fetchWithDeadline(
      `${origin}/hang`,
      {},
      { label: LABEL, timeoutMs: LONG_TIMEOUT_MS, signal: controller.signal },
      readText
    )

    controller.abort()

    await expect(response).rejects.toMatchObject({ code: 'ABORTED', message: 'Test API request was cancelled.' })
  })

  it.for<[string, string]>([
    ['before the headers arrive', '/hang'],
    ['while the body is read', '/stall'],
  ])('should fail with ABORTED when the caller aborts with a reason of its own %s', async ([, path]) => {
    // Arrange - the SDK aborts a cancelled call with the client's reason, which need not be an Error
    const controller = new AbortController()

    // Act
    const body = fetchWithDeadline(
      `${origin}${path}`,
      {},
      { label: LABEL, timeoutMs: LONG_TIMEOUT_MS, signal: controller.signal },
      (response) => {
        controller.abort('client cancelled')

        return response.text()
      }
    )

    if (path === '/hang') {
      controller.abort('client cancelled')
    }

    // Assert
    await expect(body).rejects.toMatchObject({ code: 'ABORTED', message: 'Test API request was cancelled.' })
  })

  it("should honour the caller's own init.signal beside the deadline", async () => {
    const controller = new AbortController()

    const response = fetchWithDeadline(
      `${origin}/hang`,
      { signal: controller.signal },
      { label: LABEL, timeoutMs: LONG_TIMEOUT_MS },
      readText
    )

    controller.abort()

    await expect(response).rejects.toMatchObject({ code: 'ABORTED', message: 'Test API request was cancelled.' })
  })

  it('should fail with CONNECTION_ERROR when nothing listens', async () => {
    // Arrange - a port that was just free
    const closed = createServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
    const { port } = closed.address() as AddressInfo
    await new Promise((resolve) => closed.close(resolve))

    // Act
    const response = fetchWithDeadline(
      `http://127.0.0.1:${port}/`,
      {},
      { label: LABEL, timeoutMs: LONG_TIMEOUT_MS },
      readText
    )

    // Assert
    await expect(response).rejects.toMatchObject({
      code: 'CONNECTION_ERROR',
      message: expect.stringMatching(/^Test API request could not connect: /u),
    })
  })

  it("should pass the reader's own error through unchanged", async () => {
    const refusal = new ToolError('the API said no', 'FORBIDDEN')

    const body = fetchWithDeadline(`${origin}/echo`, {}, { label: LABEL, timeoutMs: LONG_TIMEOUT_MS }, () =>
      Promise.reject(refusal)
    )

    await expect(body).rejects.toBe(refusal)
  })

  it("should pass the reader's own error through unchanged when the caller aborted after the body was read", async () => {
    const controller = new AbortController()
    const refusal = new ToolError('the API said no', 'FORBIDDEN')

    const body = fetchWithDeadline(
      `${origin}/echo`,
      {},
      { label: LABEL, timeoutMs: LONG_TIMEOUT_MS, signal: controller.signal },
      async (response) => {
        await response.text()
        controller.abort('client cancelled')

        throw refusal
      }
    )

    await expect(body).rejects.toBe(refusal)
  })
})

describe('[http] Status codes and error bodies', () => {
  it('should map the statuses with a meaning of their own and every other one to EXTERNAL_API_ERROR', () => {
    expect([400, 401, 403, 404, 429, 500].map(statusErrorCode)).toStrictEqual([
      'EXTERNAL_API_ERROR',
      'AUTH_INVALID',
      'FORBIDDEN',
      'NOT_FOUND',
      'RATE_LIMITED',
      'EXTERNAL_API_ERROR',
    ])
  })

  it('should read a JSON error body, and one that is not JSON as undefined', async () => {
    const json = await readErrorJson(new Response('{"error":"nope"}'))

    const text = await fetchWithDeadline(
      `${origin}/text`,
      {},
      { label: LABEL, timeoutMs: LONG_TIMEOUT_MS },
      readErrorJson
    )

    expect(json).toStrictEqual({ error: 'nope' })
    expect(text).toBe(undefined)
  })
})
