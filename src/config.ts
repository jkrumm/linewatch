import { parseEnv } from 'basalt-server/env'
import { Cron } from 'croner'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

export type TargetScope = 'gateway' | 'wan'

export interface Target {
  name: string
  addr: string
  scope: TargetScope
}

// docs/DESIGN.md "Targets" — gateway distinguishes "router down" from "WAN
// down"; three WAN anchors on three different networks so a single
// provider's outage or ICMP deprioritisation cannot register as a local
// outage (a WAN outage requires all three to fail in the same cycle).
const DEFAULT_TARGETS: Target[] = [
  { name: 'gateway', addr: '192.168.1.1', scope: 'gateway' },
  { name: 'cloudflare', addr: '1.1.1.1', scope: 'wan' },
  { name: 'google', addr: '8.8.8.8', scope: 'wan' },
  { name: 'quad9', addr: '9.9.9.9', scope: 'wan' },
]

function parseTargets(raw: string | undefined): Target[] {
  if (!raw) return DEFAULT_TARGETS
  // LINEWATCH_TARGETS overrides the default set: comma-separated
  // "name:addr:scope" entries, e.g. "gw:10.0.0.1:gateway,cf:1.1.1.1:wan".
  return raw.split(',').map((entry, index) => {
    const [name, addr, scope] = entry.trim().split(':')
    if (!name || !addr || (scope !== 'gateway' && scope !== 'wan')) {
      throw new Error(
        `LINEWATCH_TARGETS: entry ${index + 1} is invalid (want "name:addr:gateway|wan")`,
      )
    }
    return { name, addr, scope }
  })
}

const TOKEN_FILE_PATH = join(homedir(), '.config', 'linewatch', 'token')

function resolveToken(envToken: string | undefined): string {
  if (envToken) return envToken
  if (existsSync(TOKEN_FILE_PATH)) {
    const fileToken = readFileSync(TOKEN_FILE_PATH, 'utf-8').trim()
    if (fileToken) return fileToken
  }
  throw new Error(
    `No bearer token: set LINEWATCH_TOKEN or write one to ${TOKEN_FILE_PATH} (chmod 600). Run "make collector-setup" to generate it.`,
  )
}

/**
 * A cycle is "degraded" when its worst target lost at least this share of its
 * packets while still getting *something* back. The outage state machine only
 * opens a row when `received === 0`, so everything below that is invisible in
 * the outage table: the recovered data holds a cycle at 12:41 that lost up to
 * 80% across all four targets and produced zero outage rows. 20% is roughly
 * four of twenty pings — well past what a healthy line does at any hour, and
 * low enough to catch the shoulder of a flap before it becomes a full outage.
 */
const DEGRADED_LOSS_PCT = 20

export interface Config {
  /** The commit this process was released from (`LINEWATCH_SHA`); null outside a release. */
  sha: string | null
  /**
   * The interface the API binds. Loopback by default: the Caddy door is the only
   * way in. The container needs
   * `0.0.0.0` to be reachable through its published port — docker-compose.yml sets
   * `LINEWATCH_HOST` for exactly that, and the native job must never inherit it.
   */
  host: string
  port: number
  dbPath: string
  /** Cadence of one full ping cycle across every target, in seconds. */
  probeCycleSeconds: number
  /** Pings sent per target per cycle. */
  pingCount: number
  /** Spacing between pings within one target's cycle, in seconds. */
  pingIntervalSeconds: number
  /** croner pattern for the speed-test schedule (jittered at runtime — see speedtest-runner.ts). */
  speedtestCron: string
  targets: Target[]
  /**
   * The gateway that *is* the home line. A cycle whose default route points
   * anywhere else did not measure this line, however healthy its probes look —
   * see `probe_cycle.on_home_line`.
   */
  homeGatewayAddr: string
  /** Per-cycle loss share (0–100) at or above which a cycle counts as degraded. */
  degradedLossPct: number
  /**
   * Base URL of the local OTLP/HTTP agent (docs/DESIGN.md "Export"). Unset or empty
   * = the export is off and nothing else changes. Loopback only by design: the agent
   * on this host owns durability and the key.
   */
  otlpEndpoint: string | null
  /** `deployment.environment.name` on every exported point: `prod` only when asked for, else `dev`. */
  deploymentEnv: 'prod' | 'dev'
  /**
   * How many days of high-volume samples SQLite keeps (`LINEWATCH_RETENTION_DAYS`).
   * Null = the daily retention job is off. Anything under 30 is refused at run time.
   */
  retentionDays: number | null
  token: string
}

