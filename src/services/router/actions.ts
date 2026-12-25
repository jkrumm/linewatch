import {
  RouterClient,
  RouterSessionLostError,
  RouterUnreachableError,
  type RouterActionIntent,
} from './client.js'
import { runExclusive } from './lock.js'
import { parseLiveWan, type LiveWan } from './parse.js'
import type { RouterRow } from './redact.js'

/**
 * The only place in this codebase that writes to the router.
 *
 * Everything else — the poller, the range routes, the whole `GET /api/router`
 * surface — is read-only, and that invariant is worth keeping legible: it is now
 * "the poller stays read-only; writes live in this module, off by default",
 * rather than "nothing here can write".
 *
 * ## Why the surface is this narrow
 *
 * `/js/gdprProxy.js` sends every verb to one URL with the verb inside an
 * AES-encrypted body, so a factory reset and a line-statistics read are
 * indistinguishable to anything on the network. The distinction can only be
 * enforced in code, so it is enforced three times over: the intent union in
 * `client.ts` (no OID crosses a boundary), the frozen whitelist asserted at the
 * send site, and this module exposing zero-argument named methods with no
 * `performAction(oid)` anywhere. `make` targets take no OID parameter either.
 *
 * ## Why `reconnect` reads the router before it acts
 *
 * The stack and the verb are properties of the live connection and must not be
 * hardcoded or configured. `DEV2_ADT_WAN`'s live instance is stack `3,0,0,0,0,0`
 * on this line while `DEV2_IP_INTF`'s `ppp0` is stack 4 — using the interface's
 * stack addresses the wrong object — and the verb depends on `connType`, which
 * decides between a PPP bounce and a DHCP renew. Both are read fresh, from the
 * same session the action goes out on, and an unrecognised `connType` is a
 * refusal rather than a guess.
 *
 * ## What a reconnect actually costs, stated because it is easy to under-sell
 *
 * A re-dial changes the public IPv4 address and can change the delegated IPv6
 * prefix, which invalidates every LAN device's global address. On this line IPv4
 * is carried over DS-Lite, so the v6 session is the one being bounced and the v4
 * softwire rides on top of it — meaning a "reconnect to fix IPv4" breaks IPv6
 * for the whole house on the way.
 *
 * And on the 2026-08-01 incident it would not have helped. The router performed
 * this exact teardown itself, unprompted, at 10:09:38: `ppp0`'s counters reset
 * from 29.4 GB to zero, and twenty-three seconds later it had moved no bytes in
 * either direction while all three WAN anchors stayed at 100% loss for a further
 * 18.5 minutes. The rung survives because a wedge that a PPP bounce *does* clear
 * is a plausible different failure and it is far cheaper than a reboot — not
 * because it is the fix for that one.
 */

type ActionKind = 'reconnect' | 'reboot'

export interface ActionResult {
  ok: boolean
  /** `live` = it was sent. `null` = the executor is not wired to the router at all. */
  capability: 'live' | 'null'
  /**
   * `executed` | `failed` | `not_executed` | `refused` | `unknown`.
   *
   * `unknown` exists for the reboot and only the reboot: the device stops
   * answering because it is rebooting, so the verb going out successfully and
   * the transport dying are the same observation. Reporting that as `executed`
   * would claim knowledge this process does not have, and as `failed` would
   * claim the opposite. Whether it worked is a question for the record over the
   * next few minutes, not for the reply.
   */
  outcome: 'executed' | 'failed' | 'not_executed' | 'refused' | 'unknown'
  /** The operations sent, in order, with what the router answered. */
  steps: Array<{
    oid: string
    ok: boolean
    errorcode: string | null
    httpStatus: number | null
  }>
  /** The connection state read immediately before acting — the pre-action snapshot. */
  before: LiveWan | null
  detail: string
}

export interface RouterActionExecutor {
  readonly capability: 'live' | 'null'
  reconnect(): Promise<ActionResult>
  reboot(): Promise<ActionResult>
}

/**
 * Ships first and stays the default. It logs, returns `not_executed`, and lets
 * the entire path — route, auth, rate limit, pre-action snapshot, intervention
 * record, and eventually the watchdog ladder above it — be exercised end to end
 * against the real router without ever writing to it. That is how the thresholds
 * get validated before they can cost anything.
 */
export class NullExecutor implements RouterActionExecutor {
  readonly capability = 'null' as const

