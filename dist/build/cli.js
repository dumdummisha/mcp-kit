#!/usr/bin/env node
import { errorMessage } from '../errors.js';
import { buildPackage, writeLaunchDescriptor } from './index.js';
// Run as a package's `build` script, from its root: the bundles first, then the launch descriptor of the built server.
try {
    await buildPackage(process.cwd());
    await writeLaunchDescriptor(process.cwd());
}
catch (error) {
    process.stderr.write(`Build failed: ${errorMessage(error)}\n`);
    process.exitCode = 1;
}
