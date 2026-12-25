#!/usr/bin/env bun
/**
 * The watchdog runner: gather evidence → `decide()` → persist → perform →
 * record → report. A thin shell around a pure function, and thin on purpose.
 *
 * Every judgement lives in `watchdog-ladder.ts`, including the state
 * transitions — this file contains no thresholds, no budgets and no
 * preconditions, so there is nothing here to disagree with the tests. What it
 * does own is I/O, and the three rules that shape all of it:
 *
 * 1. **The write-ahead is durable before the action leaves the process.**
 *    `decide()` returns the ledger with a `pending` entry already in it; that
 *    is fsynced, *then* the executor is called, *then* `recordOutcome` closes
 *    it. A crash in the middle leaves `pending` on disk; `decide()` holds the
 *    ladder in `settling` while it is inside its settle window and, once the
 *    window has passed, folds it into the history as `unknown` (counted as
 *    fired for the latch, never read as success or failure). The deliberate
 *    inverse of the probe spool: a probe batch is idempotent, a router reboot
 *    is not.
 *
 * 2. **Two spools, because they drain over different networks.** Events go to
 *    localhost, which is usually up during a WAN outage. Notifications go to
 *    Uptime Kuma across the WAN, which is by definition down exactly when
 *    there is something to say. A delayed notification carries `delayedMs` and
 *    its original timestamp so it can never arrive looking live.
 *
 * 3. **It runs `decide()` every tick regardless.** This code fires in anger
 *    about once a month — the database holds one event in its whole history
 *    that would have triggered it. Code that rare is stale when it fires, so
 *    the decision executes 5760 times a day in dry run against real evidence,
 *    and a defect in it surfaces as a wrong log line rather than as a wrong
 *    reboot.
 *
 * ## Why a daemon rather than launchd's `StartInterval`
 *
 * The opposite of `heartbeat.ts`, and for the opposite reason. That one is a
 * one-shot because a crash there should cost one heartbeat. Here, the ladder's
 * confirmation counting and the process-age floor are both statements about
 * continuity — "this process has itself watched N consecutive ticks" — which a
 * fresh process per tick cannot make. So: `KeepAlive`, and `minProcessAgeS`
 * turns a crash loop into a permanent stand-down instead of a fire loop.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnBounded } from './bounded-spawn.js'
import { positiveNumberFromEnv } from './env.js'
import { DEFAULT_LOG_MAX_BYTES, rotateLogIfNeeded } from './log-rotate.js'
import { parsePingOutput } from './ping-parser.js'
import {
  POLL_REQUEST_MIN_GAP_MS,
  POLL_REQUEST_TIMEOUT_MS,
  requestRouterPoll,
  wantsOnDemandPoll,
} from './watchdog-poll-request.js'
import {
  ACTION_TIMEOUT_MS,
  answerFromError,
  answerFromStatus,
  drainBacklog,
  EVENT_DRAIN,
  keepLastRead,
  NOTIFY_DRAIN,
  type ActionAnswer,
} from './watchdog-io.js'
import { createPathCapture } from './vantage.js'
import {
  classify,
  decide,
  DEFAULT_POLICY,
  newestHumanIntervention,
  recordOutcome,
  releaseUnsent,
  type AnchorState,
  type CarrierEvidence,
  type LadderOutcome,
  type Ledger,
  type OutageSummary,
  type RecordEvidence,
  type SelfEvidence,
  type WatchdogPolicy,
} from './watchdog-ladder.js'
import {
  actionFault,
  actionRequestHeaders,
  escalationStands,
  readRequestHeaders,
  eventKindFor,
  ledgerOutcome,
  markDelay,
  notificationMessage,
  notificationStatus,
} from './watchdog-report.js'
import {
  DEFAULT_DISARM_PATH,
  DEFAULT_LEDGER_PATH,
  isDisarmed,
  readLedger,
  writeLedger,
} from './watchdog-state.js'

const moduleDir = dirname(fileURLToPath(import.meta.url))

interface Target {
  name: string
  addr: string
  scope: 'gateway' | 'wan'
}

const DEFAULT_TARGETS: Target[] = [
  { name: 'gateway', addr: '192.168.1.1', scope: 'gateway' },
  { name: 'cloudflare', addr: '1.1.1.1', scope: 'wan' },
  { name: 'google', addr: '8.8.8.8', scope: 'wan' },
]

/** Same format the collector and the server both parse. One string, three readers, no drift. */
function parseTargets(raw: string | undefined): Target[] {
  if (!raw) return DEFAULT_TARGETS
  return raw.split(',').map((entry) => {
    const [name, addr, scope] = entry.trim().split(':')
    if (!name || !addr || (scope !== 'gateway' && scope !== 'wan')) {
      throw new Error(`invalid LINEWATCH_TARGETS entry "${entry}" (want "name:addr:gateway|wan")`)
    }
    return { name, addr, scope }
  })
}

const TOKEN_FILE_PATH = join(homedir(), '.config', 'linewatch', 'token')

function resolveToken(): string {
  const envToken = process.env['LINEWATCH_TOKEN']
  if (envToken) return envToken
  if (existsSync(TOKEN_FILE_PATH)) {
    const fileToken = readFileSync(TOKEN_FILE_PATH, 'utf-8').trim()
    if (fileToken) return fileToken
  }
  throw new Error(
    `No bearer token: set LINEWATCH_TOKEN or write one to ${TOKEN_FILE_PATH} (chmod 600).`,
  )
}