  private result(kind: ActionKind): ActionResult {
    console.log(`[router] would ${kind} — LINEWATCH_ROUTER_WRITE is not enabled, nothing was sent`)
    return {
      ok: true,
      capability: 'null',
      outcome: 'not_executed',
      steps: [],
      before: null,
      detail: `would ${kind}; the write capability is not enabled`,
    }
  }

  reconnect(): Promise<ActionResult> {
    return Promise.resolve(this.result('reconnect'))
  }

  reboot(): Promise<ActionResult> {
    return Promise.resolve(this.result('reboot'))
  }
}

/**
 * `connType` → the intents that re-dial it, exactly as the firmware's own WAN
 * page branches. A type not in here is refused: guessing a verb against a
 * connection whose kind is not understood is how a "reconnect" becomes
 * something else.
 */
const RECONNECT_PLAN: Readonly<Record<string, readonly RouterActionIntent[]>> = Object.freeze({
  PPPoE: ['ppp_disconnect', 'ppp_connect'],
  PPPoA: ['ppp_disconnect', 'ppp_connect'],
  IPoA: ['ppp_disconnect', 'ppp_connect'],
  StaticIP: ['ppp_disconnect', 'ppp_connect'],
  DHCP: ['dhcp_renew'],
})

/**
 * The connection the record last saw, from the newest `router_wan_sample`. It
 * is a *selector*, never an address: the stack that goes out is the live row's,
 * and the row is only acted on when its name and stack both equal these.
 */
export interface KnownWan {
  name: string | null
  stack: string | null
}

/** Between the disconnect and the connect. The firmware's own page reloads 1.5 s after a click. */
const STEP_SPACING_MS = 1_500

/**
 * The root of the router's object tree. A reboot addresses the device itself,
 * so unlike a WAN instance's stack this is structural and cannot drift.
 * Confirmed against the live device: `DEV2_SYS_CFG` has exactly one instance
 * and carries this stack.
 */
const DEVICE_STACK = '0,0,0,0,0,0'

type KnownWanPick = { wan: LiveWan; reason?: never } | { wan: null; reason: string }

/**
 * The fallback row when no instance is connected: exactly one row whose connType
 * has a reconnect plan, with a stack, and whose name and stack both equal the
 * last stored connection. Zero or several is a refusal — no guessing. Parsed
 * through `parseLiveWan` on that single row, so the poller's semantics stay
 * untouched.
 */
function pickKnownWan(rows: readonly RouterRow[], known: KnownWan | null): KnownWanPick {
  const none = 'the router reports no connected WAN instance — nothing was sent'
  if (known === null || known.name === null || known.stack === null) {
    return { wan: null, reason: `${none} (and no known connection to fall back to)` }
  }
  const matches = rows.filter(
    (row) =>
      row['name'] === known.name &&
      row['stack'] === known.stack &&
      typeof row['connType'] === 'string' &&
      Object.hasOwn(RECONNECT_PLAN, row['connType']),
  )
  if (matches.length !== 1) {
    return {
      wan: null,
      reason: `${none}; ${matches.length} rows match the last known connection — refusing to guess`,
    }
  }
  const wan = parseLiveWan(matches, { previousName: known.name })
  if (wan === null) return { wan: null, reason: `${none} (the matching row did not parse)` }
  return { wan }
}

export class LiveExecutor implements RouterActionExecutor {
  readonly capability = 'live' as const

  constructor(
    private readonly client: RouterClient,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
    private readonly lastKnownWan: () => KnownWan | null = () => null,
  ) {}

  /** Serialised against the poller: both log in, and a login evicts the other's session. */
  reconnect(): Promise<ActionResult> {
    return runExclusive(() => this.doReconnect())
  }

  reboot(): Promise<ActionResult> {
    return runExclusive(() => this.doReboot())
  }

