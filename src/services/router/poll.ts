import { and, desc, eq, gte, isNotNull, like } from 'drizzle-orm'
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite'
import type * as schema from '../../db/schema.js'
import {
  event,
  probeCycle,
  routerEthPort,
  routerHost,
  routerIntfSample,
  routerLineSample,
  routerWanSample,
} from '../../db/schema.js'
import { RouterReadError, type RouterOperation } from './client.js'
import {
  compareVantage,
  detectRestart,
  disagreementSignature,
  type Disagreement,
  type HostVantage,
  type RouterVantage,
} from './derive.js'
import {
  parseDeviceInfo,
  parseEthPorts,
  parseHosts,
  parseIntfSamples,
  parseLineSample,
  parseLiveWan,
  hostLink,
  type EthPort,
} from './parse.js'
import type { RouterRow } from './redact.js'

/**
 * One poll of the router: one login, nine reads over that session, then one
 * atomic write.
 *
 * **A poll that dies partway through still stores what it already read.** It
 * used to throw the lot away, and that was measurably expensive: of ten polls in
 * the only log window that survived a deploy, two were abandoned at reads 3 and
 * 7, and `router_line_sample` needs only reads 1 and 2 — so both had a complete
 * line sample in hand and discarded it. Observed coverage went 7/10 where 9/10
 * was already paid for.
 *
 * The original objection to continuing was that a poll made of absences reads exactly
 * like a router reporting zeros. That is answered by *what* gets written rather
 * than by refusing to write: an OID that did not answer produces no rows at all,
 * never rows of zeros, and every insert below is gated on its own source having
 * answered. The one place absence could still have been read as a measurement is
 * the host/router vantage cross-check — an unread host list would have looked
 * like the router no longer seeing the collector — so that comparison is gated
 * on the read having succeeded, not on the list being non-empty.
 *
 * A failed *login* is still a poll that never happened: it throws, nothing is
 * stored, and the gap in `router_line_sample` is the honest record of it.
 */

/** Reads spaced out slightly: this device answers 406 under its own load. */
const READ_SPACING_MS = 250

/**
 * How stale the host's own vantage may be before the corroboration is skipped.
 * Deliberately tied to the collector's cadence, not the poll's: probe cycles
 * land every 30s, so a vantage this old means the collector is not running and a
 * "disagreement" would be an artefact of comparing a live router reading against
 * a dead host reading.
 */
const HOST_VANTAGE_MAX_AGE_MS = 5 * 60 * 1000

interface ReadPlan {
  readonly oid: string
  readonly operation: RouterOperation
}

/**
 * `gl` for lists. `DEV2_DEV_INFO` is a singleton that answers 9003 to `gl` (measured
 * 2026-12-17), so it is read with `go`. Getting this wrong is not loud: `go` on a list
 * silently returns only the first instance.
 */
const READS = {
  fastLine: { oid: 'DEV2_FAST_LINE', operation: 'gl' },
  lineStats: { oid: 'DEV2_DSL_LINE_STATS', operation: 'gl' },
  adtWan: { oid: 'DEV2_ADT_WAN', operation: 'gl' },
  ipIntf: { oid: 'DEV2_IP_INTF', operation: 'gl' },
  ipIntfStats: { oid: 'DEV2_IP_INTF_STATS', operation: 'gl' },
  ethIntf: { oid: 'DEV2_ETH_INTF', operation: 'gl' },
  wiredClients: { oid: 'DEV2_WIFI_APDEV_ETHASSOCDEV', operation: 'gl' },
  wifiClients: { oid: 'DEV2_WIFI_APDEV_ASSOCDEV', operation: 'gl' },
  deviceInfo: { oid: 'DEV2_DEV_INFO', operation: 'go' },
} as const satisfies Record<string, ReadPlan>

/** How many OIDs one poll asks for. */
export const READS_PLANNED = Object.keys(READS).length

