import type { RouterRow } from './redact.js'

/**
 * Pure parsers over redacted router rows.
 *
 * Every field mapping here is a measured fact about this firmware, not a reading
 * of the TR-181 data model — the two disagree constantly on this unit. The
 * corrections that cost the most to find:
 *
 * - `DEV2_FAST_LINE` carries sync rates, SNR margin, attenuation, profile and a
 *   *truthful* status. `DEV2_FAST_LINE_STATS` is all zero.
 * - `DEV2_DSL_LINE_STATS` carries the byte counters and `showtimeStart` for the
 *   active line even though `DEV2_DSL_LINE.status` reads `Down` while it is up.
 * - `X_TP_DownstreamCurrRate` means different things per OID: ~804700 (kbps, a
 *   line rate) on `DEV2_FAST_LINE`, ~3600 on `DEV2_DSL_LINE_STATS`. The name is
 *   not a unit, so only the `DEV2_FAST_LINE` pair is stored.
 * - `DEV2_IP_INTF_STATS` has no `name`; it pairs with `DEV2_IP_INTF` by `stack`.
 * - Noise margin and attenuation are in tenths of a dB (61 = 6.1 dB).
 */

/** Values the redactor replaced are absent as far as a parser is concerned. */
function present(value: string | undefined): value is string {
  return value !== undefined && value !== '' && !value.startsWith('<')
}

function str(row: RouterRow | undefined, key: string): string | null {
  const value = row?.[key]
  return present(value) ? value : null
}

function int(row: RouterRow | undefined, key: string): number | null {
  const value = str(row, key)
  if (value === null) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null
}

/** The router reports margin and attenuation in tenths of a dB: 61 means 6.1 dB. */
function tenthsToDb(tenths: number | null): number | null {
  return tenths === null ? null : tenths / 10
}

/** First non-null of several keys — firmware moves fields between revisions. */
function firstInt(row: RouterRow | undefined, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = int(row, key)
    if (value !== null) return value
  }
  return null
}

function firstStr(row: RouterRow | undefined, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = str(row, key)
    if (value !== null) return value
  }
  return null
}

export type Carrier = 'gfast' | 'dsl' | 'gpon'
export type IntfRole = 'wan' | 'lan' | 'other'

export interface LineSample {
  carrier: Carrier | null
  status: string | null
  downSyncKbps: number | null
  upSyncKbps: number | null
  downCurrKbps: number | null
  upCurrKbps: number | null
  downNoiseMarginDb: number | null
  upNoiseMarginDb: number | null
  downAttenuationDb: number | null
  profile: string | null
  showtimeStartS: number | null
  erroredSecs: number | null
  severelyErroredSecs: number | null
}

/**
 * Carrier health from the two half-populated families that between them describe
 * the active line: `DEV2_FAST_LINE` (`fastLine`) and `DEV2_DSL_LINE_STATS`
 * (`lineStats`). Either may be missing; every field is independently nullable
 * because a poll that only got `status` is still worth recording.
 *
 * `down/up_curr_kbps` come from `DEV2_FAST_LINE`'s `X_TP_*CurrRate`, which on
 * this OID tracks the line's *current attainable* rate (measured 804707 against
 * a negotiated 803140), not utilisation. Utilisation is `router_intf_sample`.
 */
