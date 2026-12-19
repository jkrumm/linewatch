#!/usr/bin/env bun
/**
 * `make deploy`: releases `origin/master`, never the working tree, from whatever checkout calls it.
 *
 *   ~/.local/share/linewatch/releases/<sha>   one export of a commit with its own node_modules
 *
 * Stage 1 (no arguments, run from the caller's checkout) fetches, builds the release beside the
 * live one and hands over to that release's own copy of this file, so the switch that runs is the
 * one being deployed even from a stale checkout. Stage 2 (`--switch <sha>`) points the launchd job
 * at the release and rolls back to the previous plist if it never serves (scripts/release-switch.ts).
 * The database is outside every release and is never moved or copied here.
 *
 * Node builtins only: this runs from a checkout that may have no node_modules.
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bunForPlist,
  databaseOfPlist,
  releasesToPrune,
  switchRelease,
  targetOfPlist,
  type ServeTarget,
  type ServicePorts,
} from './release-switch.js'

const LABEL = 'com.jkrumm.linewatch-app'
const PORT = 7731
const RELEASES = join(homedir(), '.local', 'share', 'linewatch', 'releases')
const PLIST_PATH = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
const HEALTH_URL = `http://127.0.0.1:${PORT}/health`
const DOMAIN = `gui/${process.getuid?.() ?? 501}`
const HERE = dirname(fileURLToPath(import.meta.url))

function log(line: string): void {
  console.log(`  · ${line}`)
}

function run(command: string[], cwd?: string): { ok: boolean; out: string; err: string } {
  const [bin, ...args] = command as [string, ...string[]]
  const result = spawnSync(bin, args, { cwd, encoding: 'utf-8' })
  return {
    ok: result.status === 0,
    out: (result.stdout ?? '').trim(),
    err: (result.stderr ?? result.error?.message ?? '').trim(),
  }
}

function must(command: string[], cwd?: string): string {
  const result = run(command, cwd)
  if (!result.ok) throw new Error(`${command.join(' ')} failed: ${result.err || result.out}`)
  return result.out
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Export + install into a temporary directory; the rename is what marks a release complete. */
function buildRelease(repo: string, sha: string): string {
  const dir = join(RELEASES, sha)
  if (existsSync(dir)) {
    log(`release ${sha.slice(0, 12)} already built`)
    return dir
  }
  const tmp = join(RELEASES, `.tmp-${sha}`)
  const archive = `${tmp}.tar`
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  try {
    must(['git', '-C', repo, 'archive', '--format=tar', '-o', archive, sha])
    must(['tar', '-xf', archive, '-C', tmp])
    must([process.execPath, 'install', '--frozen-lockfile', '--production'], tmp)
    renameSync(tmp, dir)
  } finally {
    rmSync(archive, { force: true })
    rmSync(tmp, { recursive: true, force: true })
  }
  log(`release built: ${dir}`)
  return dir
}

function renderPlist(releaseDir: string, sha: string): string {
  const bun = bunForPlist(existsSync, Bun.which('bun'), process.execPath)
  const template = readFileSync(join(releaseDir, 'collector', `${LABEL}.plist.template`), 'utf-8')
  const plist = template
    .replaceAll('__BUN__', bun)
    .replaceAll('__REPO_DIR__', releaseDir)
    .replaceAll('__SHA__', sha)
    .replaceAll('__HOME__', homedir())
  const lintPath = join(RELEASES, `.${sha}.plist`)
  writeFileSync(lintPath, plist)
  try {
    must(['plutil', '-lint', lintPath])
  } finally {
    rmSync(lintPath, { force: true })
  }
  if (targetOfPlist(plist).sha !== sha)
    throw new Error('the rendered plist carries no LINEWATCH_SHA')
  return plist
}

const listenerPid = () =>
  run(['lsof', '-nP', `-iTCP:${PORT}`, '-sTCP:LISTEN', '-t']).out.split('\n')[0] ?? ''

/**
 * `/health` alone proves that something answers. The kernel says what: the listener must run from
 * the target's directory and hold the record open, or it is an orphan or serves another database.
 */
async function probe(target: ServeTarget, database: string): Promise<string | null> {
  let body: { status?: unknown; version?: unknown; sha?: unknown }
  try {
    const response = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(2_000) })
    if (!response.ok) return `/health answered ${response.status}`
    body = (await response.json()) as typeof body
  } catch (err) {
    return `/health does not answer: ${err instanceof Error ? err.message : String(err)}`
  }
  if (body.status !== 'ok') return `/health status is ${String(body.status)}`
  // `version` since the lifecycle took /health over; a release from before it answers `sha`, and a
  // rollback to one has to read it still.
  const served = body.version ?? body.sha
  if (target.sha !== null && served !== target.sha) {
    return `/health reports sha ${String(served)}, not ${target.sha}`
  }
  const pid = listenerPid()
  if (pid === '') return `nothing listens on :${PORT}`
  const cwd = run(['lsof', '-a', '-p', pid, '-d', 'cwd', '-Fn'])
    .out.split('\n')
    .find((line) => line.startsWith('n'))
    ?.slice(1)
  if (cwd !== realpathSync(target.dir)) {
    return `the process on :${PORT} (pid ${pid}) runs from ${cwd ?? 'unknown'}, not ${target.dir}`
  }
  if (!run(['lsof', '-p', pid, '-Fn']).out.includes(database)) {
    return `pid ${pid} does not hold ${database} open`
  }
  return null
}

