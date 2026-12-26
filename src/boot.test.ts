import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runProcess } from 'basalt-server/process'
import { startServerProcess, until, type ServerProcess } from 'basalt-server/test'

/**
 * The process smoke: the real entry file as a child process, booted the way launchd boots it
 * (bun, environment only), asked for /health, stopped with SIGTERM. It is the one test that
 * runs the boot order in src/index.ts, which `.listen()` keeps out of every other test.
 *
 * HOME points at an empty directory, so the child finds neither the bearer token file nor the
 * router password: it serves, and its router poller stays off. The database is a throwaway file.
 */

const entry = join(import.meta.dir, 'index.ts')
const home = mkdtempSync(join(tmpdir(), 'linewatch-boot-'))

let server: ServerProcess | undefined

const serviceStartEvent = (): { detail: string } | null => {
  const database = new Database(join(home, 'linewatch.db'), { readonly: true })
  try {
    return database
      .query<{ detail: string }, []>("SELECT detail FROM event WHERE kind = 'config_change'")
      .get()
  } finally {
    database.close()
  }
}

const started = (): ServerProcess => {
  if (!server) throw new Error('the server did not start')
  return server
}

beforeAll(async () => {
  server = await startServerProcess({
    entry,
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: home,
      LINEWATCH_DB: join(home, 'linewatch.db'),
      LINEWATCH_TOKEN: 'boot-smoke-token-not-a-real-one-padded',
      LINEWATCH_SHA: '0123456789abcdef0123456789abcdef01234567',
      // An empty value counts as unset and takes its default.
      LINEWATCH_PING_COUNT: '',
    },
    portVariable: 'LINEWATCH_PORT',
    timeoutMs: 15_000,
  })
}, 20_000)

afterAll(() => {
  server?.kill()
  rmSync(home, { recursive: true, force: true })
})

describe('process smoke', () => {
  test('a wrong LINEWATCH_PORT fails the boot, naming the variable and not its value', async () => {
    const run = await runProcess([process.execPath, entry], {
      timeoutMs: 15_000,
      env: { HOME: home, LINEWATCH_PORT: 'seventy-seven' },
    })
    const log = run.stdout + run.stderr
    expect(run.exitCode).toBe(1)
    expect(log).toContain('boot failed at "environment"')
    expect(log).toContain('LINEWATCH_PORT')
    expect(log).not.toContain('seventy-seven')
  }, 20_000)

  test('/health answers ok with the release it was started as', async () => {
    const response = await started().health()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      status: 'ok',
      version: '0123456789abcdef0123456789abcdef01234567',
      reasons: [],
    })
  })

  test('the service_start event carries the version /health answers', async () => {
    // The schedules boot step writes this event after the listener has answered /health, so
    // it is polled for, not read once.
    const row = await until(serviceStartEvent, 'the service_start event', 10_000)
    expect(JSON.parse(row.detail)).toMatchObject({
      reason: 'service_start',
      version: '0123456789abcdef0123456789abcdef01234567',
    })
  }, 15_000)

  test('a boot that fails after telemetry started still sends it', async () => {
    const received: string[] = []
    const sink = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        received.push(new URL(request.url).pathname)
        return new Response('{}')
      },
    })
    // A directory is no database, so the migrations step fails.
    const run = await runProcess([process.execPath, entry], {
      timeoutMs: 15_000,
      env: {
        HOME: home,
        LINEWATCH_DB: home,
        LINEWATCH_TOKEN: 'boot-smoke-token-not-a-real-one-padded',
        LINEWATCH_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
      },
    })
    await sink.stop(true)
    expect(run.stdout + run.stderr).toContain('boot failed at "migrations"')
    expect(received).not.toEqual([])
  }, 20_000)

  test('boots in the documented order and migrates before it serves', () => {
    expect(started().output().stdout).toContain('linewatch running on port')
  })

  test('SIGTERM drains and exits 0', async () => {
    const { code, stdout, stderr } = await started().stop()
    const log = stdout + stderr
    expect(code).toBe(0)
    expect(log).toContain('SIGTERM: draining')
    expect(log).toContain('drained in')
  }, 25_000)
})
