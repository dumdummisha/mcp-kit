import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node'
import { describe, expect, it, onTestFinished } from 'vitest'

import { copyTemplate, packageNames } from '../scripts/new-package.js'

const SCRIPT = fileURLToPath(new URL('../scripts/new-package.ts', import.meta.url))
const PLACEHOLDER = /__[A-Z_]+__|SERVER_NAME/u

// A private folder for one test, removed when it finishes.
const scratch = async (): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), 'mcp-kit-new-package-'))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))

  return folder
}

// Every file under `folder`, by its full path.
const filesUnder = async (folder: string): Promise<string[]> =>
  (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))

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

  it.for(['true', '123', 'http-client'])(
    'should fill every placeholder and keep the skill name %s a string',
    async (concern) => {
      // Arrange
      const target = join(await scratch(), `${concern}-mcp`)

      // Act
      await copyTemplate(concern, target)

      // Assert - strict loading refuses a skill whose name YAML reads as a boolean or a number
      const files = await filesUnder(target)
      const contents = await Promise.all(files.map((file) => readFile(file, 'utf8')))
      const guide = await readFile(join(target, 'skills', concern, 'SKILL.md'), 'utf8')

      expect(files.filter((file) => PLACEHOLDER.test(file))).toStrictEqual([])
      expect(files.filter((_file, index) => PLACEHOLDER.test(contents[index] ?? ''))).toStrictEqual([])
      expect(guide).toContain(`\n# misha-${concern}\n`)
      await expect(loadSkills(join(target, 'skills'), { strict: true })).resolves.toBeDefined()
    }
  )
})
