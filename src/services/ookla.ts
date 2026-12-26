import { runProcess } from 'basalt-server/process'
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite'
import { speedTest } from '../db/schema.js'
import type * as schema from '../db/schema.js'

/**
 * Ookla speedtest CLI JSON shape (`speedtest --format=json --accept-license
 * --accept-gdpr`). Fields not confirmed against a live run of the CLI
 * (`bytes` under download/upload) are read defensively with `?.` so an
 * unexpected shape degrades to a null column rather than throwing.
 */
interface OoklaResult {
  ping: { latency: number; jitter: number }
  download: { bandwidth: number; bytes?: number; latency?: { iqm?: number } }
  upload: { bandwidth: number; bytes?: number; latency?: { iqm?: number } }
  packetLoss?: number
  isp: string
  interface: { externalIp: string }
  server: { id: number | string; name: string; location: string }
  result: { url: string }
}

const BYTES_PER_SEC_TO_MBPS = 8 / 1e6

/** A normal run takes 10 s to ~1 min; past this the CLI is hung, not slow. */
const SPEEDTEST_DEADLINE_MS = 180_000

export interface OoklaOptions {
  bin?: string
  deadlineMs?: number
}

/**
 * The CLI to run. `speedtest` on the PATH by default; the launchd plist puts
 * `~/.local/bin` first. The override exists for tests: a test that wants "no CLI"
 * must say so here, because emptying `PATH` in-process does not stop Bun from
 * resolving the binary — and on a host that has the CLI installed (the mini, since
 * the app went native) that ran a real 250 MB–1 GB test from `make check`.
 */
function speedtestBin(): string {
  return process.env['LINEWATCH_SPEEDTEST_BIN'] ?? 'speedtest'
}

/**
 * Runs one Ookla speed test and records a `speed_test` row — on success or
 * failure alike (docs/DESIGN.md: "a failed speed test is data, not an
 * exception to swallow").
 */
export async function runOoklaSpeedtest(
  db: BunSQLiteDatabase<typeof schema>,
  options: OoklaOptions = {},
): Promise<void> {
  const { bin = speedtestBin(), deadlineMs = SPEEDTEST_DEADLINE_MS } = options
  const startedAt = Date.now()

  try {
    // The deadline stops a hung CLI, which would otherwise keep the caller's `running` flag set forever.
    const run = await runProcess([bin, '--format=json', '--accept-license', '--accept-gdpr'], {
      timeoutMs: deadlineMs,
    })

    if (run.timedOut) throw new Error('timeout')
    // Before the exit code: the runner stops a child whose output is past the cap.
    if (run.truncated.stdout) throw new Error('speedtest output is larger than the cap')
    if (run.exitCode !== 0) {
      const ending = run.signal ?? `code ${run.exitCode}`
      throw new Error(run.stderr.trim() || `speedtest exited with ${ending}`)
    }

    const parsed = JSON.parse(run.stdout) as OoklaResult

    db.insert(speedTest)
      .values({
        ts: startedAt,
        backend: 'ookla',
        ok: true,
        downloadMbps: parsed.download.bandwidth * BYTES_PER_SEC_TO_MBPS,
        uploadMbps: parsed.upload.bandwidth * BYTES_PER_SEC_TO_MBPS,
        pingMs: parsed.ping.latency,
        jitterMs: parsed.ping.jitter,
        latencyDownMs: parsed.download.latency?.iqm ?? null,
        latencyUpMs: parsed.upload.latency?.iqm ?? null,
        packetLoss: parsed.packetLoss ?? null,
        serverName: parsed.server.name,
        serverLocation: parsed.server.location,
        serverId: String(parsed.server.id),
        isp: parsed.isp,
        externalIp: parsed.interface.externalIp,
        bytesDown: parsed.download.bytes ?? null,
        bytesUp: parsed.upload.bytes ?? null,
        resultUrl: parsed.result.url,
        durationS: (Date.now() - startedAt) / 1000,
        error: null,
      })
      .run()
  } catch (err) {
    // A CLI that cannot be started: the cause says why, the wrapper only names it.
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err
    db.insert(speedTest)
      .values({
        ts: startedAt,
        backend: 'ookla',
        ok: false,
        durationS: (Date.now() - startedAt) / 1000,
        error: cause instanceof Error ? cause.message : String(cause),
      })
      .run()
  }
}
