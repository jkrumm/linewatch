import { Elysia } from 'elysia'
import { z } from 'zod'

const healthBody = z.object({
  status: z.enum(['ok', 'degraded', 'draining']),
  version: z.string(),
  reasons: z.array(z.string()),
})

/**
 * `/health` answers what the process lifecycle holds in memory (basalt-server/lifecycle): 200
 * while it serves, 503 once a signal has started the drain. `respond` is
 * `lifecycle.health.response`; the route knows nothing else about it.
 */
export const healthRoute = (respond: () => Response) =>
  new Elysia().get(
    '/health',
    {
      response: { 200: healthBody, 503: healthBody },
      detail: {
        tags: ['System'],
        summary: 'Liveness probe',
        description:
          "Returns `{ status, version, reasons }`: 200 with `ok` or `degraded`, 503 with `draining` once the process was told to stop. `version` is the commit the running release was built from (`make deploy`, `make version`), `unknown` outside a release. No auth required. Also used by the rollback container's healthcheck.",
      },
    },
    () => respond(),
  )
