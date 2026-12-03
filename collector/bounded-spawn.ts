/**
 * Run a subprocess with a hard deadline.
 *
 * Every external call in the pushers needs a bound, because a hang does not
 * fail — it holds the loop (watchdog) or the launchd slot (heartbeat) forever,
 * and the monitor that depends on it goes silent with nothing to restart it.
 * `ping` is the one that matters: `-c N -i S` bounds a *healthy* run, not one
 * wedged in the kernel or a resolver.
 *
 * On deadline the child is SIGKILLed (a wedged ping ignores SIGTERM often
 * enough that asking nicely is not a bound) and the result says so, so the
 * caller can treat the check as failed instead of as an empty success.
 *
 * Dependency-free like the rest of collector/.
 */
export interface BoundedResult {
  stdout: string
  timedOut: boolean
  /** Settles when the child has exited. After a timeout it can stay pending: a child stuck in the kernel is never reaped. */
  reaped: Promise<number>
}

export async function spawnBounded(args: string[], timeoutMs: number): Promise<BoundedResult> {
  // `stderr: 'ignore'` rather than 'pipe': an unread pipe can wedge a chatty
  // child, and nothing here reads it.
  const proc = Bun.spawn(args, { stdout: 'pipe', stderr: 'ignore' })
  // Past the deadline the output is abandoned, not awaited: a grandchild that
  // inherited stdout keeps the pipe open after the kill, and a child stuck in
  // the kernel never exits, so neither the pipe nor exited may be waited on.
  const finished: Promise<BoundedResult> = Promise.all([
    new Response(proc.stdout).text(),
    proc.exited,
  ]).then(([stdout]) => ({ stdout, timedOut: false, reaped: proc.exited }))
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<BoundedResult>((resolve) => {
    timer = setTimeout(() => {
      proc.kill('SIGKILL')
      resolve({ stdout: '', timedOut: true, reaped: proc.exited })
    }, timeoutMs)
  })
  try {
    return await Promise.race([finished, deadline])
  } finally {
    clearTimeout(timer)
  }
}