function envFlag(name: string): boolean {
  return process.env[name] === '1'
}

const config = {
  apiUrl: process.env['LINEWATCH_API_URL'] ?? 'http://localhost:7731',
  token: resolveToken(),
  targets: parseTargets(process.env['LINEWATCH_TARGETS']),
  /**
   * An IPv6 anchor, and the reason the ladder can tell `v4_only_down` from a
   * full failure. A reachable v6 anchor proves the line is in showtime, the
   * session is established and the ISP is forwarding — every layer a reboot
   * could fix is demonstrably working — which is why that class defers the
   * reboot rung instead of taking it.
   */
  v6Target: process.env['LINEWATCH_WATCHDOG_V6_TARGET'] ?? '2606:4700:4700::1111',
  /** Three, not the collector's twenty: this runs every 15 s and only needs up-or-down. */
  pingCount: positiveNumberFromEnv('LINEWATCH_WATCHDOG_PING_COUNT', 3),
  pingIntervalSeconds: positiveNumberFromEnv('LINEWATCH_WATCHDOG_PING_INTERVAL_S', 0.2),
  ledgerPath: process.env['LINEWATCH_WATCHDOG_STATE_PATH'] ?? DEFAULT_LEDGER_PATH,
  disarmPath: process.env['LINEWATCH_WATCHDOG_DISARM_PATH'] ?? DEFAULT_DISARM_PATH,
  eventSpoolPath:
    process.env['LINEWATCH_WATCHDOG_EVENT_SPOOL'] ?? join(moduleDir, 'watchdog-events.jsonl'),
  notifySpoolPath:
    process.env['LINEWATCH_WATCHDOG_NOTIFY_SPOOL'] ?? join(moduleDir, 'watchdog-notify.jsonl'),
  /** Roughly a week of 60 s notifications. Enforced in `appendSpool`, and by `canRecord` on the event spool. */
  spoolMaxLines: 10_000,
  pushUrlFile:
    process.env['LINEWATCH_WATCHDOG_PUSH_URL_FILE'] ??
    join(homedir(), '.config', 'uptime-kuma', 'linewatch-watchdog-push-url'),
  /** Well inside the monitor's own interval, the same margin the line heartbeat keeps. */
  notifyIntervalMs: positiveNumberFromEnv('LINEWATCH_WATCHDOG_NOTIFY_MS', 60_000),
  apiTimeoutMs: positiveNumberFromEnv('LINEWATCH_WATCHDOG_API_TIMEOUT_MS', 5_000),
  pushTimeoutMs: positiveNumberFromEnv('LINEWATCH_WATCHDOG_PUSH_TIMEOUT_MS', 10_000),
  /**
   * Hard cap on one `ping`/`ping6`. A healthy run takes pingCount × interval
   * (0.6 s); this is the wedged one, and it fails that probe as full loss
   * instead of holding the whole tick.
   */
  pingTimeoutMs: positiveNumberFromEnv('LINEWATCH_WATCHDOG_PING_TIMEOUT_MS', 8_000),
  /**
   * Whole-tick deadline. The slowest legitimate tick is a 30 s action plus
   * the bounded drains of both spools (`watchdog-io.ts`); this sits past it.
   * Past it the tick is hung, and a hung tick is a watchdog that is silently
   * absent: the process says so to its Kuma monitor and exits, and KeepAlive
   * starts a fresh one.
   */
  tickDeadlineMs: positiveNumberFromEnv('LINEWATCH_WATCHDOG_TICK_DEADLINE_MS', 120_000),
  logPath:
    process.env['LINEWATCH_WATCHDOG_LOG_PATH'] ??
    join(homedir(), 'Library', 'Logs', 'linewatch-watchdog.log'),
  logMaxBytes: positiveNumberFromEnv('LINEWATCH_WATCHDOG_LOG_MAX_BYTES', DEFAULT_LOG_MAX_BYTES),
  /** `make watchdog-status`: one tick, printed, nothing persisted and nothing pushed. */
  once: envFlag('LINEWATCH_WATCHDOG_ONCE'),
}

/**
 * Two switches, and they are not redundant.
 *
 * `armed` decides whether an authorised rung is *performed* at all. Off, the
 * machine still walks the whole ladder and writes `would_*` notes — which is
 * the only thing that makes a shadow run worth the two weeks it takes.
 *
 * `rebootEnabled` and `rebootOnV4Only` gate the destructive rung specifically,
 * and stay off until a reboot's success can be told from its failure in the
 * record rather than in the reply.
 */
const policy: WatchdogPolicy = {
  ...DEFAULT_POLICY,
  armed: envFlag('LINEWATCH_WATCHDOG_ARMED'),
  rebootEnabled: envFlag('LINEWATCH_WATCHDOG_REBOOT'),
  rebootOnV4Only: envFlag('LINEWATCH_WATCHDOG_REBOOT_V4_ONLY'),
}

function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }))
}

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

