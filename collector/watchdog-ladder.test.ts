import { describe, expect, test } from 'bun:test'
import {
  attribute,
  classify as classifyStrict,
  decide as decideStrict,
  DEFAULT_POLICY,
  newestHumanIntervention,
  recordOutcome,
  releaseUnsent,
  type LadderOutcome,
  type AnchorState,
  type CarrierEvidence,
  type LadderInput as StrictInput,
  type Ledger,
  type RecordEvidence as StrictRecord,
  type SelfEvidence,
  type WatchdogPolicy,
} from './watchdog-ladder.js'
import {
  actionFault,
  actionRequestHeaders,
  escalationStands,
  readRequestHeaders,
  watchdogNotification,
  ledgerOutcome,
  notificationMessage,
  notificationStatus,
} from './watchdog-report.js'

/**
 * Table-driven over the pure decision, which is the only place this system has
 * judgement. Three of these replay real windows out of the database, because the
 * thing most likely to be wrong about a watchdog is not its code but its
 * thresholds — and the record contains exactly one event it should have acted
 * on and three it should have left alone.
 */

const T0 = Date.UTC(2026, 7, 1, 10, 9, 4)

/**
 * A record anchor carries the time of its own sample, and the ladder drops one older
 * than `staleSampleS`. Most tests are not about that: an anchor written without a `ts`
 * is as old as the record's newest sample, and `classify` / `decide` below stamp it so
 * before the real function sees it. A test about a stale anchor gives `ts` itself.
 */
type LooseAnchor = AnchorState & { ts?: number }
type RecordEvidence = Omit<StrictRecord, 'gateway' | 'wanAnchors'> & {
  gateway: LooseAnchor | null
  wanAnchors: LooseAnchor[]
}
type LadderInput = Omit<StrictInput, 'record'> & { record: RecordEvidence | null }

function stamped(input: LadderInput): StrictInput {
  const { record } = input
  if (record === null) return { ...input, record: null }
  const stamp = (anchor: LooseAnchor) => ({ ...anchor, ts: anchor.ts ?? record.newestSampleTs })
  return {
    ...input,
    record: {
      ...record,
      gateway: record.gateway === null ? null : stamp(record.gateway),
      wanAnchors: record.wanAnchors.map(stamp),
    },
  }
}

const classify = (input: LadderInput) => classifyStrict(stamped(input))
const decide = (input: LadderInput) => decideStrict(stamped(input))

function ledger(over: Partial<Ledger> = {}): Ledger {
  return {
    version: 1,
    ladder: {
      outageKey: null,
      t0: null,
      rung: 'observe',
      settleUntil: null,
      announcedAt: null,
    },
    actions: [],
    pending: null,
    v6: { lastUpTs: null },
    postActionCooldownUntil: null,
    lastEscalationTs: null,
    consecutiveActions: 0,
    healthySince: null,
    ...over,
  }
}

function record(over: Partial<RecordEvidence> = {}): RecordEvidence {
  return {
    newestSampleTs: T0,
    ongoingWanOutage: null,
    ongoingGatewayOutage: null,
    gateway: { target: 'gateway', received: 20 },
    wanAnchors: [
      { target: 'cloudflare', received: 20 },
      { target: 'google', received: 20 },
      { target: 'anchor3', received: 20 },
    ],
    onHomeLine: true,
    gatewayAddr: '192.168.1.1',
    linkWatchS: 30,
    speedtestRunning: false,
    ...over,
  }
}

function self(over: Partial<SelfEvidence> = {}): SelfEvidence {
  return {
    probeTs: T0,
    gateway: { target: 'gateway', received: 5 },
    wanAnchors: [
      { target: 'cloudflare', received: 5 },
      { target: 'google', received: 5 },
      { target: 'anchor3', received: 5 },
    ],
    v6: { target: 'cloudflare-v6', received: 5 },
    onHomeLine: 1,
    pathClass: 'ethernet',
    gatewayAddr: '192.168.1.1',
    ...over,
  }
}

const ALL_WAN_DOWN = [
  { target: 'cloudflare', received: 0 },
  { target: 'google', received: 0 },
  { target: 'anchor3', received: 0 },
]

/** Everything a fully-authorised action needs, so a test can remove one thing at a time. */
function armedInput(over: Partial<LadderInput> = {}): LadderInput {
  const now = T0 + 250_000
  const policy: WatchdogPolicy = { ...DEFAULT_POLICY, armed: true }
  return {
    now,
    policy,
    record: record({
      newestSampleTs: now - 10_000,
      wanAnchors: ALL_WAN_DOWN,
      ongoingWanOutage: { startedAt: T0, cycles: 8 },
    }),
    self: self({ probeTs: now, wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: 0 } }),
    carrier: null,
    ledger: ledger({ v6: { lastUpTs: now - 60_000 } }),
    trusted: true,
    processStartedAt: now - 3_600_000,
    disarmed: false,
    capability: 'live',
    lastHumanInterventionTs: null,
    heldTicks: 8,
    canRecord: true,
    ...over,
  }
}

describe('classify', () => {
  test('a clean line is healthy', () => {
    expect(classify(armedInput({ record: record(), self: self() }))).toBe('healthy')
  })

  test('one anchor down is partial, not an outage', () => {
    const anchors = [
      { target: 'cloudflare', received: 0 },
      { target: 'google', received: 5 },
      { target: 'anchor3', received: 5 },
    ]
    const input = armedInput({
      record: record({ wanAnchors: anchors }),
      self: self({ wanAnchors: anchors }),
    })
    expect(classify(input)).toBe('partial')
  })

  test('a reachable v6 anchor makes it v4-only, not a full WAN failure', () => {
    const input = armedInput({
      self: self({ wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: 5 } }),
    })
    expect(classify(input)).toBe('v4_only_down')
  })

  /** The watchdog does not infer a negative from a channel it has never seen work. */
  test('an IPv6 anchor that has never answered is unknown, not down', () => {
    const input = armedInput({
      self: self({ wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: 0 } }),
      ledger: ledger({ v6: { lastUpTs: null } }),
    })
    expect(classify(input)).toBe('wan_down_v6_unknown')
  })

  test('an unmeasured v6 anchor is unknown, not a v6 outage', () => {
    const now = T0 + 250_000
    const input = armedInput({
      self: self({ wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: null } }),
      ledger: ledger({ v6: { lastUpTs: now - 60_000 } }),
    })
    expect(classify(input)).toBe('wan_down_v6_unknown')
  })

  test('a v6 baseline older than a day is no longer a baseline', () => {
    const now = T0 + 250_000
    const input = armedInput({
      self: self({ wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: 0 } }),
      ledger: ledger({ v6: { lastUpTs: now - 2 * 86_400_000 } }),
    })
    expect(classify(input)).toBe('wan_down_v6_unknown')
  })

  test('an unreachable gateway is named as the router, not the WAN', () => {
    const input = armedInput({
      self: self({ wanAnchors: ALL_WAN_DOWN, gateway: { target: 'gateway', received: 0 } }),
    })
    expect(classify(input)).toBe('local_link_down')
  })

  test('a line not in showtime cannot be helped locally', () => {
    const carrier: CarrierEvidence = {
      stale: false,
      lineStatus: 'Down',
      freshPollAgeS: 5,
    }
    expect(classify(armedInput({ carrier }))).toBe('carrier_down')
  })

  /** Absence of carrier evidence is not evidence. The poller stores under half its due polls. */
  test('a stale carrier reading does not veto anything', () => {
    const carrier: CarrierEvidence = {
      stale: true,
      lineStatus: 'Down',
      freshPollAgeS: null,
    }
    expect(classify(armedInput({ carrier }))).toBe('full_wan_down')
  })

  test('measuring some other uplink outranks every WAN class', () => {
    expect(classify(armedInput({ self: self({ wanAnchors: ALL_WAN_DOWN, onHomeLine: 0 }) }))).toBe(
      'off_home_line',
    )
    expect(
      classify(armedInput({ self: self({ wanAnchors: ALL_WAN_DOWN, onHomeLine: null }) })),
    ).toBe('off_home_line')
  })

  /** Disagreement is never resolved by believing the alarming source. */
  test('a self-probe that disagrees with the record does not produce an outage class', () => {
    const input = armedInput({
      record: record({ newestSampleTs: T0 + 240_000 }),
      self: self({ wanAnchors: ALL_WAN_DOWN }),
    })
    expect(classify(input)).toBe('partial')
  })

  test('no usable evidence at all is its own class', () => {
    expect(classify(armedInput({ record: null, self: null }))).toBe('no_evidence')
  })
})

describe('decide', () => {
  test('a fully authorised reconnect fires', () => {
    const decision = decide(armedInput())
    expect(decision.blockedBy).toEqual([])
    expect(decision.action).toBe('reconnect')
    expect(decision.state).toBe('armed')
    expect(decision.shadow).toBe(false)
  })

  /**
   * The defect that made two weeks of shadow mode worthless: executor
   * capability used to be a precondition, so the machine could never reach
   * `armed` with a NullExecutor wired in and no `would_*` note was ever
   * written. The whole point of shadow mode is the output.
   */
  test('shadow mode reports the action it would have taken', () => {
    const decision = decide(armedInput({ capability: 'null' }))
    expect(decision.blockedBy).toEqual([])
    expect(decision.state).toBe('armed')
    expect(decision.action).toBe('none')
    expect(decision.shadow).toBe(true)
    expect(decision.note).toContain('would reconnect')
  })

  test('it does nothing at all until it is armed', () => {
    const decision = decide(armedInput({ policy: { ...DEFAULT_POLICY, armed: false } }))
    expect(decision.blockedBy).toContain('not_armed')
    expect(decision.action).toBe('none')
  })

  test('the disarm file wins on its own', () => {
    expect(decide(armedInput({ disarmed: true })).blockedBy).toContain('disarmed_file')
  })

  /** A stand-down whose reason is a single name is a stand-down nobody can debug at 03:00. */
  test('every failed precondition is reported, not just the first', () => {
    const decision = decide(
      armedInput({ disarmed: true, canRecord: false, policy: { ...DEFAULT_POLICY, armed: false } }),
    )
    expect(decision.blockedBy).toContain('disarmed_file')
    expect(decision.blockedBy).toContain('not_armed')
    expect(decision.blockedBy).toContain('cannot_record')
    expect(decision.blockedBy.length).toBeGreaterThanOrEqual(3)
  })

  test('an action that cannot be recorded is not taken', () => {
    expect(decide(armedInput({ canRecord: false })).blockedBy).toEqual(['cannot_record'])
  })

  test('a human already working on it stands the ladder down', () => {
    const input = armedInput()
    const decision = decide({ ...input, lastHumanInterventionTs: input.now - 60_000 })
    expect(decision.blockedBy).toContain('human_quiet_period')
  })

  test('a freshly started process acts on nothing', () => {
    const input = armedInput()
    const decision = decide({ ...input, processStartedAt: input.now - 10_000 })
    expect(decision.blockedBy).toContain('process_too_young')
  })

  test('an in-flight speed test is waited out rather than poisoned', () => {
    const input = armedInput()
    const decision = decide({
      ...input,
      record: { ...input.record!, speedtestRunning: true },
    })
    expect(decision.blockedBy).toContain('speedtest_running')
  })

  test('incomplete link-sampler coverage blocks, because absence is not stability', () => {
    const input = armedInput()
    const decision = decide({ ...input, record: { ...input.record!, linkWatchS: 12 } })
    expect(decision.blockedBy).toContain('link_coverage_incomplete')
  })

  test('the timer and the cycle count must agree', () => {
    const input = armedInput()
    const decision = decide({
      ...input,
      heldTicks: 2,
      record: { ...input.record!, ongoingWanOutage: { startedAt: T0, cycles: 3 } },
    })
    expect(decision.blockedBy).toContain('insufficient_cycles')
  })

  test('an unconfirmed class starts no clock', () => {
    const decision = decide(armedInput({ heldTicks: 1 }))
    expect(decision.state).toBe('suspect')
    expect(decision.action).toBe('none')
  })

  test('a pending action is treated as having fired', () => {
    const decision = decide(
      armedInput({
        ledger: ledger({
          pending: { ts: T0 + 180_000, kind: 'reconnect', outageKey: 'wan:1' },
        }),
      }),
    )
    expect(decision.state).toBe('settling')
    expect(decision.action).toBe('none')
    expect(decision.note).toContain('counted as fired')
  })

  test('the latch self-disarms and stays that way', () => {
    const decision = decide(armedInput({ ledger: ledger({ consecutiveActions: 2 }) }))
    expect(decision.state).toBe('latched')
    expect(decision.action).toBe('none')
    expect(decision.note).toContain('needs a human')
  })

  test('rate limits stand the rung down rather than stalling it', () => {
    const input = armedInput()
    const actions = Array.from({ length: 6 }, (_, i) => ({
      ts: input.now - (i + 1) * 3_600_001,
      kind: 'reconnect' as const,
      outageKey: `wan:${i}`,
      outcome: 'executed' as const,
    }))
    const decision = decide({
      ...input,
      ledger: ledger({ actions, v6: { lastUpTs: input.now } }),
    })
    expect(decision.blockedBy).toContain('reconnect_rate_limit')
  })
})

function rebootDue(announcedAt: number | null = null): LadderInput {
  const input = armedInput()
  const now = T0 + DEFAULT_POLICY.rebootAtS * 1000 + 5_000
  return {
    ...input,
    now,
    policy: { ...DEFAULT_POLICY, armed: true, rebootEnabled: true },
    record: { ...input.record!, newestSampleTs: now - 10_000 },
    self: { ...input.self!, probeTs: now },
    carrier: { stale: false, lineStatus: 'Up', freshPollAgeS: 10 },
    ledger: ledger({
      ladder: {
        outageKey: `wan:${T0}`,
        t0: T0,
        rung: 'reconnect',
        settleUntil: null,
        announcedAt,
      },
      v6: { lastUpTs: now - 60_000 },
    }),
  }
}