  private async doReconnect(): Promise<ActionResult> {
    // The pre-action snapshot is a precondition, not a nicety. It supplies the
    // stack and the verb, and it is the only record of what the connection
    // looked like before the action — which the action then destroys, since a
    // re-dial resets the session uptime and the interface byte counters that
    // diagnose everything downstream of it.
    // Deliberately without the poller's `previousName` continuity fallback: a
    // name alone carries no stack and no connType check. When the router reports
    // every instance disconnected — the PPPoE session down while the line stays
    // up, which is the wedge this rung exists for and refused it in 2 of 2 real
    // outages — `pickKnownWan` takes the one row that is, by name AND stack, the
    // connection the record last saw. Anything less exact is a refusal.
    const snapshot = await this.readBeforeWrite()
    if (snapshot.rows === null) return this.refused('reconnect', null, snapshot.reason)
    const { rows } = snapshot
    let wan = parseLiveWan(rows)
    let selection = 'selected by connection status'
    if (wan === null) {
      const known = pickKnownWan(rows, this.lastKnownWan())
      if (known.wan === null) return this.refused('reconnect', null, known.reason)
      wan = known.wan
      selection = 'no instance connected — selected by the last known connection (name and stack)'
    }
    // A connected instance with no stack is a refusal, never a cue to look elsewhere.
    if (wan.stack === null) {
      return this.refused(
        'reconnect',
        wan,
        'the connected WAN instance has no stack — nothing was sent',
      )
    }

    const plan = wan.connType === null ? undefined : RECONNECT_PLAN[wan.connType]
    if (plan === undefined) {
      return this.refused(
        'reconnect',
        wan,
        `unrecognised connType ${JSON.stringify(wan.connType)} — refusing to guess a reconnect verb`,
      )
    }

    const steps: ActionResult['steps'] = []
    for (const [index, intent] of plan.entries()) {
      if (index > 0) await this.sleep(STEP_SPACING_MS)
      let response
      try {
        response = await this.client.sendAction({ intent, stack: wan.stack })
      } catch (error) {
        // Partial steps are the record: the disconnect may have gone out and the
        // connect never did, which is a state someone must be able to see. The
        // failed step has no answer to record, so the detail carries it.
        const message = error instanceof Error ? error.message : String(error)
        return {
          ok: false,
          capability: 'live',
          outcome: 'failed',
          steps,
          before: wan,
          detail: `reconnect interrupted (${selection}) at ${intent} after ${steps.length} of ${plan.length} steps (${message})${steps.length > 0 ? ' — the line may be left disconnected' : ''}`,
        }
      }
      steps.push({
        oid: response.oid,
        ok: response.ok,
        errorcode: response.errorcode,
        httpStatus: response.httpStatus,
      })
      // A failed disconnect does not license firing the connect: the pair is a
      // sequence, and half of it is a state nobody asked for.
      if (!response.ok) break
    }

    const ok = steps.length === plan.length && steps.every((step) => step.ok)
    return {
      ok,
      capability: 'live',
      outcome: ok ? 'executed' : 'failed',
      steps,
      before: wan,
      detail: ok
        ? `reconnected ${wan.connType} on stack ${wan.stack}, ${selection} (${steps.map((s) => s.oid).join(' then ')})`
        : `reconnect did not complete (${selection}): ${steps.map((s) => `${s.oid}=${s.ok ? 'ok' : (s.errorcode ?? s.httpStatus ?? 'no answer')}`).join(', ')}`,
    }
  }