async function getJson<T>(path: string): Promise<T | null> {
  try {
    const response = await fetch(`${config.apiUrl}${path}`, {
      headers: readRequestHeaders('watchdog'),
      signal: AbortSignal.timeout(config.apiTimeoutMs),
    })
    if (!response.ok) return null
    return (await response.json()) as T
  } catch {
    return null
  }
}

interface StatusPayload {
  up: boolean
  newestSampleTs: number | null
  speedtestRunning: boolean
  ongoingOutages: Array<{
    scope: 'gateway' | 'wan'
    startedAt: number
    cycles: number
  }>
  lastSamples: Array<{
    target: string
    scope: 'gateway' | 'wan'
    received: number
    ts: number
  }>
  vantage: {
    onHomeLine: boolean | null
    gatewayAddr: string | null
    linkWatchS: number | null
  } | null
}

/**
 * The record's view. Null when `GET /api/status` could not be read *or* has
 * never seen a sample: an answer with `newestSampleTs: null` carries `up: true`
 * and nothing behind it, and treating that as evidence of a healthy line is
 * exactly the failure the field was added to expose.
 */
async function fetchRecord(): Promise<RecordEvidence | null> {
  const status = await getJson<StatusPayload>('/api/status')
  if (status === null || status.newestSampleTs === null) return null

  const wanOutage = status.ongoingOutages.find((outage) => outage.scope === 'wan') ?? null
  const gatewayOutage = status.ongoingOutages.find((outage) => outage.scope === 'gateway') ?? null
  const gateway = status.lastSamples.find((sample) => sample.scope === 'gateway') ?? null

  return {
    newestSampleTs: status.newestSampleTs,
    // Only what a decision reads. `evidence` and `pathClass` were carried here
    // for a while and consulted by nothing — see `RecordEvidence` for why the
    // second could never have become a blocker even if someone had tried.
    ongoingWanOutage:
      wanOutage === null ? null : { startedAt: wanOutage.startedAt, cycles: wanOutage.cycles },
    ongoingGatewayOutage: gatewayOutage === null ? null : { startedAt: gatewayOutage.startedAt },
    gateway:
      gateway === null
        ? null
        : { target: gateway.target, received: gateway.received, ts: gateway.ts },
    wanAnchors: status.lastSamples
      .filter((sample) => sample.scope === 'wan')
      .map((sample) => ({ target: sample.target, received: sample.received, ts: sample.ts })),
    onHomeLine: status.vantage?.onHomeLine ?? null,
    gatewayAddr: status.vantage?.gatewayAddr ?? null,
    linkWatchS: status.vantage?.linkWatchS ?? null,
    speedtestRunning: status.speedtestRunning,
  }
}

const capturePath = createPathCapture({ report: log })

async function ping(addr: string, name: string, v6: boolean): Promise<AnchorState> {
  const binary = v6 ? 'ping6' : 'ping'
  const args = [
    binary,
    // `-n`: numeric output, so no reverse lookup runs inside the ping.
    '-n',
    '-c',
    String(config.pingCount),
    '-i',
    String(config.pingIntervalSeconds),
    // Without `-W`, macOS `ping` waits its 10 s MAXWAIT on total loss, which
    // stretches the tick during exactly the outage being confirmed. `ping6`
    // takes `-W` as a bare flag (no argument), so it is v4 only.
    ...(v6 ? [] : ['-W', '1000']),
    addr,
  ]
  try {
    const { stdout, timedOut } = await spawnBounded(args, config.pingTimeoutMs)
    // A killed ping produced no summary: unmeasured, not loss.
    if (timedOut) {
      log('ping.timeout', {
        target: name,
        timeoutMs: config.pingTimeoutMs,
        partial: stdout.slice(0, 600),
      })
      return { target: name, received: null }
    }
    // 100% loss exits non-zero and prints no round-trip line but does print the
    // packets summary. That is a valid measurement, not an error, so the exit
    // code is never consulted. Only "no summary at all" is unmeasured.
    return { target: name, received: parsePingOutput(stdout).received }
  } catch (error) {
    log('ping.unmeasured', {
      target: name,
      error: error instanceof Error ? error.message : String(error),
    })
    return { target: name, received: null }
  }
}

/**
 * The watchdog's own eyes, taken independently of the collector.
 *
 * Independent on purpose: the collector and the record share a failure mode —
 * a dead collector leaves the record frozen and cheerful — and a watchdog that
 * only reads the record would inherit it. Two sources also let the ladder
 * refuse to act when they disagree, which is what keeps a single flaky
 * observer from causing a reboot.
 */
async function probeSelf(): Promise<SelfEvidence | null> {
  const gatewayTarget = config.targets.find((target) => target.scope === 'gateway') ?? null
  if (gatewayTarget === null) return null

  const wanTargets = config.targets.filter((target) => target.scope === 'wan')
  const [gateway, wanAnchors, v6, vantage] = await Promise.all([
    ping(gatewayTarget.addr, gatewayTarget.name, false),
    Promise.all(wanTargets.map((target) => ping(target.addr, target.name, false))),
    ping(config.v6Target, 'v6', true),
    capturePath(gatewayTarget.addr),
  ])

  return {
    probeTs: Date.now(),
    gateway,
    wanAnchors,
    v6,
    onHomeLine: vantage.onHomeLine,
    pathClass: vantage.pathClass,
    gatewayAddr: vantage.gatewayAddr,
  }
}

