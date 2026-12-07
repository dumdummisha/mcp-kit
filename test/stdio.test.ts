import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { stagePackage, startStdioServer } from '../src/testing/stdio.js'

// The helper's private HOME is made with mkdtemp; recording what it returns lets a test check that the folder is gone.
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()

  return { ...fs, mkdtemp: vi.fn(fs.mkdtemp) }
})

const { mkdtemp: recordedMkdtemp } = await import('node:fs/promises')

// Collects the helper's teardowns so a test runs them itself, in the order they were registered.
const registrar = (): { cleanups: (() => Promise<void>)[]; runCleanups: () => Promise<void> } => {
  const cleanups: (() => Promise<void>)[] = []

  return {
    cleanups,
    runCleanups: async () => {
      for (const cleanup of cleanups) {
        await cleanup()
      }
    },
  }
}

const homesMade = async (): Promise<string[]> =>
  Promise.all(vi.mocked(recordedMkdtemp).mock.results.map((result) => result.value as Promise<string>))

describe('[testing] startStdioServer', () => {
  it.for<[string, (folder: string) => Promise<{ executable: string; cwd: string }>, string]>([
    [
      'a working directory that does not exist',
      async (folder) => ({ executable: process.execPath, cwd: join(folder, 'missing') }),
      'ENOENT',
    ],
    [
      'an entry without execute permission',
      async (folder) => {
        await writeFile(join(folder, 'cli.js'), '#!/usr/bin/env node\n', { mode: 0o644 })

        return { executable: join(folder, 'cli.js'), cwd: folder }
      },
      'EACCES',
    ],
  ])('should reject at once on %s and remove its HOME in the teardown', async ([, arrange, code]) => {
    // Arrange
    const folder = await mkdtemp(join(tmpdir(), 'mcp-kit-stdio-'))
    onTestFinished(() => rm(folder, { recursive: true, force: true }))
    const options = await arrange(folder)
    vi.mocked(recordedMkdtemp).mockClear()
    const { cleanups, runCleanups } = registrar()

    // Act
    const starting = startStdioServer(options, (cleanup) => cleanups.push(cleanup))

    // Assert
    await expect(starting).rejects.toThrow(code)

    const [home] = await homesMade()
    await runCleanups()

    expect(home).toMatch(/mcp-kit-home-/u)
    await expect(stat(home ?? '')).rejects.toThrow('ENOENT')
  })

  it('should refuse a HOME from the caller before making any folder', async () => {
    vi.mocked(recordedMkdtemp).mockClear()
    const { cleanups } = registrar()

    const starting = startStdioServer({ executable: process.execPath, cwd: tmpdir(), env: { HOME: '/' } }, (cleanup) =>
      cleanups.push(cleanup)
    )

    await expect(starting).rejects.toThrow("HOME is the helper's private folder")
    expect(vi.mocked(recordedMkdtemp).mock.calls).toStrictEqual([])
    expect(cleanups).toStrictEqual([])
  })
})

describe('[testing] stagePackage', () => {
  it('should stage the parts a package without a server ships, its mcp.json included, and no dist/', async () => {
    // Arrange - hooks/, skills/ and a wrapped server's mcp.json, beside sources that do not ship
    const root = await mkdtemp(join(tmpdir(), 'mcp-kit-stage-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, 'hooks'))
    await mkdir(join(root, 'skills', 'guide'), { recursive: true })
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'hooks', 'stop.sh'), '#!/bin/sh\n')
    await writeFile(join(root, 'skills', 'guide', 'SKILL.md'), '# Guide\n')
    await writeFile(join(root, 'mcp.json'), '{"mcpServers":{}}\n')
    await writeFile(join(root, 'src', 'notes.ts'), '')
    const { cleanups, runCleanups } = registrar()
    onTestFinished(runCleanups)

    // Act
    const staged = await stagePackage(root, (cleanup) => cleanups.push(cleanup))

    // Assert
    expect((await readdir(staged)).sort()).toStrictEqual(['hooks', 'mcp.json', 'skills'])
    expect(await readFile(join(staged, 'mcp.json'), 'utf8')).toBe('{"mcpServers":{}}\n')
  })
})
