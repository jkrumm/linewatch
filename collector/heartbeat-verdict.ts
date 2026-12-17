/**
 * The pure half of the Uptime Kuma heartbeat: given one `GET /api/status`
 * snapshot, decide whether to report the home line up or down, and say why.
 *
 * Kuma runs on the homelab, which is on a different WAN, so it cannot probe
 * this line at all — the mini has to report on itself. That inversion is what
 * makes the monitor work rather than a limitation of it: a home-line outage
 * severs the push path, Kuma sees a missed heartbeat, and the alert leaves the
 * homelab over a WAN this outage does not touch. The push failing *is* the
 * signal.
 *
 * Three outcomes, and the difference between them is the whole job:
 * - **explicit `down`** — the push can land and something is wrong that the
 *   record can name: API unreachable, collector dead or never delivered, or a
 *   real gateway/WAN outage, or a WAN anchor the collector has stopped measuring.
 *   A dead collector must not read as an outage.
 * - **`up`** — fresh record, measuring the home line, no outage open.
 * - **`skip`** — push nothing. The line is gone or the mini is measuring
 *   something else (Wi-Fi failover, unknown vantage): unknowable, so neither up
 *   nor down. Silence is what Kuma's own window (interval plus retry) rides out;
 *   only a sustained stretch becomes a missed-heartbeat DOWN.
 *
 * **`status.up` is not usable on its own, and that is the whole reason this
 * file exists.** It is `ongoingOutages.length === 0`, and no outage row can
 * ever open while no cycle is being ingested — so a collector that died at
 * 02:00 reports a perfectly up line forever. Freshness of the newest sample is
 * the load-bearing check; the outage list is the cheap one.
 */

export type HeartbeatStatus = 'up' | 'down' | 'skip'

/**
 * Ordered by how much they mean, not alphabetically: `decide` returns the first
 * that applies, and the order below is the order it evaluates.
 */
export type HeartbeatReason =
  | 'api_unreachable'
  | 'no_samples'
  | 'collector_stale'
  | 'vantage_unknown'
  | 'off_home_line'
  | 'gateway_outage'
  | 'wan_outage'
  | 'wan_unmeasured'
  | 'ok'

export interface HeartbeatVerdict {
  status: HeartbeatStatus
  reason: HeartbeatReason
  /** What Kuma shows in the alert. Diagnosis first, decoration last. */
  msg: string
}

export interface StatusSample {
  target: string
  scope: 'gateway' | 'wan'
  ts: number
  received: number
  lossPct: number
  medMs: number | null
}

export interface StatusOutage {
  scope: 'gateway' | 'wan'
  startedAt: number
  cycles: number
  evidence: string[]
}

export interface StatusVantage {
  /** When the cycle that produced this vantage ran (unix ms) — `currentVantage` returns the newest row however old. */
  ts: number
  /** Three-state, and never coalesced: null means the collector did not report. */
  onHomeLine: boolean | null
  pathIf: string | null
  pathClass: string | null
  linkMedia: string | null
}

export interface StatusSnapshot {
  ongoingOutages: StatusOutage[]
  lastSamples: StatusSample[]
  lastSpeedTest: {
    ts: number
    ok: boolean
    downloadMbps: number | null
    uploadMbps: number | null
  } | null
  vantage: StatusVantage | null
}

export interface HeartbeatInput {
  /** null when the API could not be reached or did not answer usefully. */
  status: StatusSnapshot | null
  /** Why it could not be reached. Only read when `status` is null. */
  apiError: string | null
  now: number
  /**
   * How old the newest probe sample may be before the record stops counting as
   * current. Three probe cycles by default — the same 90 s the watchdog spec
   * uses, and for the same reason: two missed cycles are a hiccup, three are a
   * collector that is not running.
   */
  staleSampleMs: number
  /** Per-cycle loss share (0–100) at or above which a cycle is flagged in the message. */
  degradedLossPct: number
  /**
   * The WAN anchors the collector is configured to probe, by name. One with no
   * sample on record is unmeasured, same as a stale one. Optional, so a caller
   * with no anchor list keeps the checks it had.
   */
  wanTargets?: readonly string[]
}

function humanDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 === 0 ? `${m}m` : `${m}m${s % 60}s`
  const h = Math.floor(m / 60)
  return `${h}h${m % 60}m`
}