describe('the reboot rung', () => {
  test('announces before it fires, so the abort window is real', () => {
    const decision = decide(rebootDue())
    expect(decision.state).toBe('pre_announce')
    expect(decision.action).toBe('announce')
    // The announce is reached because `not_announced` was the *only* thing left
    // blocking. Anything else outstanding and this would be a plain stand-down,
    // so asserting the state alone would not distinguish the two.
    expect(decide({ ...rebootDue(), disarmed: true }).blockedBy).toContain('not_announced')
  })

  test('fires once the announcement has been standing long enough', () => {
    const input = rebootDue()
    const decision = decide({
      ...input,
      ledger: {
        ...input.ledger,
        ladder: { ...input.ledger.ladder, announcedAt: input.now - 61_000 },
      },
    })
    expect(decision.blockedBy).toEqual([])
    expect(decision.action).toBe('reboot')

    // …and refuses while it is still standing, which is what makes the abort
    // window real rather than nominal.
    const tooSoon = decide({
      ...input,
      ledger: {
        ...input.ledger,
        ladder: { ...input.ledger.ladder, announcedAt: input.now - 1_000 },
      },
    })
    expect(tooSoon.blockedBy).toContain('announce_pending')
    expect(tooSoon.action).toBe('none')
  })

  test('is never reached without the cheap rung having been tried', () => {
    const input = rebootDue()
    const decision = decide({
      ...input,
      ledger: {
        ...input.ledger,
        ladder: { ...input.ledger.ladder, rung: 'observe', announcedAt: input.now - 61_000 },
      },
    })
    // At this point the reconnect rung is what is due instead.
    expect(decision.rung).toBe('reconnect')
  })

  test('needs a successful poll in the last minute — no writing to what cannot be read', () => {
    const input = rebootDue()
    const decision = decide({
      ...input,
      carrier: { stale: false, lineStatus: 'Up', freshPollAgeS: 900 },
      ledger: {
        ...input.ledger,
        ladder: { ...input.ledger.ladder, announcedAt: input.now - 61_000 },
      },
    })
    expect(decision.blockedBy).toContain('no_fresh_poll')
  })

  test('stays off behind its own switch even when everything else passes', () => {
    const input = rebootDue()
    const decision = decide({
      ...input,
      policy: { ...input.policy, rebootEnabled: false },
      ledger: {
        ...input.ledger,
        ladder: { ...input.ledger.ladder, announcedAt: input.now - 61_000 },
      },
    })
    expect(decision.blockedBy).toContain('reboot_disabled')
  })

  /**
   * The defect that made this rung structurally unreachable for the class it
   * would most often see. Two preconditions consulted `rebootOnV4Only`, which
   * the default policy did not define — so it read `undefined`, blocked
   * forever, and on a DS-Lite line `v4_only_down` is the expected class.
   */
  test('the v4-only switch exists and defaults to off', () => {
    expect(DEFAULT_POLICY).toHaveProperty('rebootOnV4Only')
    expect(DEFAULT_POLICY.rebootOnV4Only).toBe(false)

    const input = rebootDue()
    const v4Only = {
      ...input,
      now: T0 + DEFAULT_POLICY.rebootAtSv4Only * 1000 + 5_000,
      self: { ...input.self!, v6: { target: 'v6', received: 5 } },
    }
    const decision = decide({
      ...v4Only,
      record: { ...v4Only.record!, newestSampleTs: v4Only.now - 10_000 },
      ledger: {
        ...input.ledger,
        ladder: { ...input.ledger.ladder, announcedAt: v4Only.now - 61_000 },
      },
    })
    expect(decision.outageClass).toBe('v4_only_down')
    expect(decision.blockedBy).toContain('reboot_on_v4_only_disabled')
  })

  /** Every rung must fire strictly before the ladder gives up, or ordering decides. */
  test('no rung becomes due on the same tick the ladder exhausts', () => {
    expect(DEFAULT_POLICY.rebootAtS + DEFAULT_POLICY.announceLeadS).toBeLessThan(
      DEFAULT_POLICY.exhaustAtS,
    )
    expect(DEFAULT_POLICY.rebootAtSv4Only + DEFAULT_POLICY.announceLeadS).toBeLessThan(
      DEFAULT_POLICY.exhaustAtS,
    )
    expect(DEFAULT_POLICY.observeS).toBeLessThan(DEFAULT_POLICY.rebootAtS)
  })
})

function atOutage(
  startedAt: number,
  elapsedS: number,
  over: Partial<LadderInput> = {},
): LadderInput {
  const now = startedAt + elapsedS * 1000
  const cycles = Math.floor(elapsedS / 30)
  const input = armedInput()
  return {
    ...input,
    now,
    record: {
      ...input.record!,
      newestSampleTs: now - 10_000,
      ongoingWanOutage: { startedAt, cycles },
    },
    self: { ...input.self!, probeTs: now },
    ledger: ledger({ v6: { lastUpTs: now - 60_000 } }),
    heldTicks: Math.min(cycles * 2, 20),
    ...over,
  }
}

interface Tick {
  atS: number
  out: LadderOutcome
  /** What is on disk after the tick, the executor's answer included. */
  ledger: Ledger
}

/** The WAN down and the gateway clean, with the outage row the record would hold. */
function wanDown(now: number, startedAt = T0): Partial<LadderInput> {
  return {
    record: record({
      newestSampleTs: now - 10_000,
      wanAnchors: ALL_WAN_DOWN,
      ongoingWanOutage: { startedAt, cycles: Math.floor((now - startedAt) / 30_000) },
    }),
    self: self({ probeTs: now, wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: 0 } }),
  }
}

function lineUp(now: number): Partial<LadderInput> {
  return { record: record({ newestSampleTs: now - 10_000 }), self: self({ probeTs: now }) }
}

/** On another uplink: the home gateway is out of reach, and its row has been open since T0. */
function away(now: number): Partial<LadderInput> {
  return {
    record: record({
      newestSampleTs: now - 10_000,
      onHomeLine: false,
      gateway: { target: 'gateway', received: 0 },
      ongoingGatewayOutage: { startedAt: T0 },
    }),
    self: self({
      probeTs: now,
      onHomeLine: 0,
      pathClass: 'wifi',
      gateway: { target: 'gateway', received: 0 },
    }),
  }
}

/**
 * The ladder walked tick by tick the way the runner does it: each tick's ledger feeds the
 * next, the class is counted from the first tick, and every action is answered. `appDead`
 * is the app not listening at the action.
 */
function walk(options: {
  fromS?: number
  untilS: number
  at: (atS: number, now: number) => Partial<LadderInput>
  appDead?: (atS: number) => boolean
  start?: Ledger
}): Tick[] {
  const policy: WatchdogPolicy = { ...DEFAULT_POLICY, armed: true, rebootEnabled: true }
  const carrier = { stale: false, lineStatus: 'Up', freshPollAgeS: 10 }
  let state = options.start ?? ledger({ v6: { lastUpTs: T0 - 60_000 } })
  let heldClass: string | null = null
  let heldTicks = 0
  const ticks: Tick[] = []
  for (let atS = options.fromS ?? 0; atS <= options.untilS; atS += 15) {
    const now = T0 + atS * 1000
    const input = armedInput({
      now,
      policy,
      carrier,
      processStartedAt: T0 - 3_600_000,
      ...options.at(atS, now),
      ledger: state,
      heldTicks: 0,
    })
    const seen = classify(input)
    heldTicks = seen === heldClass ? heldTicks + 1 : 1
    heldClass = seen
    const out = decide({ ...input, heldTicks })
    state = out.ledger
    if (out.action === 'reconnect' || out.action === 'reboot') {
      state =
        options.appDead?.(atS) === true
          ? releaseUnsent(state)
          : recordOutcome(state, {
              ts: now,
              kind: out.action,
              outageKey: out.outageKey ?? 'none',
              outcome: 'executed',
            })
    }
    ticks.push({ atS, out, ledger: state })
  }
  return ticks
}

/** Every action the walk took, with the second it took it. */
function actions(ticks: readonly Tick[]): Array<[number, string]> {
  return ticks
    .filter((tick) => tick.out.action !== 'none')
    .map((tick) => [tick.atS, tick.out.action])
}

/**
 * The three windows the specification demands be asserted, plus the one the
 * record produced while this was being written. Thresholds are the part of a
 * watchdog most likely to be wrong, and these are the only real evidence there
 * is: one event it should act on, three it must leave alone.
 */
describe('replaying the record', () => {
  /** Nine of the ten self-healed outages in the record ended within 180 s, the two 90 s ones among them. */
  test('a 180s self-healing outage triggers no action', () => {
    expect(
      actions(walk({ untilS: 330, at: (atS, now) => (atS < 180 ? wanDown(now) : lineUp(now)) })),
    ).toEqual([])
  })

  /** 2026-07-31 06:07–07:15: six cycles over en1. Not this line, however bad the numbers look. */
  test('does not fire while the mini is measuring some other uplink', () => {
    const input = atOutage(Date.UTC(2026, 6, 31, 6, 7, 0), 600, {})
    const offLine = {
      ...input,
      self: { ...input.self!, onHomeLine: 0 as const, pathClass: 'wifi' },
      record: { ...input.record!, onHomeLine: false },
    }
    const decision = decide(offLine)
    expect(decision.outageClass).toBe('off_home_line')
    expect(decision.action).toBe('none')
  })

  /**
   * The 09:38:34 precursor: 40–45% loss on all three anchors with a clean
   * gateway, healed in about two seconds. It classifies as **healthy**, and
   * that is the deliberate blind spot rather than a bug — the trigger is
   * `received === 0` on every anchor, the same strict rule
   * `outage-detector.ts` uses, so a line at 95% loss never opens an outage and
   * this never fires while the connection is unusable.
   *
   * Widening it walks straight into the opposite failure, which this very cycle
   * is the evidence for: a 2 s blackout inside one 4 s probe window would have
   * armed a ladder. The blind spot is stated here so it is found by reading
   * rather than during a bad month. A human still sees it — the Uptime Kuma
   * heartbeat carries the worst anchor's loss in its message and flags it as
   * DEGRADED without paging.
   */
  test('treats heavy loss on every anchor as healthy, which is the stated blind spot', () => {
    const input = armedInput()
    const degraded = [
      { target: 'cloudflare', received: 12 },
      { target: 'google', received: 11 },
      { target: 'anchor3', received: 12 },
    ]
    const decision = decide({
      ...input,
      record: { ...input.record!, wanAnchors: degraded },
      self: { ...input.self!, wanAnchors: degraded },
    })
    expect(decision.outageClass).toBe('healthy')
    expect(decision.action).toBe('none')
  })

  /**
   * 2026-08-01 19:09:07. A `gateway` outage (90 s) and a `wan` outage (180 s)
   * opened in the same second — the signature of the router going away, and the
   * fourth distinct shape in the record. The watchdog logged
   * `suspect/local_link_down` and `confirmed/off_home_line` through it.
   *
   * Nothing here may act. `local_link_down` outranks every WAN class precisely
   * because an unreachable gateway takes the anchors with it, and a reconnect
   * or a reboot is a command sent *through* the device that is not answering.
   */
  test('does not act on the 08-01 19:09 event, where the gateway went with the WAN', () => {
    const startedAt = Date.UTC(2026, 7, 1, 19, 9, 7)
    for (const elapsed of [30, 90, 180, 300]) {
      const input = atOutage(startedAt, elapsed)
      const down = {
        ...input,
        self: { ...input.self!, gateway: { target: 'gateway', received: 0 } },
        record: {
          ...input.record!,
          gateway: { target: 'gateway', received: 0 },
          ongoingGatewayOutage: { startedAt },
        },
      }
      const decision = decide(down)
      expect(decision.outageClass).toBe('local_link_down')
      expect(decision.action).toBe('none')
      // Blockers are computed when a rung comes due, not before — inside the
      // observe window the honest answer is that nothing has been asked yet.
      // Past it, the class itself is the first thing that refuses.
      if (elapsed >= DEFAULT_POLICY.observeS) {
        expect(decision.blockedBy).toContain('class_local_link_down')
        expect(decision.blockedBy).toContain('gateway_down')
        expect(decision.blockedBy).toContain('gateway_down_record')
      } else {
        expect(decision.blockedBy).toEqual([])
      }
    }
  })

  /**
   * The same event past the exhaust window. A dead gateway is not something this
   * can fix, which is exactly when a person is wanted — `ESCALATABLE` is wider
   * than `ACTIONABLE` for this case — and the note must not claim a ladder ran.
   */
  test('escalates the 19:09 shape once exhausted, without claiming it tried anything', () => {
    const startedAt = Date.UTC(2026, 7, 1, 19, 9, 7)
    const input = atOutage(startedAt, 950)
    const decision = decide({
      ...input,
      self: { ...input.self!, gateway: { target: 'gateway', received: 0 } },
      record: {
        ...input.record!,
        gateway: { target: 'gateway', received: 0 },
        ongoingGatewayOutage: { startedAt },
      },
    })
    expect(decision.action).toBe('escalate')
    expect(decision.rung).toBe('exhausted')
    expect(decision.note).toContain('nothing here can address it')
  })

  /**
   * T0 comes from the earliest scope still open, not from the WAN row. The
   * gateway row is the only one that can open first — the WAN row is its
   * consequence — and dating the ladder from the consequence delays the one
   * clock a human is waiting on.
   */
  test('dates the ladder from the gateway row when it opened first', () => {
    const gatewayStart = Date.UTC(2026, 7, 1, 19, 9, 7)
    const wanStart = gatewayStart + 30_000
    const now = wanStart + 900_000
    const input = atOutage(wanStart, 900)
    const decision = decide({
      ...input,
      now,
      record: {
        ...input.record!,
        newestSampleTs: now - 10_000,
        gateway: { target: 'gateway', received: 0 },
        ongoingWanOutage: { startedAt: wanStart, cycles: 30 },
        ongoingGatewayOutage: { startedAt: gatewayStart },
      },
      self: { ...input.self!, probeTs: now, gateway: { target: 'gateway', received: 0 } },
    })
    expect(decision.t0).toBe(gatewayStart)
  })

  /** One anchor at zero is `partial` — separate networks are the existing defence against one provider. */
  test('one dead anchor is partial and never actionable', () => {
    const input = armedInput()
    const oneDown = [
      { target: 'cloudflare', received: 0 },
      { target: 'google', received: 5 },
      { target: 'anchor3', received: 5 },
    ]
    const decision = decide({
      ...input,
      record: { ...input.record!, wanAnchors: oneDown },
      self: { ...input.self!, wanAnchors: oneDown },
    })
    expect(decision.outageClass).toBe('partial')
    expect(decision.action).toBe('none')
  })
})