interface RouterPayload {
  writeEnabled: boolean
  staleAfterMs: number
  now: number
  line: {
    ageMs: number
    stale: boolean
    value: { status: string | null }
  } | null
}

const lastWriteEnabled = keepLastRead(false)

/**
 * The carrier side. **It may veto a rung; it may never permit one.**
 * The poller stores well under all of its due polls, so a ladder gated on fresh
 * carrier evidence would have been inert for the entire actionable window of
 * the one event this exists for. Silence here is not evidence of anything, and
 * a failed read returns null rather than a pessimistic reading. The write
 * capability is configuration, not evidence, so a failed read keeps the last one.
 */
async function fetchCarrier(): Promise<{
  carrier: CarrierEvidence | null
  writeEnabled: boolean
}> {
  const router = await getJson<RouterPayload>('/api/router')
  const writeEnabled = lastWriteEnabled(router === null ? null : { value: router.writeEnabled })
  if (router === null) return { carrier: null, writeEnabled }
  if (router.line === null) return { carrier: null, writeEnabled }
  return {
    carrier: {
      stale: router.line.stale,
      lineStatus: router.line.value.status,
      freshPollAgeS: Math.floor(router.line.ageMs / 1000),
    },
    writeEnabled,
  }
}

interface EventsPayload {
  events: Array<{ ts: number; kind: string; source: string | null }>
}

const lastHumanIntervention = keepLastRead<number | null>(null, (failing) =>
  log(failing ? 'interventions.read_failed' : 'interventions.read_recovered'),
)

/**
 * The newest *human* intervention. A person who has told us they are working on
 * it gets a quiet period, and there is no other way to know: the router allows
 * one admin session, but its poll-failure pattern runs unbroken all night with
 * nobody present, so poll failures are not a presence signal.
 *
 * The watchdog's own interventions are excluded by `source`, or it would stand
 * itself down for half an hour after every action it took.
 *
 * A failed read keeps the last one: `decide()` compares it with `humanQuietS`, so
 * it stops counting by itself once that has passed.
 */
async function fetchLastHumanIntervention(now: number): Promise<number | null> {
  const from = now - policy.humanQuietS * 1000
  const payload = await getJson<EventsPayload>(`/api/events?kind=intervention&from=${from}`)
  if (payload === null) return lastHumanIntervention(null)
  // `external` is the watchdog's own inference ("a router restart none of our
  // actions explain"), not a person saying they are at the box, so it must not
  // open a quiet period: the gates stay exactly as they were.
  return lastHumanIntervention({ value: newestHumanIntervention(payload.events) })
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

interface SpooledEvent {
  ts: number
  /** Who is speaking. Absent means the watchdog; `external` marks an inferred outside intervention. */
  source?: 'watchdog' | 'external'
  action: string
  kind: 'intervention' | 'note'
  note: string
  detail: Record<string, unknown>
}

function countSpoolLines(path: string): number {
  if (!existsSync(path)) return 0
  const contents = readFileSync(path, 'utf-8')
  return contents === '' ? 0 : contents.split('\n').filter((line) => line.trim() !== '').length
}

/**
 * Bounded, and the bound is the same shape `probe.ts` uses: refuse at the cap
 * and say so, rather than drop the oldest.
 *
 * `spoolMaxLines` sat here for a while as a number nothing read, which made both
 * spools unbounded — the notify one grows 1440 entries a day against a wrong
 * push URL, and every tick re-parsed the whole file and re-pushed from its head.
 * Refusing the newest is the right end to refuse from: the drain stops at the
 * first failure, so while the far side is down nothing leaves either way, and on
 * recovery the *history* in order is what has value. Each entry carries its own
 * `delayedMs`, so none of it can arrive looking live.
 *
 * The counting is done on write rather than tracked in-process because these
 * files are empty in the steady state — an event is spooled only when localhost
 * refuses, a notification only when Uptime Kuma does.
 */
function appendSpool(path: string, line: unknown, maxLines: number): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true })
    if (countSpoolLines(path) >= maxLines) {
      log('spool.full', { path, maxLines })
      return false
    }
    appendFileSync(path, `${JSON.stringify(line)}\n`)
    return true
  } catch {
    return false
  }
}

function readSpool<T>(path: string): T[] {
  if (!existsSync(path)) return []
  const entries: T[] = []
  let skipped = 0
  for (const line of readFileSync(path, 'utf-8').split('\n')) {
    if (line.trim() === '') continue
    try {
      entries.push(JSON.parse(line) as T)
    } catch {
      skipped += 1
    }
  }
  if (skipped > 0) log('spool.unparseable', { path, skipped })
  return entries
}

function rewriteSpool(path: string, lines: unknown[]): void {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, lines.map((line) => `${JSON.stringify(line)}\n`).join(''))
  renameSync(tmp, path)
}

/**
 * The `canRecord` precondition, answered by actually doing it rather than by
 * checking whether it looks possible.
 *
 * No attribution means no action. An action that fired without being written
 * down leaves a record showing an outage that ended on its own — verbatim the
 * failure `POST /api/interventions` exists to prevent, which already happened
 * once to a human, and it is worse when the actor is a machine that will do it
 * again next month.
 */
