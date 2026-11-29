import { Elysia } from 'elysia'
import { z } from 'zod'
import { config } from '../config.js'

export const healthRoute = new Elysia().get(
  '/health',
  () => ({ status: 'ok' as const, sha: config.sha }),
  {
    response: z.object({ status: z.literal('ok'), sha: z.string().nullable() }),
    detail: {
      tags: ['System'],
      summary: 'Liveness probe',
      description:
        'Returns `{ status: "ok", sha }` if the process is up. `sha` is the commit the running release was built from (`make deploy`, `make version`), null outside a release. No auth required. Also used by the rollback container\'s healthcheck.',
    },
  },
)
