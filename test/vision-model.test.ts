import { McpServer } from '@modelcontextprotocol/server'
import { describe, expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'

import { connectInMemory } from '../src/testing/in-memory.js'
import { clientName, VISION_DEFAULTS_DESCRIPTION, visionModel } from '../src/vision-model.js'

describe('[vision-model] clientName', () => {
  it("should read the calling client's name from the request envelope", async () => {
    // Arrange
    const createServer = (): McpServer => {
      const server = new McpServer({ name: 'kit-test', version: '1.0.0' })

      server.registerTool('example_client', { inputSchema: z.object({}) }, async (_args, ctx) => ({
        content: [{ type: 'text', text: String(clientName(ctx)) }],
      }))

      return server
    }

    const client = await connectInMemory(createServer, onTestFinished)

    // Act
    const result = await client.callTool({ name: 'example_client', arguments: {} })

    // Assert
    expect(result.content).toStrictEqual([{ type: 'text', text: 'test' }])
  })
})

describe('[vision-model] visionModel', () => {
  it('should pick the default of the calling client at medium effort', () => {
    // Act & Assert
    expect(visionModel({}, 'claude-code')).toStrictEqual({ model: 'claude-haiku-5-5', variant: 'medium' })
    expect(visionModel({}, 'opencode')).toStrictEqual({ model: 'openai/gpt-6-astra', variant: 'medium' })
  })

  it('should take the model and effort the tool call names, whatever the client', () => {
    // Act & Assert
    expect(visionModel({ model: 'claude-opus-5-5', variant: 'high' }, 'codex-mcp-client')).toStrictEqual({
      model: 'claude-opus-5-5',
      variant: 'high',
    })

    expect(visionModel({ model: 'openai/gpt-6-astra' }, undefined)).toStrictEqual({
      model: 'openai/gpt-6-astra',
      variant: 'medium',
    })
  })

  it.for(['codex-mcp-client', 'constructor', undefined])(
    'should refuse a call from %s that names no model',
    (client) => {
      // Act & Assert
      expect(() => visionModel({}, client)).toThrow(
        expect.objectContaining({ code: 'VALIDATION_ERROR', message: expect.stringContaining('Pass `model`') })
      )
    }
  )

  it.for(['', ' \t'])('should refuse a named model %j that is empty or blank', (model) => {
    // Act & Assert
    expect(() => visionModel({ model }, 'claude-code')).toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR', message: expect.stringMatching(/^`model` is empty\./u) })
    )
  })

  it('should state the defaults for a tool description', () => {
    // Act & Assert
    expect(VISION_DEFAULTS_DESCRIPTION).toBe('claude-haiku-5-5 in Claude Code, openai/gpt-6-astra in OpenCode')
  })
})
