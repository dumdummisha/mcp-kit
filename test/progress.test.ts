import { type Progress } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { describe, expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'

import { progressOf } from '../src/progress.js'
import { connectInMemory } from '../src/testing/in-memory.js'

const STEPS = ['Reading the first page', 'Reading the second page']

const createServer = (): McpServer => {
  const server = new McpServer({ name: 'kit-test', version: '1.0.0' })

  server.registerTool(
    'kit_steps',
    { description: 'Report two steps.', inputSchema: z.object({}) },
    async (_args, ctx) => {
      const report = progressOf(ctx)

      for (const step of STEPS) {
        report(step)
      }

      return { content: [{ type: 'text', text: 'done' }] }
    }
  )

  return server
}

describe('[progress] progressOf', () => {
  it('should send each step as a progress notification numbered from 1 when the client sent a token', async () => {
    // Arrange
    const client = await connectInMemory(createServer, onTestFinished)
    const received: Progress[] = []

    // Act
    await client.callTool({ name: 'kit_steps', arguments: {} }, { onprogress: (progress) => received.push(progress) })

    // Assert
    expect(received).toStrictEqual([
      { progress: 1, message: STEPS[0] },
      { progress: 2, message: STEPS[1] },
    ])
  })

  it('should send no notification when the client sent no token', async () => {
    // Arrange
    const sent: string[] = []
    const client = await connectInMemory(createServer, onTestFinished, { sent })

    // Act
    await client.callTool({ name: 'kit_steps', arguments: {} })

    // Assert
    expect(sent.filter((line) => line.includes('notifications/progress'))).toStrictEqual([])
  })
})
