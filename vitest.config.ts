import { defineConfig } from 'vitest/config'

// The template's tests run in a package made from it, not in the kit.
export default defineConfig({ test: { include: ['test/**/*.test.ts'] } })