export interface RouterReader {
  /**
   * Establishes the session this poll reads over, discarding any earlier one.
   * Throwing here is a poll that never happened, which is the point: see fact 1
   * in `client.ts`.
   */
  startSession(): Promise<void>
  read(oid: string, operation: RouterOperation): Promise<RouterRow[]>
}

export interface RouterPollerDeps {
  db: BunSQLiteDatabase<typeof schema>
  client: RouterReader
  /**
   * LAN address of the host running the native collector — the vantage to
   * corroborate. A function because it is a DHCP lease, resolved per poll; null
   * means it cannot be told, and the corroboration is then skipped.
   */
  collectorHostIp: () => string | null
  now?: () => number
  /** Injected in tests to keep a poll instant. */
  sleep?: (ms: number) => Promise<void>
}

export interface RouterPollSummary {
  ts: number
  /** Status as the carrier reports it (`DEV2_FAST_LINE`, the one status field that does not lie). */
  lineStatus: string | null
  downSyncKbps: number | null
  upSyncKbps: number | null
  wanIfName: string | null
  wanRxKbps: number | null
  wanTxKbps: number | null
  lanRxKbps: number | null
  lanTxKbps: number | null
  intfRows: number
  portRows: number
  hostRows: number
  disagreements: Disagreement[]
  resync: boolean
  /** Which stacks of the WAN connection were re-established since the previous poll. */
  sessionRestarts: Array<'v4' | 'v6'>
  /**
   * `complete` = all nine reads answered. `partial` = at least one did not,
   * either refused individually or because the poll was abandoned partway.
   * Never a synonym for "stored nothing": a partial poll usually stores most of
   * a complete one.
   */
  outcome: 'complete' | 'partial'
  /** The read the poll stopped at, when the session or the device went away mid-poll. */
  abandonedAt: { oid: string; reason: string } | null
  readsOk: number
  /**
   * Whether this poll wrote a `router_line_sample` row — the figure the arming
   * coverage is counted in. A poll can read eight of nine OIDs and still store
   * nothing for the line, or lose the later reads and still store the line.
   */
  lineStored: boolean
  /** Non-fatal problems: a refused OID, a list that failed its count cross-check. */
  warnings: string[]
}

export class RouterPoller {
  private readonly db: BunSQLiteDatabase<typeof schema>
  private readonly client: RouterReader
  private readonly collectorHostIp: () => string | null
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>

  /**
   * Signature of the disagreements recorded at the previous poll, so an ongoing
   * disagreement produces one event rather than 288 a day. In memory on purpose:
   * after a restart the first poll re-announces a still-open disagreement once,
   * which is information (the process restarted and the conflict is still there)
   * rather than noise.
   */
  private lastDisagreementSignature: string | null = null

  constructor(deps: RouterPollerDeps) {
    this.db = deps.db
    this.client = deps.client
    this.collectorHostIp = deps.collectorHostIp
    this.now = deps.now ?? (() => Date.now())
    this.sleep = deps.sleep ?? ((ms) => Bun.sleep(ms))
  }

