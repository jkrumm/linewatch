import { describe, expect, it } from 'bun:test'
import { createTestDb } from '../../db/test-db.js'
import {
  event,
  probeCycle,
  routerEthPort,
  routerHost,
  routerIntfSample,
  routerLineSample,
  routerWanSample,
} from '../../db/schema.js'
import {
  RouterBusyError,
  RouterOidError,
  RouterSessionLostError,
  RouterUnreachableError,
  type RouterOperation,
} from './client.js'
import {
  ADT_WAN_ROWS,
  DEV_INFO_ROW,
  DSL_LINE_STATS_ROW,
  ETH_INTF_ROWS,
  FAST_LINE_ROW,
  ETH_ASSOC_ROWS,
  IP_INTF_ROWS,
  IP_INTF_STATS_ROWS,
  WIFI_ASSOC_ROWS,
} from './fixtures.js'
import { readRouterSnapshot, RouterPoller, type RouterReader } from './poll.js'
import { redactRow } from './redact.js'

type RawRows = Array<Record<string, string>>

function defaultResponses(): Record<string, RawRows> {
  return {
    DEV2_FAST_LINE: [FAST_LINE_ROW],
    DEV2_DSL_LINE_STATS: [DSL_LINE_STATS_ROW],
    DEV2_ADT_WAN: ADT_WAN_ROWS,
    DEV2_IP_INTF: IP_INTF_ROWS,
    DEV2_IP_INTF_STATS: IP_INTF_STATS_ROWS,
    DEV2_ETH_INTF: ETH_INTF_ROWS,
    DEV2_WIFI_APDEV_ETHASSOCDEV: ETH_ASSOC_ROWS,
    DEV2_WIFI_APDEV_ASSOCDEV: WIFI_ASSOC_ROWS,
  }
}

/** Stands in for the router. Responses go through the real redactor, as they do live. */
class FakeRouter implements RouterReader {
  readonly calls: Array<{ oid: string; operation: RouterOperation }> = []
  /** Counted, not just observed: one poll must be exactly one login. */
  logins = 0
  /** Set to make the login fail the way an unreachable or evicting router does. */
  loginError: Error | null = null

  /**
   * The device's uptime counters advance with the wall clock, and the fake has
   * to as well. Measured over 168 consecutive poll pairs in the real record:
   * 166 advance within ±3 s of the elapsed time, one goes backwards (the
   * 10:10:01 resync) and exactly one stays put — the 23 → 23 pair either side
   * of the 2026-08-01 router reboot, which was a second resync and not a stuck
   * counter. Nothing in the record freezes.
   *
   * That matters because `detectRestart` back-solves start epochs, so a static
   * fixture read at two different times is indistinguishable from a restart —
   * it *is* one, arithmetically. A fake that never ages its counters would make
   * every multi-poll test fabricate a resync, which is a defect in the fake and
   * would have been read as one in the detector.
   */
  private clock: () => number = () => 0
  /** Per OID, because `replace` re-baselines only the OID it replaces. */
  private clockedAt: Record<string, number> = {}
  private baselineAt = 0

  constructor(
    private responses: Record<string, RawRows> = defaultResponses(),
    private readonly errors: Record<string, Error> = {},
  ) {}

  /** Share the test's clock, and take the current responses as "the values right now". */
  useClock(now: () => number): void {
    this.clock = now
    this.baselineAt = now()
    this.clockedAt = {}
  }

  startSession(): Promise<void> {
    if (this.loginError !== null) return Promise.reject(this.loginError)
    this.logins += 1
    return Promise.resolve()
  }

  read(oid: string, operation: RouterOperation): Promise<Array<Record<string, string>>> {
    this.calls.push({ oid, operation })
    const error = this.errors[oid]
    if (error !== undefined) return Promise.reject(error)
    return Promise.resolve((this.responses[oid] ?? []).map((row) => redactRow(this.aged(oid, row))))
  }

