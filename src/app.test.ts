import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { recordingTelemetry } from 'basalt-server/test'
import { count } from 'drizzle-orm'
import type { ActionResult, RouterActionExecutor } from './services/router/actions.js'
import type { RouterClient } from './services/router/client.js'
import type { RouterPoller } from './services/router/poll.js'

process.env['LINEWATCH_DB'] = ':memory:'
process.env['LINEWATCH_TOKEN'] ??= 'test-token-not-the-real-one-padded'

const { createApp, GUARDED_PREFIXES } = await import('./app.js')
const { config } = await import('./config.js')
const { db } = await import('./db/client.js')
const { resetSharedDb } = await import('./db/test-reset.js')
const { event, probeSample } = await import('./db/schema.js')
const { setRouterRuntimeForTest } = await import('./services/router/scheduler.js')

// Under a plain `bun test` files share one database: start and leave it empty.
beforeAll(resetSharedDb)
afterAll(resetSharedDb)

const app = createApp({ health: () => Response.json({ status: 'ok', version: 't', reasons: [] }) })
const request = (path: string, method = 'GET') =>
  app.handle(new Request(`http://localhost${path}`, { method }))

describe('the composed app', () => {
  test('a GET route also answers HEAD, which Elysia 2 does not do by itself', async () => {
    expect((await request('/health', 'HEAD')).status).toBe(200)
  })

  test('an unknown path answers a problem document and is logged once at warn, with a trace id', async () => {
    const telemetry = recordingTelemetry()
    try {
      const unknown = await request('/nope?secret-query=x')
      expect(unknown.status).toBe(404)
      expect(unknown.headers.get('content-type')).toBe('application/problem+json')
      expect(await unknown.json()).toMatchObject({ status: 404, type: 'not_found' })

      expect(telemetry.logs).toHaveLength(1)
      const [record] = telemetry.logs
      expect(record).toMatchObject({
        body: 'request refused',
        severityText: 'WARN',
        attributes: { status: 404, method: 'GET', path: '/nope' },
      })
      expect(JSON.stringify(record?.attributes)).not.toContain('secret-query')
      expect(record?.traceId).toHaveLength(32)
    } finally {
      telemetry.stop()
    }
  })

  test('a failed validation is logged once at warn, with its status and not the request body', async () => {
    const telemetry = recordingTelemetry()
    try {
      const invalid = await app.handle(
        new Request('http://localhost/api/probes', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
          body: '{"secret-field":"x"}',
        }),
      )
      expect(invalid.headers.get('content-type')).toBe('application/problem+json')
      expect(await invalid.json()).toMatchObject({ status: 422, type: 'validation' })

      expect(telemetry.logs).toHaveLength(1)
      const [record] = telemetry.logs
      expect(record).toMatchObject({ severityText: 'WARN', attributes: { status: 422 } })
      expect(JSON.stringify(record?.attributes)).not.toContain('secret-field')
      expect(record?.traceId).toHaveLength(32)
    } finally {
      telemetry.stop()
    }
  })

  test('a handler that throws answers a 500 problem document and is logged once at error, with a trace id', async () => {
    // Not /health: the request span ignores it, so a failure there has no trace to join.
    const select = spyOn(db, 'select').mockImplementation(() => {
      throw new Error('boom')
    })
    const telemetry = recordingTelemetry()
    try {
      const response = await request('/api/status')
      expect(response.status).toBe(500)
      expect(response.headers.get('content-type')).toBe('application/problem+json')
      expect(await response.json()).toMatchObject({ status: 500, type: 'internal_server_error' })

      expect(telemetry.logs).toHaveLength(1)
      const [record] = telemetry.logs
      expect(record).toMatchObject({
        body: 'request failed',
        severityText: 'ERROR',
        attributes: { 'exception.type': 'Error', 'exception.message': 'boom' },
      })
      expect(record?.traceId).toHaveLength(32)
    } finally {
      select.mockRestore()
      telemetry.stop()
    }
  })

  test('the speed-test summary is mounted with its query coerced', async () => {
    const response = await request('/api/speedtests/summary?days=1')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ days: 1 })
  })

  test('the OpenAPI document lists no HEAD twin of a GET route', async () => {
    const document = (await (await request('/openapi/json')).json()) as {
      paths: Record<string, Record<string, unknown>>
    }
    expect(document.paths['/health']).toHaveProperty('get')
    expect(Object.values(document.paths).filter((operations) => 'head' in operations)).toEqual([])
  })
})

describe('request spans', () => {
  const spansOf = async (path: string, actor: string | null, method = 'GET') => {
    const telemetry = recordingTelemetry()
    try {
      await app.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers: actor === null ? {} : { 'x-linewatch-actor': actor },
          ...(method === 'POST' ? { body: '{}' } : {}),
        }),
      )
      return telemetry.spans.map((span) => span.name)
    } finally {
      telemetry.stop()
    }
  }

  test.each(['watchdog', 'heartbeat'])('a GET poll by the %s records none', async (actor) => {
    expect(await spansOf('/api/status', actor)).toEqual([])
  })

  test.each([null, 'someone-else'])('a GET with actor %s records one', async (actor) => {
    expect(await spansOf('/api/status', actor)).toEqual(['GET /api/status'])
  })

  test('a write by the watchdog is still traced', async () => {
    expect(await spansOf('/api/probes', 'watchdog', 'POST')).toHaveLength(1)
  })
})

