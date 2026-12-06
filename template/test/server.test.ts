import { readFileSync } from 'node:fs'

import { loadServedSkills } from '@dumdummisha/mcp-kit'
import { connectInMemory, toolNameProblem } from '@dumdummisha/mcp-kit/testing'
import { describe, expect, it, onTestFinished } from 'vitest'

import { createServer, SERVER_INFO, SKILL_URI, SKILLS_DIRECTORY } from '../src/server.js'

const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  name: string
  version: string
}

// The catalog as shipped, loaded once like the CLI does.
const skills = await loadServedSkills(SKILLS_DIRECTORY)

const connect = (mode: 'auto' | 'legacy' = 'auto') =>
  connectInMemory(() => createServer(skills), onTestFinished, { mode })

describe('[server] MCP surface', () => {
  it('should serve protocol 2026-07-28 as the package, with brief instructions', async () => {
    const client = await connect()

    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
    expect(client.getServerVersion()).toMatchObject({ name: PACKAGE.name, version: PACKAGE.version })
    expect(SERVER_INFO.name).toBe(PACKAGE.name)
    // 512 characters is the part of the instructions every client keeps.
    expect(client.getInstructions()?.length).toBeLessThanOrEqual(512)
  })

  it('should name the guide in the instructions exactly when the package serves it', async () => {
    const withGuide = await connect()
    const withoutGuide = await connectInMemory(() => createServer(undefined), onTestFinished)

    expect(withGuide.getInstructions()?.includes(SKILL_URI)).toBe(skills !== undefined)
    expect(withoutGuide.getInstructions()).not.toContain(SKILL_URI)
  })

  it('should name every tool within 63 characters as mcp__<server>__<tool>, in lowercase [a-z0-9_]', async () => {
    const client = await connect()

    const { tools } = await client.listTools()

    expect(tools.length).toBeGreaterThan(0)
    expect(tools.map((tool) => toolNameProblem(PACKAGE.name, tool.name))).toStrictEqual(tools.map(() => undefined))
  })

  it('should refuse a client that speaks only the 2025 handshake', async () => {
    await expect(connect('legacy')).rejects.toThrow()
  })

  it('should return the sample tool text as one JSON text block', async () => {
    const client = await connect()

    const result = await client.callTool({ name: '__TOOL_PREFIX___echo', arguments: { text: 'hello' } })

    expect(result.content).toStrictEqual([{ type: 'text', text: '{"text":"hello"}' }])
  })
})