  async poll(): Promise<RouterPollSummary> {
    // One fresh login per poll rather than a session kept alive between them.
    // The held session cost 64% of the carrier-side record: an eviction put the
    // client into a 15-minute re-login backoff, so 20 of 55 due polls over 4.5
    // hours were stored. At the 10-minute cadence this is 72 logins/day against
    // ~144 for repairing a session, it removes that failure mode instead of
    // tuning it, and it loses nothing measurable — `down_sync_kbps` had zero
    // variance across all 20 samples the old scheme did store.
    await this.client.startSession()

    const ts = this.now()
    const warnings: string[] = []

    const rows = {
      fastLine: [] as RouterRow[],
      lineStats: [] as RouterRow[],
      adtWan: [] as RouterRow[],
      ipIntf: [] as RouterRow[],
      ipIntfStats: [] as RouterRow[],
      ethIntf: [] as RouterRow[],
      wiredClients: [] as RouterRow[],
      wifiClients: [] as RouterRow[],
      deviceInfo: [] as RouterRow[],
    }

    /** Which reads actually answered. Distinct from "returned rows": an OID that
     * answered with an empty list is a measurement, an unread one is not. */
    const answered = new Set<keyof typeof READS>()
    let abandonedAt: { oid: string; reason: string } | null = null

    let first = true
    for (const [key, plan] of Object.entries(READS) as Array<[keyof typeof READS, ReadPlan]>) {
      if (!first) await this.sleep(READ_SPACING_MS)
      first = false
      try {
        rows[key] = await this.client.read(plan.oid, plan.operation)
        answered.add(key)
      } catch (error) {
        // A per-OID failure costs that OID's columns and nothing else.
        if (error instanceof RouterReadError) {
          warnings.push(`${plan.oid}: ${error.message}`)
          continue
        }
        // Anything else — no session, no route to the device — invalidates every
        // remaining read, so stop asking. What the earlier reads bought is still
        // a set of real values read at `ts`, and it gets persisted below.
        abandonedAt = {
          oid: plan.oid,
          reason: error instanceof Error ? error.message : String(error),
        }
        break
      }
    }

    const line = parseLineSample({ fastLine: rows.fastLine[0], lineStats: rows.lineStats[0] })
    // The previous WAN row does two jobs: it names the connection to carry
    // forward when the router reports every instance disconnected (so the WAN
    // interface keeps a `wan` role and its byte counters keep being recorded
    // through the outage), and it is the other half of the session-restart
    // comparison below.
    const previousWan = this.db
      .select()
      .from(routerWanSample)
      .orderBy(desc(routerWanSample.ts))
      .limit(1)
      .all()[0]
    const wan = parseLiveWan(rows.adtWan, { previousName: previousWan?.connName ?? null })
    const interfaces = parseIntfSamples({
      intf: rows.ipIntf,
      stats: rows.ipIntfStats,
      wanIfName: wan?.ifName ?? null,
    })
    const ports = parseEthPorts(rows.ethIntf)
    const hosts = parseHosts({ wired: rows.wiredClients, wifi: rows.wifiClients })

    // Firmware is an event, not a column: a version changes a few times a year and
    // the watchdog never reads it. Compared with the newest firmware_change event's
    // `to`, so a version seen again writes nothing. No reading, no comparison.
    const deviceInfo = parseDeviceInfo(rows.deviceInfo)
    const lastFirmware = deviceInfo === null ? null : this.latestFirmwareVersion()
    const firmwareEvent =
      deviceInfo !== null && deviceInfo.softwareVersion !== lastFirmware
        ? { from: lastFirmware, to: deviceInfo.softwareVersion, upTimeS: deviceInfo.upTimeS }
        : null

    // Only the live WAN and the LAN bridge are persisted. The other five
    // interfaces are configured-but-idle WAN profiles (USB 3G/4G, SFP, the two
    // spare PPPoE profiles for the fibre migration) reporting zeros; storing
    // them would be half a million rows a year of "0".
    const persistedInterfaces = interfaces.filter(
      (intf) => intf.role === 'wan' || intf.role === 'lan',
    )
    // Only active hosts. An inactive client row is a stale association,
    // not a connection, so its absence from a poll is the truthful record.
    const activeHosts = hosts.filter((host) => host.active === 1)

    const previousShowtime = this.db
      .select({ showtimeStartS: routerLineSample.showtimeStartS, ts: routerLineSample.ts })
      .from(routerLineSample)
      // A row without a showtime start is no reading to compare with.
      .where(isNotNull(routerLineSample.showtimeStartS))
      .orderBy(desc(routerLineSample.ts))
      .limit(1)
      .all()[0]
    const resync = detectRestart(
      previousShowtime === undefined
        ? null
        : { ts: previousShowtime.ts, seconds: previousShowtime.showtimeStartS },
      { ts, seconds: line.showtimeStartS },
    )

    // The WAN session's own age, which is a stronger signal than the byte
    // counters the 2026-08-01 diagnosis had to fall back on: a decrease proves
    // the session was torn down and re-established, and it says which stack.
    // Both are checked because only one of them is live on any given line — on
    // this DS-Lite line `uptimeV4S` is pinned at 0 and `uptimeV6S` carries the
    // session, and that flips on a line with native IPv4.
    const sessionRestarts = (['v4', 'v6'] as const).filter((stack) => {
      const previousSeconds =
        stack === 'v4' ? (previousWan?.uptimeV4S ?? null) : (previousWan?.uptimeV6S ?? null)
      const currentSeconds = stack === 'v4' ? (wan?.uptimeV4S ?? null) : (wan?.uptimeV6S ?? null)
      return detectRestart(
        previousWan === undefined ? null : { ts: previousWan.ts, seconds: previousSeconds },
        { ts, seconds: currentSeconds },
      )
    })

    const collectorIp = this.collectorHostIp()
    const collectorHost =
      collectorIp === null ? undefined : hosts.find((host) => host.ip === collectorIp)
    const collectorPort = hostLink(collectorHost)
    const hostVantage = this.latestHostVantage(ts)
    // Gated on the reads, not on the rows. Without this an abandoned poll that
    // never reached the client lists would compare the collector's live vantage
    // against an empty router-side view and record a `host_presence`
    // disagreement — the router losing sight of the collector — from a question
    // that was never asked. Both lists, because the collector is on one of them
    // and which one is itself part of what is compared. And without an address
    // for the collector there is nothing to look up: unknown, not absent.
    const comparable =
      hostVantage !== null &&
      collectorIp !== null &&
      answered.has('wiredClients') &&
      answered.has('wifiClients')
    const disagreements = comparable
      ? compareVantage(hostVantage, this.routerVantage(collectorHost, collectorPort))
      : []

    const hasLineReading = rows.fastLine.length > 0 || rows.lineStats.length > 0
    const signature = disagreementSignature(disagreements)
    const signatureChanged = comparable && signature !== this.lastDisagreementSignature

    this.db.transaction((tx) => {
      if (hasLineReading) {
        tx.insert(routerLineSample)
          .values({
            ts,
            carrier: line.carrier,
            status: line.status,
            downSyncKbps: line.downSyncKbps,
            upSyncKbps: line.upSyncKbps,
            downCurrKbps: line.downCurrKbps,
            upCurrKbps: line.upCurrKbps,
            // Already divided by 10 in parseLineSample: the router reports
            // margin and attenuation in tenths of a dB (61 = 6.1 dB) and the
            // column name promises real dB, so the conversion happens here at
            // the write site rather than in every consumer.
            downNoiseMarginDb: line.downNoiseMarginDb,
            upNoiseMarginDb: line.upNoiseMarginDb,
            downAttenuationDb: line.downAttenuationDb,
            profile: line.profile,
            showtimeStartS: line.showtimeStartS,
            erroredSecs: line.erroredSecs,
            severelyErroredSecs: line.severelyErroredSecs,
          })
          .run()
      }

      // Deliberately NOT gated on `hasLineReading`. A poll where only
      // DEV2_ADT_WAN answered is exactly the partial poll worth keeping, and
      // folding these columns into router_line_sample would have thrown it away.
      if (wan !== null) {
        tx.insert(routerWanSample)
          .values({
            ts,
            connName: wan.name,
            ifName: wan.ifName,
            connType: wan.connType,
            accessMode: wan.accessMode,
            stack: wan.stack,
            connStatusV4: wan.connStatusV4,
            connStatusV6: wan.connStatusV6,
            connIpv4Enabled: wan.connIpv4Enabled,
            connIpv6Enabled: wan.connIpv6Enabled,
            dsliteEnabled: wan.dsliteEnabled,
            uptimeV4S: wan.uptimeV4S,
            uptimeV6S: wan.uptimeV6S,
            lastConnError: wan.lastConnError,
            selectedBy: wan.selectedBy,
          })
          .run()
      }

      for (const intf of persistedInterfaces) {
        tx.insert(routerIntfSample)
          .values({
            ts,
            name: intf.name,
            stack: intf.stack,
            role: intf.role,
            rxKbps: intf.rxKbps,
            txKbps: intf.txKbps,
            bytesRx: intf.bytesRx,
            bytesTx: intf.bytesTx,
          })
          .run()
      }

      for (const port of ports) {
        tx.insert(routerEthPort)
          .values({
            ts,
            name: port.name,
            alias: port.alias,
            status: port.status,
            maxBitRate: port.maxBitRate,
            duplexMode: port.duplexMode,
          })
          .run()
      }

      for (const host of activeHosts) {
        tx.insert(routerHost)
          .values({
            ts,
            ip: host.ip,
            interfaceType: host.interfaceType,
            active: host.active,
            clientType: host.clientType,
          })
          .run()
      }

      if (resync) {
        tx.insert(event)
          .values({
            ts,
            kind: 'link_change',
            detail: JSON.stringify({
              source: 'router-poller',
              reason: 'line_resync',
              showtimeStartS: line.showtimeStartS,
              previousShowtimeStartS: previousShowtime?.showtimeStartS ?? null,
              previousPollTs: previousShowtime?.ts ?? null,
            }),
          })
          .run()
      }

      // Materialised on write like the resync above, and for the same reason:
      // a WAN session that came back between two polls is a fact about an
      // instant, and deriving it on read means re-deriving it from a table
      // whose rows may since have been pruned.
      for (const stack of sessionRestarts) {
        tx.insert(event)
          .values({
            ts,
            kind: 'link_change',
            detail: JSON.stringify({
              source: 'router-poller',
              reason: 'wan_session_restart',
              stack,
              uptimeS: stack === 'v4' ? wan?.uptimeV4S : wan?.uptimeV6S,
              previousUptimeS: stack === 'v4' ? previousWan?.uptimeV4S : previousWan?.uptimeV6S,
              previousPollTs: previousWan?.ts ?? null,
              connStatusV4: wan?.connStatusV4 ?? null,
              connStatusV6: wan?.connStatusV6 ?? null,
              lastConnError: wan?.lastConnError ?? null,
            }),
          })
          .run()
      }

      if (firmwareEvent !== null) {
        tx.insert(event)
          .values({
            ts,
            kind: 'link_change',
            detail: JSON.stringify({
              source: 'router-poller',
              reason: 'firmware_change',
              from: firmwareEvent.from,
              to: firmwareEvent.to,
              upTimeS: firmwareEvent.upTimeS,
            }),
          })
          .run()
      }

      // Poll telemetry into the record, because stdout does not survive a
      // deploy: `make up` runs --force-recreate, which destroys the previous
      // container's json-file log, so every failure-reason tally in this repo
      // was bounded by time-since-last-deploy — ten attempts, once. Only
      // non-complete polls are written. A clean poll already evidences itself
      // in the rows it stored, and one note per poll would be 52k rows a year
      // in the table the UI timeline reads.
      if (answered.size < READS_PLANNED) {
        tx.insert(event)
          .values({
            ts,
            kind: 'note',
            detail: JSON.stringify({
              source: 'router-poller',
              reason: 'poll_partial',
              readsOk: answered.size,
              readsPlanned: READS_PLANNED,
              abandonedAt,
              warnings,
              stored: {
                line: hasLineReading,
                wan: wan !== null,
                interfaces: persistedInterfaces.length,
                ports: ports.length,
                hosts: activeHosts.length,
              },
            }),
          })
          .run()
      }

      // The `event.kind` enum is fixed by the schema, so the precise reason
      // lives in `detail.reason`; both readings are kept and neither side is
      // declared correct.
      if (signatureChanged && disagreements.length > 0) {
        tx.insert(event)
          .values({
            ts,
            kind: 'link_change',
            detail: JSON.stringify({
              source: 'router-poller',
              reason: 'vantage_disagreement',
              hostCycleTs: hostVantage?.ts ?? null,
              disagreements,
            }),
          })
          .run()
      }
      if (
        signatureChanged &&
        disagreements.length === 0 &&
        this.lastDisagreementSignature !== null
      ) {
        tx.insert(event)
          .values({
            ts,
            kind: 'link_change',
            detail: JSON.stringify({
              source: 'router-poller',
              reason: 'vantage_agreement_restored',
              hostCycleTs: hostVantage?.ts ?? null,
            }),
          })
          .run()
      }
    })

    if (signatureChanged) this.lastDisagreementSignature = signature

    const wanIntf = interfaces.find((intf) => intf.role === 'wan')
    const lanIntf = interfaces.find((intf) => intf.role === 'lan')
    return {
      ts,
      outcome: answered.size === READS_PLANNED ? 'complete' : 'partial',
      abandonedAt,
      readsOk: answered.size,
      lineStored: hasLineReading,
      sessionRestarts,
      lineStatus: line.status,
      downSyncKbps: line.downSyncKbps,
      upSyncKbps: line.upSyncKbps,
      wanIfName: wan?.ifName ?? null,
      wanRxKbps: wanIntf?.rxKbps ?? null,
      wanTxKbps: wanIntf?.txKbps ?? null,
      lanRxKbps: lanIntf?.rxKbps ?? null,
      lanTxKbps: lanIntf?.txKbps ?? null,
      intfRows: persistedInterfaces.length,
      portRows: ports.length,
      hostRows: activeHosts.length,
      disagreements,
      resync,
      warnings,
    }
  }