export function parseLineSample(input: {
  fastLine: RouterRow | undefined
  lineStats: RouterRow | undefined
}): LineSample {
  const { fastLine, lineStats } = input
  return {
    // The G.fast family answering at all is what identifies the carrier; a GPON
    // unit will populate a different OID and report `gpon` from its own parser.
    carrier: fastLine !== undefined ? 'gfast' : null,
    status: str(fastLine, 'status'),
    downSyncKbps: int(fastLine, 'downstreamMaxBitRate'),
    upSyncKbps: int(fastLine, 'upstreamMaxBitRate'),
    downCurrKbps: int(fastLine, 'X_TP_DownstreamCurrRate'),
    upCurrKbps: int(fastLine, 'X_TP_UpstreamCurrRate'),
    downNoiseMarginDb: tenthsToDb(int(fastLine, 'downstreamNoiseMargin')),
    upNoiseMarginDb: tenthsToDb(int(fastLine, 'upstreamNoiseMargin')),
    downAttenuationDb: tenthsToDb(int(fastLine, 'downstreamAttenuation')),
    // Measured 2026-07-30: this firmware exposes `allowedProfiles` (`106a;212a`)
    // but not the profile actually in use, so this stays null rather than
    // storing the allowed set under a column that promises the active one. The
    // key list is a fallback for a firmware that starts reporting it.
    profile: firstStr(fastLine, ['X_TP_Profile', 'currentProfile', 'profile']),
    // Seconds since the line reached showtime. Only DEV2_DSL_LINE_STATS has it;
    // the G.fast STATS family reads zero across every field.
    showtimeStartS: int(lineStats, 'showtimeStart'),
    // Present in the DSL error-counter families, which are all zero on this unit
    // because they belong to the inactive carrier. Left null rather than stored
    // as 0 — a fabricated zero would read as "no errors measured".
    erroredSecs: firstInt(lineStats, ['erroredSecs', 'X_TP_ErroredSecs']),
    severelyErroredSecs: firstInt(lineStats, ['severelyErroredSecs', 'X_TP_SeverelyErroredSecs']),
  }
}

export interface LiveWan {
  /** The connection's configured name, e.g. `ipoe_ptm_0_0_d`. */
  name: string | null
  /** The interface it runs over, e.g. `ppp0` — the join key into DEV2_IP_INTF. */
  ifName: string | null
  connType: string | null
  accessMode: string | null
  /**
   * The instance's own stack string, verbatim. Not the interface's: measured
   * live 2026-08-01, this connection is `3,0,0,0,0,0` while `DEV2_IP_INTF`'s
   * `ppp0` is stack 4. Anything addressing the *connection* needs this one.
   */
  stack: string | null
  connStatusV4: string | null
  connStatusV6: string | null
  connIpv4Enabled: number | null
  connIpv6Enabled: number | null
  dsliteEnabled: number | null
  /** Seconds since each stack came up. A decrease across polls is a new session. */
  uptimeV4S: number | null
  uptimeV6S: number | null
  lastConnError: string | null
  /** Whether the router vouched for this row, or it was carried over. See `parseLiveWan`. */
  selectedBy: 'status' | 'continuity'
}

/**
 * Picks the live WAN connection out of `DEV2_ADT_WAN`'s six instances.
 *
 * Selected by status, never by index: the index is firmware layout, not a
 * contract, and the other five instances are configured-but-idle profiles
 * (USB 3G/4G, SFP, two spare PPPoE profiles for the fibre migration).
 *
 * `connStatusV4` reads `Connecting` on this line as its steady state and there
 * is now a measured reason rather than an inference: `connIPv4Enabled` is 0 and
 * the connection's IPv4 address is 0.0.0.0, because IPv4 is carried entirely
 * over the DS-Lite softwire (`X_TP_DsliteEnable=1`, read from the device
 * 2026-08-01). The v4 status never reaches `Connected` on this line in any
 * condition, so "not Disconnected" is the test and a v6-connected instance
 * qualifies too.
 *
 * **`previousName` is the fallback that keeps the record from going blind
 * during the failure it exists to describe.** When every instance reports
 * disconnected, status-based selection yields nothing — so no WAN row is
 * written, no interface is given the `wan` role, and `ppp0`'s byte counters
 * stop being recorded. Those counters resetting to zero are what identified the
 * 2026-08-01 fault; losing them precisely while the WAN is down is the wrong
 * trade. So the connection that was live at the previous poll is carried
 * forward, and `selectedBy: 'continuity'` says the router did not vouch for it.
 * Nothing reads as measured that was not.
 */
