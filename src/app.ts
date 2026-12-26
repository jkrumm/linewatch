import { Elysia } from 'elysia'
import { z } from 'zod'
import { openapi } from '@elysia/openapi'
import { autoHead } from 'elysia/auto-head'
import { bearer, parseTokens, problemFromError, requestSpan } from 'basalt-server/elysia'
import { config } from './config.js'
import { ACTOR_HEADER, POLLING_ACTORS } from './lib/actor.js'
import { log } from './lib/log.js'
import { healthRoute } from './routes/health.js'
import { probesRoutes } from './routes/probes.js'
import { statusRoute } from './routes/status.js'
import { outagesRoutes } from './routes/outages.js'
import { speedtestsRoutes } from './routes/speedtests.js'
import { eventsRoutes } from './routes/events.js'
import { interventionsRoutes } from './routes/interventions.js'
import { routerRoutes } from './routes/router.js'
import { routerActionRoutes } from './routes/router-actions.js'

// One plain token in the environment; the name only satisfies the shape. A token shorter than
// 32 characters or holding whitespace stops the boot here.
const tokens = parseTokens(`linewatch:${config.token}`, 'LINEWATCH_TOKEN')

/**
 * The parts of the tree that need the bearer: the five routes that write to the historical record or
 * act on the line. A prefix matches the path or the path plus a slash, so `GET /api/router` stays open.
 * A new write route goes under one of these; `app.test.ts` fails when one is left outside.
 */
export const GUARDED_PREFIXES = [
  '/api/probes',
  '/api/interventions',
  '/api/router/poll',
  '/api/router/actions',
] as const

/** Loopback self-polls: 108,000 spans a week, with no trace context to join. */
const isPoll = (request: Request) =>
  request.method === 'GET' && POLLING_ACTORS.includes(request.headers.get(ACTOR_HEADER) ?? '')

/** The composition root of the HTTP surface: every route, the OpenAPI document, the error log. */
export function createApp(deps: { health: () => Response }) {
  return (
    new Elysia()
      .use(requestSpan({ ignorePaths: ['/health'], shouldTrace: (request) => !isPoll(request) }))
      // Synchronous, and before autoHead: an async onRequest ahead of autoHead answers 500 on a route's first request.
      .use(bearer({ tokens, publicPaths: [], guardedPrefixes: GUARDED_PREFIXES }))
      // Elysia 2 no longer answers HEAD on a GET route by itself.
      .use(autoHead())
      .use(
        openapi({
          mapJsonSchema: { zod: z.toJSONSchema },
          // `autoHead` registers a HEAD twin per GET route; the document lists the routes as written.
          exclude: { methods: ['options', 'head'] },
          documentation: {
            info: {
              title: 'linewatch',
              version: '0.1.0',
              description:
                'Historical record of one internet connection: uptime, outage duration, and throughput. ' +
                '30-second ping cycles feed an outage state machine; hourly Ookla runs measure throughput ' +
                'and loaded (bufferbloat) latency. Reads are open on the tailnet. `Authorization: Bearer ' +
                '<token>` is required by the five routes that write to the historical record or act on the line — ' +
                '`POST /api/probes`, `POST /api/interventions`, `POST /api/router/poll`, ' +
                '`POST /api/router/actions/reconnect` and `POST /api/router/actions/reboot` — the last two of which also need ' +
                '`LINEWATCH_ROUTER_WRITE=1`, an independent switch that is off by default.',
            },
            components: {
              securitySchemes: {
                BearerAuth: { type: 'http', scheme: 'bearer' },
              },
            },
            tags: [
              { name: 'Probes', description: 'Ping-cycle ingest.' },
              { name: 'Outages', description: 'Materialised outage history.' },
              {
                name: 'Speed Tests',
                description: 'Hourly Ookla throughput + loaded-latency runs.',
              },
              {
                name: 'Events',
                description: 'Timeline overlay (interventions, link/config changes, notes).',
              },
              {
                name: 'Router',
                description:
                  'Carrier-side line health and per-interface throughput, polled read-only from the router.',
              },
              { name: 'Status', description: 'Current line status in one call.' },
              { name: 'System', description: 'Health and discovery.' },
            ],
          },
        }),
      )
      // Every error is logged once, with the request's trace id (none for /health and the loopback polls,
      // which get no span): a server error at error severity with its exception, a client's at warn with its
      // status, method and path only (a validation error carries the request body).
      .onError(({ error, request }) => {
        const response = problemFromError(error, (cause) =>
          log.error('request failed', { error: cause }),
        )
        if (response.status < 500) {
          // The path only: an unmatched route has no span name, and a query string may carry anything.
          const { method } = request
          const { pathname: path } = new URL(request.url)
          log.warn('request refused', { status: response.status, method, path })
        }
        return response
      })
      .use(healthRoute(deps.health))
      .use(probesRoutes)
      .use(statusRoute)
      .use(outagesRoutes)
      .use(speedtestsRoutes)
      .use(eventsRoutes)
      .use(interventionsRoutes)
      .use(routerRoutes)
      .use(routerActionRoutes)
  )
}
