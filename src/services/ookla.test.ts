import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestDb } from '../db/test-db.js'
import { speedTest } from '../db/schema.js'
import { runOoklaSpeedtest } from './ookla.js'

const dir = mkdtempSync(join(tmpdir(), 'linewatch-ookla-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A stand-in for the CLI: a shell script run the way the real binary is. */
function fakeCli(name: string, script: string): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return path
}

const RESULT = {
  ping: { latency: 5, jitter: 1 },
  download: { bandwidth: 12_500_000, latency: { iqm: 20 } },
  upload: { bandwidth: 2_500_000, latency: { iqm: 30 } },
  isp: 'Example ISP',
  interface: { externalIp: '203.0.113.7' },
  server: { id: 1, name: 'Example', location: 'Nowhere' },
  result: { url: 'https://example.com/result/1' },
}

async function run(bin: string, deadlineMs?: number) {
  const db = createTestDb()
  await runOoklaSpeedtest(db, deadlineMs === undefined ? { bin } : { bin, deadlineMs })
  return db.select().from(speedTest).all()
}

describe('runOoklaSpeedtest', () => {
  test('records a successful run', async () => {
    const [row] = await run(fakeCli('ok', `echo '${JSON.stringify(RESULT)}'`))
    expect(row?.ok).toBe(true)
    expect(row?.downloadMbps).toBe(100)
  })

  test('a result without loaded latency still counts, with the latency empty', async () => {
    const result = {
      ...RESULT,
      download: { bandwidth: RESULT.download.bandwidth },
      upload: { bandwidth: RESULT.upload.bandwidth },
    }
    const [row] = await run(fakeCli('no-latency', `echo '${JSON.stringify(result)}'`))
    expect(row).toMatchObject({
      ok: true,
      error: null,
      downloadMbps: 100,
      uploadMbps: 20,
      latencyDownMs: null,
      latencyUpMs: null,
    })
  })

  test('a hung CLI is stopped at the deadline and recorded as a timeout', async () => {
    const rows = await run(fakeCli('hung', 'exec sleep 30'), 50)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.ok).toBe(false)
    expect(rows[0]?.error).toBe('timeout')
  })

  test('a non-zero exit is recorded with the CLI error', async () => {
    const [row] = await run(fakeCli('failing', 'echo "no route to host" >&2\nexit 1'))
    expect(row?.ok).toBe(false)
    expect(row?.error).toBe('no route to host')
  })

  test('a CLI that cannot be started is recorded', async () => {
    const [row] = await run(join(dir, 'missing'))
    expect(row?.ok).toBe(false)
    expect(row?.error).toContain('missing')
  })
})
