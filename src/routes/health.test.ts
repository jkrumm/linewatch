import { describe, expect, test } from 'bun:test'
import { createLifecycle } from 'basalt-server/lifecycle'
import { healthRoute } from './health.js'

function lifecycleOf(version: string | undefined) {
  return createLifecycle({
    version,
    // A bare lifecycle: no signal handlers on the test process, no real exit.
    process: { on: () => undefined },
    exit: () => undefined,
    console: { log: () => undefined, error: () => undefined },
  })
}

describe('GET /health', () => {
  test('answers the lifecycle body: status, version, reasons', async () => {
    const lifecycle = lifecycleOf('abcdef0123456789')
    const app = healthRoute(() => lifecycle.health.response())
    const response = await app.handle(new Request('http://localhost/health'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      status: 'ok',
      version: 'abcdef0123456789',
      reasons: [],
    })
  })

  test('says unknown outside a release', async () => {
    const lifecycle = lifecycleOf(undefined)
    const app = healthRoute(() => lifecycle.health.response())
    const body = (await (await app.handle(new Request('http://localhost/health'))).json()) as {
      version: string
    }
    expect(body.version).toBe('unknown')
  })

  test('answers 503 draining once the lifecycle drains', async () => {
    const lifecycle = lifecycleOf('abcdef0123456789')
    lifecycle.health.drain()
    const app = healthRoute(() => lifecycle.health.response())
    const response = await app.handle(new Request('http://localhost/health'))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ status: 'draining' })
  })
})