/**
 * The transitions the ledger records, which used to have no home.
 *
 * `latchClearAfterCleanS` and `postActionCooldownS` were policy fields nothing
 * read — the latch is the entire defence against a reboot loop taking Tailscale
 * down with the gateway and locking the house out of the mini, and its clear
 * condition existed only as prose inside a note string. Everything here would
 * otherwise have lived in the runner, which runs in anger about once a month.
 */
describe('the ledger the decision writes', () => {
  test('a healthy tick starts the clean clock and a non-healthy one stops it', () => {
    const now = T0 + 250_000
    const clean = decide(
      armedInput({ now, record: record({ newestSampleTs: now }), self: self({ probeTs: now }) }),
    )
    expect(clean.outageClass).toBe('healthy')
    expect(clean.ledger.healthySince).toBe(now)

    // Keeps the v6 baseline armedInput seeds: without it the class is
    // `wan_down_v6_unknown`, which is a different (and equally non-healthy)
    // answer for a reason this test is not about.
    const down = decide(
      armedInput({
        ledger: ledger({
          healthySince: T0,
          v6: { lastUpTs: T0 + 190_000 },
        }),
      }),
    )
    expect(down.outageClass).toBe('full_wan_down')
    expect(down.ledger.healthySince).toBeNull()
  })

  test('the latch clears only after the line has been clean for the whole window', () => {
    const now = T0 + 3_600_000
    const base = { record: record({ newestSampleTs: now }), self: self({ probeTs: now }), now }

    const tooSoon = decide(
      armedInput({
        ...base,
        ledger: ledger({
          consecutiveActions: 2,
          healthySince: now - (DEFAULT_POLICY.latchClearAfterCleanS - 1) * 1000,
        }),
      }),
    )
    expect(tooSoon.ledger.consecutiveActions).toBe(2)

    const longEnough = decide(
      armedInput({
        ...base,
        ledger: ledger({
          consecutiveActions: 2,
          healthySince: now - DEFAULT_POLICY.latchClearAfterCleanS * 1000,
        }),
      }),
    )
    expect(longEnough.ledger.consecutiveActions).toBe(0)
  })

  test('a flapping line never accumulates a clean window', () => {
    // The failure the latch is actually exposed to: healthy, down, healthy,
    // down. Each healthy tick must restart the clock from zero rather than
    // resume a total, or half an hour of flapping clears a latch that a
    // continuously clean half hour is supposed to earn.
    const now = T0 + 3_600_000
    const down = decide(
      armedInput({ now, ledger: ledger({ consecutiveActions: 2, healthySince: now - 1_700_000 }) }),
    )
    expect(down.ledger.healthySince).toBeNull()

    const up = decide(
      armedInput({
        now: now + 30_000,
        record: record({ newestSampleTs: now + 30_000 }),
        self: self({ probeTs: now + 30_000 }),
        ledger: down.ledger,
      }),
    )
    expect(up.ledger.healthySince).toBe(now + 30_000)
    expect(up.ledger.consecutiveActions).toBe(2)
  })

  test('an authorised action is written ahead before it can be performed', () => {
    const out = decide(armedInput())
    expect(out.action).toBe('reconnect')
    expect(out.ledger.pending).toEqual({
      ts: out.ledger.pending?.ts ?? 0,
      kind: 'reconnect',
      outageKey: `wan:${T0}`,
    })
    expect(out.ledger.consecutiveActions).toBe(1)
    expect(out.ledger.ladder.settleUntil).toBe(
      armedInput().now + DEFAULT_POLICY.reconnectSettleS * 1000,
    )
  })

  test('a suppressed action still advances the ladder but counts against nothing', () => {
    const out = decide(armedInput({ capability: 'null' }))
    expect(out.shadow).toBe(true)
    // No write-ahead and no latch increment: nothing reached the line, so
    // nothing may be recorded as if it had.
    expect(out.ledger.pending).toBeNull()
    expect(out.ledger.consecutiveActions).toBe(0)
    // But the settle window is real, or a shadow run re-authorises the same
    // rung every tick and never reaches the one above it.
    expect(out.ledger.ladder.settleUntil).not.toBeNull()
  })

  test('a blocked rung still advances the ladder, so the cheap one is never skipped', () => {
    const blocked = decide(armedInput({ policy: { ...DEFAULT_POLICY, armed: false } }))
    expect(blocked.state).toBe('blocked')
    expect(blocked.ledger.ladder.rung).toBe('reconnect')
  })

  test('the ladder climbs and never descends', () => {
    const out = decide(
      armedInput({
        ledger: ledger({
          ladder: {
            outageKey: `wan:${T0}`,
            t0: T0,
            rung: 'reboot',
            settleUntil: null,
            announcedAt: null,
          },
        }),
      }),
    )
    // The decision at 250s is the reconnect rung; the ledger already stands at
    // reboot. Slipping back would hand out a second reboot window per outage,
    // because `ladder_not_advanced` only refuses while the rung reads `observe`.
    expect(out.ledger.ladder.rung).toBe('reboot')
  })

  test('T0 is captured once and survives every later tick', () => {
    const first = decide(armedInput())
    expect(first.ledger.ladder.t0).toBe(T0)

    const later = decide(
      armedInput({ now: T0 + 400_000, ledger: { ...first.ledger, pending: null } }),
    )
    expect(later.ledger.ladder.t0).toBe(T0)
    expect(later.ledger.ladder.outageKey).toBe(`wan:${T0}`)
  })

  test('recovering after an action arms the cooldown; recovering on its own does not', () => {
    const now = T0 + 600_000
    const laddered = {
      outageKey: `wan:${T0}`,
      t0: T0,
      rung: 'reconnect' as const,
      settleUntil: null,
      announcedAt: null,
    }
    const healthy = { now, record: record({ newestSampleTs: now }), self: self({ probeTs: now }) }
    // Healthy long enough that the recovery counts as held — otherwise the
    // ladder is deliberately kept standing and none of this applies yet.
    const held = now - DEFAULT_POLICY.recoverAfterS * 1000

    const afterAction = decide(
      armedInput({
        ...healthy,
        ledger: ledger({
          ladder: laddered,
          healthySince: held,
          actions: [
            { ts: T0 + 180_000, kind: 'reconnect', outageKey: `wan:${T0}`, outcome: 'executed' },
          ],
        }),
      }),
    )
    expect(afterAction.ledger.postActionCooldownUntil).toBe(
      now + DEFAULT_POLICY.postActionCooldownS * 1000,
    )
    expect(afterAction.ledger.ladder.t0).toBeNull()

    const selfHealed = decide(
      armedInput({ ...healthy, ledger: ledger({ ladder: laddered, healthySince: held }) }),
    )
    expect(selfHealed.note).toContain('self_recovery')
    expect(selfHealed.ledger.postActionCooldownUntil).toBeNull()
  })

  test('the cooldown is armed at the recovery, not at the action, or it vetoes its own next rung', () => {
    // A reconnect at 180s with a 900s cooldown armed on the spot would block the
    // reboot that becomes due at 270s. The ladder would stall at the cheap rung
    // for the entire event it exists for.
    const out = decide(armedInput())
    expect(out.ledger.postActionCooldownUntil).toBeNull()
  })

  test('a pending action freezes everything else in the ledger', () => {
    const pending = { ts: T0 + 180_000, kind: 'reconnect' as const, outageKey: `wan:${T0}` }
    const out = decide(armedInput({ ledger: ledger({ pending, consecutiveActions: 1 }) }))
    expect(out.state).toBe('settling')
    expect(out.blockedBy).toEqual(['action_pending'])
    expect(out.ledger.pending).toEqual(pending)
    expect(out.ledger.consecutiveActions).toBe(1)
    expect(out.ledger.ladder.t0).toBeNull()
  })

  test('an untrusted ledger is never acted on or written, and reports down', () => {
    const out = decide(armedInput({ trusted: false, heldTicks: 8, ledger: ledger() }))
    expect(out.state).toBe('untrusted')
    expect(out.action).toBe('none')
    expect(out.blockedBy).toEqual(['ledger_untrusted'])
    expect(out.persist).toBe(false)
    expect(out.ledger.pending).toBeNull()
  })

  test('a trusted ledger is persisted', () => {
    expect(decide(armedInput()).persist).toBe(true)
  })

  test('a pending action inside its settle window is still settling', () => {
    const now = T0 + 250_000
    const pending = {
      ts: now - 10_000,
      kind: 'reconnect' as const,
      outageKey: `wan:${T0}`,
    }
    const out = decide(armedInput({ now, ledger: ledger({ pending, consecutiveActions: 1 }) }))
    expect(out.state).toBe('settling')
    expect(out.ledger.pending).toEqual(pending)
  })

  test('a pending action past its settle window is folded in as unknown', () => {
    const now = T0 + 250_000
    const pending = {
      ts: now - 3_600_000,
      kind: 'reboot' as const,
      outageKey: `wan:${T0}`,
    }
    const out = decide(
      armedInput({
        now,
        heldTicks: 1,
        ledger: ledger({ pending, consecutiveActions: 1 }),
      }),
    )
    expect(out.state).toBe('suspect')
    expect(out.blockedBy).not.toContain('action_pending')
    expect(out.ledger.pending).toBeNull()
    expect(out.ledger.actions).toContainEqual({
      ...pending,
      outcome: 'unknown',
    })
    // Counted at the attempt already; folding must not give it back or add one.
    expect(out.ledger.consecutiveActions).toBe(1)
  })

  test('an unmeasured self probe is unknown, never loss and never a recovery', () => {
    const unmeasured = [
      { target: 'cloudflare', received: null },
      { target: 'google', received: null },
      { target: 'anchor3', received: null },
    ]
    const input = armedInput({
      record: null,
      self: self({
        wanAnchors: unmeasured,
        v6: { target: 'v6', received: null },
      }),
    })
    expect(classify(input)).toBe('no_evidence')
    expect(decide(input).action).toBe('none')

    const gatewayUnmeasured = armedInput({
      self: self({
        gateway: { target: 'gateway', received: null },
        wanAnchors: ALL_WAN_DOWN,
      }),
    })
    expect(classify(gatewayUnmeasured)).not.toBe('local_link_down')
    expect(decide(gatewayUnmeasured).blockedBy).toContain('self_unmeasured')
    expect(decide(gatewayUnmeasured).action).toBe('none')
  })

  test('the v6 baseline is folded in after classification, never before', () => {
    const now = T0 + 250_000
    // An anchor that answers this tick must not be able to vouch for itself:
    // classification reads the baseline as it stood, and only then is the
    // reading recorded.
    const out = decide(
      armedInput({
        now,
        self: self({ probeTs: now, wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: 3 } }),
      }),
    )
    expect(out.outageClass).toBe('v4_only_down')
    expect(out.ledger.v6.lastUpTs).toBe(now)
  })

  test('an unanswered v6 anchor updates the check time but not the baseline', () => {
    const now = T0 + 250_000
    const out = decide(
      armedInput({
        now,
        ledger: ledger({ v6: { lastUpTs: T0 - 10_000 } }),
      }),
    )
    expect(out.ledger.v6.lastUpTs).toBe(T0 - 10_000)
  })

  test('action history is pruned past every window that reads it', () => {
    const now = T0 + 250_000
    const stale = {
      ts: now - 3 * 86_400_000,
      kind: 'reboot' as const,
      outageKey: 'wan:old',
      outcome: 'executed' as const,
    }
    const recent = {
      ts: now - 86_400_000 + 60_000,
      kind: 'reboot' as const,
      outageKey: 'wan:newer',
      outcome: 'executed' as const,
    }
    const out = decide(armedInput({ now, ledger: ledger({ actions: [stale, recent] }) }))
    // The 24h budget and the 6h spacing are the longest lookbacks; anything
    // beyond two days cannot change a decision and only grows the file.
    expect(out.ledger.actions.map((action) => action.outageKey)).toEqual(['wan:newer'])
  })

  test('an escalation records when it happened, so the quiet period can hold', () => {
    const now = T0 + 950_000
    const out = decide(
      armedInput({
        now,
        ledger: rebootDue().ledger,
        record: record({
          newestSampleTs: now,
          wanAnchors: ALL_WAN_DOWN,
          ongoingWanOutage: { startedAt: T0, cycles: 30 },
        }),
      }),
    )
    expect(out.action).toBe('escalate')
    expect(out.ledger.lastEscalationTs).toBe(now)

    const again = decide(
      armedInput({
        now: now + 30_000,
        ledger: out.ledger,
        record: record({
          newestSampleTs: now + 30_000,
          wanAnchors: ALL_WAN_DOWN,
          ongoingWanOutage: { startedAt: T0, cycles: 31 },
        }),
      }),
    )
    expect(again.action).toBe('none')
  })
})

/**
 * Seeded with the T0 the ledger itself would have captured on the first
 * confirmed non-healthy tick. That is the path these classes actually take:
 * `off_home_line` and `local_link_down` open no `outage` row, so their clock
 * comes from the ledger and nowhere else — which is exactly why fifteen
 * minutes on a hotspot used to reach the escalation branch.
 */