  /** The `to` of the newest firmware_change event, or null when none has been written. */
  private latestFirmwareVersion(): string | null {
    const row = this.db
      .select({ detail: event.detail })
      .from(event)
      .where(and(eq(event.kind, 'link_change'), like(event.detail, '%"reason":"firmware_change"%')))
      .orderBy(desc(event.ts))
      .limit(1)
      .all()[0]
    if (row === undefined) return null
    const { to } = JSON.parse(row.detail) as { to?: unknown }
    return typeof to === 'string' ? to : null
  }

  /** The collector's most recent vantage row, or null when it is too old to compare against. */
  private latestHostVantage(ts: number): HostVantage | null {
    const row = this.db
      .select()
      .from(probeCycle)
      .where(gte(probeCycle.ts, ts - HOST_VANTAGE_MAX_AGE_MS))
      .orderBy(desc(probeCycle.ts))
      .limit(1)
      .all()[0]
    if (row === undefined) return null
    return {
      ts: row.ts,
      pathClass: row.pathClass ?? null,
      linkMbit: row.linkMbit ?? null,
      linkDuplex: row.linkDuplex ?? null,
      onHomeLine: row.onHomeLine ?? null,
    }
  }

  private routerVantage(
    collectorHost:
      | { ip: string | null; interfaceType: string | null; active: number | null }
      | undefined,
    port: EthPort | null,
  ): RouterVantage {
    return {
      port:
        port === null
          ? null
          : {
              maxBitRate: port.maxBitRate,
              duplexMode: port.duplexMode,
            },
      host:
        collectorHost === undefined
          ? null
          : {
              ip: collectorHost.ip,
              interfaceType: collectorHost.interfaceType,
              active: collectorHost.active,
            },
    }
  }
}

