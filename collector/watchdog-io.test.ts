import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  answerFromError,
  answerFromStatus,
  deliverNotification,
  drainBacklog,
  keepLastRead,
  NOTIFY_DRAIN,
} from './watchdog-io.js'
import { ledgerOutcome } from './watchdog-report.js'

describe('drainBacklog', () => {
  const run = async (options: {
    entries: number[]
    send?: (entry: number) => boolean
    maxEntries?: number
    budgetMs?: number
    msPerSend?: number
  }) => {
    const sent: number[] = []
    const saved: number[][] = []
    let now = 0
    const result = await drainBacklog({
      entries: options.entries,
      send: async (entry) => {
        now += options.msPerSend ?? 0
        if (options.send?.(entry) === false) return false
        sent.push(entry)
        return true
      },
      save: (rest) => saved.push(rest),
      maxEntries: options.maxEntries ?? 100,
      budgetMs: options.budgetMs ?? 1_000,
      clock: () => now,
    })
    return { result, sent, saved }
  }

  test('saves after each message, so a killed process does not start over', async () => {
    const { result, sent, saved } = await run({ entries: [1, 2, 3] })
    expect(result).toEqual({ failed: false, remaining: 0 })
    expect(sent).toEqual([1, 2, 3])
    expect(saved).toEqual([[2, 3], [3], []])
  })

  test('stops at the message bound and keeps the rest', async () => {
    const { result, saved } = await run({ entries: [1, 2, 3, 4], maxEntries: 2 })
    expect(result).toEqual({ failed: false, remaining: 2 })
    expect(saved.at(-1)).toEqual([3, 4])
  })

  test('stops at the time budget when every push is slow', async () => {
    const { result, sent } = await run({ entries: [1, 2, 3, 4], budgetMs: 15, msPerSend: 10 })
    expect(sent).toEqual([1, 2])
    expect(result).toEqual({ failed: false, remaining: 2 })
  })

  test('stops at the first refusal, which stays at the head', async () => {
    const { result, sent, saved } = await run({ entries: [1, 2, 3], send: (entry) => entry !== 2 })
    expect(result).toEqual({ failed: true, remaining: 2 })
    expect(sent).toEqual([1])
    expect(saved).toEqual([[2, 3]])
  })
})

describe('deliverNotification', () => {
  type Status = 'up' | 'down'

  /** One round a minute; returns what the monitor received and what is still spooled. */
  const replay = async ({ outage, after }: { outage: number; after: number }) => {
    let spool: Status[] = []
    const received: Status[] = []
    for (let minute = 0; minute < outage + after; minute += 1) {
      const lineDown = minute < outage
      await deliverNotification<Status>({
        live: lineDown ? 'down' : 'up',
        backlog: spool,
        send: async (status) => {
          if (lineDown) return false
          received.push(status)
          return true
        },
        save: (rest) => {
          spool = rest
        },
        append: (status) => {
          spool = [...spool, status]
          return true
        },
        ...NOTIFY_DRAIN,
      })
    }
    return { received, spool }
  }

  /** A monitor that needs three downs in a row and one up to recover, starting up. */
  const changes = (received: readonly Status[]) => {
    const seen: Status[] = []
    let downs = 0
    for (const status of received) {
      downs = status === 'down' ? downs + 1 : 0
      const next = status === 'up' ? 'up' : downs >= 3 ? 'down' : null
      if (next !== null && next !== (seen.at(-1) ?? 'up')) seen.push(next)
    }
    return seen
  }

  test('a replayed outage of 120 minutes is one down and one up', async () => {
    const { received, spool } = await replay({ outage: 120, after: 15 })
    expect(changes(received)).toEqual(['down', 'up'])
    expect(spool).toEqual([])
  })

  test('with an empty spool the live message goes out at once', async () => {
    const { received, spool } = await replay({ outage: 0, after: 1 })
    expect(received).toEqual(['up'])
    expect(spool).toEqual([])
  })

  test('a spool that refuses the live message is reported', async () => {
    const result = await deliverNotification({
      live: 'down',
      backlog: [],
      send: async () => false,
      save: () => {},
      append: () => false,
      ...NOTIFY_DRAIN,
    })
    expect(result).toEqual({ retained: 0, refused: true })
  })
})

describe('keepLastRead', () => {
  test('one failed read keeps the write capability, a read that says no takes it away', () => {
    const capability = keepLastRead(false)
    expect(capability(null)).toBe(false)
    expect(capability({ value: true })).toBe(true)
    expect(capability(null)).toBe(true)
    expect(capability({ value: false })).toBe(false)
    expect(capability(null)).toBe(false)
  })

  test('a failed read keeps the last human intervention and is reported on change only', () => {
    const changes: boolean[] = []
    const human = keepLastRead<number | null>(null, (failing) => changes.push(failing))
    expect(human({ value: 1_000 })).toBe(1_000)
    expect(human(null)).toBe(1_000)
    expect(human(null)).toBe(1_000)
    expect(human({ value: null })).toBeNull()
    expect(changes).toEqual([true, false])
  })
})

