#!/usr/bin/env node
import { runCli, serveOverStdio } from '@dumdummisha/mcp-kit'

import { createServer } from './server.js'

// No arguments serves over stdio and links skills/ into the clients' folders, as a client the user connects starts it;
// `serve` serves and links nothing, for an app that runs the server as its own child; `sync` links once and exits.
await runCli({ serve: () => serveOverStdio(createServer) })