  /** A counter reading 0 is a stack that is not running; it does not age. */
  private aged(oid: string, row: Record<string, string>): Record<string, string> {
    const elapsedS = Math.floor((this.clock() - (this.clockedAt[oid] ?? this.baselineAt)) / 1000)
    if (elapsedS <= 0) return row
    const fields =
      oid === 'DEV2_DSL_LINE_STATS'
        ? ['showtimeStart']
        : oid === 'DEV2_ADT_WAN'
          ? ['X_TP_Uptime', 'X_TP_UptimeV6']
          : []
    if (fields.length === 0) return row
    const out = { ...row }
    for (const field of fields) {
      const base = Number(row[field])
      if (Number.isFinite(base) && base > 0) out[field] = String(base + elapsedS)
    }
    return out
  }

  /** New device state as of now — so the aging above restarts from these values. */
  replace(oid: string, rows: RawRows): void {
    this.responses = { ...this.responses, [oid]: rows }
    this.clockedAt[oid] = this.clock()
  }
}

function makePoller(client: RouterReader, now: () => number) {
  if (client instanceof FakeRouter) client.useClock(now)
  const db = createTestDb()
  const poller = new RouterPoller({
    db,
    client,
    collectorHostIp: () => '192.168.1.100',
    now,
    sleep: () => Promise.resolve(),
  })
  return { db, poller }
}

/** The firmware_change events in the record, decoded. */
function firmwareEvents(db: ReturnType<typeof createTestDb>): Array<Record<string, unknown>> {
  return db
    .select()
    .from(event)
    .all()
    .map((row) => JSON.parse(row.detail) as Record<string, unknown>)
    .filter((detail) => detail['reason'] === 'firmware_change')
}

/** The host-side vantage the collector would have written for this cycle. */
function writeHostVantage(
  db: ReturnType<typeof createTestDb>,
  ts: number,
  overrides: Partial<typeof probeCycle.$inferInsert> = {},
) {
  db.insert(probeCycle)
    .values({
      ts,
      pathIf: 'en0',
      pathClass: 'ethernet',
      linkMedia: '1000baseT',
      linkMbit: 1000,
      linkDuplex: 'full',
      gatewayAddr: '192.168.1.1',
      onHomeLine: 1,
      ...overrides,
    })
    .run()
}