/**
 * The address of the gateway-scoped target, which is by definition the home
 * router. Falls back to the first target only if the target list was overridden
 * with no gateway entry at all.
 */
function resolveHomeGateway(targets: Target[], explicit: string | undefined): string {
  if (explicit) return explicit
  const gateway = targets.find((t) => t.scope === 'gateway')
  if (gateway) return gateway.addr
  throw new Error(
    'No home gateway: LINEWATCH_TARGETS has no `gateway`-scoped entry — set LINEWATCH_HOME_GATEWAY',
  )
}

function isCron(pattern: string): boolean {
  try {
    return new Cron(pattern).nextRun() !== null
  } catch {
    return false
  }
}

const positive = z.coerce.number().positive()
const positiveInt = z.coerce.number().int().positive()

// No message here may quote a value: the boot prints them.
const environment = z.object({
  LINEWATCH_SHA: z.string().optional(),
  LINEWATCH_HOST: z.string().default('127.0.0.1'),
  LINEWATCH_PORT: positiveInt.max(65535).default(7731),
  LINEWATCH_DB: z.string().default('./data/linewatch.db'),
  LINEWATCH_PROBE_CYCLE_S: positive.default(30),
  LINEWATCH_PING_COUNT: positiveInt.default(20),
  LINEWATCH_PING_INTERVAL_S: positive.default(0.2),
  LINEWATCH_SPEEDTEST_CRON: z.string().refine(isCron, 'is not a cron pattern').default('0 * * * *'),
  LINEWATCH_TARGETS: z.string().optional(),
  LINEWATCH_HOME_GATEWAY: z.string().optional(),
  LINEWATCH_DEGRADED_LOSS_PCT: z.coerce.number().min(0).max(100).default(DEGRADED_LOSS_PCT),
  // Not checked here: a bad endpoint turns the export off and must not stop the API (src/export/).
  LINEWATCH_OTLP_ENDPOINT: z.string().optional(),
  LINEWATCH_DEPLOYMENT_ENV: z.enum(['prod', 'dev']).default('dev'),
  LINEWATCH_RETENTION_DAYS: positiveInt.optional(),
  LINEWATCH_TOKEN: z.string().optional(),
})

// Trimmed first, so a blank value counts as unset like an empty one. Not the token: whitespace
// in it stops the boot (lib/auth.ts).
const env = parseEnv(
  environment,
  Object.fromEntries(
    Object.entries(process.env).map(([name, value]) => [
      name,
      name === 'LINEWATCH_TOKEN' ? value : value?.trim(),
    ]),
  ),
)

const targets = parseTargets(env.LINEWATCH_TARGETS)

export const config: Config = {
  sha: env.LINEWATCH_SHA ?? null,
  host: env.LINEWATCH_HOST,
  port: env.LINEWATCH_PORT,
  dbPath: env.LINEWATCH_DB,
  probeCycleSeconds: env.LINEWATCH_PROBE_CYCLE_S,
  pingCount: env.LINEWATCH_PING_COUNT,
  pingIntervalSeconds: env.LINEWATCH_PING_INTERVAL_S,
  speedtestCron: env.LINEWATCH_SPEEDTEST_CRON,
  targets,
  homeGatewayAddr: resolveHomeGateway(targets, env.LINEWATCH_HOME_GATEWAY),
  degradedLossPct: env.LINEWATCH_DEGRADED_LOSS_PCT,
  otlpEndpoint: env.LINEWATCH_OTLP_ENDPOINT ?? null,
  deploymentEnv: env.LINEWATCH_DEPLOYMENT_ENV,
  retentionDays: env.LINEWATCH_RETENTION_DAYS ?? null,
  token: resolveToken(env.LINEWATCH_TOKEN),
}
