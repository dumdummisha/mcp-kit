// Drives the built server over real stdio from a staged copy of what package.json files lists (dist/ and skills/;
// add a run-time folder there), with no sources and no node_modules. Run it with `pnpm test:smoke`, which builds dist/
// first.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { stagePackage, startStdioServer } from '@dumdummisha/mcp-kit/testing'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

// Antigravity, the strictest measured client, sends SIGKILL about 300 ms after closing stdin, so every shutdown path
// finishes within that.
const SHUTDOWN_BUDGET_MS = 300

let staged: string

beforeAll(async () => {
  const cleanups: (() => Promise<void>)[] = []
  staged = await stagePackage(ROOT, (cleanup) => cleanups.push(cleanup))

  return async () => {
    for (const cleanup of cleanups) {
      await cleanup()
    }
  }
})

describe('built server over stdio, from a staged copy', () => {
  it.for([
    ['SIGINT', 'signal'],
    ['stdin EOF', 'eof'],
  ])('should answer discovery, list and call its tools, then exit on %s', async ([, trigger]) => {
    // Arrange
    // The staged bin runs as an executable from the staged folder, as a client runs the installed package.
    const { child, client, exited } = await startStdioServer(
      { executable: join(staged, 'dist', 'cli.js'), cwd: staged },
      onTestFinished
    )

    // Act
    const { tools } = await client.listTools()
    const [first] = tools
    const result = await client.callTool({ name: first?.name ?? '', arguments: { text: 'smoke' } })
    const started = performance.now()

    if (trigger === 'signal') {
      child.kill('SIGINT')
    } else {
      child.stdin.end()
    }

    const exit = await exited

    // Assert
    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
    expect(tools.length).toBeGreaterThan(0)
    expect(result.isError).not.toBe(true)
    expect(exit).toStrictEqual([0, null])
    expect(performance.now() - started).toBeLessThan(SHUTDOWN_BUDGET_MS)
  })
})
