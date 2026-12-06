#!/usr/bin/env node
import { loadServedSkills, runCli, serveOverStdio } from '@dumdummisha/mcp-kit'

import { createServer, SKILLS_DIRECTORY } from './server.js'

await runCli({
  serve: async () => {
    // The guide ships in the package and every connection's server attaches it, so it is loaded before serving.
    const skills = await loadServedSkills(SKILLS_DIRECTORY)

    serveOverStdio(() => createServer(skills))
  },
})