describe('an action request that did not answer 200', () => {
  test('403 sent nothing', () => {
    expect(ledgerOutcome(answerFromStatus(403))).toBe('not_executed')
    // An answer, not a dead app: it still spends the budget.
    expect(answerFromStatus(403).notListening).toBeUndefined()
  })

  test('a 500 may have come after the write, so it counts', () => {
    expect(ledgerOutcome(answerFromStatus(500))).toBe('failed')
  })

  // Real sockets: the error codes are Bun's, and a rename would turn a dead API into `unknown`.
  test('a refused connection sent nothing', async () => {
    const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
    const url = closed.url.href
    await closed.stop(true)
    const error = await fetch(url, { method: 'POST' }).catch((caught: unknown) => caught)
    expect(ledgerOutcome(answerFromError(error))).toBe('not_executed')
    expect(answerFromError(error).notListening).toBe(true)
  })

  test('a socket lost after the request left stays unknown', async () => {
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data: (socket) => {
          socket.end()
        },
      },
    })
    const error = await fetch(`http://127.0.0.1:${server.port}`, { method: 'POST' }).catch(
      (caught: unknown) => caught,
    )
    server.stop(true)
    expect(error).toBeInstanceOf(Error)
    expect(ledgerOutcome(answerFromError(error))).toBe('unknown')
  })

  test('a timeout stays unknown', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async () => {
        await Bun.sleep(1_000)
        return new Response()
      },
    })
    const error = await fetch(server.url, { signal: AbortSignal.timeout(20) }).catch(
      (caught: unknown) => caught,
    )
    await server.stop(true)
    expect(error).toBeInstanceOf(Error)
    expect(ledgerOutcome(answerFromError(error))).toBe('unknown')
  })
})

/** The real entry file as a child, unarmed, with every path in a throwaway directory. */
describe('the runner', () => {
  const home = mkdtempSync(join(tmpdir(), 'linewatch-watchdog-'))
  const posts: string[] = []
  let api: ReturnType<typeof Bun.serve>

  beforeAll(() => {
    api = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request) => {
        if (request.method === 'POST') posts.push(new URL(request.url).pathname)
        return Response.json({ events: [] }, { status: request.method === 'POST' ? 200 : 503 })
      },
    })
  })

  afterAll(async () => {
    await api.stop(true)
    rmSync(home, { recursive: true, force: true })
  })

  const env = (name: string, over: Record<string, string>) => ({
    PATH: process.env['PATH'] ?? '',
    HOME: home,
    LINEWATCH_TOKEN: 'test-token-not-the-real-one-padded',
    LINEWATCH_API_URL: api.url.origin,
    LINEWATCH_TARGETS: 'gateway:127.0.0.1:gateway,one:127.0.0.1:wan',
    LINEWATCH_WATCHDOG_V6_TARGET: '::1',
    LINEWATCH_WATCHDOG_PING_TIMEOUT_MS: '1000',
    LINEWATCH_WATCHDOG_STATE_PATH: join(home, `${name}-state.json`),
    LINEWATCH_WATCHDOG_DISARM_PATH: join(home, 'disarmed'),
    LINEWATCH_WATCHDOG_EVENT_SPOOL: join(home, `${name}-events.jsonl`),
    LINEWATCH_WATCHDOG_NOTIFY_SPOOL: join(home, `${name}-notify.jsonl`),
    LINEWATCH_WATCHDOG_PUSH_URL_FILE: join(home, 'no-push-url'),
    LINEWATCH_WATCHDOG_LOG_PATH: join(home, `${name}.log`),
    ...over,
  })
  const entry = join(import.meta.dir, 'watchdog.ts')

  test('once mode leaves the event spool as it was', async () => {
    const childEnv = env('once', { LINEWATCH_WATCHDOG_ONCE: '1' })
    const spool = childEnv.LINEWATCH_WATCHDOG_EVENT_SPOOL
    const line = `${JSON.stringify({ ts: 1, action: 'a', kind: 'note', note: 'n', detail: {} })}\n`
    writeFileSync(spool, line)
    const child = Bun.spawn([process.execPath, entry], { env: childEnv, stdout: 'pipe' })
    const output = await new Response(child.stdout).text()
    expect(await child.exited).toBe(0)
    expect(output).toContain('"event":"tick"')
    expect(readFileSync(spool, 'utf-8')).toBe(line)
    expect(posts).toEqual([])
  }, 20_000)

  test('a number that is not one stops the start, naming the variable', async () => {
    const child = Bun.spawn([process.execPath, entry], {
      env: env('bad', { LINEWATCH_WATCHDOG_ONCE: '1', LINEWATCH_WATCHDOG_NOTIFY_MS: 'soon' }),
      stdout: 'ignore',
      stderr: 'pipe',
    })
    const output = await new Response(child.stderr).text()
    expect(await child.exited).toBe(1)
    expect(output).toContain('LINEWATCH_WATCHDOG_NOTIFY_MS')
  }, 20_000)

  test('the log is rotated inside the loop, not only at a start', async () => {
    const childEnv = env('loop', { LINEWATCH_WATCHDOG_LOG_MAX_BYTES: '1' })
    const logPath = childEnv.LINEWATCH_WATCHDOG_LOG_PATH
    // Empty at the start, so only the loop can find it over the limit.
    writeFileSync(logPath, '')
    const child = Bun.spawn([process.execPath, entry], { env: childEnv, stdout: Bun.file(logPath) })
    try {
      for (let i = 0; i < 100 && !existsSync(`${logPath}.1`); i++) await Bun.sleep(100)
      expect(readFileSync(`${logPath}.1`, 'utf-8')).toContain('watchdog.start')
    } finally {
      child.kill()
      await child.exited
    }
  }, 20_000)
})