const exhausted = (over: Partial<LadderInput>) =>
  decide(
    armedInput({
      now: T0 + 950_000,
      ledger: ledger({
        ladder: {
          outageKey: `wan:${T0}`,
          t0: T0,
          rung: 'reconnect',
          settleUntil: null,
          announcedAt: null,
        },
      }),
      ...over,
    }),
  )

describe('what is worth waking a human for', () => {
  test('a WAN failure the ladder could not clear escalates', () => {
    const out = exhausted({})
    expect(out.state).toBe('exhausted')
    expect(out.action).toBe('escalate')
  })

  test('measuring some other uplink never escalates, however long it lasts', () => {
    // The old shape paged after fifteen minutes every time the mini left the
    // house. Nothing is known about the home line from a hotspot, so a page
    // claiming it is down would be a fabrication.
    const now = T0 + 950_000
    const out = exhausted({
      self: self({ probeTs: now, onHomeLine: 0, pathClass: 'wifi' }),
      record: record({ newestSampleTs: now, onHomeLine: false }),
    })
    expect(out.outageClass).toBe('off_home_line')
    expect(out.action).toBe('none')
    expect(out.blockedBy).toContain('no_escalation_for_off_home_line')
    expect(out.ledger.lastEscalationTs).toBeNull()
  })

  test('no evidence at all never escalates — the heartbeat already says so, and can', () => {
    const out = exhausted({ record: null, self: null })
    expect(out.outageClass).toBe('no_evidence')
    expect(out.action).toBe('none')
  })

  test('a dead gateway escalates, and says nothing about a ladder it never ran', () => {
    const now = T0 + 950_000
    const out = exhausted({
      self: self({
        probeTs: now,
        gateway: { target: 'gateway', received: 0 },
        wanAnchors: ALL_WAN_DOWN,
      }),
      record: record({
        newestSampleTs: now,
        gateway: { target: 'gateway', received: 0 },
        wanAnchors: ALL_WAN_DOWN,
      }),
    })
    expect(out.outageClass).toBe('local_link_down')
    expect(out.action).toBe('escalate')
    expect(out.note).not.toContain('ladder complete')
  })

  test('the disarm file silences the escalation too — a human has said they have it', () => {
    expect(exhausted({ disarmed: true }).action).toBe('none')
  })

  test('but shadow mode still escalates, because a notification is not a write', () => {
    expect(
      exhausted({ policy: { ...DEFAULT_POLICY, armed: false }, capability: 'null' }).action,
    ).toBe('escalate')
  })
})

describe('closing a write-ahead entry', () => {
  const pending = { ts: T0 + 180_000, kind: 'reconnect' as const, outageKey: `wan:${T0}` }
  const written = ledger({
    pending,
    consecutiveActions: 1,
    ladder: {
      outageKey: `wan:${T0}`,
      t0: T0,
      rung: 'reconnect',
      settleUntil: T0 + 270_000,
      announcedAt: null,
    },
  })

  test('an executed action clears the entry and keeps its cost', () => {
    const after = recordOutcome(written, { ...pending, outcome: 'executed' })
    expect(after.pending).toBeNull()
    expect(after.actions).toHaveLength(1)
    expect(after.consecutiveActions).toBe(1)
    expect(after.ladder.settleUntil).toBe(T0 + 270_000)
  })

  test('an action that never reached the line gives the latch increment back', () => {
    // A pre-flight refusal — no connected WAN instance, an unrecognised
    // connType, the capability switch off. Two of those self-disarming the
    // watchdog would turn a transient read hiccup into a stand-down needing a
    // human, and nothing was sent.
    const after = recordOutcome(written, { ...pending, outcome: 'not_executed' })
    expect(after.consecutiveActions).toBe(0)
    expect(after.ladder.settleUntil).toBeNull()
    expect(after.actions).toHaveLength(1)
  })

  test('an unanswered action counts, because the line is now in an unknown state', () => {
    expect(recordOutcome(written, { ...pending, outcome: 'unknown' }).consecutiveActions).toBe(1)
    expect(recordOutcome(written, { ...pending, outcome: 'failed' }).consecutiveActions).toBe(1)
  })

  test('two actions without a clean window latch the watchdog', () => {
    const first = recordOutcome(written, { ...pending, outcome: 'executed' })
    const second = recordOutcome(
      { ...first, pending, consecutiveActions: 2 },
      { ...pending, kind: 'reboot', outcome: 'executed' },
    )
    const out = decide(
      armedInput({ now: T0 + 600_000, ledger: { ...second, ladder: written.ladder } }),
    )
    expect(out.state).toBe('latched')
    expect(out.action).toBe('none')
  })
})

/**
 * The defect a live router reboot exposed on 2026-08-01, 131 s in, with all
 * three WAN anchors at 100% loss in the record.
 *
 * Entry into an outage is gated on `confirmTicks`. Exit was gated on nothing —
 * so one stray reply to one anchor in the watchdog's own three-packet probe
 * read as `partial`, which counts as healthy, which tore the ladder down and
 * wrote `self_recovery` into the record for a line that had not recovered.
 *
 * The false attribution is the smaller half. The larger one is that a wedge
 * flapping a single reply every couple of minutes restarts the 180 s observe
 * window every time, so the ladder never advances on exactly the failure it
 * exists for.
 */
describe('a recovery has to hold', () => {
  const laddered = {
    outageKey: `wan:${T0}`,
    t0: T0,
    rung: 'observe' as const,
    settleUntil: null,
    announcedAt: null,
  }
  const now = T0 + 131_000
  const looksBetter = (over: Partial<Ledger> = {}) =>
    decide(
      armedInput({
        now,
        // One anchor answered; the other two did not. That is `partial`.
        record: record({
          newestSampleTs: now,
          wanAnchors: [
            { target: 'cloudflare', received: 0 },
            { target: 'google', received: 0 },
            { target: 'anchor3', received: 2 },
          ],
        }),
        self: self({
          probeTs: now,
          wanAnchors: [
            { target: 'cloudflare', received: 0 },
            { target: 'google', received: 0 },
            { target: 'anchor3', received: 1 },
          ],
        }),
        ledger: ledger({ ladder: laddered, ...over }),
      }),
    )

  test('one stray reply does not end an outage', () => {
    const out = looksBetter()
    expect(out.outageClass).toBe('partial')
    expect(out.state).toBe('recovering')
    expect(out.blockedBy).toContain('recovery_not_sustained')
    expect(out.note).not.toContain('self_recovery')
  })

  test('and does not reset the clock the ladder runs on', () => {
    const out = looksBetter()
    // The whole point. T0 surviving is what lets the observe window complete
    // through a line that is flapping rather than cleanly down.
    expect(out.ledger.ladder.t0).toBe(T0)
    expect(out.ledger.ladder.outageKey).toBe(`wan:${T0}`)
  })

  test('a recovery that holds the window does end it', () => {
    const out = looksBetter({ healthySince: now - DEFAULT_POLICY.recoverAfterS * 1000 })
    expect(out.state).toBe('recovered')
    expect(out.ledger.ladder.t0).toBeNull()
  })

  test('a line that fails again mid-recovery continues the same outage', () => {
    const holding = looksBetter()
    const downAgain = decide(armedInput({ now: now + 15_000, ledger: holding.ledger }))
    expect(downAgain.outageClass).toBe('full_wan_down')
    // Same T0, so `downForS` keeps counting from the real start rather than
    // from the moment the flap ended.
    expect(downAgain.t0).toBe(T0)
    expect(downAgain.ledger.healthySince).toBeNull()
  })

  test('the clean clock restarts from zero on every fresh recovery attempt', () => {
    const first = looksBetter()
    expect(first.ledger.healthySince).toBe(now)
    const downAgain = decide(armedInput({ now: now + 15_000, ledger: first.ledger }))
    const secondAttempt = decide(
      armedInput({
        now: now + 30_000,
        record: record({ newestSampleTs: now + 30_000 }),
        self: self({ probeTs: now + 30_000 }),
        ledger: downAgain.ledger,
      }),
    )
    // Not resumed from the first attempt: 30 s of flapping must not add up to a
    // sustained recovery.
    expect(secondAttempt.ledger.healthySince).toBe(now + 30_000)
    expect(secondAttempt.state).toBe('recovering')
  })
})

/**
 * The blockers the audit skill's phase 6a found asserted by nothing.
 *
 * Two of them are failure mode #5 in the specification — **acting when the mini
 * is not on the home line**, whose nasty variant is a travel router on the same
 * 192.168.1.0/24 answering on the same gateway address. That one had zero
 * coverage. Two more are the reboot budget itself. A precondition nothing
 * asserts is a precondition that survives a refactor by luck.
 */
describe('preconditions that had no test', () => {
  const armedNow = armedInput().now
  /**
   * `record()` resets `ongoingWanOutage` to null, and T0 falls back to `now`
   * without it — so a test that overrides the record and forgets this measures a
   * zero-second outage still inside the observe window, and every assertion
   * about a blocker passes vacuously against `blockedBy: []`.
   */
  const downSince = { startedAt: T0, cycles: 8 }

  test('a Wi-Fi path is refused even when the collector claims the home line', () => {
    // Deliberately inconsistent input: `onHomeLine: 1` over `pathClass: 'wifi'`
    // cannot come from `deriveOnHomeLine`, which requires Ethernet. That is the
    // point — this blocker is the second layer, for a collector whose verdict
    // and whose facts disagree.
    const out = decide(
      armedInput({
        self: self({
          probeTs: armedNow,
          wanAnchors: ALL_WAN_DOWN,
          onHomeLine: 1,
          pathClass: 'wifi',
          v6: { target: 'v6', received: 0 },
        }),
      }),
    )
    expect(out.blockedBy).toContain('not_ethernet')
    expect(out.action).toBe('none')
  })

  test('a travel router on the same subnet is refused by the gateway address', () => {
    // The failure this exists for: a mini that fell back to a travel router on
    // 192.168.1.0/24 answers its gateway happily while every anchor fails. A
    // ladder gated only on "gateway up, WAN down" would reboot a perfectly
    // healthy home router in an empty house.
    const out = decide(
      armedInput({
        self: self({
          probeTs: armedNow,
          wanAnchors: ALL_WAN_DOWN,
          gatewayAddr: '192.168.1.254',
          v6: { target: 'v6', received: 0 },
        }),
      }),
    )
    expect(out.blockedBy).toContain('gateway_addr_mismatch')
    expect(out.action).toBe('none')
  })

  test('the record disagreeing about the home line is its own refusal', () => {
    const out = decide(
      armedInput({
        record: record({
          newestSampleTs: armedNow - 10_000,
          wanAnchors: ALL_WAN_DOWN,
          onHomeLine: null,
          ongoingWanOutage: downSince,
        }),
      }),
    )
    expect(out.blockedBy).toContain('off_home_line_record')
  })

  test('an unreachable gateway blocks from either source', () => {
    const bySelf = decide(
      armedInput({
        self: self({
          probeTs: armedNow,
          wanAnchors: ALL_WAN_DOWN,
          gateway: { target: 'gateway', received: 0 },
        }),
      }),
    )
    expect(bySelf.blockedBy).toContain('gateway_down')

    const byRecord = decide(
      armedInput({
        record: record({
          newestSampleTs: armedNow - 10_000,
          wanAnchors: ALL_WAN_DOWN,
          gateway: { target: 'gateway', received: 0 },
          ongoingWanOutage: downSince,
        }),
      }),
    )
    expect(byRecord.blockedBy).toContain('gateway_down_record')
  })

  test('a recovery that failed again cannot buy a fresh action budget', () => {
    // The laundering this prevents: recover for two cycles, fail again, and the
    // new outage would otherwise be a fresh ladder with a full budget.
    const out = decide(
      armedInput({
        ledger: ledger({
          postActionCooldownUntil: armedNow + 60_000,
          v6: { lastUpTs: armedNow },
        }),
      }),
    )
    expect(out.blockedBy).toContain('post_action_cooldown')
    expect(out.action).toBe('none')
  })

  /**
   * The confirmation gate on the way in, which had no test at all — the
   * counterpart of `recoverAfterS` on the way out, and the reason a single tick
   * of anything cannot start a clock.
   */
  test('a class that has not held confirmTicks is suspect and blocked', () => {
    const out = decide(armedInput({ heldTicks: DEFAULT_POLICY.confirmTicks - 1 }))
    expect(out.state).toBe('suspect')
    expect(out.blockedBy).toEqual(['confirming'])
    expect(out.action).toBe('none')
  })

  /**
   * `class_${outageClass}` is the blocker that refuses everything outside
   * `ACTIONABLE`, and it was reachable by four classes with a test for one. It
   * is the last line between the ladder and a class it was never built for.
   */
  test('every non-actionable class refuses by its own name', () => {
    const offLine = decide(
      armedInput({
        self: self({
          probeTs: armedNow,
          wanAnchors: ALL_WAN_DOWN,
          onHomeLine: 0,
          pathClass: 'wifi',
          v6: { target: 'v6', received: 0 },
        }),
        record: record({
          newestSampleTs: armedNow - 10_000,
          wanAnchors: ALL_WAN_DOWN,
          onHomeLine: false,
          ongoingWanOutage: downSince,
        }),
      }),
    )
    expect(offLine.outageClass).toBe('off_home_line')
    expect(offLine.blockedBy).toContain('class_off_home_line')

    // A line out of showtime cannot complete a re-dial and will not gain
    // showtime from a reboot — the one thing carrier evidence may veto.
    const carrierDown = decide(
      armedInput({
        carrier: { stale: false, lineStatus: 'Down', freshPollAgeS: 30 },
      }),
    )
    expect(carrierDown.outageClass).toBe('carrier_down')
    expect(carrierDown.blockedBy).toContain('class_carrier_down')
    expect(carrierDown.action).toBe('none')
  })

  /**
   * Both halves of the `no_evidence` decision, which existed only as prose. It
   * refuses to act because it cannot see, and it refuses to *page* because
   * `heartbeat-verdict.ts` already says exactly this — precisely, and over a WAN
   * that is up. A second page for one fact trains the reader to ignore both.
   */
  test('knowing nothing blocks the ladder and does not wake anyone', () => {
    // The ladder must already be running, or T0 falls back to `now` and the
    // decision sits inside the observe window asserting nothing — the trap
    // `downSince` exists for, in the one case where there is no record to read
    // a start from at all.
    const blind = armedInput({
      record: null,
      self: null,
      now: T0 + 950_000,
      ledger: ledger({
        ladder: {
          outageKey: `wan:${T0}`,
          t0: T0,
          rung: 'reconnect',
          settleUntil: null,
          announcedAt: null,
        },
      }),
    })
    const out = decide(blind)
    expect(out.outageClass).toBe('no_evidence')
    expect(out.blockedBy).toContain('class_no_evidence')
    expect(out.blockedBy).toContain('no_escalation_for_no_evidence')
    expect(out.action).toBe('none')
  })
})

