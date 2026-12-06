import { execFile } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { describe, expect, it, onTestFinished } from 'vitest'

import { copyTemplate, packageNames } from '../scripts/new-package.js'
import { loadServedSkills } from '../src/skills.js'

const SCRIPT = fileURLToPath(new URL('../scripts/new-package.ts', import.meta.url))

// A private folder for one test, removed when it finishes.
const scratch = async (): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), 'mcp-kit-new-package-'))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))

  return folder
}

describe('[scripts] new-package - a package from the template', () => {
  it('should refuse a concern whose sample tool name passes 63 characters, before creating anything', async () => {
    // Arrange - mcp__misha-<c>__<c>_echo is 18 + 2 × 23 = 64 characters
    const into = await scratch()
    const concern = 'a'.repeat(23)

    // Act
    const run = promisify(execFile)(process.execPath, [SCRIPT, concern, '--into', into, '--kit-ref', '0'.repeat(40)])

    // Assert
    await expect(run).rejects.toThrow('characters, more than 63')
    expect(await readdir(into)).toStrictEqual([])
    expect(packageNames('a'.repeat(22)).serverName).toBe(`misha-${'a'.repeat(22)}`)
  })

  it.for(['true', '123', 'http-client'])('should keep the skill name %s a string', async (concern) => {
    // Arrange
    const target = join(await scratch(), `${concern}-mcp`)

    // Act
    await copyTemplate(concern, target)

    // Assert - strict loading refuses a skill whose name YAML reads as a boolean or a number
    await expect(loadServedSkills(join(target, 'skills'))).resolves.toBeDefined()
  })
})