function round(value: number | null, digits = 1): string {
  return value === null ? '—' : value.toFixed(digits)
}

/**
 * Worst loss across the WAN anchors in the newest cycle. Reported in the
 * message, never in the verdict: `outage-detector.ts` only opens a row when
 * *every* anchor is at zero received, and widening that here would re-import
 * the false positive the strict rule exists to avoid — 2026-08-01 09:38:34 lost
 * 40–45% across all three anchors with a clean gateway and healed in ~2 s.
 * Worth seeing in an alert body, not worth paging on.
 */
function worstWanLoss(samples: readonly StatusSample[]): number {
  const wan = samples.filter((sample) => sample.scope === 'wan')
  return wan.length === 0 ? 0 : Math.max(...wan.map((sample) => sample.lossPct))
}

function newestSampleTs(samples: readonly StatusSample[]): number | null {
  return samples.length === 0 ? null : Math.max(...samples.map((sample) => sample.ts))
}

function pathLabel(vantage: StatusVantage): string {
  return `${vantage.pathIf ?? 'none'}/${vantage.pathClass ?? 'unknown'}/${vantage.linkMedia ?? 'unknown'}`
}

interface UnmeasuredWan {
  target: string
  /** null when the anchor has no sample on record at all. */
  ageMs: number | null
}

/**
 * The WAN anchors the record does not show as measured now. The newest-sample
 * check above passes on the gateway alone, so a router whose WAN drops while
 * its LAN answers keeps a fresh record and stale anchors; this is the check
 * that reads them.
 */
function unmeasuredWan(input: HeartbeatInput, samples: readonly StatusSample[]): UnmeasuredWan[] {
  const unmeasured: UnmeasuredWan[] = []
  for (const sample of samples) {
    if (sample.scope !== 'wan') continue
    const ageMs = input.now - sample.ts
    if (ageMs > input.staleSampleMs) unmeasured.push({ target: sample.target, ageMs })
  }
  for (const target of input.wanTargets ?? []) {
    const measured = samples.some((sample) => sample.scope === 'wan' && sample.target === target)
    if (!measured) unmeasured.push({ target, ageMs: null })
  }
  return unmeasured
}

function describeUnmeasured(unmeasured: readonly UnmeasuredWan[]): string {
  const parts = unmeasured.map(({ target, ageMs }) =>
    ageMs === null ? `${target} never sampled` : `${target} ${humanDuration(ageMs)} old`,
  )
  return `WAN unmeasured: ${parts.join(', ')} (collector running, its WAN probes not landing)`
}