describe('the reboot budget, which nothing asserted', () => {
  test('two reboots in a day is the cap, and the third is refused', () => {
    const input = rebootDue(T0 + 200_000)
    const actions = [1, 2].map((i) => ({
      ts: input.now - i * 7 * 3_600_000,
      kind: 'reboot' as const,
      outageKey: `wan:x${i}`,
      outcome: 'executed' as const,
    }))
    const out = decide({ ...input, ledger: { ...input.ledger, actions } })
    expect(out.blockedBy).toContain('reboot_rate_limit')
    expect(out.action).toBe('none')
  })

  test('an armed reboot with one earlier reboot inside the day still fires', () => {
    const input = rebootDue(T0 + 200_000)
    const earlier = {
      ts: input.now - 7 * 3_600_000,
      kind: 'reboot' as const,
      outageKey: 'wan:earlier',
      outcome: 'executed' as const,
    }
    const inside = decide({ ...input, ledger: { ...input.ledger, actions: [earlier] } })
    expect(inside.blockedBy).toEqual([])
    expect(inside.action).toBe('reboot')

    // The same tick one reboot later is the cap: the only difference between
    // the two inputs is the budget, so this is what the budget alone decides.
    const spent = decide({
      ...input,
      ledger: {
        ...input.ledger,
        actions: [earlier, { ...earlier, ts: input.now - 14 * 3_600_000, outageKey: 'wan:older' }],
      },
    })
    expect(spent.blockedBy).toContain('reboot_rate_limit')
    expect(spent.action).toBe('none')
  })

  test('two reboots closer together than six hours is refused on spacing alone', () => {
    const input = rebootDue(T0 + 200_000)
    const actions = [
      {
        ts: input.now - 3_600_000,
        kind: 'reboot' as const,
        outageKey: 'wan:earlier',
        outcome: 'executed' as const,
      },
    ]
    const out = decide({ ...input, ledger: { ...input.ledger, actions } })
    expect(out.blockedBy).toContain('reboot_min_interval')
    // Not the daily cap — one reboot is well inside it. The two limits are
    // independent, and a test that could not tell them apart would pass with
    // either one deleted.
    expect(out.blockedBy).not.toContain('reboot_rate_limit')
  })

  test('an action that never reached the line spends no budget', () => {
    // `recordOutcome` gives the latch increment back for these; the rate limits
    // read the actions array directly, so this asserts the other half.
    const input = rebootDue(T0 + 200_000)
    const actions = [1, 2].map((i) => ({
      ts: input.now - i * 7 * 3_600_000,
      kind: 'reboot' as const,
      outageKey: `wan:x${i}`,
      outcome: 'not_executed' as const,
    }))
    const out = decide({ ...input, ledger: { ...input.ledger, actions } })
    // Deliberately still counted: the budget is spent on *attempts*, because a
    // refusal that repeats is a router that cannot be read, and hammering it is
    // not the answer. Documented here so the choice is visible rather than
    // implicit in a filter that does not mention outcome.
    expect(out.blockedBy).toContain('reboot_rate_limit')
  })
})

/**
 * The three windows, asserted by the name of the thing that holds them shut.
 *
 * Every one of these was covered only through the state it produced, which
 * passes just as well if the timer is removed and something else happens to
 * block. The names are what the log prints at 03:00.
 */
describe('the windows that hold a rung shut', () => {
  test('nothing acts inside the observe window', () => {
    const now = T0 + 100_000
    const out = decide(
      armedInput({
        now,
        record: record({
          newestSampleTs: now - 10_000,
          wanAnchors: ALL_WAN_DOWN,
          ongoingWanOutage: { startedAt: T0, cycles: 3 },
        }),
        self: self({ probeTs: now, wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: 0 } }),
        ledger: ledger({
          ladder: {
            outageKey: `wan:${T0}`,
            t0: T0,
            rung: 'reconnect',
            settleUntil: null,
            announcedAt: null,
          },
          v6: { lastUpTs: now - 60_000 },
        }),
      }),
    )
    // The gate is the branch, not a blocker: even with the ladder already
    // standing at the reconnect rung and every precondition satisfied, 100 s in
    // the machine is still observing and proposes nothing.
    expect(out.state).toBe('confirmed')
    expect(out.rung).toBe('observe')
    expect(out.action).toBe('none')
    expect(out.note).toContain('observing until 180s')
  })

  test('the reboot rung is not reachable before its due time', () => {
    const now = T0 + DEFAULT_POLICY.observeS * 1000 + 5_000
    const out = decide(
      armedInput({
        now,
        policy: { ...DEFAULT_POLICY, armed: true, rebootEnabled: true },
        record: record({
          newestSampleTs: now - 10_000,
          wanAnchors: ALL_WAN_DOWN,
          ongoingWanOutage: { startedAt: T0, cycles: 9 },
        }),
        self: self({ probeTs: now, wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: 0 } }),
        ledger: ledger({
          ladder: {
            outageKey: `wan:${T0}`,
            t0: T0,
            rung: 'reboot',
            settleUntil: null,
            announcedAt: null,
          },
          v6: { lastUpTs: now - 60_000 },
        }),
      }),
    )
    // The ledger already stands at the reboot rung and the reconnect settle has
    // passed, so nothing but the clock is holding it — and the decision is
    // still the cheap rung.
    expect(out.rung).toBe('reconnect')
  })

  test('one reconnect per hour, independent of the daily cap', () => {
    const input = armedInput()
    const out = decide({
      ...input,
      ledger: ledger({
        actions: [
          {
            ts: input.now - 600_000,
            kind: 'reconnect',
            outageKey: 'wan:earlier',
            outcome: 'executed',
          },
        ],
        v6: { lastUpTs: input.now },
      }),
    })
    expect(out.blockedBy).toContain('reconnect_min_interval')
    // One action is nowhere near the six-per-day cap, so a test that could not
    // tell the two limits apart would pass with either one deleted.
    expect(out.blockedBy).not.toContain('reconnect_rate_limit')
  })
})

/**
 * The 2026-11-22 outage, replayed through the real decision loop.
 *
 * 17:46 the WAN went away with the gateway clean. At 180 s the reconnect was
 * refused ("no connected WAN instance"); the reboot rung stayed blocked; the
 * ladder escalated at 900 s; and at about 1700 s the owner power-cycled the
 * router by hand — the gateway vanished for ~130 s, then everything came back at
 * 1962 s. Nothing the watchdog did reached the line, and the record said it had
 * recovered "after an action".
 */
describe('replaying the 2026-11-22 outage', () => {
  const START = Date.UTC(2026, 10, 22, 17, 46, 10)
  const REFUSAL = 'the router reports no connected WAN instance — nothing was sent'

  interface Replay {
    ledger: Ledger
    ticks: Array<{ atS: number; out: LadderOutcome; ledger: Ledger }>
    refusalTick: { atS: number; out: LadderOutcome; ledger: Ledger } | null
    closedTick: { atS: number; out: LadderOutcome } | null
  }

  function replay(over: { refuse?: boolean; manualRestart?: boolean } = {}): Replay {
    const refuse = over.refuse ?? true
    const manualRestart = over.manualRestart ?? true
    let current = ledger({
      v6: { lastUpTs: START - 60_000 },
    })
    const result: Replay = {
      ledger: current,
      ticks: [],
      refusalTick: null,
      closedTick: null,
    }

    // Ticks 15 s apart, offset so one lands exactly on 1962 s.
    for (let atS = 12; atS <= 2100; atS += 15) {
      const now = START + atS * 1000
      const healthy = atS >= 1962
      const gatewayLost = manualRestart && atS >= 1700 && atS < 1830
      const wan = healthy ? undefined : ALL_WAN_DOWN
      const gateway = { target: 'gateway', received: gatewayLost ? 0 : 5 }
      const out = decide(
        armedInput({
          now,
          processStartedAt: START - 3_600_000,
          carrier: null,
          ledger: current,
          record: record({
            newestSampleTs: now - 5_000,
            ...(wan === undefined
              ? {}
              : {
                  wanAnchors: wan,
                  ongoingWanOutage: {
                    startedAt: START,
                    cycles: Math.floor(atS / 30),
                  },
                }),
            gateway: { target: 'gateway', received: gatewayLost ? 0 : 20 },
            ongoingGatewayOutage: gatewayLost ? { startedAt: START + 1700_000 } : null,
          }),
          self: self({
            probeTs: now,
            gateway,
            ...(wan === undefined ? {} : { wanAnchors: wan, v6: { target: 'v6', received: 0 } }),
          }),
        }),
      )
      current = out.ledger

      if (out.action === 'reconnect' || out.action === 'reboot') {
        const answer = {
          outcome: refuse ? ('refused' as const) : ('executed' as const),
        }
        current = recordOutcome(current, {
          ts: now,
          kind: out.action,
          outageKey: out.outageKey ?? 'x',
          outcome: ledgerOutcome(answer),
          ...(refuse ? { detail: REFUSAL } : {}),
        })
        if (result.refusalTick === null) result.refusalTick = { atS, out, ledger: current }
      }
      if (out.closed !== null && result.closedTick === null) result.closedTick = { atS, out }
      result.ticks.push({ atS, out, ledger: current })
    }
    result.ledger = current
    return result
  }

  test('the reconnect is recorded as refused, not as something we chose not to do', () => {
    const { refusalTick } = replay()
    expect(refusalTick?.out.action).toBe('reconnect')
    // The first tick past 180 s of the outage.
    expect(refusalTick?.atS).toBe(192)
    expect(refusalTick?.ledger.actions[0]).toMatchObject({
      kind: 'reconnect',
      outcome: 'refused',
    })
    // Nothing reached the line, so the latch increment comes back.
    expect(refusalTick?.ledger.consecutiveActions).toBe(0)
  })

  test('an alert goes out at the refusal tick, naming the reason, and holds until it is answered', () => {
    const { refusalTick, ticks } = replay()
    const fault = actionFault(refusalTick!.ledger)
    expect(notificationStatus({ state: 'armed', action: 'reconnect', fault })).toBe('down')
    expect(
      notificationMessage({
        state: refusalTick!.out.state,
        outageClass: refusalTick!.out.outageClass,
        action: refusalTick!.out.action,
        note: refusalTick!.out.note,
        armed: true,
        consecutiveActions: 0,
        fault,
      }),
    ).toContain('reconnect refused: ' + REFUSAL)
    // Every later tick, read from the ledger it left behind, still says down until the ladder closes.
    const open = ticks.filter(
      (tick) => tick.atS >= 192 && tick.out.closed === null && tick.out.ledger.ladder.t0 !== null,
    )
    expect(open.length).toBeGreaterThan(100)
    for (const tick of open) {
      expect(
        notificationStatus({
          state: tick.out.state,
          action: tick.out.action,
          fault: actionFault(tick.ledger),
        }),
      ).toBe('down')
    }
    const after = ticks.find((tick) => tick.out.closed !== null)!
    expect(actionFault(after.ledger)).toBeNull()
  })

  test('the recovery is an external router restart, not "after an action"', () => {
    const { closedTick } = replay()
    expect(closedTick).not.toBeNull()
    expect(closedTick?.out.note).not.toContain('after an action')
    expect(closedTick?.out.note).toContain('router restarted outside the watchdog (likely manual)')
  })

  test('one summary closes the ladder: ended by external, 1962 s, every rung with its outcome', () => {
    const { closedTick, ticks } = replay()
    const summary = closedTick?.out.closed
    expect(summary).toMatchObject({
      outageKey: `wan:${START}`,
      outageClass: 'full_wan_down',
      t0: START,
      durationS: 1962,
      endedBy: 'external',
      // The first tick the gateway was unreachable: 1707 s, not the 1700 s the owner pulled the plug.
      externalAt: START + 1707_000,
    })
    expect(summary?.rungs.map((rung) => [rung.rung, rung.outcome, rung.atS])).toEqual([
      ['reconnect', 'refused', 192],
      ['escalate', 'escalated', 912],
    ])
    expect(ticks.filter((tick) => tick.out.closed !== null)).toHaveLength(1)
    expect(closedTick?.out.ledger.ladder.t0).toBeNull()
  })

  test('a reconnect that went out and a recovery with no restart is credited to the reconnect', () => {
    const { closedTick } = replay({ refuse: false, manualRestart: false })
    expect(closedTick?.out.closed?.endedBy).toBe('reconnect')
    expect(closedTick?.out.note).toBe('recovered after an action in this ladder')
  })

  /**
   * Shadow-mode walk over an outage with the gateway read as `reading` per tick
   * (index 0 is the first tick), so nothing fires and nothing can be credited.
   */
  function walkGateway(
    reading: (index: number) => 'lost' | 'ok' | 'unknown',
    ticks: number,
    options: {
      wanUpWhenOk?: boolean
      staleRecordShowsGatewayDown?: boolean
      lingeringOutageRow?: boolean
    } = {},
  ): Ledger {
    const policy = { ...DEFAULT_POLICY, armed: false }
    let current = ledger({ v6: { lastUpTs: START - 60_000 } })
    for (let index = 0; index < ticks; index += 1) {
      const now = START + (12 + index * 15) * 1000
      const seen = reading(index)
      // Opening tick aside, `wanUpWhenOk` makes a reachable gateway come with a line that
      // reads healthy: the tick that returns early from advance().
      const lineUp = options.wanUpWhenOk === true && seen === 'ok' && index > 0
      const stale = options.staleRecordShowsGatewayDown === true
      const out = decide(
        armedInput({
          now,
          policy,
          processStartedAt: START - 3_600_000,
          ledger: current,
          record: stale
            ? record({
                newestSampleTs: now - 200_000,
                wanAnchors: ALL_WAN_DOWN,
                ongoingWanOutage: { startedAt: START, cycles: 30 },
                gateway: { target: 'gateway', received: 0 },
                ongoingGatewayOutage: { startedAt: START },
              })
            : lineUp
              ? record({ newestSampleTs: now - 5_000 })
              : record({
                  newestSampleTs: now - 5_000,
                  wanAnchors: ALL_WAN_DOWN,
                  ongoingWanOutage: { startedAt: START, cycles: 30 },
                  // An unmeasured tick has no gateway reading from either source.
                  gateway:
                    seen === 'unknown'
                      ? null
                      : { target: 'gateway', received: seen === 'lost' ? 0 : 20 },
                  // The app's own gateway-outage row can outlive the gateway's return.
                  ongoingGatewayOutage:
                    options.lingeringOutageRow === true && seen !== 'lost'
                      ? { startedAt: START }
                      : null,
                }),
          self: lineUp
            ? self({ probeTs: now })
            : self({
                probeTs: now,
                wanAnchors:
                  seen === 'unknown' ? [{ target: 'cloudflare', received: null }] : ALL_WAN_DOWN,
                v6: { target: 'v6', received: 0 },
                gateway: { target: 'gateway', received: seen === 'lost' ? 0 : 5 },
              }),
        }),
      )
      current = out.ledger
    }
    return current
  }

  test('scattered single-probe gateway drops over a long outage are not a router restart', () => {
    const drops = new Set([3, 40, 110])
    const final = walkGateway((index) => (drops.has(index) ? 'lost' : 'ok'), 120)
    expect(final.ladder.externalRestartAt ?? null).toBeNull()
    expect(attribute(final).endedBy).toBe('self')
  })

  test('a run that lasted 30 s is remembered, and a later single drop neither moves nor extends it', () => {
    // Unreachable on ticks 4-6 (30 s from first to last), reachable for 20 minutes, one more drop.
    const lost = new Set([4, 5, 6, 100])
    const final = walkGateway((index) => (lost.has(index) ? 'lost' : 'ok'), 110)
    expect(final.ladder.externalRestartAt).toBe(START + (12 + 4 * 15) * 1000)
    expect(attribute(final)).toEqual({
      endedBy: 'external',
      externalAt: START + (12 + 4 * 15) * 1000,
    })
  })

  test('a tick that measured nothing ends the run, so unmeasured time is never counted as lost', () => {
    // lost, lost, unmeasured, lost, lost: two 15 s runs, not one 45 s run.
    const readings = ['lost', 'lost', 'unknown', 'lost', 'lost'] as const
    const final = walkGateway((index) => readings[index] ?? 'ok', 5)
    expect(final.ladder.externalRestartAt ?? null).toBeNull()
    // Three consecutive observed misses do qualify.
    const three = ['lost', 'lost', 'lost'] as const
    expect(walkGateway((index) => three[index] ?? 'ok', 3).ladder.externalRestartAt).toBe(
      START + 12_000,
    )
  })

  test('a gateway that reads reachable while the line looks healthy ends the run too', () => {
    // The healthy-looking tick returns early from advance(); it still has to end the run.
    const final = walkGateway((index) => (index === 0 || index === 2 ? 'lost' : 'ok'), 3, {
      wanUpWhenOk: true,
    })
    expect(final.ladder.externalRestartAt ?? null).toBeNull()
    expect(final.ladder.gatewayLostAt).toBe(START + (12 + 2 * 15) * 1000)
  })

  test('an open outage row does not hold a run open past a tick that measured the gateway up', () => {
    const readings = ['lost', 'lost', 'ok', 'lost'] as const
    const final = walkGateway((index) => readings[index] ?? 'ok', 4, { lingeringOutageRow: true })
    expect(final.ladder.externalRestartAt ?? null).toBeNull()
  })

  test('a stale record is not evidence about the gateway', () => {
    const final = walkGateway(() => 'ok', 6, { staleRecordShowsGatewayDown: true })
    expect(final.ladder.externalRestartAt ?? null).toBeNull()
  })

  test('no action and an unbroken gateway is the line fixing itself', () => {
    // Reconnect refused and nothing else disturbed: nobody ended it but the line.
    const { closedTick } = replay({ manualRestart: false })
    expect(closedTick?.out.closed?.endedBy).toBe('self')
    expect(closedTick?.out.note).toContain('recovered on its own')
  })
})

