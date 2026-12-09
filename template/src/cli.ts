#!/usr/bin/env node
import { runCli, serveOverStdio } from '@dumdummisha/mcp-kit'

import { createServer } from './server.js'

await runCli({ serve: () => serveOverStdio(createServer) })