  /**
   * Reboots the device. The destructive rung, and the one whose result cannot
   * be read from its own reply.
   *
   * ## The name, settled from the device rather than from two pages
   *
   * This used to refuse on the grounds that the operation name was ambiguous —
   * `restart.htm` writes `ACT_OP_REBOOT`, `sysMode.htm` writes `ACT_REBOOT`.
   * There was never a disagreement: `gdprProxy.js` on this device declares
   * `var ACT_OP_REBOOT = "ACT_REBOOT"`, the same identifier-versus-value rule
   * that already cost one live request on the PPP pair. Read off the live
   * device 2026-08-01. The two factory-reset constants, plain and deep, are
   * declared two lines below it under the same naming rule — the whitelist's
   * justification made literal rather than argued. They are named here without
   * quotes on purpose: a test in this module greps every file for a quoted one.
   *
   * ## Why a wrong name is in fact distinguishable
   *
   * The other half of the old refusal was that a wrong name and a successful
   * reboot both look like silence. They do not. An OID the firmware does not
   * recognise comes back **HTTP 200 with `errorcode: 1`** — measured, on the
   * PPP identifier — because the device validates the operation before doing
   * anything with it. A reboot that goes through kills the transport instead.
   * Those are opposite observations, so:
   *
   * - `errorcode 0` → `executed`, the device acknowledged before going down.
   * - an explicit rejection (HTTP 200 with a non-zero errorcode, e.g. 1) →
   *   `failed`. Nothing rebooted.
   * - the transport dying (unreachable, or the session lost under the request),
   *   or an answer with no readable errorcode or a non-200 status → `unknown`,
   *   which is the honest answer and the expected signature of success. What
   *   actually happened is settled by the probe record over the settle window,
   *   never by this reply.
   *
   * ## Why the stack is a constant here and read fresh in `reconnect`
   *
   * A reboot addresses the device, not an instance of anything: `0,0,0,0,0,0`
   * is the root of the object tree, not an address that could drift. Confirmed
   * — `DEV2_SYS_CFG` has exactly one instance and it carries that stack. That
   * object is deliberately *not* read here, because it holds the flash MAC,
   * serial number and label MAC, and this repo does not put those in memory to
   * learn a constant it already knows.
   *
   * The pre-action snapshot still comes from `DEV2_ADT_WAN`, and is a hard
   * precondition rather than a nicety: a reboot resets showtime, zeroes every
   * byte counter and empties the host table — precisely the evidence that
   * diagnosed the 2026-08-01 incident. Failing to read it means failing to act.
   */
  private async doReboot(): Promise<ActionResult> {
    const snapshot = await this.readBeforeWrite()
    if (snapshot.rows === null) return this.refused('reboot', null, snapshot.reason)
    const { rows } = snapshot
    // Unlike `reconnect`, this needs no stack from the read — the device stack is
    // a constant — only the snapshot. A read that returned rows succeeded, and
    // every instance reporting disconnected is the wedged signature this action
    // exists for, so it must not refuse there: fall back to the first instance.
    const firstName = rows[0]?.['name']
    const wan =
      parseLiveWan(rows) ??
      (typeof firstName === 'string' ? parseLiveWan(rows, { previousName: firstName }) : null)
    if (wan === null) {
      return this.refused(
        'reboot',
        null,
        'could not read the WAN state to snapshot before rebooting — refusing to write to a control path we cannot read',
      )
    }

    let response
    try {
      response = await this.client.sendAction({
        intent: 'reboot',
        stack: DEVICE_STACK,
      })
    } catch (error) {
      // The device stopped answering. For every other operation that is a
      // failure; for this one it is what success looks like from the outside.
      if (error instanceof RouterUnreachableError || error instanceof RouterSessionLostError) {
        return {
          ok: true,
          capability: 'live',
          outcome: 'unknown',
          // Deliberately empty. A step records what the router answered, and it
          // answered nothing; naming the operation here would also be the only
          // OID literal outside client.ts, which is the boundary the whole
          // whitelist design rests on.
          steps: [],
          before: wan,
          detail: `reboot sent and the device stopped answering (${error.message}) — the expected signature of success, but only the probe record can confirm it`,
        }
      }
      throw error
    }

    // `failed` is an explicit device rejection only. A missing errorcode or a
    // non-200 answer says nothing about whether the reboot went through.
    const rejected = !response.ok && response.httpStatus === 200 && response.errorcode !== null
    const outcome = response.ok ? 'executed' : rejected ? 'failed' : 'unknown'
    return {
      ok: response.ok || outcome === 'unknown',
      capability: 'live',
      outcome,
      steps: [
        {
          oid: response.oid,
          ok: response.ok,
          errorcode: response.errorcode,
          httpStatus: response.httpStatus,
        },
      ],
      before: wan,
      detail: response.ok
        ? 'reboot acknowledged (errorcode 0) — the device is going down; expect ~130s before it answers again'
        : rejected
          ? `reboot was rejected by the device (errorcode ${response.errorcode}, HTTP 200) — nothing rebooted`
          : `reboot sent but the answer is unreadable (errorcode ${response.errorcode ?? 'none'}, HTTP ${response.httpStatus ?? 'none'}) — only the probe record can say whether it happened`,
    }
  }

  /**
   * The login and the pre-action read. Neither writes, so a failure here is a
   * refusal with its reason: thrown, it would reach the watchdog as a 500, which
   * has to count as an action that may have touched the line.
   */
  private async readBeforeWrite(): Promise<
    { rows: RouterRow[]; reason?: never } | { rows: null; reason: string }
  > {
    try {
      await this.client.startSession()
      return { rows: await this.client.read('DEV2_ADT_WAN', 'gl') }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { rows: null, reason: `failed before the first write (${message}) — nothing was sent` }
    }
  }

  private refused(kind: ActionKind, before: LiveWan | null, detail: string): ActionResult {
    console.warn(`[router] ${kind} refused — ${detail}`)
    return {
      ok: false,
      capability: 'live',
      outcome: 'refused',
      steps: [],
      before,
      detail,
    }
  }
}