/**
 * A stored reading with the age it had when it was read.
 *
 * Every part of `GET /api/router` is wrapped in one of these because the parts
 * age independently and a WAN outage is exactly the case where they diverge:
 * the router still answers for the LAN bridge while `DEV2_ADT_WAN` reports no
 * connected instance, so no row with `role = 'wan'` is written at all. Serving
 * the last WAN row beside a fresh LAN row with nothing to tell them apart
 * presents a pre-outage number as the current throughput — the same class of
 * lie as a fabricated ICMP reply.
 */
export interface Observation<T> {
  /** Unix ms of the poll that produced this value. */
  observedAt: number
  /** Age at snapshot time. Negative only under clock skew, and reported as measured. */
  ageMs: number
  /** `ageMs > staleAfterMs`: this is history, not a current reading. */
  stale: boolean
  value: T
}

export interface RouterSnapshotParams {
  /** Null when the collector's address cannot be told — then there is no collector row to serve. */
  collectorHostIp: string | null
  /** Age at which a value stops being current — `routerConfig.staleAfterMs` in production. */
  staleAfterMs: number
  now?: number
}

type LineRow = typeof routerLineSample.$inferSelect
type WanRow = typeof routerWanSample.$inferSelect
type IntfRow = typeof routerIntfSample.$inferSelect
type HostRow = typeof routerHost.$inferSelect
type EthPortRow = typeof routerEthPort.$inferSelect

