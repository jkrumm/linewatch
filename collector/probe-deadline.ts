/**
 * Deadlines for the probe's own waits (collector/AGENTS.md: every external call
 * needs its own deadline). A `ping` or a cycle that never returns holds the
 * probe loop forever, and nothing fails: the collector just stops recording.
 *
 * Dependency-free like the rest of collector/.
 */

/** Slack past a ping's nominal run for process start and scheduling. */
const PING_SLACK_MS = 2_000

/**
 * Upper bound for one `ping -c count -i interval -W waitMs` run: the sends take
 * count × interval, the last reply may take up to waitMs, and the slack covers
 * the rest. A run past this is wedged, not slow.
 */
export function pingDeadlineMs(count: number, intervalS: number, waitMs: number): number {
  return Math.ceil(count * intervalS * 1000 + waitMs + PING_SLACK_MS)
}

export type Deadlined<T> = { done: true; value: T } | { done: false }

/**
 * Settle `run` or give up after `deadlineMs`. Giving up aborts the signal
 * `run` was given, so the abandoned work can see it has been dropped and must
 * not touch state the next run now owns; `run` must check the signal after
 * each await before doing that. The caller bounds whatever `run` spawns. A late
 * failure of the abandoned work is swallowed, not raised as an unhandled rejection.
 */
export async function withDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  deadlineMs: number,
): Promise<Deadlined<T>> {
  const abandon = new AbortController()
  const work = run(abandon.signal)
  work.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<Deadlined<T>>((resolve) => {
    timer = setTimeout(() => {
      abandon.abort()
      resolve({ done: false })
    }, deadlineMs)
  })
  try {
    const settled = work.then((value): Deadlined<T> => ({ done: true, value }))
    return await Promise.race([settled, expired])
  } finally {
    clearTimeout(timer)
  }
}