function canRecord(): boolean {
  try {
    mkdirSync(dirname(config.eventSpoolPath), { recursive: true })
    // A zero-byte append: it opens the file for writing and closes it, so it
    // proves the directory, the permissions and a writable filesystem, without
    // putting 5760 probe lines a day into the spool it is testing.
    appendFileSync(config.eventSpoolPath, '')
    // A full spool is a filesystem that would accept the write and a file that
    // will not take the line — indistinguishable from a read-only disk as far
    // as attribution is concerned, and the rule is the same either way: no
    // attribution possible means no action.
    return countSpoolLines(config.eventSpoolPath) < config.spoolMaxLines
  } catch {
    return false
  }
}

async function postEvent(entry: SpooledEvent): Promise<boolean> {
  try {
    const response = await fetch(`${config.apiUrl}/api/interventions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
      body: JSON.stringify({
        ts: entry.ts,
        action: entry.action,
        // Never `manual`. A machine action recorded as a human one destroys the
        // attribution the route exists to preserve — six months of "does
        // rebooting actually fix this?" is unanswerable if three real human
        // interventions and forty machine ones are indistinguishable. A restart
        // the ladder can only infer is `external`: neither ours nor confirmed
        // as a person's.
        source: entry.source ?? 'watchdog',
        kind: entry.kind,
        note: entry.note,
        detail: entry.detail,
      }),
      signal: AbortSignal.timeout(config.apiTimeoutMs),
    })
    return response.ok
  } catch {
    return false
  }
}

/**
 * Drain the event spool against localhost — usually reachable during a WAN
 * outage, which is the whole reason this spool is separate from the
 * notification one. Stops at the first failure or at its bound and keeps
 * the remainder, so nothing is dropped and order is preserved.
 */
async function drainEvents(): Promise<void> {
  const spooled = readSpool<SpooledEvent>(config.eventSpoolPath)
  if (spooled.length === 0) return

  const { remaining } = await drainBacklog({
    entries: spooled,
    send: postEvent,
    save: (rest) => rewriteSpool(config.eventSpoolPath, rest),
    ...EVENT_DRAIN,
  })
  if (remaining > 0) log('event.spool_retained', { remaining })
}

function record(entry: SpooledEvent): void {
  if (!appendSpool(config.eventSpoolPath, entry, config.spoolMaxLines))
    log('event.spool_failed', { action: entry.action })
}

// ---------------------------------------------------------------------------
// Notification — the watchdog's own Uptime Kuma monitor
// ---------------------------------------------------------------------------

interface Notification {
  ts: number
  status: 'up' | 'down'
  msg: string
}

function resolvePushUrl(): string | null {
  if (!existsSync(config.pushUrlFile)) return null
  const contents = readFileSync(config.pushUrlFile, 'utf-8').trim()
  return contents === '' ? null : contents
}

async function push(baseUrl: string, notification: Notification, now: number): Promise<boolean> {
  const url = new URL(baseUrl)
  url.searchParams.set('status', notification.status)
  url.searchParams.set('msg', markDelay(notification.msg, notification.ts, now))
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(config.pushTimeoutMs) })
    return response.ok
  } catch {
    return false
  }
}

let lastNotifyAt = 0
let warnedNoPushUrl = false

/**
 * The watchdog's own monitor, and it is a second one on purpose.
 *
 * The line monitor is silence-means-down: a home-line outage severs the push
 * and Kuma alerts on the gap. That signal cannot also carry "the watchdog
 * latched itself" or "the ledger is unreadable", because those happen on a
 * *healthy* line where the line monitor is green and staying green. So this one
 * reports the watchdog's own state, and its silence means the watchdog is gone.
 */
async function notify(
  outcome: LadderOutcome,
  ledger: Ledger,
  now: number,
  force: boolean,
): Promise<void> {
  if (!force && now - lastNotifyAt < config.notifyIntervalMs) return
  lastNotifyAt = now

  // From the ledger, so it holds for as long as the ladder is open and survives
  // a restart: a refused rung is down until something answers it.
  const fault = actionFault(ledger)
  const escalated = escalationStands(ledger, isDisarmed(config.disarmPath))
  const notification: Notification = {
    ts: now,
    status: notificationStatus({
      state: outcome.state,
      action: outcome.action,
      fault,
      sourcesDisagree: outcome.disagreement.active,
      escalated,
    }),
    msg: notificationMessage({
      state: outcome.state,
      outageClass: outcome.outageClass,
      action: outcome.action,
      note: outcome.note,
      armed: policy.armed,
      consecutiveActions: ledger.consecutiveActions,
      fault,
      sourcesDisagree: outcome.disagreement.active,
      escalated,
    }),
  }

  const pushUrl = resolvePushUrl()
  if (pushUrl === null) {
    // Once per process. A static misconfiguration repeated 1440 times a day is
    // how the one line that matters gets lost in the log that reports it.
    if (!warnedNoPushUrl) {
      warnedNoPushUrl = true
      log('notify.no_url', {
        file: config.pushUrlFile,
        note: 'the watchdog has no way to report itself — a latch or a crash would be invisible on a healthy line',
      })
    }
    return
  }

  const drained = await drainBacklog({
    entries: readSpool<Notification>(config.notifySpoolPath),
    send: (pending) => push(pushUrl, pending, now),
    save: (rest) => rewriteSpool(config.notifySpoolPath, rest),
    ...NOTIFY_DRAIN,
  })
  if (drained.failed) {
    appendSpool(config.notifySpoolPath, notification, config.spoolMaxLines)
    return
  }
  // A drain that stopped at its bound still ends on the live message, so the
  // monitor reads the current state while the backlog leaves over later ticks.
  if (drained.remaining > 0) log('notify.spool_retained', { remaining: drained.remaining })

  if (!(await push(pushUrl, notification, now))) {
    if (!appendSpool(config.notifySpoolPath, notification, config.spoolMaxLines))
      log('notify.spool_failed', {})
  }
}

// ---------------------------------------------------------------------------
// Acting
// ---------------------------------------------------------------------------

async function perform(kind: 'reconnect' | 'reboot'): Promise<ActionAnswer> {
  try {
    const response = await fetch(`${config.apiUrl}/api/router/actions/${kind}`, {
      method: 'POST',
      // Labelled as the watchdog, or the route records `api`, which
      // `fetchLastHumanIntervention` reads as a person at the box.
      headers: actionRequestHeaders(config.token),
      // A reboot kills the device mid-request by design, so this must be able
      // to return without an answer rather than hanging past the settle window.
      signal: AbortSignal.timeout(ACTION_TIMEOUT_MS),
    })
    if (!response.ok) return answerFromStatus(response.status)
    return (await response.json()) as ActionAnswer
  } catch (error) {
    return answerFromError(error)
  }
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

const processStartedAt = Date.now()
let heldClass: string | null = null
let heldTickCount = 0
let lastReported: string | null = null

/**
 * One evaluation. Never throws: a watchdog that dies on an unexpected shape of
 * evidence is a watchdog that is absent for the month it was built for, and
 * `KeepAlive` restarting it resets the confirmation counters every time.
 */
async function tick(): Promise<void> {
  const now = Date.now()

  const loaded = readLedger(config.ledgerPath)
  if (!loaded.trusted) {
    // An unreadable ledger has unknown budgets, not empty ones. Reading it as
    // empty would return the reboot budget to full and clear a latch a human
    // was meant to clear — and a truncated write is most likely right after a
    // crash, which is exactly when that matters.
    log('ledger.untrusted', { reason: loaded.reason, path: config.ledgerPath })
  }

  const [recordEvidence, self, router, lastHumanInterventionTs] = await Promise.all([
    fetchRecord(),
    probeSelf(),
    fetchCarrier(),
    fetchLastHumanIntervention(now),
  ])

  // Classified once, here, so the confirmation counter counts the same thing
  // the ladder decides on. A second heuristic in this file would be a second
  // implementation of the one piece of judgement the design keeps in one place.
  const armed = policy.armed && loaded.trusted
  const effectivePolicy = { ...policy, armed }
  const evidence = {
    now,
    policy: effectivePolicy,
    record: recordEvidence,
    self,
    carrier: router.carrier,
    ledger: loaded.ledger,
    trusted: loaded.trusted,
    processStartedAt,
    disarmed: isDisarmed(config.disarmPath),
    // The capability the *executor* actually has, read from the container
    // rather than inferred from this process's environment. The watchdog runs
    // natively under launchd and the executor lives in Docker, so a wrong guess
    // here is the difference between a shadow run reporting suppression and a
    // shadow run reporting an action that never happened.
    capability: armed && router.writeEnabled ? ('live' as const) : ('null' as const),
    lastHumanInterventionTs,
    canRecord: canRecord(),
  }
  const outcome = decide({ ...evidence, heldTicks: track(classify({ ...evidence, heldTicks: 0 })) })

  log('tick', {
    state: outcome.state,
    class: outcome.outageClass,
    rung: outcome.rung,
    action: outcome.action,
    shadow: outcome.shadow,
    blockedBy: outcome.blockedBy,
    downForS: outcome.t0 === null ? null : Math.floor((now - outcome.t0) / 1000),
    note: outcome.note,
    sourcesDisagree: outcome.disagreement.active,
  })

  // One printed decision: the spools belong to the running daemon.
  if (config.once) return

  // Write-ahead: on the disk, fsynced, before anything can be performed.
  let ledger = outcome.ledger
  // An untrusted ledger is never overwritten: the empty placeholder would read
  // as a trusted, full-budget ledger on the next tick.
  if (outcome.persist) writeLedger(ledger, config.ledgerPath)

  // After the ledger is durable: the ladder is already torn down, so this is the
  // only tick that can write the account of the outage.
  if (outcome.closed !== null) recordClosure(outcome.closed)
  recordDisagreement(outcome.disagreement, now)

  if (outcome.action === 'reconnect' || outcome.action === 'reboot') {
    const answer = await perform(outcome.action)
    const resolved = ledgerOutcome(answer)
    ledger = answer.notListening
      ? releaseUnsent(ledger)
      : recordOutcome(ledger, {
          ts: now,
          kind: outcome.action,
          outageKey: outcome.outageKey ?? `wan:${now}`,
          outcome: resolved,
          ...(answer?.detail ? { detail: answer.detail.slice(0, 160) } : {}),
        })
    writeLedger(ledger, config.ledgerPath)

    record({
      ts: now,
      action: `watchdog_${outcome.action}`,
      // Only something that reached the line is an intervention. A refusal is a
      // note, or the dashboard would credit the watchdog for a line that fixed
      // itself — the same lie, told about a machine. Its outcome stays
      // `refused` in the detail, apart from `not_executed`: one is a choice,
      // the other a defect during a real outage.
      kind: eventKindFor(resolved),
      note: answer?.detail ?? 'no answer from the action route',
      detail: {
        outcome: resolved,
        rung: outcome.rung,
        outageClass: outcome.outageClass,
        downForS: outcome.t0 === null ? null : Math.floor((now - outcome.t0) / 1000),
        steps: answer?.steps ?? [],
      },
    })
    await notify(outcome, ledger, now, true)
    await drainEvents()
    return
  }

  reportIfChanged(outcome, now)
  await notify(
    outcome,
    ledger,
    now,
    outcome.action === 'escalate' ||
      outcome.state === 'latched' ||
      outcome.state === 'untrusted' ||
      outcome.disagreement.event !== null,
  )
  await drainEvents()
  await requestPollIfWaiting(outcome, now)
}

/**
 * The one-row account of an outage, plus — when the only thing that explains the
 * recovery is a router restart none of our actions caused — the intervention
 * that restart was. Both are recorded on the tick the ladder closes.
 */
function recordClosure(summary: OutageSummary): void {
  const refused = summary.rungs.filter((rung) => rung.outcome === 'refused').length
  const ended: Record<OutageSummary['endedBy'], string> = {
    self: 'it recovered on its own',
    reconnect: 'it recovered after the reconnect',
    reboot: 'it recovered after the reboot',
    external: 'the router was restarted outside the watchdog (likely manual)',
  }
  record({
    ts: summary.endedAt,
    action: 'watchdog_outage_summary',
    kind: 'note',
    note: `${summary.outageClass ?? 'outage'} lasted ${summary.durationS}s; ${ended[summary.endedBy]}${
      refused > 0 ? `; ${refused} rung(s) refused` : ''
    }`,
    detail: {
      outageKey: summary.outageKey,
      outageClass: summary.outageClass,
      t0: summary.t0,
      endedAt: summary.endedAt,
      durationS: summary.durationS,
      endedBy: summary.endedBy,
      refused,
      rungs: summary.rungs,
    },
  })

  if (summary.endedBy !== 'external' || summary.externalAt === null) return
  record({
    ts: summary.externalAt,
    source: 'external',
    action: 'router_restart_external',
    kind: 'intervention',
    note: 'router restarted outside the watchdog (likely manual)',
    detail: {
      outageKey: summary.outageKey,
      evidence:
        'gateway unreachable inside the ladder, then back with no action of ours reaching the line',
    },
  })
}

/**
 * The note for the watchdog's own probe and a fresh record contradicting each other. Written
 * on the tick `decide()` says so, never by the runner's own reading, and it is never an
 * intervention: nothing touched the line.
 */
function recordDisagreement(disagreement: LadderOutcome['disagreement'], now: number): void {
  if (disagreement.event === null || disagreement.since === null) return
  const heldS = Math.floor((now - disagreement.since) / 1000)
  const opened = disagreement.event === 'opened'
  record({
    ts: now,
    action: opened ? 'watchdog_sources_disagree' : 'watchdog_sources_agree',
    kind: 'note',
    note: opened
      ? `the watchdog's own probe reads every WAN anchor down while a fresh record reads them up, for ${heldS}s — no action taken, the monitor reads down until one changes`
      : `the watchdog's probe and the record agree again after ${heldS}s of disagreement`,
    detail: {
      since: disagreement.since,
      heldS,
      self: disagreement.readings.self,
      record: disagreement.readings.record,
    },
  })
}

