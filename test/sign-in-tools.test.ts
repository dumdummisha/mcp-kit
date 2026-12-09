import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type Client } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { ToolError } from '../src/errors.js'
import { googleOwnerClient } from '../src/google-oauth.js'
import { fitted, textResult } from '../src/results.js'
import { secretPage } from '../src/secret-page.js'
import { createSignIn, type ISignIn, NO_TARGET, type NoTarget, storedSignIn } from '../src/sign-in.js'
import { registerSignInTools } from '../src/sign-in-tools.js'
import { mockOpeningBrowser, submitSecretPage } from '../src/testing/browsers.js'
import { connectInMemory } from '../src/testing/in-memory.js'
import { toolNameProblem } from '../src/testing/tool-names.js'

const { home } = vi.hoisted(() => ({ home: { path: '' } }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-sign-in-tools-'))

afterAll(() => rm(home.path, { recursive: true, force: true }))

// Text that must never reach a result: it stands for a pasted value a provider quoted back.
const MARKER = 'MARKER-31d7c0'
let serverCount = 0

const nextServer = (): { name: string; version: string } => {
  serverCount += 1

  return { name: `kit-tools-${serverCount}`, version: '0.0.0' }
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}): Promise<unknown> => {
  const result = await client.callTool({ name, arguments: args })
  const [block] = result.content as { type: string; text: string }[]

  return JSON.parse(block?.text ?? 'null')
}

// The Fireflies-style call site: a key pasted into the page, stored once the provider knows it.
const connectNotes = async (): Promise<{ client: Client; serverName: string }> => {
  const serverInfo = nextServer()

  const signIn = storedSignIn({
    serverInfo,
    prefix: 'notes',
    slot: 'api-key',
    label: 'Notes API key',
    acquire: secretPage({ label: 'Notes API key', issuerPage: 'https://notes.example/keys' }),
    verify: () => Promise.resolve('ada@example.com'),
    revoke: 'Revoke the key at https://notes.example/keys.',
  })

  onTestFinished(() => signIn.close())

  const client = await connectInMemory(() => {
    const server = new McpServer(serverInfo)
    registerSignInTools(server, signIn, NO_TARGET)

    return server
  }, onTestFinished)

  return { client, serverName: serverInfo.name }
}

describe('[sign-in-tools] registerSignInTools', () => {
  it('should register login, status, cancel and logout with names every client keeps and truthful annotations', async () => {
    // Arrange
    const { client, serverName } = await connectNotes()

    // Act
    const { tools } = await client.listTools()

    // Assert
    expect(tools.map(({ name, annotations }) => ({ name, annotations }))).toStrictEqual([
      {
        name: 'notes_login',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      { name: 'notes_auth_status', annotations: { readOnlyHint: true, openWorldHint: true } },
      {
        name: 'notes_login_cancel',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      {
        name: 'notes_logout',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
    ])

    expect(tools.map(({ name }) => toolNameProblem(serverName, name))).toStrictEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ])
  })

  it('should sign in from the login tool, report it through status, and forget it with logout', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)
    const { client } = await connectNotes()

    // Act
    const login = (await call(client, 'notes_login')) as { attempt: { attemptId: string } }
    const attemptId = login.attempt.attemptId
    const pending = await call(client, 'notes_auth_status', { attemptId })
    await submitSecretPage(await readFile(browser.opened[0] ?? '', 'utf8'), 'key-1')
    let status = (await call(client, 'notes_auth_status', { attemptId })) as { attempt: { phase: string } }

    while (status.attempt.phase === 'pending') {
      await new Promise((resolve) => setImmediate(resolve))
      status = (await call(client, 'notes_auth_status', { attemptId })) as { attempt: { phase: string } }
    }

    const checked = await call(client, 'notes_auth_status', { attemptId, checkCredential: true })
    const logout = await call(client, 'notes_logout')
    const after = await call(client, 'notes_auth_status', { checkCredential: true })

    // Assert
    expect(login).toStrictEqual({
      outcome: 'started',
      attempt: {
        attemptId: expect.any(String),
        target: '{}',
        phase: 'pending',
        approve:
          'Paste the Notes API key (from https://notes.example/keys) into the page that opened in the browser and ' +
          'press Send.',
      },
      next:
        "Tell the human what to approve. Then call notes_auth_status with this call's target fields and attemptId " +
        `"${attemptId}" for the result; notes_login_cancel with it ends the attempt.`,
    })

    expect(pending).toStrictEqual({ attempt: expect.objectContaining({ phase: 'pending' }) })
    expect(status).toStrictEqual({
      attempt: expect.objectContaining({ phase: 'signed_in', identity: 'ada@example.com' }),
    })
    expect(checked).toMatchObject({ credential: { state: 'works', identity: 'ada@example.com' } })

    expect(logout).toStrictEqual({ forgotten: true, revoke: 'Revoke the key at https://notes.example/keys.' })
    expect(after).toMatchObject({ credential: { state: 'missing', detail: 'No Notes API key is stored.' } })
  })

  it('should cancel an attempt through the cancel tool, and refuse an unknown attempt id as an error result', async () => {
    // Arrange
    mockOpeningBrowser(onTestFinished)
    const { client } = await connectNotes()
    const login = (await call(client, 'notes_login')) as { attempt: { attemptId: string } }

    // Act
    const cancelled = await call(client, 'notes_login_cancel', { attemptId: login.attempt.attemptId })
    const unknown = await client.callTool({ name: 'notes_login_cancel', arguments: { attemptId: 'no-such' } })

    // Assert
    expect(cancelled).toMatchObject({ phase: 'cancelled', outcome: 'Cancelled with notes_login_cancel.' })
    expect(unknown.isError).toBe(true)
    expect(unknown.content).toStrictEqual([
      {
        type: 'text',
        text: JSON.stringify({ error: { message: 'There is no sign-in attempt no-such.', code: 'NOT_FOUND' } }),
      },
    ])
  })

  it('should answer busy, naming the cancel call, when another target holds the shared claim', async () => {
    // Arrange - two sites share one fixed callback port, as Atlassian's do
    const serverInfo = nextServer()

    const signIn = createSignIn<{ site: string }, string>({
      serverInfo,
      prefix: 'jira',
      label: 'Atlassian sign-in',
      schema: z.string(),
      targetSchema: z.object({ site: z.string() }),
      targetIdentity: ({ site }) => site,
      slot: ({ site }) => `site-${site}`,
      claim: () => 'callback-port',
      acquire: (_target, ctx) =>
        new Promise((_resolve, reject) => {
          void ctx.pending('Approve the Atlassian app.')
          ctx.signal.addEventListener('abort', () => reject(new Error('the attempt ended')))
        }),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => signIn.close())

    const client = await connectInMemory(() => {
      const server = new McpServer(serverInfo)
      registerSignInTools(server, signIn, z.object({ site: z.string().describe('The site, for example "acme"') }))

      return server
    }, onTestFinished)

    const first = (await call(client, 'jira_login', { site: 'acme' })) as { attempt: { attemptId: string } }

    // Act
    const joined = await call(client, 'jira_login', { site: 'acme' })
    const busy = await call(client, 'jira_login', { site: 'other' })
    const { tools } = await client.listTools()

    // Assert
    const id = first.attempt.attemptId

    expect(joined).toMatchObject({
      outcome: 'joined',
      attempt: { attemptId: id },
      next:
        "Tell the human what to approve. Then call jira_auth_status with this call's target fields and attemptId " +
        `"${id}" for the result; jira_login_cancel with it ends the attempt.`,
    })

    expect(busy).toMatchObject({
      outcome: 'busy',
      attempt: { attemptId: id, target: '{"site":"acme"}' },
      next:
        'Another sign-in ({"site":"acme"}) holds what this one needs. Call jira_login again with this call\'s target ' +
        `fields once it has ended, or end it now with jira_login_cancel and attemptId "${id}".`,
    })

    expect(tools.map(({ name }) => name)).toStrictEqual(['jira_login', 'jira_auth_status', 'jira_login_cancel'])
  })

  it('should parse the target once, so a strict target and a transform reach the sign-in as the SDK parsed them', async () => {
    // Arrange - a transform that parsing twice would apply twice, on a target that refuses unknown keys
    const serverInfo = nextServer()
    const targets: string[] = []

    const signIn = createSignIn<{ site: string }, string>({
      serverInfo,
      prefix: 'wiki',
      label: 'wiki sign-in',
      schema: z.string(),
      targetSchema: z.object({ site: z.string() }),
      targetIdentity: ({ site }) => site,
      slot: ({ site }) => {
        targets.push(site)

        return `site-${site}`
      },
      acquire: () => Promise.resolve('token'),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => signIn.close())

    const client = await connectInMemory(() => {
      const server = new McpServer(serverInfo)
      registerSignInTools(server, signIn, z.strictObject({ site: z.string().transform((site) => `${site}-x`) }))

      return server
    }, onTestFinished)

    // Act
    const login = (await call(client, 'wiki_login', { site: 'acme' })) as { attempt: { attemptId: string } }
    const status = await call(client, 'wiki_auth_status', { site: 'acme', attemptId: login.attempt.attemptId })

    // Assert
    expect(login).toMatchObject({
      attempt: { target: '{"site":"acme-x"}', phase: 'signed_in' },
      next: 'It is already signed in; nothing is left to approve.',
    })

    expect(status).toMatchObject({ attempt: { attemptId: login.attempt.attemptId, phase: 'signed_in' } })
    expect(new Set(targets)).toStrictEqual(new Set(['acme-x']))
  })

  it('should keep a provider’s text out of every result, the attempt’s and the check’s', async () => {
    // Arrange - a refusal and a failing check that quote what the provider sent
    const serverInfo = nextServer()

    const signIn = createSignIn<Record<string, never>, string>({
      serverInfo,
      prefix: 'crm',
      label: 'CRM key',
      schema: z.string(),
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'key',
      acquire: () => Promise.resolve('pasted'),
      verify: () => Promise.reject(new ToolError(`The CRM said: unknown key ${MARKER}`, 'AUTH_INVALID')),
      check: () => Promise.reject(new ToolError(`upstream error ${MARKER}`, 'EXTERNAL_API_ERROR')),
    })

    onTestFinished(() => signIn.close())

    const client = await connectInMemory(() => {
      const server = new McpServer(serverInfo)
      registerSignInTools(server, signIn, NO_TARGET)

      return server
    }, onTestFinished)

    // Act
    const login = await client.callTool({ name: 'crm_login', arguments: {} })
    const status = await client.callTool({ name: 'crm_auth_status', arguments: { checkCredential: true } })

    // Assert
    expect(JSON.stringify([login, status])).not.toContain(MARKER)

    expect(JSON.parse((status.content as { text: string }[])[0]?.text ?? '')).toStrictEqual({
      attempt: expect.objectContaining({
        phase: 'refused',
        outcome: 'The provider or the human refused the sign-in (AUTH_INVALID).',
      }),
      credential: { state: 'unknown', detail: 'The check failed (EXTERNAL_API_ERROR).' },
    })

    expect(JSON.parse((login.content as { text: string }[])[0]?.text ?? '')).toMatchObject({
      next: 'It already ended as refused; call crm_login again for a new attempt.',
    })
  })

  it.for(['rejects', 'throws before it returns a promise'] as const)(
    'should keep the text of a refresh that %s out of a protected tool’s result, keeping the stored credential',
    async (mode) => {
      // Arrange - a tool that refreshes the stored token before its API call; the refresh quotes the token back, as a
      // header builder that refuses a malformed value does
      const serverInfo = nextServer()

      const signIn = createSignIn<Record<string, never>, string>({
        serverInfo,
        prefix: 'crm',
        label: 'CRM token',
        schema: z.string(),
        targetSchema: NO_TARGET,
        targetIdentity: () => '',
        slot: () => 'token',
        acquire: () => Promise.resolve('stored-token'),
        verify: () => Promise.resolve(null),
        check: () => Promise.resolve(null),
      })

      onTestFinished(() => signIn.close())
      await signIn.start({}, new AbortController().signal)

      const client = await connectInMemory(() => {
        const server = new McpServer(serverInfo)

        server.registerTool(
          'crm_read',
          { description: 'Read a record.', inputSchema: z.object({}) },
          fitted(
            serverInfo,
            () => 'too large',
            async (_args, ctx) => {
              const token = await signIn.update(
                {},
                (current) => {
                  const error = new ToolError(`token ${current} rejected: ${MARKER}`, 'EXTERNAL_API_ERROR')

                  if (mode === 'rejects') {
                    return Promise.reject(error)
                  }

                  throw error
                },
                ctx.mcpReq.signal
              )

              return textResult({ token })
            }
          )
        )

        return server
      }, onTestFinished)

      // Act
      const result = await client.callTool({ name: 'crm_read', arguments: {} })

      // Assert
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result)).not.toContain(MARKER)
      expect(JSON.stringify(result)).not.toContain('stored-token')

      expect(JSON.parse((result.content as { text: string }[])[0]?.text ?? '')).toStrictEqual({
        error: { message: 'Refreshing the CRM token failed (EXTERNAL_API_ERROR).', code: 'EXTERNAL_API_ERROR' },
      })

      expect(await signIn.credential({}, new AbortController().signal)).toBe('stored-token')
    }
  )

  it.for(['attemptId', 'checkCredential'])(
    'should refuse a target with a field named %s, which status takes',
    (field) => {
      // Arrange
      const signIn = createSignIn<Record<string, string>, string>({
        serverInfo: nextServer(),
        prefix: 'wiki',
        label: 'wiki sign-in',
        schema: z.string(),
        targetSchema: z.record(z.string(), z.string()),
        targetIdentity: () => '',
        slot: () => 'wiki',
        acquire: () => Promise.resolve('token'),
        verify: () => Promise.resolve(null),
        check: () => Promise.resolve(null),
      })

      onTestFinished(() => signIn.close())

      // Act
      const registering = (): void =>
        registerSignInTools(new McpServer(nextServer()), signIn, z.object({ [field]: z.string() }))

      // Assert
      expect(registering).toThrow(`The wiki sign-in target cannot have a field named ${field}`)
    }
  )

  it('should tell a caller that joined a shared approval for another target to check its own target after', async () => {
    // Arrange - two servers share one approval scope; the first started it for its own profile
    const scope = `kit-tools-shared-${serverCount}`
    const pendingUntilEnded = (
      _target: unknown,
      ctx: { pending: (approve: string) => Promise<void>; signal: AbortSignal }
    ) =>
      new Promise<string>((_resolve, reject) => {
        void ctx.pending('Approve the AWS access request.')
        ctx.signal.addEventListener('abort', () => reject(new Error('the attempt ended')))
      })

    const make = (profile: string) => {
      const serverInfo = nextServer()

      const signIn = createSignIn<{ profile: string }, string>({
        serverInfo,
        prefix: 'aws',
        label: 'AWS sign-in',
        scope,
        schema: z.string(),
        targetSchema: z.object({ profile: z.string() }),
        targetIdentity: ({ profile }) => profile,
        slot: () => 'sso-portal',
        acquire: pendingUntilEnded,
        verify: () => Promise.resolve(null),
        check: () => Promise.resolve(null),
      })

      onTestFinished(() => signIn.close())

      return { signIn, serverInfo, profile }
    }

    const first = make('dev')
    const second = make('prod')
    await first.signIn.start({ profile: 'dev' }, new AbortController().signal)

    const client = await connectInMemory(() => {
      const server = new McpServer(second.serverInfo)
      registerSignInTools(
        server,
        second.signIn,
        z.object({ profile: z.string().describe('The profile, for example "dev"') })
      )

      return server
    }, onTestFinished)

    // Act
    const joined = (await call(client, 'aws_login', { profile: 'prod' })) as { outcome: string; next: string }

    // Assert
    expect(joined.outcome).toBe('joined')
    expect(joined.next).toContain(
      'It was started for {"profile":"dev"}; once it has signed in, aws_auth_status with checkCredential true tells ' +
        'whether this target works.'
    )
  })

  it('should not advise approving an attempt that a newer one replaced while the login read it', async () => {
    // Arrange - a sign-in whose start reports a joined attempt already superseded, as a race between two reads can
    const serverInfo = nextServer()

    const real = createSignIn<Record<string, never>, string>({
      serverInfo,
      prefix: 'crm',
      label: 'CRM key',
      schema: z.string(),
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'key',
      acquire: () => Promise.resolve('value'),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => real.close())

    const replaced = {
      ...real,
      start: () =>
        Promise.resolve({
          outcome: 'joined' as const,
          attempt: { attemptId: 'old', target: '{}', phase: 'pending' as const, supersededBy: 'newer' },
        }),
    }

    const client = await connectInMemory(() => {
      const server = new McpServer(serverInfo)
      registerSignInTools(server, replaced, NO_TARGET)

      return server
    }, onTestFinished)

    // Act
    const login = (await call(client, 'crm_login')) as { next: string }

    // Assert
    expect(login.next).toBe(
      'That attempt was replaced by attempt "newer"; call crm_login again with this call\'s target fields.'
    )
  })

  it('should offer replaceClient on the login of a sign-in with an owner client, and say when a join ignores it', async () => {
    // Arrange - a first login has opened the client page
    const browser = mockOpeningBrowser(onTestFinished)
    const serverInfo = nextServer()
    const client = googleOwnerClient(`kit-tools-client-${serverCount}`)

    const gmail = <TTarget>(targetSchema: z.ZodType<TTarget>): ISignIn<TTarget, string> => {
      const signIn = createSignIn<TTarget, string>({
        serverInfo,
        targetSchema,
        targetIdentity: () => 'gmail',
        prefix: 'mail',
        label: 'Gmail sign-in',
        schema: z.string(),
        slot: () => 'gmail',
        acquire: async (_target, ctx) => (await client.forAttempt(ctx)).clientId,
        verify: () => Promise.resolve(null),
        check: () => Promise.resolve(null),
        client,
      })

      onTestFinished(() => signIn.close())

      return signIn
    }

    const signIn = gmail(NO_TARGET)
    const reserved: string = 'replaceClient'

    const mcp = await connectInMemory(() => {
      const server = new McpServer(serverInfo)
      registerSignInTools(server, signIn, NO_TARGET)

      return server
    }, onTestFinished)

    const first = (await call(mcp, 'mail_login')) as { attempt: { attemptId: string } }

    // Act
    const { tools } = await mcp.listTools()
    const joined = (await call(mcp, 'mail_login', { replaceClient: true })) as { outcome: string; next: string }
    const registering = (): void =>
      registerSignInTools(
        new McpServer(nextServer()),
        gmail(z.record(z.string(), z.string())),
        z.object({ [reserved]: z.string() })
      )

    // Assert
    const login = tools.find(({ name }) => name === 'mail_login')

    expect(Object.keys(login?.inputSchema.properties ?? {})).toStrictEqual(['replaceClient'])
    expect(login?.description).toContain(
      'With no Google OAuth client set up, the page first asks the human for one, and the consent follows.'
    )

    expect(browser.opened).toHaveLength(1)
    expect(joined.outcome).toBe('joined')
    expect(joined.next).toBe(
      "Tell the human what to approve. Then call mail_auth_status with this call's target fields and attemptId " +
        `"${first.attempt.attemptId}" for the result; mail_login_cancel with it ends the attempt. replaceClient applied ` +
        'to nothing: this call joined an attempt in flight; end that attempt with mail_login_cancel, then call ' +
        'mail_login with replaceClient again.'
    )

    expect(registering).toThrow('The Gmail sign-in target cannot have a field named replaceClient: mail_login takes it')
  })

  it('should pass a target field named replaceClient through unchanged for a sign-in without an owner client', async () => {
    // Arrange - the field is the package's own target, not a start option
    const serverInfo = nextServer()
    const targets: unknown[] = []

    const signIn = createSignIn<{ replaceClient: boolean }, string>({
      serverInfo,
      prefix: 'crm',
      label: 'CRM sign-in',
      schema: z.string(),
      targetSchema: z.object({ replaceClient: z.boolean() }),
      targetIdentity: ({ replaceClient }) => String(replaceClient),
      slot: (target) => {
        targets.push(target)

        return 'crm'
      },
      acquire: () => Promise.resolve('token'),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => signIn.close())

    const mcp = await connectInMemory(() => {
      const server = new McpServer(serverInfo)
      registerSignInTools(server, signIn, z.object({ replaceClient: z.boolean() }))

      return server
    }, onTestFinished)

    // Act
    const login = (await call(mcp, 'crm_login', { replaceClient: true })) as {
      outcome: string
      attempt: { target: string }
    }

    // Assert
    expect(login.outcome).toBe('started')
    expect(login.attempt.target).toBe('{"replaceClient":true}')
    expect(targets).toContainEqual({ replaceClient: true })
  })
})