const loaded = () => run(['launchctl', 'print', `${DOMAIN}/${LABEL}`]).ok

function launchdPorts(database: string): ServicePorts {
  return {
    currentPlist: () => (existsSync(PLIST_PATH) ? readFileSync(PLIST_PATH, 'utf-8') : null),
    async stop() {
      run(['launchctl', 'bootout', `${DOMAIN}/${LABEL}`])
      for (let attempt = 0; attempt < 100; attempt++) {
        if (!loaded() && listenerPid() === '') return
        await sleep(200)
      }
      throw new Error(
        `${LABEL} is still loaded, or something still listens on :${PORT}, after 20 s`,
      )
    },
    async start(plist) {
      mkdirSync(dirname(PLIST_PATH), { recursive: true })
      writeFileSync(`${PLIST_PATH}.tmp`, plist)
      renameSync(`${PLIST_PATH}.tmp`, PLIST_PATH)
      // `enable` is cheap insurance against a launchd disabled override (Makefile install_agent).
      run(['launchctl', 'enable', `${DOMAIN}/${LABEL}`])
      // bootout returns before launchd has finished tearing the job down; a bootstrap in that
      // window fails with "Input/output error", so it is retried.
      let last = ''
      for (let attempt = 0; attempt < 6; attempt++) {
        const result = run(['launchctl', 'bootstrap', DOMAIN, PLIST_PATH])
        if (result.ok) return
        last = result.err
        await sleep(1_000)
      }
      throw new Error(`launchctl bootstrap failed: ${last}`)
    },
    probe: (target) => probe(target, database),
    sleep,
    now: () => Date.now(),
    log,
  }
}

async function switchTo(sha: string): Promise<number> {
  const releaseDir = join(RELEASES, sha)
  if (!existsSync(releaseDir)) throw new Error(`no release at ${releaseDir}`)
  const nextPlist = renderPlist(releaseDir, sha)
  const ports = launchdPorts(databaseOfPlist(nextPlist))
  const previousPlist = ports.currentPlist()
  const previousDir = previousPlist === null ? null : targetOfPlist(previousPlist).dir
  const healthWaitMs = Number(process.env['LINEWATCH_HEALTH_WAIT_S'] ?? 30) * 1000

  const result = await switchRelease(ports, nextPlist, { healthWaitMs, pollMs: 250 })

  // The live release and the one before it stay; the previous one is the rollback.
  if (result.status === 'switched') {
    const keep = [sha, ...(previousDir?.startsWith(`${RELEASES}/`) ? [basename(previousDir)] : [])]
    for (const entry of releasesToPrune(readdirSync(RELEASES), keep)) {
      rmSync(join(RELEASES, entry), { recursive: true, force: true })
    }
  }
  // A release that failed is removed, so a retry builds it again.
  if (result.status === 'rolled_back' && previousDir !== releaseDir) {
    rmSync(releaseDir, { recursive: true, force: true })
  }

  switch (result.status) {
    case 'unchanged':
      console.log(`✓ ${sha.slice(0, 12)} already serves :${PORT} — nothing restarted`)
      return 0
    case 'switched':
      console.log(
        `✓ ${sha.slice(0, 12)} serves :${PORT} (no healthy answer for ${(result.gapMs / 1000).toFixed(1)} s)`,
      )
      return 0
    case 'rolled_back':
      console.error(
        `✗ ${sha.slice(0, 12)} failed: ${result.reason}\n  the previous version serves again (gap ${(result.gapMs / 1000).toFixed(1)} s)`,
      )
      return 1
    case 'down':
      console.error(`✗ ${sha.slice(0, 12)} failed and NOTHING SERVES :${PORT}: ${result.reason}`)
      return 2
  }
}

function releaseOriginMaster(): number {
  const repo = must(['git', '-C', HERE, 'rev-parse', '--show-toplevel'])
  must(['git', '-C', repo, 'fetch', '--quiet', 'origin', 'master'])
  const sha = must(['git', '-C', repo, 'rev-parse', '--verify', 'origin/master^{commit}'])
  log(`origin/master is ${sha.slice(0, 12)}`)
  mkdirSync(RELEASES, { recursive: true })
  const dir = buildRelease(repo, sha)
  const next = join(dir, 'scripts', 'deploy.ts')
  if (!existsSync(next)) throw new Error(`${sha} has no scripts/deploy.ts`)
  return spawnSync(process.execPath, [next, '--switch', sha], { stdio: 'inherit' }).status ?? 1
}

const [flag, sha] = process.argv.slice(2)
if (flag === undefined) process.exit(releaseOriginMaster())
else if (flag === '--switch' && sha !== undefined) process.exit(await switchTo(sha))
else {
  console.error('usage: deploy.ts [--switch <sha>]')
  process.exit(64)
}