let lastPollRequestedAt: number | null = null

/**
 * Last step of the tick, so a slow poll never delays the ledger, the
 * notification or the event drain. The reboot rung needs a line reading under
 * 60 s old and the scheduled poll lands every 10 minutes at best; when that
 * stale reading is all that stands in its way, ask for one now.
 *
 * It does not re-read the carrier here: the next tick reads the stored reading
 * through `fetchCarrier`, so a poll that answered but stored nothing leaves
 * `no_fresh_poll` standing. This can make evidence arrive sooner; it cannot
 * permit a rung.
 */
async function requestPollIfWaiting(outcome: LadderOutcome, now: number): Promise<void> {
  if (
    !wantsOnDemandPoll({
      rung: outcome.rung,
      blockedBy: outcome.blockedBy,
      now,
      lastRequestedAt: lastPollRequestedAt,
      minGapMs: POLL_REQUEST_MIN_GAP_MS,
    })
  )
    return

  lastPollRequestedAt = now
  const answer = await requestRouterPoll({
    fetch,
    apiUrl: config.apiUrl,
    token: config.token,
    timeoutMs: POLL_REQUEST_TIMEOUT_MS,
  })
  log('poll.requested', { rung: outcome.rung, blockedBy: outcome.blockedBy, answer })
}

