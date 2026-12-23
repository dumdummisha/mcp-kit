// A Node stand-in for the gated CLI: it records that it ran in its marker file, echoes stdin to stdout, and exits at
// the end of stdin. The control is the same program started ungated: the time it needs to record its marker is the
// time a released program would have needed, so a gated marker still absent by then shows the program did not run.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { type IGatedProcess, launchGated } from '../src/gated-launch.js'
import { probeProcess, readProcessIdentity } from '../src/process-identity.js'

const STAND_IN = [
  "import { appendFileSync } from 'node:fs'",
  "appendFileSync(process.argv[2], 'ran\\n')",
  "process.stdin.on('data', (chunk) => process.stdout.write(chunk))",
  "process.stdin.on('end', () => { process.stderr.write('bye'); process.exitCode = 0 })",
].join('\n')

interface IFixture {
  readonly root: string
  readonly script: string
}

const fixture = async (): Promise<IFixture> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-gated-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const script = join(root, 'stand-in.mjs')
  writeFileSync(script, STAND_IN)

  return { root, script }
}

// Runs the stand-in ungated until it has recorded its marker.
const runControl = async ({ root, script }: IFixture): Promise<void> => {
  const marker = join(root, 'control')
  const control = spawn(process.execPath, [script, marker], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
  const exited = once(control, 'exit')

  while (!existsSync(marker)) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  control.stdin.end()
  await exited
}

// Launches the stand-in gated, owned by the test: the teardown aborts it unless it was released and has exited.
const launch = async ({ root, script }: IFixture, marker: string): Promise<IGatedProcess> => {
  const gated = await launchGated(
    { program: process.execPath, args: [script, marker], cwd: root, env: process.env },
    new AbortController().signal
  )

  onTestFinished(async () => {
    if (gated.child.exitCode === null && gated.child.signalCode === null) {
      await gated.abort()
    }
  })

  return gated
}

const readAll = async (stream: NodeJS.ReadableStream): Promise<string> => {
  const chunks: Buffer[] = []

  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Buffer))
  }

  return Buffer.concat(chunks).toString()
}

describe('[gated-launch] launchGated', () => {
  it('should not run the program before release, with its own identity known first', async () => {
    // Arrange
    const context = await fixture()
    const marker = join(context.root, 'gated')
    const gated = await launch(context, marker)

    // Act
    await runControl(context)
    const hasRunBeforeRelease = existsSync(marker)
    const stateBeforeRelease = probeProcess(gated.identity)
    gated.release()
    const stdout = readAll(gated.stdout)
    const stderr = readAll(gated.stderr)
    gated.stdin.end('ping\n')
    const [code] = (await once(gated.child, 'exit')) as [number | null]

    // Assert
    expect({ hasRunBeforeRelease, stateBeforeRelease }).toStrictEqual({
      hasRunBeforeRelease: false,
      stateBeforeRelease: 'alive',
    })

    expect({ code, stdout: await stdout, stderr: await stderr, hasRun: existsSync(marker) }).toStrictEqual({
      code: 0,
      stdout: 'ping\n',
      stderr: 'bye',
      hasRun: true,
    })
  })

  it('should keep the identity read before release as the running program’s own', async () => {
    // Arrange
    const context = await fixture()
    const marker = join(context.root, 'gated')
    const gated = await launch(context, marker)

    // Act
    gated.release()

    while (!existsSync(marker)) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    const running = await readProcessIdentity(gated.identity.pid)
    gated.stdin.end()
    await once(gated.child, 'exit')

    // Assert
    expect(running).toStrictEqual(gated.identity)
  })

  it('should end an aborted program, never released, and refuse to release it after', async () => {
    // Arrange
    const context = await fixture()
    const marker = join(context.root, 'gated')
    const gated = await launch(context, marker)

    // Act
    await gated.abort()
    await runControl(context)

    // Assert
    expect({ state: probeProcess(gated.identity), hasRun: existsSync(marker) }).toStrictEqual({
      state: 'gone',
      hasRun: false,
    })

    expect(() => gated.release()).toThrow('aborted')
  })

  it('should start nothing for a signal aborted before the launch', async () => {
    // Arrange
    const context = await fixture()
    const controller = new AbortController()
    controller.abort()

    // Act
    const launching = launchGated(
      {
        program: process.execPath,
        args: [context.script, join(context.root, 'gated')],
        cwd: context.root,
        env: process.env,
      },
      controller.signal
    )

    // Assert
    await expect(launching).rejects.toMatchObject({ code: 'ABORTED' })
  })
})
