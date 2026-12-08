#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

// The smoke test replaces KIT_SOURCE with the absolute path of the kit's src/index.js before it builds the fixture.
import {
  fitted,
  KILL_GRACE_MS,
  loadServedSkills,
  NO_TARGET,
  registerSignInTools,
  runCli,
  secretPage,
  serveOverStdio,
  skillsDirectory,
  spawnGroup,
  storedSignIn,
  textResult,
} from 'KIT_SOURCE'

const SERVER_INFO = { name: 'misha-fixture', version: '0.0.0' }
const TOO_LARGE = (): string => 'The result is too large.'
// Any key that is not "refused" signs in, as the fixture's own account.
const signIn = storedSignIn({
  serverInfo: SERVER_INFO,
  prefix: 'fixture',
  slot: 'api-key',
  label: 'Fixture API key',
  acquire: secretPage({ label: 'Fixture API key', issuerPage: 'https://fixture.example/keys' }),
  verify: async (key) => {
    if (key === 'refused') {
      throw new Error('the fixture refuses this key')
    }

    return 'fixture-account'
  },
  revoke: 'Revoke the key at https://fixture.example/keys.',
})
// setTimeout's largest delay: the deaf group lives as long as the server.
const SERVER_LIFETIME_MS = 2 ** 31 - 1

// A child that ignores SIGTERM and records its pid in $HOME/deaf-pid, as a tunnel that does not stop on request.
const DEAF_CHILD = `process.on('SIGTERM', () => undefined)
setInterval(() => undefined, 1000)
require('node:fs').writeFileSync(require('node:path').join(process.env.HOME, 'deaf-pid'), String(process.pid))`

await runCli({
  serve: async () => {
    const skills = await loadServedSkills(skillsDirectory(import.meta.url))

    // FIXTURE_GROUP=deaf starts a process group its close stops with the kit's kill grace, which shutdown skips.
    const group =
      process.env.FIXTURE_GROUP === 'deaf'
        ? spawnGroup(
            {
              program: process.execPath,
              args: ['-e', DEAF_CHILD],
              cwd: process.env.HOME ?? '',
              env: process.env,
              stdio: 'ignore',
              timeoutMs: SERVER_LIFETIME_MS,
              killGraceMs: KILL_GRACE_MS,
            },
            new AbortController().signal
          )
        : undefined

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
            textResult({ length: (await signIn.read(ctx.mcpReq.signal)).length })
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

        registerSignInTools(server, signIn, NO_TARGET)
        skills?.attach(server)

        return server
      },
      // One mark per call, so the test can see that shutdown released the resources exactly once; FIXTURE_CLOSE=reject
      // makes the release fail instead.
      {
        close: async () => {
          if (process.env.FIXTURE_CLOSE === 'reject') {
            throw new Error('the fixture could not release its resources')
          }

          await signIn.close()
          group?.stop('release')
          await group?.closed
          appendFileSync(join(process.env.HOME ?? '', 'closed'), 'closed\n')
        },
      }
    )
  },
})