/**
 * Consecutive ticks *this process* has seen the same shape. Deliberately not in
 * the ledger: it is a claim about continuity of observation, and a claim a
 * freshly restarted process is not entitled to make.
 */
function track(current: string): number {
  if (current === heldClass) heldTickCount += 1
  else {
    heldClass = current
    heldTickCount = 1
  }
  return heldTickCount
}

/**
 * Report a state change, not a state. The machine evaluates every 15 s and the
 * `event` table is what the dashboard timeline reads — one row per tick would
 * be 5760 a day, burying the transitions that matter in the steady state that
 * does not.
 */
function reportIfChanged(outcome: LadderOutcome, now: number): void {
  if (outcome.state === 'normal') {
    lastReported = null
    return
  }

  const signature = `${outcome.state}|${outcome.rung}|${outcome.shadow}|${outcome.blockedBy.join(',')}`
  if (signature === lastReported) return
  lastReported = signature

  record({
    ts: now,
    action: outcome.shadow ? `would_${outcome.rung}` : `watchdog_${outcome.state}`,
    // Never `intervention`: nothing here touched the line. A suppressed action
    // recorded as an intervention would credit the watchdog for a recovery it
    // had no part in.
    kind: 'note',
    note: outcome.note,
    detail: {
      state: outcome.state,
      outageClass: outcome.outageClass,
      rung: outcome.rung,
      shadow: outcome.shadow,
      blockedBy: outcome.blockedBy,
      armed: policy.armed,
      downForS: outcome.t0 === null ? null : Math.floor((now - outcome.t0) / 1000),
    },
  })
}