export interface RouterSnapshot {
  /** When the snapshot was taken — the reference for every `ageMs` below. */
  now: number
  staleAfterMs: number
  line: Observation<LineRow> | null
  /**
   * The WAN *connection* (`router_wan_sample`), not the interface below it.
   * Separate because they answer different questions and fail independently:
   * `wan` is throughput on `ppp0`, this is whether the session is established,
   * how long it has been up and what the last dial error was.
   */
  wanConnection: Observation<WanRow> | null
  wan: Observation<IntfRow> | null
  lan: Observation<IntfRow> | null
  collector: Observation<HostRow> | null
  /** Every port from the newest port poll, as one observation: they share a `ts`. */
  ports: Observation<EthPortRow[]> | null
}

/**
 * The most recent reading from each router table, for `GET /api/router`.
 *
 * Every part is fetched independently rather than by joining on one poll's `ts`:
 * a poll where one OID was refused writes some tables and not others, and a
 * snapshot that hid the rest of that poll would report "no data" for a router
 * that answered. That independence is why each part carries its own
 * `observedAt`/`stale` — see `Observation`. Nothing is dropped for being old;
 * it is labelled, because "the WAN interface was last seen 40 minutes ago" is
 * itself the finding.
 *
 * The host/router corroboration is deliberately *not* recomputed here. It is
 * materialised into `event` at poll time, like outages — the router-side link
 * speed and duplex it compares are not persisted on `router_host`, so a read
 * path could only guess them.
 */