describe('RouterPoller', () => {
  it('logs in once per poll and stores the sample that login bought', async () => {
    // The session is re-established per poll rather than held: holding it meant
    // one eviction silently swallowed the next three polls.
    const client = new FakeRouter()
    let now = 1_000
    const { db, poller } = makePoller(client, () => now)

    await poller.poll()
    now = 601_000
    await poller.poll()

    expect(client.logins).toBe(2)
    expect(
      db
        .select()
        .from(routerLineSample)
        .all()
        .map((row) => row.ts),
    ).toEqual([1_000, 601_000])
  })

  it('stores nothing when the login fails, leaving the gap visible', async () => {
    const client = new FakeRouter()
    client.loginError = new RouterUnreachableError('connect timeout')
    const { db, poller } = makePoller(client, () => 1_000)

    // Absent, never carried forward: a poll that could not log in has no
    // reading, and inventing one would be the fabrication this service exists
    // not to make.
    await expect(poller.poll()).rejects.toThrow(RouterUnreachableError)
    expect(client.calls).toHaveLength(0)
    expect(db.select().from(routerLineSample).all()).toHaveLength(0)
    expect(db.select().from(routerIntfSample).all()).toHaveLength(0)
    expect(db.select().from(routerEthPort).all()).toHaveLength(0)
    expect(db.select().from(routerHost).all()).toHaveLength(0)
  })

  it('reads both client lists with `gl`, never `go`, and never the empty host OIDs', async () => {
    const client = new FakeRouter()
    const { poller } = makePoller(client, () => 1_000)
    await poller.poll()
    for (const oid of ['DEV2_WIFI_APDEV_ETHASSOCDEV', 'DEV2_WIFI_APDEV_ASSOCDEV']) {
      // `go` on a list returns exactly one instance and no error at all.
      expect(client.calls.find((call) => call.oid === oid)?.operation).toBe('gl')
    }
    // They answer success with no data on the current firmware: a poll that
    // read them would record an empty network and a vanished collector.
    expect(client.calls.map((call) => call.oid)).not.toContain('DEV2_HOST_ENTRY')
    expect(client.calls.map((call) => call.oid)).not.toContain('DEV2_HOSTS')
  })

  it('records one line sample with margins already converted to dB', async () => {
    const { db, poller } = makePoller(new FakeRouter(), () => 1_000)
    await poller.poll()

    const rows = db.select().from(routerLineSample).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      ts: 1_000,
      carrier: 'gfast',
      status: 'Up',
      downSyncKbps: 803140,
      downNoiseMarginDb: 6.1,
      downAttenuationDb: 8.5,
      showtimeStartS: 3589,
    })
  })

  it('persists only the live WAN and the LAN bridge, not the idle WAN profiles', async () => {
    const { db, poller } = makePoller(new FakeRouter(), () => 1_000)
    await poller.poll()

    const rows = db.select().from(routerIntfSample).all()
    expect(rows.map((row) => `${row.name}:${row.role}`).toSorted()).toEqual(['br0:lan', 'ppp0:wan'])
    expect(rows.find((row) => row.role === 'wan')?.rxKbps).toBe(436)
  })

  it('persists every port but only the hosts that are actually connected', async () => {
    const { db, poller } = makePoller(new FakeRouter(), () => 1_000)
    await poller.poll()

    expect(db.select().from(routerEthPort).all()).toHaveLength(ETH_INTF_ROWS.length)
    const hosts = db.select().from(routerHost).all()
    // The third fixture host is an inactive DHCP lease, not a connection.
    expect(hosts.map((host) => host.ip)).toEqual(['192.168.1.100', '192.168.1.104'])
  })

  it('degrades to a warning when one OID is refused and records the rest', async () => {
    const client = new FakeRouter(defaultResponses(), {
      DEV2_ETH_INTF: new RouterOidError('DEV2_ETH_INTF', '9005'),
    })
    const { db, poller } = makePoller(client, () => 1_000)

    const summary = await poller.poll()
    expect(summary.warnings[0]).toContain('DEV2_ETH_INTF')
    expect(db.select().from(routerEthPort).all()).toHaveLength(0)
    expect(db.select().from(routerLineSample).all()).toHaveLength(1)
  })

  it('treats a busy device as a per-OID problem, not a failed poll', async () => {
    const client = new FakeRouter(defaultResponses(), {
      DEV2_WIFI_APDEV_ASSOCDEV: new RouterBusyError('DEV2_WIFI_APDEV_ASSOCDEV'),
    })
    const { db, poller } = makePoller(client, () => 1_000)

    const summary = await poller.poll()
    expect(summary.warnings[0]).toContain('406')
    expect(db.select().from(routerLineSample).all()).toHaveLength(1)
  })

  it('stops reading when the router goes away, and records nothing it did not read', async () => {
    // Read 1 fails, so nothing was ever read. The failure mode this still
    // guards: nine reads each failing individually must not "succeed" as a
    // poll that wrote nothing, which reads like a healthy router with nothing
    // to say. It stops after the first, and it says so.
    const client = new FakeRouter(defaultResponses(), {
      DEV2_FAST_LINE: new RouterUnreachableError('connect timeout'),
    })
    const { db, poller } = makePoller(client, () => 1_000)

    const summary = await poller.poll()
    expect(client.calls).toHaveLength(1)
    expect(summary.outcome).toBe('partial')
    expect(summary.readsOk).toBe(0)
    expect(summary.abandonedAt).toMatchObject({ oid: 'DEV2_FAST_LINE' })
    expect(db.select().from(routerLineSample).all()).toHaveLength(0)
    expect(db.select().from(routerEthPort).all()).toHaveLength(0)
    expect(db.select().from(routerWanSample).all()).toHaveLength(0)
  })

  /**
   * This used to assert the opposite, and the opposite was measurably
   * expensive. Of the ten polls in the only container-log window that survived
   * a deploy, two were abandoned — at reads 3 and 7 — and `router_line_sample`
   * needs only reads 1 and 2. Both had a complete line sample in hand and threw
   * it away, so observed coverage was 7/10 where 9/10 had already been paid
   * for, in router traffic that had already happened.
   */
  it('keeps what the reads before a lost session bought', async () => {
    const client = new FakeRouter(defaultResponses(), {
      // Read 3 of 8. Reads 1 and 2 are the whole line sample.
      DEV2_ADT_WAN: new RouterSessionLostError('socket closed'),
    })
    const { db, poller } = makePoller(client, () => 1_000)

    const summary = await poller.poll()
    expect(summary.outcome).toBe('partial')
    expect(summary.readsOk).toBe(2)
    expect(summary.abandonedAt).toMatchObject({
      oid: 'DEV2_ADT_WAN',
      reason: 'router session lost: socket closed',
    })

    expect(db.select().from(routerLineSample).all()).toHaveLength(1)
    // Nothing downstream of the failed read is invented.
    expect(db.select().from(routerWanSample).all()).toHaveLength(0)
    expect(db.select().from(routerIntfSample).all()).toHaveLength(0)
    expect(db.select().from(routerEthPort).all()).toHaveLength(0)
    expect(db.select().from(routerHost).all()).toHaveLength(0)
  })

  it('writes the partial poll into the record, because stdout does not survive a deploy', async () => {
    const client = new FakeRouter(defaultResponses(), {
      DEV2_ADT_WAN: new RouterSessionLostError('socket closed'),
    })
    const { db, poller } = makePoller(client, () => 1_000)
    await poller.poll()

    const notes = db
      .select()
      .from(event)
      .all()
      .filter((row) => row.kind === 'note')
    expect(notes).toHaveLength(1)
    expect(JSON.parse(notes[0]!.detail)).toMatchObject({
      source: 'router-poller',
      reason: 'poll_partial',
      readsOk: 2,
      readsPlanned: 9,
      abandonedAt: { oid: 'DEV2_ADT_WAN' },
      stored: { line: true, wan: false, interfaces: 0 },
    })
  })

  it('writes no outcome note for a clean poll, which evidences itself', async () => {
    const { db, poller } = makePoller(new FakeRouter(), () => 1_000)
    await poller.poll()
    expect(
      db
        .select()
        .from(event)
        .all()
        .filter((row) => row.kind === 'note'),
    ).toHaveLength(0)
  })

  /**
   * An abandoned poll never reaches the client lists, so the router-side view of
   * the collector is empty — not because the router lost sight of it, but
   * because nobody asked. Comparing against that empty view manufactures a
   * `host_presence` disagreement out of a question that was never put.
   */
  it('does not read an unasked host list as the router losing the collector', async () => {
    const client = new FakeRouter(defaultResponses(), {
      DEV2_WIFI_APDEV_ETHASSOCDEV: new RouterSessionLostError('socket closed'),
    })
    const { db, poller } = makePoller(client, () => 1_000)
    writeHostVantage(db, 1_000)

    const summary = await poller.poll()
    expect(summary.abandonedAt).toMatchObject({ oid: 'DEV2_WIFI_APDEV_ETHASSOCDEV' })
    expect(summary.disagreements).toEqual([])
    const linkChanges = db
      .select()
      .from(event)
      .all()
      .filter((row) => row.kind === 'link_change')
    expect(linkChanges).toHaveLength(0)
  })

  it('writes a firmware_change event when the router reports a new software version', async () => {
    // The first reading ever has no prior version, so it records `from: null`.
    // The change then records the version it moved from.
    const client = new FakeRouter({ ...defaultResponses(), DEV2_DEV_INFO: [DEV_INFO_ROW] })
    let now = 1_000
    const { db, poller } = makePoller(client, () => now)

    await poller.poll()
    now = 601_000
    client.replace('DEV2_DEV_INFO', [
      { ...DEV_INFO_ROW, softwareVersion: '800.0.23', upTime: '120' },
    ])
    await poller.poll()

    expect(firmwareEvents(db)).toEqual([
      {
        source: 'router-poller',
        reason: 'firmware_change',
        from: null,
        to: '800.0.22',
        upTimeS: 49990,
      },
      {
        source: 'router-poller',
        reason: 'firmware_change',
        from: '800.0.22',
        to: '800.0.23',
        upTimeS: 120,
      },
    ])
  })

  it('writes no firmware event while the version is unchanged', async () => {
    const client = new FakeRouter({ ...defaultResponses(), DEV2_DEV_INFO: [DEV_INFO_ROW] })
    let now = 1_000
    const { db, poller } = makePoller(client, () => now)

    await poller.poll()
    now = 601_000
    await poller.poll()

    expect(firmwareEvents(db)).toHaveLength(1)
  })

  it('writes no firmware event when the device-info read is empty or refused', async () => {
    const empty = new FakeRouter({ ...defaultResponses(), DEV2_DEV_INFO: [] })
    const emptyPoll = makePoller(empty, () => 1_000)
    await emptyPoll.poller.poll()
    expect(firmwareEvents(emptyPoll.db)).toHaveLength(0)

    const refused = new FakeRouter(defaultResponses(), {
      DEV2_DEV_INFO: new RouterOidError('DEV2_DEV_INFO', '1'),
    })
    const refusedPoll = makePoller(refused, () => 1_000)
    const summary = await refusedPoll.poller.poll()
    expect(summary.warnings[0]).toContain('DEV2_DEV_INFO')
    expect(firmwareEvents(refusedPoll.db)).toHaveLength(0)
  })

  it('records a resync when showtime seconds go backwards between polls', async () => {
    const client = new FakeRouter()
    let now = 1_000
    const { db, poller } = makePoller(client, () => now)

    await poller.poll()
    // The clock moves first: `replace` means "this is the device's state as of
    // now", so setting it before the jump would age the 17 back up by 300 s.
    now = 301_000
    client.replace('DEV2_DSL_LINE_STATS', [{ ...DSL_LINE_STATS_ROW, showtimeStart: '17' }])
    const summary = await poller.poll()

    expect(summary.resync).toBe(true)
    const events = db.select().from(event).all()
    expect(events).toHaveLength(1)
    expect(JSON.parse(events[0]!.detail)).toMatchObject({
      source: 'router-poller',
      reason: 'line_resync',
      showtimeStartS: 17,
      previousShowtimeStartS: 3589,
    })
  })

  it('sees a resync across a line row that carries no showtime start', async () => {
    const client = new FakeRouter()
    let now = 1_000
    const { db, poller } = makePoller(client, () => now)

    await poller.poll()
    now = 301_000
    const { showtimeStart: _omitted, ...withoutShowtime } = DSL_LINE_STATS_ROW
    client.replace('DEV2_DSL_LINE_STATS', [withoutShowtime])
    await poller.poll()
    now = 601_000
    client.replace('DEV2_DSL_LINE_STATS', [{ ...DSL_LINE_STATS_ROW, showtimeStart: '17' }])

    expect((await poller.poll()).resync).toBe(true)
    expect(db.select().from(event).all()).toHaveLength(1)
  })

  it('records a host/router disagreement once, then its resolution once', async () => {
    const client = new FakeRouter()
    let now = 1_000
    const { db, poller } = makePoller(client, () => now)

    // The host reports the link it negotiated; the router reports 1000/Full.
    writeHostVantage(db, now, { linkMbit: 100, linkMedia: '100baseTX' })
    await poller.poll()
    now = 60_000
    writeHostVantage(db, now, { linkMbit: 100, linkMedia: '100baseTX' })
    await poller.poll()

    let events = db.select().from(event).all()
    expect(events).toHaveLength(1)
    const detail = JSON.parse(events[0]!.detail) as { reason: string; disagreements: unknown[] }
    expect(detail.reason).toBe('vantage_disagreement')
    expect(detail.disagreements).toEqual([
      { field: 'link_speed', host: '100 Mbit', router: '1000 Mbit' },
    ])

    now = 120_000
    writeHostVantage(db, now)
    await poller.poll()

    events = db.select().from(event).all()
    expect(events).toHaveLength(2)
    expect(JSON.parse(events[1]!.detail)).toMatchObject({ reason: 'vantage_agreement_restored' })
  })

  it('does not compare when the collector address cannot be told', async () => {
    const client = new FakeRouter()
    const db = createTestDb()
    client.useClock(() => 1_000)
    const poller = new RouterPoller({
      db,
      client,
      collectorHostIp: () => null,
      now: () => 1_000,
      sleep: () => Promise.resolve(),
    })
    writeHostVantage(db, 1_000)

    // Unknown is not absent: an address nobody could resolve must not read as
    // the router having lost the collector.
    const summary = await poller.poll()
    expect(summary.disagreements).toEqual([])
    expect(db.select().from(event).all()).toHaveLength(0)
  })

  it('records the collector missing from both client lists as host_presence', async () => {
    const client = new FakeRouter()
    client.replace('DEV2_WIFI_APDEV_ETHASSOCDEV', [])
    const { db, poller } = makePoller(client, () => 1_000)
    writeHostVantage(db, 1_000)

    const summary = await poller.poll()
    expect(summary.disagreements).toEqual([
      {
        field: 'host_presence',
        host: 'default route over ethernet',
        router: 'no host entry for the collector address',
      },
    ])
  })

  it('does not compare when only one client list answered', async () => {
    const client = new FakeRouter(defaultResponses(), {
      DEV2_WIFI_APDEV_ASSOCDEV: new RouterBusyError('DEV2_WIFI_APDEV_ASSOCDEV'),
    })
    client.replace('DEV2_WIFI_APDEV_ETHASSOCDEV', [])
    const { db, poller } = makePoller(client, () => 1_000)
    writeHostVantage(db, 1_000)

    const summary = await poller.poll()
    expect(summary.disagreements).toEqual([])
  })

  it('does not compare against a host vantage older than one poll interval', async () => {
    const client = new FakeRouter()
    const now = 10 * 60 * 1000
    const { db, poller } = makePoller(client, () => now)
    // A collector that stopped 9 minutes ago: comparing a live router reading
    // against a dead host reading would invent a disagreement.
    writeHostVantage(db, now - 9 * 60 * 1000, { linkMbit: 100 })

    const summary = await poller.poll()
    expect(summary.disagreements).toEqual([])
    expect(db.select().from(event).all()).toHaveLength(0)
  })

  it('stays quiet when the host already knows it was not on the home line', async () => {
    const client = new FakeRouter()
    const { db, poller } = makePoller(client, () => 1_000)
    writeHostVantage(db, 1_000, {
      pathIf: 'en11',
      pathClass: 'cellular',
      linkMbit: null,
      linkDuplex: null,
      gatewayAddr: '192.168.12.1',
      onHomeLine: 0,
    })

    const summary = await poller.poll()
    expect(summary.disagreements).toEqual([])
    expect(db.select().from(event).all()).toHaveLength(0)
  })
})

