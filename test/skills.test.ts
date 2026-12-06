import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SkillsClient } from '@modelcontextprotocol/client/ext/skills'
import { McpServer } from '@modelcontextprotocol/server'
import { describe, expect, it, onTestFinished } from 'vitest'

import { loadServedSkills, skillsDirectory } from '../src/skills.js'
import { connectInMemory } from '../src/testing/in-memory.js'

const FIXTURE_SKILLS = fileURLToPath(new URL('fixtures/skills', import.meta.url))
const GUIDE_URI = 'skill://kit-guide/SKILL.md'

const temporaryFolder = async (): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), 'mcp-kit-skills-'))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))

  return folder
}

describe('[skills] Served skills', () => {
  it('should resolve the skills folder beside the folder of the calling module', () => {
    expect(skillsDirectory('file:///package/dist/cli.js')).toBe('/package/skills')
  })

  it('should serve a skill through resources/read and the skills extension', async () => {
    // Arrange
    const catalog = await loadServedSkills(FIXTURE_SKILLS)
    const guide = await readFile(join(FIXTURE_SKILLS, 'kit-guide', 'SKILL.md'), 'utf8')

    const client = await connectInMemory(() => {
      const server = new McpServer({ name: 'kit-test', version: '0.0.0' })
      catalog?.attach(server)

      return server
    }, onTestFinished)

    // Act
    const { contents } = await client.readResource({ uri: GUIDE_URI })
    const listed = await new SkillsClient(client).list()

    // Assert
    expect(contents).toStrictEqual([{ uri: GUIDE_URI, mimeType: 'text/markdown', text: guide }])
    expect(listed.skills.map((skill) => skill.uri)).toStrictEqual([GUIDE_URI])
  })

  it('should give no catalog when the package has no skills folder', async () => {
    const folder = await temporaryFolder()

    expect(await loadServedSkills(join(folder, 'skills'))).toBe(undefined)
  })

  it('should refuse a skills path that is a file', async () => {
    const folder = await temporaryFolder()
    await writeFile(join(folder, 'skills'), '')

    await expect(loadServedSkills(join(folder, 'skills'))).rejects.toThrow('is not a folder')
  })

  it('should refuse a skill whose name does not match its folder instead of skipping it', async () => {
    // Arrange
    const folder = await temporaryFolder()
    await mkdir(join(folder, 'skills', 'guide'), { recursive: true })

    await writeFile(
      join(folder, 'skills', 'guide', 'SKILL.md'),
      '---\nname: other\ndescription: Mismatched.\n---\n\nBody\n'
    )

    // Act + Assert
    await expect(loadServedSkills(join(folder, 'skills'))).rejects.toThrow()
  })
})