describe('attributing a recovery', () => {
  const base = ledger({
    ladder: {
      outageKey: 'wan:1',
      t0: 1,
      rung: 'reconnect',
      settleUntil: null,
      announcedAt: null,
    },
  })
  const restarted = { ...base, ladder: { ...base.ladder, externalRestartAt: 1_000 } }

  test('a remembered restart is external; without one the line fixed itself', () => {
    expect(attribute(base).endedBy).toBe('self')
    expect(attribute(restarted)).toEqual({ endedBy: 'external', externalAt: 1_000 })
  })

  test('an action that reached the line outranks a gateway that went away', () => {
    const acted = {
      ...restarted,
      actions: [
        {
          ts: 5,
          kind: 'reboot' as const,
          outageKey: 'wan:1',
          outcome: 'unknown' as const,
        },
      ],
    }
    expect(attribute(acted).endedBy).toBe('reboot')
  })

  test('a failed or refused action is not credited', () => {
    for (const outcome of ['failed', 'refused', 'not_executed'] as const) {
      const only = {
        ...base,
        actions: [{ ts: 5, kind: 'reconnect' as const, outageKey: 'wan:1', outcome }],
      }
      expect(attribute(only).endedBy).toBe('self')
    }
  })
})

/**
 * 2026-11-27 03:12 CET: the WAN dropped and stayed down 4 h 44 min. The
 * watchdog's reconnect at T0+185 was recorded by the router action route as
 * `api`, read as a person at the box, and the 30-minute quiet period it opened
 * held the reboot shut until the ladder exhausted by the clock and gave up on it.
 */
describe('replaying the 2026-11-27 outage', () => {
  const policy: WatchdogPolicy = { ...DEFAULT_POLICY, armed: true, rebootEnabled: true }
  const freshCarrier = { stale: false, lineStatus: 'Up', freshPollAgeS: 10 }

  interface Walked {
    fired: Array<[number, string]>
    states: Map<number, { state: string; rung: string; blockedBy: string[] }>
  }

  /** Ticks the ladder with each tick's ledger fed into the next, WAN down from T0 throughout. */
  function walkLadder(options: {
    untilS: number
    humanAtS?: number
    carrierAt?: (elapsed: number) => CarrierEvidence | null
    policy?: WatchdogPolicy
  }): Walked {
    let state = ledger({ v6: { lastUpTs: T0 - 60_000 } })
    const walked: Walked = { fired: [], states: new Map() }
    for (let elapsed = 0; elapsed <= options.untilS; elapsed += 15) {
      const now = T0 + elapsed * 1000
      const input = armedInput({
        now,
        policy: options.policy ?? policy,
        carrier: options.carrierAt?.(elapsed) ?? freshCarrier,
        ledger: state,
        record: record({
          newestSampleTs: now - 10_000,
          wanAnchors: ALL_WAN_DOWN,
          ongoingWanOutage: { startedAt: T0, cycles: Math.floor(elapsed / 30) },
        }),
        self: self({ probeTs: now, wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: 0 } }),
        heldTicks: 20,
        lastHumanInterventionTs:
          options.humanAtS !== undefined && elapsed >= options.humanAtS
            ? T0 + options.humanAtS * 1000
            : null,
      })
      const out = decide(input)
      walked.states.set(elapsed, {
        state: out.state,
        rung: out.rung,
        blockedBy: out.blockedBy,
      })
      if (out.action !== 'none') walked.fired.push([elapsed, out.action])
      state =
        out.action === 'reconnect' || out.action === 'reboot'
          ? recordOutcome(out.ledger, {
              ts: now,
              kind: out.action,
              outageKey: out.outageKey ?? `wan:${T0}`,
              outcome: 'executed',
            })
          : out.ledger
      if (out.action === 'reboot') break
    }
    return walked
  }

  test("the watchdog's own reconnect leaves no human event, and the reboot fires", () => {
    // Event 4497 (watchdog) and event 4496 (the route's own row, now stamped
    // `watchdog` too) are both machine-written.
    expect(
      newestHumanIntervention([
        { ts: T0 + 185_000, source: 'watchdog' },
        { ts: T0 + 195_000, source: 'watchdog' },
      ]),
    ).toBeNull()
    expect(walkLadder({ untilS: 1_500 }).fired).toEqual([
      [180, 'reconnect'],
      [270, 'announce'],
      [330, 'reboot'],
    ])
  })

  test('a person running a reconnect by hand still opens the quiet period', () => {
    // `make router-reconnect` carries no actor header, so the row says `api`.
    expect(newestHumanIntervention([{ ts: T0 + 195_000, source: 'api' }])).toBe(T0 + 195_000)
    expect(
      newestHumanIntervention([
        { ts: T0 + 100_000, source: 'manual' },
        { ts: T0 + 195_000, source: 'watchdog' },
        { ts: T0 + 200_000, source: 'external' },
      ]),
    ).toBe(T0 + 100_000)

    const walked = walkLadder({ untilS: 600, humanAtS: 195 })
    expect(walked.fired.some(([, action]) => action === 'reboot')).toBe(false)
    expect(walked.states.get(330)?.blockedBy).toContain('human_quiet_period')
  })

  test('a reboot held shut past exhaustion still fires once the blocker clears', () => {
    // Quiet period 195 s + 1800 s ends at T0+1995. Exhaustion is at 900.
    const walked = walkLadder({ untilS: 2_400, humanAtS: 195 })
    const reboot = walked.fired.find(([, action]) => action === 'reboot')
    expect(reboot).toBeDefined()
    expect(reboot![0]).toBeGreaterThan(1_995)
    expect(walked.fired.filter(([, action]) => action === 'escalate').length).toBe(1)
    // Between 900 s and the clear, the wait is reported as the reboot rung.
    expect(walked.states.get(1_200)).toMatchObject({
      state: 'blocked',
      rung: 'reboot',
      blockedBy: ['human_quiet_period', 'not_announced'],
    })
  })

  test('the first escalation still goes out at exhaustion while the reboot is owed', () => {
    const walked = walkLadder({ untilS: 960, humanAtS: 195 })
    expect(walked.fired.find(([, action]) => action === 'escalate')?.[0]).toBe(900)
  })

  test('a stale poll past exhaustion keeps asking for a fresh one', () => {
    const walked = walkLadder({
      untilS: 1_200,
      carrierAt: () => ({ ...freshCarrier, freshPollAgeS: 400 }),
    })
    const tick = walked.states.get(1_050)!
    expect(tick.rung).toBe('reboot')
    expect(tick.blockedBy).toEqual(expect.arrayContaining(['no_fresh_poll']))
    expect(walked.fired.some(([, action]) => action === 'reboot')).toBe(false)
  })

  test('a blocker that is policy, not timing, still escalates and never reboots', () => {
    const off = walkLadder({ untilS: 1_200, policy: { ...policy, rebootEnabled: false } })
    expect(off.states.get(1_050)?.state).toBe('exhausted')
    expect(off.fired.map(([, action]) => action)).toEqual(['reconnect', 'escalate'])
  })

  test('without write capability the exhaustion still escalates, never looping on would_reboot', () => {
    const now = T0 + 1_000_000
    const out = decide(
      armedInput({
        now,
        policy,
        capability: 'null',
        carrier: freshCarrier,
        ledger: ledger({
          v6: { lastUpTs: T0 - 60_000 },
          ladder: {
            outageKey: `wan:${T0}`,
            t0: T0,
            rung: 'reconnect',
            settleUntil: null,
            announcedAt: T0 + 270_000,
          },
        }),
        record: record({
          newestSampleTs: now - 10_000,
          wanAnchors: ALL_WAN_DOWN,
          ongoingWanOutage: { startedAt: T0, cycles: 30 },
        }),
        self: self({ probeTs: now, wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: 0 } }),
        heldTicks: 20,
      }),
    )
    expect(out.state).toBe('exhausted')
    expect(out.action).toBe('escalate')
  })

  test('the actions the watchdog sends carry the watchdog actor label', () => {
    expect(actionRequestHeaders('t')).toEqual({
      authorization: 'Bearer t',
      'x-linewatch-actor': 'watchdog',
    })
  })

  test('the reads the watchdog sends name it and carry no token', () => {
    expect(readRequestHeaders('watchdog')).toEqual({ 'x-linewatch-actor': 'watchdog' })
  })

  test('a reboot that already fired is not repeated by exhaustion', () => {
    const attempted = ledger({
      v6: { lastUpTs: T0 - 60_000 },
      actions: [{ ts: T0 + 330_000, kind: 'reboot', outageKey: `wan:${T0}`, outcome: 'unknown' }],
      ladder: {
        outageKey: `wan:${T0}`,
        t0: T0,
        rung: 'reboot',
        settleUntil: null,
        announcedAt: T0 + 270_000,
      },
    })
    const now = T0 + 1_000_000
    const out = decide(
      armedInput({
        now,
        policy,
        carrier: freshCarrier,
        ledger: attempted,
        record: record({
          newestSampleTs: now - 10_000,
          wanAnchors: ALL_WAN_DOWN,
          ongoingWanOutage: { startedAt: T0, cycles: 30 },
        }),
        self: self({ probeTs: now, wanAnchors: ALL_WAN_DOWN, v6: { target: 'v6', received: 0 } }),
        heldTicks: 20,
      }),
    )
    expect(out.state).toBe('exhausted')
    expect(out.action).toBe('escalate')
  })
})