export function readRouterSnapshot(
  db: BunSQLiteDatabase<typeof schema>,
  params: RouterSnapshotParams,
): RouterSnapshot {
  const now = params.now ?? Date.now()
  const { staleAfterMs } = params

  function observe<T>(value: T, observedAt: number): Observation<T> {
    const ageMs = now - observedAt
    return { observedAt, ageMs, stale: ageMs > staleAfterMs, value }
  }

  const observeRow = <T extends { ts: number }>(row: T | undefined): Observation<T> | null =>
    row === undefined ? null : observe(row, row.ts)

  const latestIntfByRole = (role: 'wan' | 'lan') =>
    observeRow(
      db
        .select()
        .from(routerIntfSample)
        .where(eq(routerIntfSample.role, role))
        .orderBy(desc(routerIntfSample.ts))
        .limit(1)
        .all()[0],
    )

  const line = observeRow(
    db.select().from(routerLineSample).orderBy(desc(routerLineSample.ts)).limit(1).all()[0],
  )
  const collectorIp = params.collectorHostIp
  const collector =
    collectorIp === null
      ? null
      : observeRow(
          db
            .select()
            .from(routerHost)
            .where(eq(routerHost.ip, collectorIp))
            .orderBy(desc(routerHost.ts))
            .limit(1)
            .all()[0],
        )
  const latestPortTs = db
    .select({ ts: routerEthPort.ts })
    .from(routerEthPort)
    .orderBy(desc(routerEthPort.ts))
    .limit(1)
    .all()[0]
  const ports =
    latestPortTs === undefined
      ? null
      : observe(
          db.select().from(routerEthPort).where(eq(routerEthPort.ts, latestPortTs.ts)).all(),
          latestPortTs.ts,
        )

  const wanConnection = observeRow(
    db.select().from(routerWanSample).orderBy(desc(routerWanSample.ts)).limit(1).all()[0],
  )

  return {
    now,
    staleAfterMs,
    line,
    wanConnection,
    wan: latestIntfByRole('wan'),
    lan: latestIntfByRole('lan'),
    collector,
    ports,
  }
}
