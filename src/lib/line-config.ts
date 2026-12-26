/**
 * The ping target list and the bearer token, read by the API server (src/config.ts),
 * the collector (collector/probe.ts) and the watchdog (collector/watchdog.ts) out of
 * the same environment. Node built-ins only: the collector runs without `bun install`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type TargetScope = 'gateway' | 'wan'

export interface Target {
  name: string
  addr: string
  /**
   * Which side of the line the target sits on. Load-bearing, not decorative:
   * it is how the home gateway is identified.
   */
  scope: TargetScope
}

// docs/DESIGN.md "Targets" — gateway distinguishes "router down" from "WAN
// down"; two WAN anchors on two different networks so a single
// provider's outage or ICMP deprioritisation cannot register as a local
// outage (a WAN outage requires both to fail in the same cycle).
const DEFAULT_TARGETS: Target[] = [
  { name: 'gateway', addr: '192.168.1.1', scope: 'gateway' },
  { name: 'cloudflare', addr: '1.1.1.1', scope: 'wan' },
  { name: 'google', addr: '8.8.8.8', scope: 'wan' },
]

/**
 * `LINEWATCH_TARGETS` replaces the default set: comma-separated "name:addr:scope"
 * entries, e.g. "gw:10.0.0.1:gateway,cf:1.1.1.1:wan". An error names the entry's
 * index, never its value.
 */
export function parseTargets(raw: string | undefined): Target[] {
  if (!raw) return DEFAULT_TARGETS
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

/** The environment's token if set, else the token file's. */
export function resolveToken(envToken: string | undefined): string {
  if (envToken) return envToken
  if (existsSync(TOKEN_FILE_PATH)) {
    const fileToken = readFileSync(TOKEN_FILE_PATH, 'utf-8').trim()
    if (fileToken) return fileToken
  }
  throw new Error(
    `No bearer token: set LINEWATCH_TOKEN or write one to ${TOKEN_FILE_PATH} (chmod 600). Run "make collector-setup" to generate it.`,
  )
}