/**
 * Why this process stopped, which until now nothing recorded.
 *
 * The tick loop catches its own errors, so a restart means the process died
 * *outside* it or was signalled — and `KeepAlive` brings it straight back, so
 * the only trace was a second `watchdog.start` with a matching gap in nothing.
 * Three such restarts happened in sixteen hours and none of them is explicable
 * from the log.
 *
 * It is not a cosmetic gap. Every restart resets `processStartedAt`, which is
 * `minProcessAgeS` — two minutes in which the watchdog cannot act on anything —
 * and resets `heldTicks`, which is the confirmation counter. A drip of restarts
 * is a drip of blind windows, and it reads as a healthy `runs` count.
 */
function reportExits(): void {
  let reason = 'unknown — died outside the tick loop'

  process.on('exit', (code) => {
    log('watchdog.exit', {
      reason,
      code,
      uptimeS: Math.floor((Date.now() - processStartedAt) / 1000),
    })
  })

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    // launchd's own stop path, and the one `make watchdog-teardown` takes.
    process.on(signal, () => {
      reason = signal
      process.exit(0)
    })
  }

  const die = (kind: string) => (error: unknown) => {
    reason = `${kind}: ${error instanceof Error ? error.message : String(error)}`
    process.exit(1)
  }
  process.on('uncaughtException', die('uncaughtException'))
  process.on('unhandledRejection', die('unhandledRejection'))
}

async function main(): Promise<void> {
  // Not in `once` mode: `make watchdog-status` prints one decision, and a
  // trailing exit line in that output is noise in something a human reads.
  if (!config.once) reportExits()

  if (!config.once)
    rotateLogIfNeeded({ logPath: config.logPath, maxBytes: config.logMaxBytes, report: log })

  log('watchdog.start', {
    armed: policy.armed,
    rebootEnabled: policy.rebootEnabled,
    rebootOnV4Only: policy.rebootOnV4Only,
    observeS: policy.observeS,
    rebootAtS: policy.rebootAtS,
    tickMs: policy.tickMs,
    ledgerPath: config.ledgerPath,
    once: config.once,
  })

  if (config.once) {
    await tick()
    return
  }

  for (;;) {
    const tickStartedAt = Date.now()
    // Between ticks, as the collector does: at the start alone, a process that
    // lives for weeks never bounds its log.
    rotateLogIfNeeded({ logPath: config.logPath, maxBytes: config.logMaxBytes, report: log })
    const deadline = setTimeout(() => void abandonHungTick(), config.tickDeadlineMs)
    try {
      await tick()
    } catch (error) {
      // A watchdog that dies on an unexpected evidence shape is absent for the
      // month it exists for, and every restart resets the confirmation counters.
      log('tick.error', { error: error instanceof Error ? error.message : String(error) })
    } finally {
      clearTimeout(deadline)
    }
    await Bun.sleep(Math.max(0, policy.tickMs - (Date.now() - tickStartedAt)))
  }
}

/**
 * A tick that outlived `tickDeadlineMs` is hung somewhere no per-call bound
 * reached. Name it to the watchdog's own monitor (bounded by the push timeout),
 * then exit non-zero so KeepAlive replaces the process. Restarting costs the
 * confirmation counters, which is the right price: the alternative is a
 * watchdog that is up in `launchctl` and doing nothing. A rung interrupted
 * here is safe — the ledger entry was fsynced before it was performed.
 */
async function abandonHungTick(): Promise<void> {
  log('tick.deadline', { deadlineMs: config.tickDeadlineMs })
  const pushUrl = resolvePushUrl()
  if (pushUrl !== null) {
    const now = Date.now()
    await push(
      pushUrl,
      {
        ts: now,
        status: 'down',
        msg: `watchdog tick hung > ${config.tickDeadlineMs / 1000}s, restarting`,
      },
      now,
    )
  }
  process.exit(1)
}

await main()