export function parseLiveWan(
  rows: readonly RouterRow[],
  options: { previousName?: string | null } = {},
): LiveWan | null {
  const candidates = rows.filter(
    (row) =>
      str(row, 'connStatusV4') !== 'Disconnected' || str(row, 'connStatusV6') === 'Connected',
  )
  const byStatus =
    candidates.find((row) => str(row, 'connStatusV4') === 'Connected') ?? candidates[0] ?? null
  const previousName = options.previousName ?? null
  const byContinuity =
    previousName === null ? null : (rows.find((row) => str(row, 'name') === previousName) ?? null)

  const chosen = byStatus ?? byContinuity
  if (chosen === undefined || chosen === null) return null

  return {
    name: str(chosen, 'name'),
    ifName: str(chosen, 'ifName'),
    connType: str(chosen, 'connType'),
    accessMode: str(chosen, 'accessMode'),
    stack: str(chosen, 'stack'),
    connStatusV4: str(chosen, 'connStatusV4'),
    connStatusV6: str(chosen, 'connStatusV6'),
    connIpv4Enabled: int(chosen, 'connIPv4Enabled'),
    connIpv6Enabled: int(chosen, 'connIPv6Enabled'),
    dsliteEnabled: int(chosen, 'X_TP_DsliteEnable'),
    // Named for the stack they measure, not for the field they came from. On a
    // DS-Lite line `X_TP_Uptime` is pinned at 0 forever because the v4 stack is
    // disabled — which is why a consumer must never read 0 here as "just came
    // up". Null and 0 mean different things and both are preserved.
    uptimeV4S: int(chosen, 'X_TP_Uptime'),
    uptimeV6S: int(chosen, 'X_TP_UptimeV6'),
    lastConnError: str(chosen, 'PPPLastConnError'),
    selectedBy: byStatus === null || byStatus === undefined ? 'continuity' : 'status',
  }
}

export interface IntfSample {
  name: string
  stack: number | null
  role: IntfRole
  /**
   * Rates in kbps, and on the WAN row `rx` is the downstream direction.
   *
   * Both facts are measured, not inferred: under a ~190 Mbit/s download the WAN
   * interface reported `rxKbps` 152682 while its own byte counters averaged
   * 123948 kbps over the same window, and the LAN bridge mirrored it (`txKbps`
   * 154179).
   *
   * The router computes these over its own ~30-second window
   * (`X_TP_LastPeriod` reads 33), so two polls less than that apart return the
   * identical value. At the 10-minute cadence each sample is therefore a 30s
   * average taken at poll time, *not* a 10-minute mean — which is why the
   * cumulative byte counters are stored alongside: they give the true average
   * between any two polls.
   */
  rxKbps: number | null
  txKbps: number | null
  bytesRx: number | null
  bytesTx: number | null
}

/** `"4,0,0,0,0,0"` identifies instance 4. */
function stackHead(row: RouterRow | undefined): number | null {
  const raw = str(row, 'stack')
  if (raw === null) return null
  const head = Number(raw.split(',')[0])
  return Number.isFinite(head) ? head : null
}

/**
 * Per-interface throughput, joining `DEV2_IP_INTF` (names, connection type) to
 * `DEV2_IP_INTF_STATS` (rates, byte counters) on the `stack` string — the stats
 * OID carries no name at all, so the join is the only thing that makes its
 * numbers mean anything.
 *
 * `role` is resolved by name against the live WAN interface rather than by stack
 * position. The measured layout happens to be stack 4 = `ppp0` = WAN and stack 1
 * = `br0` = LAN, and it will change when the fibre ONT replaces the G.fast WAN.
 *
 * Interfaces the firmware reports without a name are dropped: a rate with no
 * interface attached to it is not a measurement of anything.
 */
export function parseIntfSamples(input: {
  intf: readonly RouterRow[]
  stats: readonly RouterRow[]
  wanIfName: string | null
}): IntfSample[] {
  const statsByStack = new Map<string, RouterRow>()
  for (const row of input.stats) {
    const stack = str(row, 'stack')
    if (stack !== null) statsByStack.set(stack, row)
  }

  const samples: IntfSample[] = []
  for (const row of input.intf) {
    const name = str(row, 'name')
    if (name === null) continue
    const stackKey = str(row, 'stack')
    const stats = stackKey === null ? undefined : statsByStack.get(stackKey)
    const role: IntfRole =
      input.wanIfName !== null && name === input.wanIfName
        ? 'wan'
        : str(row, 'X_TP_ConnType') === 'LAN'
          ? 'lan'
          : 'other'
    samples.push({
      name,
      stack: stackHead(row),
      role,
      rxKbps: int(stats, 'X_TP_RxThroughput'),
      txKbps: int(stats, 'X_TP_TxThroughput'),
      bytesRx: int(stats, 'bytesReceived'),
      bytesTx: int(stats, 'bytesSent'),
    })
  }
  return samples
}

