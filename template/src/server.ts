import { fitted, skillsDirectory, textResult } from '@dumdummisha/mcp-kit'
import { McpServer } from '@modelcontextprotocol/server'
import { type SkillCatalog } from '@modelcontextprotocol/server/ext/skills'
import { z } from 'zod'

export const SERVER_INFO = { name: '__SERVER_NAME__', version: '0.1.0' }

export const SKILLS_DIRECTORY = skillsDirectory(import.meta.url)

// Where the skills extension serves the guide, also readable with resources/read.
export const SKILL_URI = 'skill://__CONCERN__/SKILL.md'

// The whole text stays within 512 characters, the part every client keeps, so no client cuts off the essentials. The
// guide is named only when the package serves it.
const INSTRUCTIONS = '__SERVER_NAME__ MCP server.'
const GUIDE_INSTRUCTIONS = `Before the first call, read the resource ${SKILL_URI}: the full guide.`

// serveOverStdio calls this once per client connection; anything shared (the skill catalog, clients, caches) is created
// once outside and passed in. A package without skills/ gets no catalog.
export const createServer = (skills: SkillCatalog | undefined): McpServer => {
  const instructions = skills === undefined ? INSTRUCTIONS : `${INSTRUCTIONS} ${GUIDE_INSTRUCTIONS}`
  const server = new McpServer(SERVER_INFO, { instructions })

  server.registerTool(
    '__TOOL_PREFIX___echo',
    {
      title: 'Echo text',
      description: 'Return the text it is given. A sample tool; replace it with the real ones.',
      inputSchema: z.object({ text: z.string().describe('Text to return, for example "hello"') }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    fitted(
      SERVER_INFO,
      () => 'The text is too large for one MCP response: send less.',
      ({ text }) => Promise.resolve(textResult({ text }))
    )
  )

  skills?.attach(server)

  return server
}