/**
 * 2026-12-16 22:51–22:56 UTC: the router dropped its WAN for 5.5 minutes while it kept
 * answering the mini on the LAN. Every collector WAN ping was unmeasured, so the record
 * stored gateway samples only; `/api/status` still returned each WAN target's last sample,
 * and the gateway samples kept `newestSampleTs` fresh. The ladder read WAN samples from
 * before the drop as "WAN up", the watchdog's own probe disagreed, and `partial` counts
 * as healthy: no ladder opened, reconnect due at 180 s never fired.
 */
describe('a record anchor older than the stale bound is no evidence', () => {
  const STALE_WAN_AGE_MS = 300_000

  function incident(wanAgeMs: number, now: number): LadderInput {
    const input = armedInput({ now })
    const wan = (target: string) => ({ target, received: 20, ts: now - wanAgeMs })
    return {
      ...input,
      record: record({
        newestSampleTs: now - 10_000,
        gateway: { target: 'gateway', received: 20, ts: now - 10_000 },
        wanAnchors: [wan('cloudflare'), wan('google'), wan('anchor3')],
      }),
      self: self({
        probeTs: now,
        gateway: { target: 'gateway', received: 3 },
        wanAnchors: ALL_WAN_DOWN,
        v6: { target: 'cloudflare-v6', received: null },
      }),
      processStartedAt: now - 3_600_000,
    }
  }

  test('the stale WAN samples are absent, so the probe alone classifies the outage', () => {
    expect(classify(incident(STALE_WAN_AGE_MS, T0))).toBe('wan_down_v6_unknown')
  })

  test('the same samples 10 s old still disagree with the probe: partial', () => {
    expect(classify(incident(10_000, T0))).toBe('partial')
  })

  test('walked tick by tick, the reconnect rung is authorised at observeS', () => {
    const policy: WatchdogPolicy = { ...DEFAULT_POLICY, armed: true }
    let state = ledger({ v6: { lastUpTs: T0 - 60_000 } })
    let t0: number | null = null
    let firedAtS: number | null = null
    for (let tick = 0; tick < 30 && firedAtS === null; tick++) {
      const now = T0 + tick * 15_000
      const out = decide({
        ...incident(STALE_WAN_AGE_MS, now),
        policy,
        ledger: state,
        heldTicks: tick + 1,
      })
      t0 ??= out.t0 ?? null
      if (out.action === 'reconnect') firedAtS = t0 === null ? null : (now - t0) / 1000
      state = out.ledger
    }
    expect(firedAtS).toBe(DEFAULT_POLICY.observeS)
  })

  test('a stale gateway sample is no gateway reading, in either direction', () => {
    const now = T0 + 250_000
    const input = incident(STALE_WAN_AGE_MS, now)
    const staleZero = {
      ...input,
      record: record({
        ...input.record!,
        gateway: { target: 'gateway', received: 0, ts: now - STALE_WAN_AGE_MS },
        ongoingWanOutage: { startedAt: T0, cycles: 8 },
      }),
    }
    expect(classify(staleZero)).toBe('wan_down_v6_unknown')
    expect(decide(staleZero).action).toBe('reconnect')
    expect(decide(staleZero).blockedBy).not.toContain('gateway_down_record')
    const freshZero = {
      ...input,
      record: record({
        ...input.record!,
        gateway: { target: 'gateway', received: 0, ts: now - 10_000 },
        ongoingWanOutage: { startedAt: T0, cycles: 8 },
      }),
    }
    expect(classify(freshZero)).toBe('local_link_down')
    expect(decide(freshZero).blockedBy).toContain('gateway_down_record')
  })

  test('a record with no fresh WAN anchor and no measured probe has no evidence', () => {
    const input = incident(STALE_WAN_AGE_MS, T0)
    expect(classify({ ...input, self: null })).toBe('no_evidence')
  })
})

describe('the probe and the record contradicting each other', () => {
  const policy: WatchdogPolicy = { ...DEFAULT_POLICY, armed: true }

  function tickInput(now: number, state: Ledger, over: Partial<LadderInput> = {}): LadderInput {
    return {
      ...armedInput({ now }),
      policy,
      record: record({ newestSampleTs: now - 5_000 }),
      self: self({ probeTs: now, wanAnchors: ALL_WAN_DOWN }),
      ledger: state,
      heldTicks: 1,
      processStartedAt: now - 3_600_000,
      ...over,
    }
  }

  function walk(
    ticks: number,
    over: (tick: number, now: number) => Partial<LadderInput> = () => ({}),
  ) {
    let state = ledger({ v6: { lastUpTs: T0 } })
    const out: LadderOutcome[] = []
    for (let tick = 0; tick < ticks; tick++) {
      const now = T0 + tick * 15_000
      const result = decide(tickInput(now, state, { heldTicks: tick + 1, ...over(tick, now) }))
      out.push(result)
      state = result.ledger
    }
    return out
  }

  test('13 ticks of 15 s: no action, the note once at 180 s, the monitor down from then on', () => {
    const out = walk(13)
    expect(out.every((o) => o.action === 'none' && o.outageClass === 'partial')).toBe(true)
    expect(out.every((o) => o.t0 === null && o.rung === 'observe')).toBe(true)
    expect(out.every((o) => o.ledger.pending === null && o.ledger.actions.length === 0)).toBe(true)
    expect(out.every((o) => o.ledger.consecutiveActions === 0)).toBe(true)

    expect(out.map((o) => o.disagreement.event)).toEqual([...Array(12).fill(null), 'opened'])
    const opened = out[12]!.disagreement
    expect(opened.since).toBe(T0)
    expect(opened.readings.self).toEqual(ALL_WAN_DOWN)
    expect(opened.readings.record?.every((anchor) => anchor.received === 20)).toBe(true)

    const status = (o: LadderOutcome) =>
      notificationStatus({
        state: o.state,
        action: o.action,
        sourcesDisagree: o.disagreement.active,
      })
    expect(out.slice(0, 12).map(status)).toEqual(Array(12).fill('up'))
    expect(status(out[12]!)).toBe('down')
  })

  test('down on every tick until a source changes, then one closing note and up', () => {
    const agreeFrom = 16
    const out = walk(19, (tick, now) => (tick >= agreeFrom ? { self: self({ probeTs: now }) } : {}))
    const events = out.map((o) => o.disagreement.event)
    expect(events.filter((event) => event === 'opened')).toHaveLength(1)
    expect(events.filter((event) => event === 'closed')).toHaveLength(1)
    expect(events[agreeFrom]).toBe('closed')
    expect(out.slice(12, agreeFrom).every((o) => o.disagreement.active)).toBe(true)
    expect(out.slice(agreeFrom).every((o) => !o.disagreement.active)).toBe(true)
    expect(out[agreeFrom]!.disagreement.since).toBe(T0)
    expect(out[agreeFrom]!.ledger.sourcesDisagree ?? null).toBeNull()
    expect(out.every((o) => o.action === 'none')).toBe(true)
  })

  test('a disagreement that ends before observeS writes nothing, and its clock restarts', () => {
    const out = walk(20, (tick, now) => (tick === 8 ? { self: self({ probeTs: now }) } : {}))
    // Ticks 0-7 disagree, 8 agrees, 9-19 disagree again: 11 ticks = 150 s, under 180 s.
    expect(out.every((o) => o.disagreement.event === null)).toBe(true)
    expect(out.every((o) => !o.disagreement.active)).toBe(true)
    expect(out[9]!.ledger.sourcesDisagree?.since).toBe(T0 + 9 * 15_000)
  })

  test('a tick whose probe measured nothing carries the state forward, neither ending nor restarting it', () => {
    const out = walk(19, (tick, now) =>
      tick === 13
        ? {
            self: self({
              probeTs: now,
              wanAnchors: [
                { target: 'cloudflare', received: null },
                { target: 'google', received: 0 },
                { target: 'anchor3', received: 0 },
              ],
            }),
          }
        : {},
    )
    expect(out[13]!.disagreement.active).toBe(true)
    expect(out.map((o) => o.disagreement.event).filter((event) => event !== null)).toEqual([
      'opened',
    ])
    expect(out.slice(12).every((o) => o.disagreement.active)).toBe(true)
    expect(out[18]!.disagreement.since).toBe(T0)
  })

  test('an unmeasured probe against a record that now reads a loss ends it', () => {
    const out = walk(15, (tick, now) =>
      tick === 13
        ? {
            self: self({
              probeTs: now,
              wanAnchors: [{ target: 'cloudflare', received: null }, ...ALL_WAN_DOWN.slice(1)],
            }),
            record: record({
              newestSampleTs: now - 5_000,
              wanAnchors: [
                { target: 'cloudflare', received: 0 },
                { target: 'google', received: 20 },
              ],
            }),
          }
        : {},
    )
    expect(out[13]!.disagreement.event).toBe('closed')
  })

  test('an unmeasured anchor beside a gateway measured at 0 ends it', () => {
    const out = walk(15, (tick, now) =>
      tick === 13
        ? {
            self: self({
              probeTs: now,
              gateway: { target: 'gateway', received: 0 },
              wanAnchors: [{ target: 'cloudflare', received: null }, ...ALL_WAN_DOWN.slice(1)],
            }),
          }
        : {},
    )
    expect(out[13]!.disagreement.event).toBe('closed')
    expect(out[13]!.disagreement.active).toBe(false)
  })

  test('the clock survives a restart through the ledger', () => {
    const first = walk(8)
    const resumed = decide(tickInput(T0 + 12 * 15_000, first[7]!.ledger, { heldTicks: 1 }))
    expect(resumed.disagreement.event).toBe('opened')
    expect(resumed.disagreement.since).toBe(T0)
  })

  test('a stale record is no record, so there is nothing to disagree with', () => {
    const out = walk(14, (_tick, now) => ({
      record: record({
        newestSampleTs: now - 5_000,
        wanAnchors: [
          { target: 'cloudflare', received: 20, ts: now - 300_000 },
          { target: 'google', received: 20, ts: now - 300_000 },
        ],
      }),
    }))
    expect(out.every((o) => o.disagreement.event === null && !o.disagreement.active)).toBe(true)
  })

  test('an unreachable gateway outranks it: not partial, no disagreement', () => {
    const out = walk(14, (_tick, now) => ({
      self: self({
        probeTs: now,
        gateway: { target: 'gateway', received: 0 },
        wanAnchors: ALL_WAN_DOWN,
      }),
    }))
    expect(out.every((o) => o.outageClass === 'local_link_down')).toBe(true)
    expect(out.every((o) => !o.disagreement.active)).toBe(true)
  })

  test('an untrusted ledger reports no disagreement and writes nothing', () => {
    const out = decide(tickInput(T0, ledger(), { trusted: false }))
    expect(out.persist).toBe(false)
    expect(out.disagreement.active).toBe(false)
  })

  test('the message names the reason', () => {
    const message = notificationMessage({
      state: 'normal',
      outageClass: 'partial',
      action: 'none',
      note: 'healthy',
      armed: true,
      consecutiveActions: 0,
      sourcesDisagree: true,
    })
    expect(message).toContain('own probe all-down, record up')
  })
})

/**
 * The reboot is never reached before a reconnect was sent, or held by a switch or a budget.
 * Each walk is a path on which the ladder used to skip it.
 */
