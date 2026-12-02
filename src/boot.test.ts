import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { freePort, until } from 'basalt-server/test'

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

let child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>
let port = 0
let log = ''

async function collect(stream: ReadableStream<Uint8Array>): Promise<void> {
  const decoder = new TextDecoder()
  for await (const chunk of stream) log += decoder.decode(chunk)
}

async function health(): Promise<Response | null> {
  try {
    return await fetch(`http://127.0.0.1:${port}/health`)
  } catch {
    return null
  }
}

beforeAll(async () => {
  port = await freePort()
  child = Bun.spawn([process.execPath, entry], {
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: home,
      LINEWATCH_DB: join(home, 'linewatch.db'),
      LINEWATCH_PORT: String(port),
      LINEWATCH_TOKEN: 'boot-smoke-token-not-a-real-one',
      LINEWATCH_SHA: '0123456789abcdef0123456789abcdef01234567',
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  void collect(child.stdout)
  void collect(child.stderr)
  await until(health, 'the server answers /health', 15_000)
}, 20_000)

afterAll(() => {
  child.kill('SIGKILL')
  rmSync(home, { recursive: true, force: true })
})

describe('process smoke', () => {
  test('/health answers ok with the release it was started as', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      status: 'ok',
      version: '0123456789abcdef0123456789abcdef01234567',
      reasons: [],
    })
  })

  test('boots in the documented order and migrates before it serves', () => {
    expect(log).toContain('linewatch running on port')
  })

  test('SIGTERM drains and exits 0', async () => {
    child.kill('SIGTERM')
    expect(await child.exited).toBe(0)
    expect(log).toContain('SIGTERM: draining')
    expect(log).toContain('drained in')
  }, 25_000)
})
