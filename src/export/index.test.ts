import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'

// Set before the dynamic imports below: config.ts and db/client.ts read the
// environment when they load, and this file must never open a real database.
process.env['LINEWATCH_DB'] = ':memory:'
process.env['LINEWATCH_TOKEN'] ??= 'test-token-not-the-real-one-padded'

const { config } = await import('../config.js')
const { db } = await import('../db/client.js')
const { resetSharedDb } = await import('../db/test-reset.js')
const { probeSample } = await import('../db/schema.js')
const { Exporter } = await import('./exporter.js')
const { createExporter, startExport } = await import('./index.js')

const ENDPOINT = 'http://agent.test:4318'
const originalEndpoint = config.otlpEndpoint

beforeEach(resetSharedDb)
afterAll(resetSharedDb)
afterEach(() => {
  config.otlpEndpoint = originalEndpoint
  mock.restore()
})

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Replaces setInterval so the test drives the export pass by hand. */
function captureTimer() {
  const handle = { timer: 'export' }
  let callback: (() => void) | undefined
  spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => {
    callback = fn
    return handle
  }) as unknown as typeof setInterval)
  return {
    handle,
    run() {
      if (callback === undefined) throw new Error('no export timer was scheduled')
      callback()
    },
  }
}

function insertProbe(ts: number): void {
  db.insert(probeSample)
    .values({ ts, target: 'gateway', addr: '192.168.1.1', sent: 20, received: 20, lossPct: 0 })
    .run()
}

function acceptingFetch(refuse: () => boolean) {
  return spyOn(globalThis, 'fetch').mockImplementation((async () => {
    if (refuse()) throw new Error('agent down')
    return new Response(null, { status: 200 })
  }) as unknown as typeof fetch)
}

describe('createExporter', () => {
  test('is off when no endpoint is configured', () => {
    config.otlpEndpoint = null
    expect(createExporter()).toBeNull()
  })

  test('is off, with a log line, for a non-http endpoint', () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    config.otlpEndpoint = 'ftp://agent.test:4318'
    expect(createExporter()).toBeNull()
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('export is off'))
  })

  test('is off, with a log line, for a value that is not a URL', () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    config.otlpEndpoint = 'not a url'
    expect(createExporter()).toBeNull()
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('export is off'))
  })

  test('builds an exporter for an http(s) endpoint', () => {
    config.otlpEndpoint = ENDPOINT
    expect(createExporter()).toBeInstanceOf(Exporter)
  })
})

describe('startExport', () => {
  test('starts the live tail, and stop clears its timer', () => {
    spyOn(console, 'log').mockImplementation(() => {})
    config.otlpEndpoint = ENDPOINT
    const timer = captureTimer()
    const clear = spyOn(globalThis, 'clearInterval').mockImplementation(() => {})

    const started = startExport()
    expect(started).not.toBeNull()
    expect(console.log).toHaveBeenCalledWith('[otlp] export on')

    started?.stop()
    expect(clear).toHaveBeenCalledWith(timer.handle)
  })

  test('exports only the rows recorded after the start, then nothing new', async () => {
    spyOn(console, 'log').mockImplementation(() => {})
    config.otlpEndpoint = ENDPOINT
    const posts = acceptingFetch(() => false)
    const timer = captureTimer()
    const now = Date.now()

    insertProbe(now - 60_000)
    startExport()
    insertProbe(now)

    timer.run()
    await settle()
    expect(posts).toHaveBeenCalledTimes(1)
    expect(String(posts.mock.calls[0]?.[0])).toBe(`${ENDPOINT}/v1/metrics`)

    timer.run()
    await settle()
    expect(posts).toHaveBeenCalledTimes(1)
  })

  test('backs off after a refused batch, logs it once, and recovers', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {})
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    config.otlpEndpoint = ENDPOINT
    let refuse = true
    const posts = acceptingFetch(() => refuse)
    const timer = captureTimer()

    startExport()
    insertProbe(Date.now())

    timer.run() // first refusal: logged
    await settle()
    expect(errors).toHaveBeenCalledTimes(1)
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('export refused (1 in a row)'))

    timer.run() // skipped: one tick of backoff
    await settle()
    expect(posts).toHaveBeenCalledTimes(1)

    timer.run() // retried, refused again; the second failure is not logged
    await settle()
    expect(posts).toHaveBeenCalledTimes(2)
    expect(errors).toHaveBeenCalledTimes(1)

    timer.run() // two ticks of backoff
    timer.run()
    await settle()
    expect(posts).toHaveBeenCalledTimes(2)

    refuse = false
    timer.run() // the same row is read again and accepted
    await settle()
    expect(posts).toHaveBeenCalledTimes(3)
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('export recovered after 2 failed passes'),
    )
  })
})
