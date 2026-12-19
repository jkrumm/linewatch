/**
 * The decision half of `make deploy`: switch the launchd job from the plist it runs to the next
 * release's, and put the old plist back when the new release never proves it serves. The launchd,
 * HTTP and lsof side is injected (scripts/deploy.ts), so the rollback is testable without touching
 * the live job.
 */

/** What a plist says should be serving: where the process runs, and the sha `/health` must report. */
export interface ServeTarget {
  dir: string
  /** Null for a plist rendered before releases existed: its `/health` reports no sha. */
  sha: string | null
}

export interface ServicePorts {
  /** The installed plist's text, or null when the job was never installed. */
  currentPlist(): string | null
  /** Unload the job and wait until its port is free. */
  stop(): Promise<void>
  /** Install this plist and load the job. */
  start(plist: string): Promise<void>
  /** One look at the running service: null when it serves the target, else why not. */
  probe(target: ServeTarget): Promise<string | null>
  sleep(ms: number): Promise<void>
  now(): number
  log(line: string): void
}

export interface SwitchOptions {
  /**
   * How long a started release has to prove itself. It bounds the gap of a failed deploy too, and
   * has to stay well under the heartbeat's 60 s cadence: one run in the gap pushes one `down`,
   * which `Home Line - Push` (maxretries 1) holds as pending; two in a row would alert.
   */
  healthWaitMs: number
  pollMs: number
}

export type SwitchResult =
  | { status: 'unchanged' }
  | { status: 'switched'; gapMs: number }
  | { status: 'rolled_back'; reason: string; gapMs: number }
  | { status: 'down'; reason: string }

function plistString(plist: string, key: string): string | null {
  const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)
  return match?.[1] ?? null
}

export function targetOfPlist(plist: string): ServeTarget {
  const dir = plistString(plist, 'WorkingDirectory')
  if (dir === null) throw new Error('the plist names no WorkingDirectory')
  return { dir, sha: plistString(plist, 'LINEWATCH_SHA') }
}

export function databaseOfPlist(plist: string): string {
  const path = plistString(plist, 'LINEWATCH_DB')
  if (path === null) throw new Error('the plist names no LINEWATCH_DB')
  return path
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

async function waitServing(
  ports: ServicePorts,
  target: ServeTarget,
  options: SwitchOptions,
): Promise<string | null> {
  const deadline = ports.now() + options.healthWaitMs
  for (;;) {
    const why = await ports.probe(target)
    if (why === null || ports.now() >= deadline) return why
    await ports.sleep(options.pollMs)
  }
}

/** Start a plist and wait for it. A start that throws fails unless the target serves anyway. */
async function startAndWait(
  ports: ServicePorts,
  plist: string,
  options: SwitchOptions,
): Promise<string | null> {
  const target = targetOfPlist(plist)
  try {
    await ports.start(plist)
  } catch (err) {
    // A job that never unloaded refuses a second bootstrap and may still serve this target.
    return (await ports.probe(target)) === null ? null : message(err)
  }
  return waitServing(ports, target, options)
}

export async function switchRelease(
  ports: ServicePorts,
  nextPlist: string,
  options: SwitchOptions,
): Promise<SwitchResult> {
  const previousPlist = ports.currentPlist()
  const next = targetOfPlist(nextPlist)

  // Already serving exactly this: no restart, so a repeated deploy costs no gap.
  if (previousPlist === nextPlist && (await ports.probe(next)) === null) {
    return { status: 'unchanged' }
  }

  const began = ports.now()
  // A stop can fail after the job is already unloaded, so it never throws past here: the next
  // release is not started, and the rollback below restores the previous one and says what serves.
  const stopFailure = await ports.stop().then(() => null, message)
  const failure = stopFailure ?? (await startAndWait(ports, nextPlist, options))
  if (failure === null) return { status: 'switched', gapMs: ports.now() - began }

  ports.log(`the new release does not serve: ${failure}`)
  if (previousPlist === null) {
    await ports.stop().catch((err: unknown) => ports.log(message(err)))
    return { status: 'down', reason: `${failure} (nothing was installed before)` }
  }

  ports.log(`rolling back to ${targetOfPlist(previousPlist).dir}`)
  // A stop that fails here must not skip the rollback: the start and its probe give the verdict.
  // Not tried again after the first stop already failed: each try waits 20 s of the gap.
  if (stopFailure === null) await ports.stop().catch((err: unknown) => ports.log(message(err)))
  const rollbackFailure = await startAndWait(ports, previousPlist, options)
  if (rollbackFailure !== null) {
    return { status: 'down', reason: `${failure}; the rollback does not serve: ${rollbackFailure}` }
  }
  return { status: 'rolled_back', reason: failure, gapMs: ports.now() - began }
}

/** The entries of the releases directory to delete: everything but the directories still needed. */
export function releasesToPrune(entries: string[], keep: string[]): string[] {
  return entries.filter((entry) => !keep.includes(entry))
}

/** Homebrew's bun: the binary every linewatch plist runs, whatever PATH the install ran under. */
export const HOMEBREW_BUN = '/opt/homebrew/bin/bun'

/**
 * The bun a plist names. Homebrew's when it is installed; else the bun on PATH; else this process's.
 * PATH alone is wrong: an install bakes the first `bun` its shell finds, and a factory lead's PATH
 * finds ~/.bun/bin/bun first.
 */
export function bunForPlist(
  exists: (path: string) => boolean,
  onPath: string | null,
  self: string,
): string {
  if (exists(HOMEBREW_BUN)) return HOMEBREW_BUN
  return onPath ?? self
}