describe('the reconnect comes before the reboot, however the outage is met', () => {
  const at = (ticks: readonly Tick[], atS: number): Tick => ticks.find((tick) => tick.atS === atS)!
  const kinds = (ticks: readonly Tick[]) => actions(ticks).map(([, action]) => action)

  test('an outage first seen at 1000s still starts with the reconnect', () => {
    const ticks = walk({ fromS: 1_000, untilS: 1_200, at: (_, now) => wanDown(now) })
    expect(actions(ticks)).toEqual([
      [1_015, 'reconnect'],
      [1_105, 'announce'],
      // Past 900 s the page goes out during the announce lead.
      [1_120, 'escalate'],
      [1_165, 'reboot'],
    ])
  })

  test('a process one tick old pages, then reconnects before any reboot', () => {
    const ticks = walk({
      fromS: 1_000,
      untilS: 1_400,
      at: (_, now) => ({ ...wanDown(now), processStartedAt: T0 + 985_000 }),
    })
    expect(actions(ticks)).toEqual([
      [1_015, 'escalate'],
      [1_105, 'reconnect'],
      [1_195, 'announce'],
      [1_255, 'reboot'],
    ])
    // The page does not count as the reconnect having been offered.
    expect(at(ticks, 1_015).ledger.ladder.rung).toBe('observe')
    expect(at(ticks, 1_015).out.note).toContain('process_too_young')
  })

  test('a reconnect that stays blocked past 900s pages once and is never skipped', () => {
    const ticks = walk({ untilS: 1_500, at: (_, now) => ({ ...wanDown(now), canRecord: false }) })
    expect(actions(ticks)).toEqual([[900, 'escalate']])
    expect(at(ticks, 1_500).ledger.ladder.rung).toBe('observe')
    expect(at(ticks, 1_500).out).toMatchObject({ rung: 'reconnect', state: 'blocked' })
  })

  test('a budget that holds the reconnect counts as offered, and the reboot follows', () => {
    const spent = { ts: T0 - 600_000, kind: 'reconnect' as const, outageKey: 'wan:earlier' }
    const ticks = walk({
      untilS: 400,
      start: ledger({
        v6: { lastUpTs: T0 - 60_000 },
        actions: [{ ...spent, outcome: 'executed' }],
      }),
      at: (_, now) => wanDown(now),
    })
    expect(kinds(ticks)).toEqual(['announce', 'reboot'])
    expect(at(ticks, 180).ledger.ladder.rung).toBe('reconnect')
  })

  test('a stale record lends no cycle count: the reconnect waits for eight held ticks', () => {
    const ticks = walk({
      fromS: 1_000,
      untilS: 1_150,
      at: (_, now) => ({
        ...wanDown(now),
        record: { ...wanDown(now).record!, newestSampleTs: now - 300_000 },
      }),
    })
    expect(at(ticks, 1_015).out.blockedBy).toEqual(['insufficient_cycles'])
    expect(actions(ticks)).toEqual([
      [1_015, 'escalate'],
      [1_105, 'reconnect'],
    ])
  })

  test('a fresh record whose WAN samples are stale lends no cycle count either', () => {
    const input = armedInput({ heldTicks: 2 })
    const stale = ALL_WAN_DOWN.map((anchor) => ({ ...anchor, ts: input.now - 300_000 }))
    expect(decide(input).blockedBy).toEqual([])
    expect(
      decide({ ...input, record: { ...input.record!, wanAnchors: stale } }).blockedBy,
    ).toContain('insufficient_cycles')
  })

  test('one unmeasured tick while the reconnect waits does not spend it', () => {
    const ticks = walk({
      untilS: 400,
      at: (atS, now) =>
        atS === 180
          ? {
              ...wanDown(now),
              self: self({ probeTs: now, wanAnchors: [{ target: 'cloudflare', received: null }] }),
            }
          : wanDown(now),
    })
    expect(at(ticks, 180).out.blockedBy).toContain('self_unmeasured')
    expect(at(ticks, 180).ledger.ladder.rung).toBe('observe')
    expect(kinds(ticks)).toEqual(['reconnect', 'announce', 'reboot'])
  })

  test('a disarm file set at 100s and removed at 400s leaves the reconnect first', () => {
    const ticks = walk({
      untilS: 600,
      at: (atS, now) => ({ ...wanDown(now), disarmed: atS >= 100 && atS < 400 }),
    })
    expect(actions(ticks)).toEqual([
      [405, 'reconnect'],
      [495, 'announce'],
      [555, 'reboot'],
    ])
  })

  test.each([
    ['full_wan_down', wanDown],
    [
      'v4_only_down',
      (now: number): Partial<LadderInput> => ({
        record: null,
        self: self({ probeTs: now, wanAnchors: ALL_WAN_DOWN }),
      }),
    ],
  ] as const)('%s with the app dead for 1800s still pages a human once', (outageClass, down) => {
    const ticks = walk({ untilS: 1_800, at: (_, now) => down(now), appDead: () => true })
    expect(ticks[0]?.out.outageClass).toBe(outageClass)
    const escalations = ticks.filter((tick) => tick.out.action === 'escalate')
    expect(escalations).toHaveLength(1)
    expect(escalations[0]?.out.blockedBy).toEqual(['reconnect_unsent'])
    const pagedAt = escalations[0]!.atS
    const sentAt = ticks.filter((tick) => tick.out.action === 'reconnect').map((tick) => tick.atS)
    expect(sentAt.some((atS) => atS < pagedAt)).toBe(true)
    expect(sentAt.some((atS) => atS > pagedAt)).toBe(true)
    for (const tick of ticks) expect(['observe', 'reconnect']).toContain(tick.ledger.ladder.rung)
    expect(ticks.at(-1)?.ledger.ladder.rung).toBe('observe')
  })

  describe('the app is not listening when the reconnect is due', () => {
    /** No outage row, so T0 is the second tick and the reconnect comes due at 195s. */
    const v4Down = (now: number): Partial<LadderInput> => ({
      record: null,
      self: self({ probeTs: now, wanAnchors: ALL_WAN_DOWN }),
    })
    const appDead = (atS: number) => atS === 195

    test('v4_only_down: the reconnect goes out one settle window later', () => {
      const ticks = walk({ untilS: 300, at: (_, now) => v4Down(now), appDead })
      expect(ticks[0]?.out.outageClass).toBe('v4_only_down')
      expect(actions(ticks)).toEqual([
        [195, 'reconnect'],
        [285, 'reconnect'],
      ])
      const dead = at(ticks, 195).ledger
      expect(dead.pending).toBeNull()
      expect(dead.actions).toEqual([])
      expect(dead.consecutiveActions).toBe(0)
      expect(dead.ladder.settleUntil).toBe(T0 + 285_000)
      expect(at(ticks, 285).ledger.actions).toHaveLength(1)
    })

    test('full_wan_down: the unsent reconnect is not passed over for the reboot', () => {
      const ticks = walk({
        untilS: 450,
        at: (_, now) => wanDown(now),
        appDead: (atS) => atS === 180,
      })
      expect(actions(ticks)).toEqual([
        [180, 'reconnect'],
        [270, 'reconnect'],
        [360, 'announce'],
        [420, 'reboot'],
      ])
    })

    test('a second outage within the hour still gets its reconnect', () => {
      const ticks = walk({
        untilS: 900,
        at: (atS, now) => (atS >= 210 && atS < 600 ? lineUp(now) : v4Down(now)),
        appDead,
      })
      // The second outage is confirmed at 615 s.
      expect(actions(ticks)).toEqual([
        [195, 'reconnect'],
        [795, 'reconnect'],
      ])
    })
  })
})

describe('a ladder that opened while the home line was not measured', () => {
  const HOUR_S = 3_600
  const gatewayDown = (now: number): Partial<LadderInput> => ({
    record: record({
      newestSampleTs: now - 10_000,
      gateway: { target: 'gateway', received: 0 },
      wanAnchors: ALL_WAN_DOWN,
      ongoingGatewayOutage: { startedAt: T0 },
    }),
    self: self({
      probeTs: now,
      gateway: { target: 'gateway', received: 0 },
      wanAnchors: ALL_WAN_DOWN,
    }),
  })

  test('an hour away raises no rung and reads as no router restart', () => {
    const last = walk({ untilS: HOUR_S, at: (_, now) => away(now) }).at(-1)!
    expect(last.out.outageClass).toBe('off_home_line')
    expect(last.ledger.ladder.rung).toBe('observe')
    expect(last.ledger.ladder.externalRestartAt ?? null).toBeNull()
  })

  test('a null vantage still counts as gateway loss, as in a real router reboot', () => {
    const ticks = walk({
      untilS: 60,
      at: (_, now) => ({
        ...gatewayDown(now),
        self: { ...gatewayDown(now).self!, onHomeLine: null },
      }),
    })
    expect(ticks.at(-1)?.ledger.ladder.externalRestartAt).toBe(T0 + 15_000)
  })

  test('a dead WAN after it gets its own clock, no early page and its own duration', () => {
    const start = T0 + HOUR_S * 1000
    const ticks = walk({
      untilS: HOUR_S + 400,
      at: (atS, now) => {
        if (atS < HOUR_S) return away(now)
        return atS < HOUR_S + 240 ? wanDown(now, start) : lineUp(now)
      },
    })
    expect(actions(ticks)).toEqual([[HOUR_S + 180, 'reconnect']])
    expect(ticks.find((tick) => tick.out.closed !== null)?.out.closed).toMatchObject({
      outageKey: `wan:${start}`,
      outageClass: 'full_wan_down',
      t0: start,
      durationS: 240,
      endedBy: 'reconnect',
    })
  })

  test.each([0, null] as const)(
    'a WAN row opened while away (vantage %s) dates nothing before the return',
    (vantage) => {
      // Every anchor on the other uplink is lost, so the WAN row opens at T0 and never closes.
      const ticks = walk({
        untilS: HOUR_S + 400,
        at: (atS, now) => {
          if (atS < HOUR_S) {
            const { record: stored, self: own } = away(now)
            return {
              record: {
                ...stored!,
                wanAnchors: ALL_WAN_DOWN,
                ongoingWanOutage: { startedAt: T0, cycles: Math.floor(atS / 30) },
              },
              self: { ...own!, wanAnchors: ALL_WAN_DOWN, onHomeLine: vantage },
            }
          }
          return atS < HOUR_S + 240 ? wanDown(now, T0) : lineUp(now)
        },
      })
      const start = T0 + HOUR_S * 1000
      expect(actions(ticks)).toEqual([[HOUR_S + 180, 'reconnect']])
      expect(ticks.find((tick) => tick.out.closed !== null)?.out.closed).toMatchObject({
        outageKey: `wan:${start}`,
        t0: start,
        durationS: 240,
      })
    },
  )

  test('a dead gateway after it pages 900s later, not at once, and is noted as itself', () => {
    const ticks = walk({
      untilS: HOUR_S + 1_100,
      at: (atS, now) => {
        if (atS < HOUR_S) return away(now)
        return atS < HOUR_S + 1_000 ? gatewayDown(now) : lineUp(now)
      },
    })
    // Confirmed on the second tick, which is the new T0: the gateway row is as old as the time away.
    expect(actions(ticks)).toEqual([[HOUR_S + 15 + 900, 'escalate']])
    expect(ticks.find((tick) => tick.out.closed !== null)?.out.closed).toMatchObject({
      outageClass: 'local_link_down',
      t0: T0 + (HOUR_S + 15) * 1000,
    })
  })

  test('an unconfirmed class does not restart it', () => {
    const ticks = walk({
      untilS: 330,
      at: (atS, now) => (atS === 300 ? wanDown(now, now) : away(now)),
    })
    expect(ticks.at(-1)?.ledger.ladder.t0).toBe(ticks[1]?.ledger.ladder.t0 ?? null)
    expect(ticks.at(-1)?.ledger.ladder.outageClass).toBe('off_home_line')
  })

  test('a ledger with a t0 and a rung but no class keeps both', () => {
    const old = rebootDue().ledger
    expect(old.ladder.outageClass).toBeUndefined()
    const out = decide({ ...rebootDue(), ledger: old })
    expect(out.ledger.ladder).toMatchObject({ t0: T0, outageKey: `wan:${T0}` })
    expect(out.t0).toBe(T0)
    expect(out.action).toBe('announce')
  })
})

/** The monitor notifies only after several downs in a row, so one down tick tells nobody. */
describe('a call for a human lasts until the outage ends', () => {
  /** What the runner pushes for this tick. */
  const push = (tick: Tick, disarmed: boolean) =>
    watchdogNotification({ outcome: tick.out, ledger: tick.ledger, armed: true, disarmed })

  test.each([
    ['a reconnect that was never sent', true],
    ['an exhausted ladder', false],
  ])('%s: down from the escalation to the close, then up', (_, appDead) => {
    const ticks = walk({
      untilS: 1_800,
      // The reboot switched off: with it on, the second action latches before the ladder is out.
      at: (atS, now) => ({
        ...(atS < 1_200 ? wanDown(now) : lineUp(now)),
        policy: { ...DEFAULT_POLICY, armed: true, rebootEnabled: appDead },
      }),
      appDead: () => appDead,
    })
    const pagedAt = ticks.find((tick) => tick.out.action === 'escalate')!.atS
    const closedAt = ticks.find((tick) => tick.out.closed !== null)!.atS
    expect(closedAt).toBeGreaterThan(1_200)

    for (const tick of ticks) {
      const standing = tick.atS >= pagedAt && tick.atS < closedAt
      const { status, msg } = push(tick, false)
      expect([tick.atS, status]).toEqual([tick.atS, standing ? 'down' : 'up'])
      expect([tick.atS, msg.startsWith('needs a human · ')]).toEqual([tick.atS, standing])
    }
    // The disarm file there: a human has it. The tick that escalated was decided without it.
    for (const tick of ticks.filter((other) => other.atS > pagedAt)) {
      expect([tick.atS, push(tick, true).status]).toEqual([tick.atS, 'up'])
    }
  })

  test.each([
    ['a reconnect that was never sent', true],
    ['an exhausted ladder', false],
  ])('%s: a second outage inside the quiet period is called too', (_, appDead) => {
    const secondAtS = 1_500
    const ticks = walk({
      untilS: 3_000,
      // The reboot switched off, as above: with it on the watchdog latches and reads down anyway.
      at: (atS, now) => ({
        ...(atS < 1_200
          ? wanDown(now)
          : atS < secondAtS || atS >= 2_700
            ? lineUp(now)
            : wanDown(now, T0 + secondAtS * 1000)),
        policy: { ...DEFAULT_POLICY, armed: true, rebootEnabled: appDead },
      }),
      appDead: () => appDead,
    })
    const pagedAt = ticks.filter((tick) => tick.out.action === 'escalate').map((tick) => tick.atS)
    const closedAt = ticks.filter((tick) => tick.out.closed !== null).map((tick) => tick.atS)
    expect(pagedAt).toHaveLength(2)
    expect(closedAt).toHaveLength(2)
    expect(pagedAt[1]).toBe(secondAtS + DEFAULT_POLICY.exhaustAtS)
    expect(pagedAt[1]! - pagedAt[0]!).toBeLessThan(DEFAULT_POLICY.escalationQuietS)

    for (const tick of ticks) {
      const standing = pagedAt.some(
        (from, index) => tick.atS >= from && tick.atS < closedAt[index]!,
      )
      expect([tick.atS, push(tick, false).status]).toEqual([tick.atS, standing ? 'down' : 'up'])
    }
  })

  test('an escalation from an earlier ladder does not count', () => {
    const open = ledger().ladder
    expect(escalationStands({ ladder: { ...open, t0: T0 }, lastEscalationTs: T0 - 1 }, false)).toBe(
      false,
    )
  })
})
