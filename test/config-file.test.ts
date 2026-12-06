import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'

import { readJsonConfig } from '../src/config-file.js'

const SCHEMA = z.object({ host: z.string() })

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcp-kit-config-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
})

describe('[config-file] readJsonConfig', () => {
  it('should read a file that matches the schema', async () => {
    // Arrange
    const path = join(root, 'config.json')
    await writeFile(path, JSON.stringify({ host: 'db.example' }))

    // Act
    const config = await readJsonConfig(path, SCHEMA)

    // Assert
    expect(config).toStrictEqual({ host: 'db.example' })
  })

  it('should give null for a file that does not exist', async () => {
    // Act
    const config = await readJsonConfig(join(root, 'missing.json'), SCHEMA)

    // Assert
    expect(config).toBeNull()
  })

  it.for([
    ['not JSON', '{ host', /^Invalid JSON in config file .*config\.json: /u],
    ['off the schema', JSON.stringify({ host: 1 }), /^Invalid config file .*config\.json:\n.*host/su],
  ] as const)('should refuse a file that is %s, naming it', async ([, text, message]) => {
    // Arrange
    const path = join(root, 'config.json')
    await writeFile(path, text)

    // Act + Assert
    await expect(readJsonConfig(path, SCHEMA)).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message })
  })
})
