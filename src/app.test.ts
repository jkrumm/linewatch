import { describe, expect, spyOn, test } from 'bun:test'

process.env['LINEWATCH_DB'] = ':memory:'
process.env['LINEWATCH_TOKEN'] ??= 'test-token-not-the-real-one-padded'

const { createApp } = await import('./app.js')

const app = createApp({ health: () => Response.json({ status: 'ok', version: 't', reasons: [] }) })
const request = (path: string, method = 'GET') =>
  app.handle(new Request(`http://localhost${path}`, { method }))

describe('the composed app', () => {
  test('a GET route also answers HEAD, which Elysia 2 does not do by itself', async () => {
    expect((await request('/health', 'HEAD')).status).toBe(200)
  })

  test('an unknown path answers 404 and is logged', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      expect((await request('/nope')).status).toBe(404)
      expect(log).toHaveBeenCalledTimes(1)
    } finally {
      log.mockRestore()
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
