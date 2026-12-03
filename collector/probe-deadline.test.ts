import { describe, expect, test } from 'bun:test'
import { spawnBounded } from './bounded-spawn.js'
import { pingDeadlineMs, withDeadline } from './probe-deadline.js'

describe('pingDeadlineMs', () => {
  test('covers the sends, the last reply wait and the slack', () => {
    // 20 pings 200 ms apart, 1 s reply wait: 4 s of sends + 1 s + 2 s slack.
    expect(pingDeadlineMs(20, 0.2, 1000)).toBe(7000)
  })
})

describe('a ping that never exits', () => {
  test('is killed at its deadline, so the probe moves on', async () => {
    const started = Date.now()
    const result = await spawnBounded(['sleep', '30'], pingDeadlineMs(1, 0, 0))
    expect(result.timedOut).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

const neverSettles = (): Promise<never> => new Promise<never>(() => {})

describe('withDeadline', () => {
  test('returns the value of work that settles in time', async () => {
    expect(await withDeadline(() => Promise.resolve(42), 1_000)).toEqual({ done: true, value: 42 })
  })

  test('propagates a failure of work that settles in time', async () => {
    await expect(withDeadline(() => Promise.reject(new Error('boom')), 1_000)).rejects.toThrow(
      'boom',
    )
  })

  test('gives up on a cycle that never settles, and the next cycle runs', async () => {
    const started = Date.now()
    expect(await withDeadline(neverSettles, 100)).toEqual({ done: false })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(await withDeadline(() => Promise.resolve('next'), 1_000)).toEqual({
      done: true,
      value: 'next',
    })
  })

  test('aborts the signal of a run it gave up on, so the run can stand down', async () => {
    let seen: AbortSignal | undefined
    const wedged = (signal: AbortSignal) => {
      seen = signal
      return new Promise<never>(() => {})
    }
    expect(await withDeadline(wedged, 50)).toEqual({ done: false })
    expect(seen?.aborted).toBe(true)
  })
})