const WRITE_PATHS = [
  '/api/probes',
  '/api/interventions',
  '/api/router/poll',
  '/api/router/actions/reconnect',
  '/api/router/actions/reboot',
] as const

const post = (path: string, authorization: string | null, body = '{}') =>
  app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorization === null ? {} : { authorization }),
      },
      body,
    }),
  )

const rowCount = () => ({
  samples: db.select({ n: count() }).from(probeSample).get()?.n,
  events: db.select({ n: count() }).from(event).get()?.n,
})

/** An executor and a poller that count how often the router is reached. */
function installCountingRouter() {
  const calls = { actions: 0, polls: 0 }
  const act = () => {
    calls.actions += 1
    const result: ActionResult = {
      ok: true,
      capability: 'live',
      outcome: 'executed',
      steps: [],
      before: null,
      detail: 'test',
    }
    return Promise.resolve(result)
  }
  const executor: RouterActionExecutor = { capability: 'live', reconnect: act, reboot: act }
  const poller = {
    poll: () => {
      calls.polls += 1
      return Promise.resolve({ outcome: 'complete' })
    },
  } as unknown as RouterPoller
  const client = { status: () => ({ logins: 1 }) } as unknown as RouterClient
  setRouterRuntimeForTest({ poller, client, executor })
  return calls
}

describe('the bearer guard', () => {
  afterEach(() => {
    const idle = () =>
      Promise.resolve<ActionResult>({
        ok: true,
        capability: 'null',
        outcome: 'not_executed',
        steps: [],
        before: null,
        detail: 'idle',
      })
    setRouterRuntimeForTest({
      poller: null,
      client: null,
      executor: { capability: 'null', reconnect: idle, reboot: idle },
    })
  })

  const refusals: [string, string | null][] = [
    ['no Authorization header', null],
    ['a wrong token', 'Bearer not-the-token'],
    [
      'the right token with the last character changed',
      `Bearer ${config.token.slice(0, -1)}${config.token.endsWith('x') ? 'y' : 'x'}`,
    ],
    ['the right token one character short', `Bearer ${config.token.slice(0, -1)}`],
    ['the right token one character long', `Bearer ${config.token}x`],
    ['the right token under the Basic scheme', `Basic ${config.token}`],
  ]

  describe.each(WRITE_PATHS)('POST %s', (path) => {
    test.each(refusals)(
      'refuses %s with a problem document, before the body is parsed',
      async (_name, authorization) => {
        const calls = installCountingRouter()
        const before = rowCount()
        const response = await post(path, authorization)

        // `{}` is an invalid body for the probe and intervention routes: still 401, never 422.
        expect(response.status).toBe(401)
        expect(response.headers.get('content-type')).toContain('application/problem+json')
        expect(await response.json()).toMatchObject({ status: 401, type: 'unauthorized' })
        expect(calls).toEqual({ actions: 0, polls: 0 })
        expect(rowCount()).toEqual(before)
      },
    )
  })

  test('a refused write to the record stores nothing, even with a valid body', async () => {
    const before = rowCount()
    const intervention = await post(
      '/api/interventions',
      null,
      JSON.stringify({ action: 'power-cycled the router' }),
    )
    expect(intervention.status).toBe(401)
    expect(rowCount()).toEqual(before)
  })

  test('the right token with a valid body reaches the handler', async () => {
    const response = await post(
      '/api/interventions',
      `Bearer ${config.token}`,
      JSON.stringify({ action: 'power-cycled the router' }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true })
  })

  test('the right token with an invalid body reaches validation on a probe', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      expect((await post('/api/probes', `Bearer ${config.token}`)).status).toBe(422)
    } finally {
      log.mockRestore()
    }
  })

  test.each([
    '/health',
    '/api/status',
    '/api/router',
    '/api/events',
    '/api/outages',
    '/api/speedtests/summary',
    '/openapi/json',
  ])('GET %s stays open without a token', async (path) => {
    expect((await request(path)).status).toBe(200)
  })

  test('every write route in the OpenAPI document sits under a guarded prefix', async () => {
    const document = (await (await request('/openapi/json')).json()) as {
      paths: Record<string, Record<string, { security?: unknown }>>
    }
    const guarded = (path: string) =>
      GUARDED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
    const mustBeGuarded = Object.entries(document.paths).flatMap(([path, operations]) =>
      Object.entries(operations)
        .filter(
          ([method, operation]) =>
            !['get', 'head'].includes(method) || operation.security !== undefined,
        )
        .map(() => path),
    )

    expect(mustBeGuarded.toSorted()).toEqual([...WRITE_PATHS].toSorted())
    expect(mustBeGuarded.filter((path) => !guarded(path))).toEqual([])
  })
})
