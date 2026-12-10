import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

/**
 * The retry rule of the scheduled poll. `pollWithRetry` takes its poll and its
 * sleep as inputs, so no socket is opened and no time passes.
 */

process.env['LINEWATCH_DB'] = ':memory:'
process.env['LINEWATCH_TOKEN'] ??= 'test-token-not-the-real-one-padded'

const { pollWithRetry, lastStoredWan, buildExecutor } = await import('./scheduler.js')
const { db } = await import('../../db/client.js')
const { routerWanSample } = await import('../../db/schema.js')
const { resetSharedDb } = await import('../../db/test-reset.js')
const { ADT_WAN_ROWS } = await import('./fixtures.js')

beforeAll(resetSharedDb)
afterAll(resetSharedDb)

type Run = Awaited<ReturnType<typeof pollWithRetry>>

function harness(runs: Run[]) {
  const sleeps: number[] = []
  let calls = 0
  const result = pollWithRetry({
    poll: () => Promise.resolve(runs[calls++] ?? runs[runs.length - 1]!),
    sleep: (ms) => {
      sleeps.push(ms)
      return Promise.resolve()
    },
    delayMs: 30_000,
  })
  return { result, sleeps, calls: () => calls }
}

const stored: Run = { attempt: 'complete', lineStored: true }

describe('pollWithRetry', () => {
  test('a poll that stored its line reading is the only poll', async () => {
    const h = harness([stored])
    expect(await h.result).toEqual(stored)
    expect(h.calls()).toBe(1)
    expect(h.sleeps).toEqual([])
  })

  test('a partial poll that kept the line reading is not retried', async () => {
    const partial: Run = { attempt: 'partial', lineStored: true }
    const h = harness([partial])
    expect(await h.result).toEqual(partial)
    expect(h.calls()).toBe(1)
  })

  test.each([
    ['a login that failed', { attempt: 'login_failed', lineStored: false }],
    ['a poll that threw', { attempt: 'failed', lineStored: false }],
    ['a poll whose first read was lost', { attempt: 'partial', lineStored: false }],
  ] as Array<[string, Run]>)('%s gets one more poll after the pause', async (_name, first) => {
    const h = harness([first, stored])
    expect(await h.result).toEqual(stored)
    expect(h.calls()).toBe(2)
    expect(h.sleeps).toEqual([30_000])
  })

  test('the retry is the last one, however it ends', async () => {
    const failed: Run = { attempt: 'login_failed', lineStored: false }
    const h = harness([failed, failed, stored])
    expect(await h.result).toEqual(failed)
    expect(h.calls()).toBe(2)
  })

  test.each([
    ['skipped', { attempt: 'skipped', lineStored: false }],
    ['unconfigured', { attempt: 'unconfigured', lineStored: false }],
  ] as Array<[string, Run]>)(
    '%s never retries: it is not a failure to read',
    async (_name, run) => {
      const h = harness([run, stored])
      expect(await h.result).toEqual(run)
      expect(h.calls()).toBe(1)
      expect(h.sleeps).toEqual([])
    },
  )
})

describe('lastStoredWan', () => {
  test('is null on an empty record, then the newest stored connection by name and stack', () => {
    expect(lastStoredWan()).toBeNull()
    db.insert(routerWanSample)
      .values([
        { ts: 1_000, connName: 'old_profile', stack: '9,0,0,0,0,0' },
        { ts: 2_000, connName: 'ipoe_ptm_0_0_d', stack: '3,0,0,0,0,0' },
      ])
      .run()
    expect(lastStoredWan()).toEqual({ name: 'ipoe_ptm_0_0_d', stack: '3,0,0,0,0,0' })
  })

  /** The production wiring: drop the selector from buildExecutor and every wedge refuses again. */
  test('buildExecutor wires it, so a reconnect with every instance disconnected is sent', async () => {
    const sent: string[] = []
    const client = {
      startSession: () => Promise.resolve(),
      read: () =>
        Promise.resolve(
          ADT_WAN_ROWS.map((row) => ({
            ...row,
            connStatusV4: 'Disconnected',
            connStatusV6: 'Disconnected',
          })),
        ),
      sendAction: (input: { intent: string }) => {
        sent.push(input.intent)
        return Promise.resolve({ ok: true, errorcode: '0', httpStatus: 200, oid: input.intent })
      },
    }
    const live = buildExecutor({
      client: client as unknown as Parameters<typeof buildExecutor>[0]['client'],
      writeEnabled: true,
    })
    const result = await live.reconnect()
    expect(result.outcome).toBe('executed')
    expect(sent).toEqual(['ppp_disconnect', 'ppp_connect'])
    expect(buildExecutor({ client: client as never, writeEnabled: false }).capability).toBe('null')
  })
})