/**
 * The WAN outage as the router actually reports it: every `DEV2_ADT_WAN`
 * instance disconnected, so `parseLiveWan` finds no live connection and no
 * interface can be given the `wan` role. `DEV2_IP_INTF_STATS` still answers
 * for the LAN bridge, so the LAN half of the record keeps advancing while the
 * WAN half stops — the exact divergence that made a 15-minute-old throughput
 * figure read as current.
 */
function wanDownRows(): Array<Record<string, string>> {
  return ADT_WAN_ROWS.map((row) => ({
    ...row,
    connStatusV4: 'Disconnected',
    connStatusV6: 'Disconnected',
  }))
}

describe('readRouterSnapshot', () => {
  const COLLECTOR_IP = '192.168.1.100'
  /**
   * Two poll intervals, the shape of `routerConfig.staleAfterMs`. Pinned here
   * rather than imported so these cases keep testing the bound itself if the
   * default cadence moves again.
   */
  const STALE_AFTER_MS = 10 * 60 * 1000

  it('is empty, not zero, before the first poll', () => {
    const db = createTestDb()
    const snapshot = readRouterSnapshot(db, {
      collectorHostIp: COLLECTOR_IP,
      staleAfterMs: STALE_AFTER_MS,
      now: 1_000,
    })
    expect(snapshot.line).toBeNull()
    expect(snapshot.wan).toBeNull()
    expect(snapshot.lan).toBeNull()
    expect(snapshot.collector).toBeNull()
    expect(snapshot.ports).toBeNull()
  })

  it('reads the newest host and role rows through their indexes, not a scan and sort', () => {
    const db = createTestDb()
    const ips = ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4', COLLECTOR_IP]
    db.insert(routerHost)
      .values(Array.from({ length: 300 }, (_, i) => ({ ts: 1_000 + i, ip: ips[i % ips.length] })))
      .run()
    db.insert(routerIntfSample)
      .values(
        Array.from({ length: 300 }, (_, i) => ({
          ts: 1_000 + i,
          name: i % 2 === 0 ? 'ppp0' : 'br0',
          role: i % 2 === 0 ? ('wan' as const) : ('lan' as const),
        })),
      )
      .run()

    // The statements the real read prepares, so the plan is the one production gets.
    const prepared: string[] = []
    const client = db.$client
    const prepare = client.prepare.bind(client)
    client.prepare = ((sql: string) => {
      prepared.push(sql)
      return prepare(sql)
    }) as typeof client.prepare
    const snapshot = readRouterSnapshot(db, {
      collectorHostIp: COLLECTOR_IP,
      staleAfterMs: STALE_AFTER_MS,
      now: 2_000,
    })
    client.prepare = prepare as typeof client.prepare

    const planOf = (table: string) => {
      const sql = prepared.find((s) => s.includes(`from "${table}"`) && s.includes('where'))
      if (sql === undefined) throw new Error(`no where-read of ${table} was prepared`)
      const binds = Array.from({ length: sql.split('?').length - 1 }, () => 1)
      return client
        .query(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...binds)
        .map((r) => (r as { detail: string }).detail)
        .join('\n')
    }
    const hostPlan = planOf('router_host')
    const rolePlan = planOf('router_intf_sample')
    expect(hostPlan).toContain('USING INDEX router_host_ip_ts')
    expect(hostPlan).not.toContain('TEMP B-TREE')
    expect(rolePlan).toContain('USING INDEX router_intf_role_ts')
    expect(rolePlan).not.toContain('TEMP B-TREE')

    // Same answers as the scan gave: the newest row of each.
    expect(snapshot.collector?.value).toMatchObject({ ts: 1_299, ip: COLLECTOR_IP })
    expect(snapshot.wan?.value).toMatchObject({ ts: 1_298, role: 'wan' })
    expect(snapshot.lan?.value).toMatchObject({ ts: 1_299, role: 'lan' })
  })

  it('serves a fresh poll as current', async () => {
    const now = 1_000_000
    const { db, poller } = makePoller(new FakeRouter(), () => now)
    await poller.poll()

    const snapshot = readRouterSnapshot(db, {
      collectorHostIp: COLLECTOR_IP,
      staleAfterMs: STALE_AFTER_MS,
      now,
    })
    expect(snapshot.wan).toMatchObject({ observedAt: now, ageMs: 0, stale: false })
    expect(snapshot.wan?.value.name).toBe('ppp0')
    expect(snapshot.lan).toMatchObject({ ageMs: 0, stale: false })
    expect(snapshot.line).toMatchObject({ ageMs: 0, stale: false })
    expect(snapshot.ports).toMatchObject({ ageMs: 0, stale: false })
    expect(snapshot.ports?.value).toHaveLength(3)
    expect(snapshot.collector?.value.ip).toBe(COLLECTOR_IP)
  })

  /**
   * This case used to assert the opposite — that a disconnected `DEV2_ADT_WAN`
   * wrote no WAN row at all, so `Observation.stale` reported "last seen 15
   * minutes ago". That was honest about the *label* and expensive about the
   * *record*: it stopped storing `ppp0`'s byte counters, the WAN session's
   * uptime and `PPPLastConnError` at the one moment they diagnose anything.
   * Those counters resetting to zero are what identified the 2026-08-01 fault,
   * and a poller that goes quiet exactly when the WAN goes down is the wrong
   * trade.
   *
   * So the connection that was live at the previous poll is carried forward,
   * and nothing is fabricated to do it: the interface counters are read live
   * this poll, and `router_wan_sample.selected_by = 'continuity'` records that
   * the router did not vouch for the connection. The staleness mechanism is
   * unchanged and still covers the case below, where there is no WAN
   * connection to carry forward at all.
   */
  it('keeps recording the WAN interface through an outage, marked as carried forward', async () => {
    const client = new FakeRouter()
    let now = 1_000_000
    const { db, poller } = makePoller(client, () => now)

    await poller.poll()
    now = 1_300_000
    client.replace('DEV2_ADT_WAN', wanDownRows())
    const summary = await poller.poll()

    expect(summary.wanIfName).toBe('ppp0')
    expect(summary.intfRows).toBe(2)

    const wanRows = db.select().from(routerWanSample).orderBy(routerWanSample.ts).all()
    expect(wanRows).toHaveLength(2)
    expect(wanRows[0]).toMatchObject({
      selectedBy: 'status',
      connStatusV6: 'Connected',
      uptimeV6S: 4761,
    })
    // The row the old behaviour did not write, and the reason to write it.
    expect(wanRows[1]).toMatchObject({
      selectedBy: 'continuity',
      connName: 'ipoe_ptm_0_0_d',
      connStatusV4: 'Disconnected',
      connStatusV6: 'Disconnected',
    })

    const snapshot = readRouterSnapshot(db, {
      collectorHostIp: COLLECTOR_IP,
      staleAfterMs: STALE_AFTER_MS,
      now,
    })
    expect(snapshot.wan?.stale).toBe(false)
    expect(snapshot.wan?.observedAt).toBe(now)
  })

  it('marks the WAN reading stale when the router stops listing the connection at all', async () => {
    const client = new FakeRouter()
    let now = 1_000_000
    const { db, poller } = makePoller(client, () => now)

    await poller.poll()
    // No instances at all — nothing to select by status and nothing to carry
    // forward by name. Absence here is the honest record, and staleness is how
    // the read path says so.
    client.replace('DEV2_ADT_WAN', [])
    for (const minutes of [5, 10, 15]) {
      now = 1_000_000 + minutes * 60_000
      const summary = await poller.poll()
      expect(summary.wanIfName).toBeNull()
      expect(summary.wanRxKbps).toBeNull()
      expect(summary.intfRows).toBe(1)
    }

    const snapshot = readRouterSnapshot(db, {
      collectorHostIp: COLLECTOR_IP,
      staleAfterMs: STALE_AFTER_MS,
      now,
    })

    // The WAN number is still served — "last seen 15 minutes ago" is the
    // finding — but it can no longer be mistaken for a current reading.
    expect(snapshot.wan?.observedAt).toBe(1_000_000)
    expect(snapshot.wan?.ageMs).toBe(15 * 60_000)
    expect(snapshot.wan?.stale).toBe(true)

    // Everything the router did answer for is current, and says so.
    expect(snapshot.lan?.ageMs).toBe(0)
    expect(snapshot.lan?.stale).toBe(false)
    expect(snapshot.line?.stale).toBe(false)
    expect(snapshot.ports?.stale).toBe(false)
    expect(snapshot.now).toBe(now)
    expect(snapshot.staleAfterMs).toBe(STALE_AFTER_MS)
  })

  it('does not call a value stale until it is older than the bound', async () => {
    const now = 1_000_000
    const { db, poller } = makePoller(new FakeRouter(), () => now)
    await poller.poll()

    const atBound = readRouterSnapshot(db, {
      collectorHostIp: COLLECTOR_IP,
      staleAfterMs: STALE_AFTER_MS,
      now: now + STALE_AFTER_MS,
    })
    expect(atBound.wan?.stale).toBe(false)

    const pastBound = readRouterSnapshot(db, {
      collectorHostIp: COLLECTOR_IP,
      staleAfterMs: STALE_AFTER_MS,
      now: now + STALE_AFTER_MS + 1,
    })
    expect(pastBound.wan?.stale).toBe(true)
  })
})
