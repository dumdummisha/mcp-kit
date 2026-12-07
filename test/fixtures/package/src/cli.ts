#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

// The smoke test replaces KIT_SOURCE with the absolute path of the kit's src/index.js before it builds the fixture.
import {
  createKeySignIn,
  fitted,
  loadServedSkills,
  runCli,
  serveOverStdio,
  skillsDirectory,
  textResult,
} from 'KIT_SOURCE'

const SERVER_INFO = { name: 'misha-fixture', version: '0.0.0' }
const TOO_LARGE = (): string => 'The result is too large.'
const signIn = createKeySignIn({ serverName: 'misha-fixture', keyLabel: 'Fixture API key', fileName: 'api-key' })

await runCli({
  serve: async () => {
    const skills = await loadServedSkills(skillsDirectory(import.meta.url))

    serveOverStdio(
      () => {
        const server = new McpServer(SERVER_INFO, {
          instructions: `Fixture server. Guide: skill://fixture-guide/SKILL.md`,
        })

        server.registerTool(
          'fixture_echo',
          {
            description: 'Echo the text.',
            inputSchema: z.object({ text: z.string() }),
            annotations: { readOnlyHint: true },
          },
          fitted(SERVER_INFO, TOO_LARGE, ({ text }) => Promise.resolve(textResult({ text })))
        )

        server.registerTool(
          'fixture_key_length',
          { description: 'Length of the stored key.', inputSchema: z.object({}), annotations: { readOnlyHint: true } },
          fitted(SERVER_INFO, TOO_LARGE, async (_args, ctx) =>
            textResult({ length: (await signIn.readKey(ctx.mcpReq.signal)).length })
          )
        )

        // Listed only when the server starts with the variable package.json declares, as the build starts it.
        if (process.env.FIXTURE_LAUNCH === 'declared') {
          server.registerTool(
            'fixture_launch_env',
            { description: 'Present under the declared environment.', inputSchema: z.object({}) },
            fitted(SERVER_INFO, TOO_LARGE, () => Promise.resolve(textResult({})))
          )
        }

        skills?.attach(server)

        return server
      },
      // One mark per call, so the test can see that shutdown released the resources exactly once; FIXTURE_CLOSE=reject
      // makes the release fail instead.
      {
        close: () =>
          process.env.FIXTURE_CLOSE === 'reject'
            ? Promise.reject(new Error('the fixture could not release its resources'))
            : Promise.resolve(appendFileSync(join(process.env.HOME ?? '', 'closed'), 'closed\n')),
      }
    )
  },
  commands: { login: () => signIn.login() },
})
