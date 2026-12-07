// An extra entry the build bundles into hooks/stop.js, with zod inside it.
import { z } from 'zod'

process.stdout.write(z.string().parse('stop hook ran'))
