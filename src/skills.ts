import { stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { type SkillCatalog } from '@modelcontextprotocol/server/ext/skills'
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node'

import { hasErrorCode } from './errors.js'

// A package's skills/ folder sits beside src/ and dist/, so passing import.meta.url of a module in either resolves the
// same folder from the sources in tests and from the build.
export const skillsDirectory = (moduleUrl: string): string => fileURLToPath(new URL('../skills', moduleUrl))

// The package layout makes skills/ optional: a package without the folder serves no skills, and gets undefined. A
// folder that exists is loaded strictly, so a skill that fails validation stops the start instead of being skipped
// with a warning on stderr. Load once, before serving; every connection's server then calls `catalog.attach(server)`,
// which serves the skills through the skills extension and as skill:// resources.
export const loadServedSkills = async (directory: string): Promise<SkillCatalog | undefined> => {
  const stats = await stat(directory).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) {
      return undefined
    }

    throw error
  })

  if (stats === undefined) {
    return undefined
  }

  if (!stats.isDirectory()) {
    throw new Error(`${directory} is not a folder; the skills folder holds one folder per skill`)
  }

  return loadSkills(directory, { strict: true })
}
