#!/usr/bin/env node
import { errorMessage } from '../errors.js';
import { buildPackage } from './index.js';
// Run as a package's `build` script, from its root.
try {
    await buildPackage(process.cwd());
}
catch (error) {
    process.stderr.write(`Build failed: ${errorMessage(error)}\n`);
    process.exitCode = 1;
}