export function decideHeartbeat(input: HeartbeatInput): HeartbeatVerdict {
  const { status, now, staleSampleMs } = input

  // 1. The API is the only window onto the record. Unreachable is a real fault
  //    and it is reportable, because the container being down does not stop the
  //    push from leaving the host.
  if (status === null) {
    return {
      status: 'down',
      reason: 'api_unreachable',
      msg: `linewatch API unreachable: ${input.apiError ?? 'unknown error'}`,
    }
  }

  const newest = newestSampleTs(status.lastSamples)

  // 2. An empty record is not a healthy one. Distinguished from staleness
  //    because the fixes differ: this is a collector that has never delivered.
  if (newest === null) {
    return {
      status: 'down',
      reason: 'no_samples',
      msg: 'no probe samples on record — the collector has never delivered',
    }
  }

  // 3. The check `status.up` cannot make. No ingest means no outage row can
  //    open, so an unfresh record reads as a perfectly healthy line.
  const age = now - newest
  if (age > staleSampleMs) {
    return {
      status: 'down',
      reason: 'collector_stale',
      msg: `collector stale — newest sample ${humanDuration(age)} old (API answering, so this is the collector, not the line)`,
    }
  }

  // 4/5. The monitor asserts a *measured* home line, so it cannot report green
  //      while the mini is measuring something else — a Wi-Fi failover, a
  //      hotspot, a travel router. Nor can it report down: that is unknowable,
  //      so these skip the push and let Kuma's window decide. `onHomeLine` is
  //      three-state and null means the collector did not report, which is
  //      unknown, not yes. Coalescing it
  //      is the fabrication docs/DESIGN.md names explicitly, and it is not
  //      theoretical: of 5210 recorded cycles 5202 read 1, six read 0 during a
  //      real Wi-Fi failover, and the two nulls fall inside a router reboot.
  if (status.vantage === null) {
    return {
      status: 'skip',
      reason: 'vantage_unknown',
      msg: 'no cycle vantage on record — cannot show these samples measured the home line',
    }
  }
  // A vantage as old as the stale-sample bound describes a cycle nobody is
  // running any more, so it cannot vouch for samples that are fresh by some
  // other route. Same bound as the samples; push nothing.
  const vantageAge = now - status.vantage.ts
  if (vantageAge > staleSampleMs) {
    return {
      status: 'skip',
      reason: 'vantage_unknown',
      msg: `cycle vantage is ${humanDuration(vantageAge)} old — cannot show these samples measured the home line`,
    }
  }
  if (status.vantage.onHomeLine !== true) {
    const verdict = status.vantage.onHomeLine === null ? 'unknown' : 'false'
    return {
      status: 'skip',
      reason: 'off_home_line',
      msg: `not measuring the home line (onHomeLine=${verdict}, path ${pathLabel(status.vantage)}) — samples describe some other uplink`,
    }
  }

  const gatewayOutage = status.ongoingOutages.find((outage) => outage.scope === 'gateway')
  const wanOutage = status.ongoingOutages.find((outage) => outage.scope === 'wan')

  // 6. Gateway before WAN: when the router itself is unreachable every WAN
  //    anchor is too, and naming the WAN would point at the wrong hop.
  if (gatewayOutage !== undefined) {
    return {
      status: 'down',
      reason: 'gateway_outage',
      msg: `gateway unreachable for ${humanDuration(now - gatewayOutage.startedAt)} (${gatewayOutage.cycles} cycles) — the router, not the line`,
    }
  }

  if (wanOutage !== undefined) {
    const gateway = status.lastSamples.find((sample) => sample.scope === 'gateway')
    const gatewayNote = gateway === undefined ? '' : `, gateway ok ${round(gateway.medMs)}ms`
    return {
      status: 'down',
      reason: 'wan_outage',
      msg: `WAN down ${humanDuration(now - wanOutage.startedAt)} (${wanOutage.cycles} cycles: ${wanOutage.evidence.join(',')})${gatewayNote}`,
    }
  }

  const unmeasured = unmeasuredWan(input, status.lastSamples)
  if (unmeasured.length > 0) {
    return { status: 'down', reason: 'wan_unmeasured', msg: describeUnmeasured(unmeasured) }
  }

  return { status: 'up', reason: 'ok', msg: upMessage(input, status, age) }
}

/**
 * The healthy-path message. Kuma keeps it against the heartbeat, so it doubles
 * as a cheap timeline of what the line looked like at every minute of the day —
 * which is the one thing the dashboard cannot show you from a phone.
 */
function upMessage(input: HeartbeatInput, status: StatusSnapshot, sampleAge: number): string {
  const parts: string[] = []

  const wan = status.lastSamples.filter((sample) => sample.scope === 'wan')
  const wanMedians = wan
    .map((sample) => sample.medMs)
    .filter((value): value is number => value !== null)
  parts.push(`wan ${wanMedians.length === 0 ? '—' : round(Math.min(...wanMedians))}ms`)

  const gateway = status.lastSamples.find((sample) => sample.scope === 'gateway')
  if (gateway !== undefined) parts.push(`gw ${round(gateway.medMs)}ms`)

  const loss = worstWanLoss(status.lastSamples)
  if (loss >= input.degradedLossPct) parts.push(`DEGRADED ${round(loss, 0)}% loss`)
  else if (loss > 0) parts.push(`${round(loss, 0)}% loss`)

  if (status.vantage !== null)
    parts.push(`${status.vantage.pathIf ?? 'none'} ${status.vantage.linkMedia ?? 'unknown'}`)

  const speed = status.lastSpeedTest
  if (speed !== null && speed.ok) {
    parts.push(
      `${round(speed.downloadMbps, 0)}/${round(speed.uploadMbps, 0)} Mbps ${humanDuration(input.now - speed.ts)} ago`,
    )
  } else if (speed !== null) {
    parts.push('last speed test failed')
  }

  parts.push(`sample ${humanDuration(sampleAge)} old`)
  return parts.join(' · ')
}
