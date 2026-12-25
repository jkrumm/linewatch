/**
 * The I/O judgements of the watchdog runner, apart from the runner: how a backlog
 * is drained, what a failed read leaves standing, and what an action request that
 * did not answer 200 means for the ledger.
 *
 * Separate from `watchdog.ts` because that file is a daemon: importing it starts it.
 */
import type { LedgerOutcome } from './watchdog-ladder.js'

/** Both sides of an action request: a login, a read and up to two writes, each its own request. */
export const ACTION_TIMEOUT_MS = 30_000

/**
 * Per tick, for either spool. The budget is checked before each message, so a
 * drain ends at most one message timeout past it. With the slowest evidence
 * (10 s), an action (30 s) and the live push behind it, a tick stays under its
 * 120 s deadline whatever the backlog.
 */
export const NOTIFY_DRAIN = { maxEntries: 20, budgetMs: 15_000 } as const
export const EVENT_DRAIN = { maxEntries: 50, budgetMs: 10_000 } as const

export interface DrainResult {
  /** The far side refused a message; the rest was not tried. */
  failed: boolean
  remaining: number
}

/**
 * Send the oldest entries in order, saving what is left after each one, so a
 * process that dies mid-drain does not start again on the same backlog.
 */
export async function drainBacklog<T>(options: {
  entries: readonly T[]
  send: (entry: T) => Promise<boolean>
  save: (rest: T[]) => void
  maxEntries: number
  budgetMs: number
  clock?: () => number
}): Promise<DrainResult> {
  const { entries, send, save, maxEntries, budgetMs, clock = Date.now } = options
  const startedAt = clock()
  for (const [index, entry] of entries.entries()) {
    const remaining = entries.length - index
    if (index >= maxEntries || clock() - startedAt >= budgetMs) return { failed: false, remaining }
    if (!(await send(entry))) return { failed: true, remaining }
    save(entries.slice(index + 1))
  }
  return { failed: false, remaining: 0 }
}

/**
 * One notification round: the backlog first, then the live message. It goes out
 * only when nothing older is left, else it queues behind: a live "up" sent ahead
 * of spooled downs would recover the monitor just to turn it down again.
 */
export async function deliverNotification<T>(options: {
  live: T
  backlog: readonly T[]
  send: (entry: T) => Promise<boolean>
  save: (rest: T[]) => void
  /** `false` when the spool refused the entry. */
  append: (entry: T) => boolean
  maxEntries: number
  budgetMs: number
  clock?: () => number
}): Promise<{ retained: number; refused: boolean }> {
  const { live, backlog, send, append, ...drain } = options
  const drained = await drainBacklog({ entries: backlog, send, ...drain })
  const retained = drained.failed ? 0 : drained.remaining
  if (!drained.failed && drained.remaining === 0 && (await send(live)))
    return { retained, refused: false }
  return { retained, refused: !append(live) }
}

/**
 * The last value that was actually read. A failed read (`null`) answers with it
 * instead of a default, because a default here is a claim: "no write capability"
 * spends the reconnect rung on a shadow action, "nobody at the router" lifts the
 * human quiet period. `onChange` fires when reads start or stop failing, not on
 * every failure.
 */
export function keepLastRead<T>(
  initial: T,
  onChange: (failing: boolean) => void = () => {},
): (read: { value: T } | null) => T {
  let last = initial
  let failing = false
  return (read) => {
    if ((read === null) !== failing) {
      failing = read === null
      onChange(failing)
    }
    if (read !== null) last = read.value
    return last
  }
}

export interface ActionAnswer {
  ok: boolean
  capability: 'live' | 'null'
  outcome: LedgerOutcome
  detail: string
  steps: unknown[]
  /** The connection was refused, so the request never left: no attempt, not even a declined one. */
  notListening?: boolean
}

/**
 * An action route that answered, but not with 200. 403 is the capability switch:
 * nothing was sent, and calling it `failed` would count it against the latch.
 * Anything else may have come after a write, so it counts.
 */
export function answerFromStatus(status: number): ActionAnswer {
  const switchedOff = status === 403
  return {
    ok: false,
    capability: switchedOff ? 'null' : 'live',
    outcome: switchedOff ? 'not_executed' : 'failed',
    detail: `HTTP ${status}`,
    steps: [],
  }
}

/**
 * An action request that threw. A refused connection never carried the request,
 * so nothing was sent and `notListening` says so. A timeout or a socket lost afterwards is `unknown`, which
 * counts against the latch: the line may have been touched, and for a reboot
 * silence is the expected shape of success.
 */
export function answerFromError(error: unknown): ActionAnswer {
  const refused = error instanceof Error && 'code' in error && error.code === 'ECONNREFUSED'
  return {
    ok: false,
    capability: 'live',
    outcome: refused ? 'not_executed' : 'unknown',
    detail: `${refused ? 'the API is not listening, nothing was sent' : 'no answer'}: ${error instanceof Error ? error.message : String(error)}`,
    steps: [],
    notListening: refused,
  }
}