export interface EthPort {
  name: string | null
  alias: string | null
  status: string | null
  maxBitRate: number | null
  duplexMode: string | null
  /** Instance number, kept to match a host's `layer1Interface` reference. Not persisted. */
  stack: number | null
}

/** The router's own view of each LAN/WAN port's negotiated link (`DEV2_ETH_INTF`). */
export function parseEthPorts(rows: readonly RouterRow[]): EthPort[] {
  return rows.map((row) => ({
    name: str(row, 'name'),
    alias: str(row, 'X_TP_IfNameAlias'),
    status: str(row, 'status'),
    maxBitRate: int(row, 'maxBitRate'),
    duplexMode: str(row, 'duplexMode'),
    stack: stackHead(row),
  }))
}

export interface HostEntry {
  ip: string | null
  interfaceType: 'Ethernet' | 'Wi-Fi'
  active: number | null
  /** Not on the association lists; kept so `router_host` rows written by the old firmware still read. */
  clientType: string | null
  /** The router's own reading of this client's negotiated link — wired clients only. */
  linkMbit: number | null
  linkDuplex: string | null
}

/**
 * Connected devices, from the two association lists the current firmware still
 * fills: `DEV2_WIFI_APDEV_ETHASSOCDEV` (wired, both `gl` and `gs`) and
 * `DEV2_WIFI_APDEV_ASSOCDEV` (Wi-Fi). `DEV2_HOSTS`, `DEV2_HOST_ENTRY` and
 * `DEV2_STORED_HOST_ENTRY` answer `errorcode 0` with no data at all on it
 * (2026-11-14), which is why this is not one read of one list any more.
 *
 * Which list a row came from is the interface type; neither carries the field.
 * The wired list also gives the client's negotiated speed and duplex, which is
 * the router-side half of the link corroboration — the old port pointer
 * (`layer1Interface`) is gone, so the port is no longer resolved, the link is
 * read off the client itself.
 *
 * The device name (`X_TP_HostName`) is deliberately not read. A fifth of the
 * names this router hands out are vendor defaults of the form three-letter
 * prefix + 12 hex digits — a MAC with its separators stripped — so storing the
 * name stored the MAC. `redact.ts` blanks the key as well, but the parser not
 * asking is the guard that survives a firmware calling the field something else.
 */
export function parseHosts(input: {
  wired: readonly RouterRow[]
  wifi: readonly RouterRow[]
}): HostEntry[] {
  return [
    ...input.wired.map((row): HostEntry => ({
      ip: str(row, 'IPAddress'),
      interfaceType: 'Ethernet',
      active: int(row, 'active'),
      clientType: null,
      linkMbit: int(row, 'linkSpeed'),
      linkDuplex: str(row, 'duplexMode'),
    })),
    ...input.wifi.map((row): HostEntry => ({
      ip: str(row, 'X_TP_IPAddress'),
      interfaceType: 'Wi-Fi',
      active: int(row, 'active'),
      clientType: null,
      linkMbit: null,
      linkDuplex: null,
    })),
  ]
}

/**
 * The router's view of the link a wired host sits on, in the shape
 * `compareVantage` takes. Name, alias and status are unknown rather than
 * invented: the client list does not say which port it is on, and a client that
 * is `active` has no separate "port down" to report.
 */
export function hostLink(host: HostEntry | undefined): EthPort | null {
  if (host === undefined || host.interfaceType !== 'Ethernet') return null
  return {
    name: null,
    alias: null,
    status: null,
    maxBitRate: host.linkMbit,
    duplexMode: host.linkDuplex,
    stack: null,
  }
}

export interface DeviceInfo {
  softwareVersion: string
  upTimeS: number | null
}

/**
 * `DEV2_DEV_INFO`: the firmware version and uptime. Null when the read carried no
 * version, so an empty or refused read stores nothing.
 */
export function parseDeviceInfo(rows: readonly RouterRow[]): DeviceInfo | null {
  const row = rows[0]
  const softwareVersion = str(row, 'softwareVersion')
  if (softwareVersion === null) return null
  return { softwareVersion, upTimeS: int(row, 'upTime') }
}
