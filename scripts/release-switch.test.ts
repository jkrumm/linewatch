import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  HOMEBREW_BUN,
  bunForPlist,
  databaseOfPlist,
  releasesToPrune,
  switchRelease,
  targetOfPlist,
  type ServeTarget,
  type ServicePorts,
} from './release-switch.js'

const plistFor = (dir: string, sha: string | null) => `<dict>
  <key>WorkingDirectory</key><string>${dir}</string>
  <key>EnvironmentVariables</key><dict>
    <key>LINEWATCH_DB</key><string>/home/x/linewatch.db</string>${
      sha === null ? '' : `\n    <key>LINEWATCH_SHA</key><string>${sha}</string>`
    }
  </dict>
</dict>`

const OLD = plistFor('/releases/old', 'old')
const NEW = plistFor('/releases/new', 'new')
const OPTIONS = { healthWaitMs: 30_000, pollMs: 250 }

/** A launchd stand-in: `healthy` names the release dirs that answer /health once started. */
function fakeService(installed: string | null, healthy: string[]) {
  const state = { plist: installed, running: installed !== null, clock: 0, stops: 0 }
  const ports: ServicePorts = {
    currentPlist: () => state.plist,
    async stop() {
      state.stops++
      state.running = false
    },
    async start(plist) {
      state.plist = plist
      state.running = true
    },
    async probe(target: ServeTarget) {
      if (!state.running || state.plist === null) return 'not running'
      const live = targetOfPlist(state.plist)
      if (live.dir !== target.dir) return `serves ${live.dir}`
      return healthy.includes(live.dir) ? null : '/health does not answer'
    },
    async sleep(ms) {
      state.clock += ms
    },
    now: () => state.clock,
    log: () => {},
  }
  return { state, ports, serving: () => (state.running ? state.plist : null) }
}

describe('switchRelease', () => {
  test('switches to a release that serves', async () => {
    const service = fakeService(OLD, ['/releases/old', '/releases/new'])
    const result = await switchRelease(service.ports, NEW, OPTIONS)
    expect(result.status).toBe('switched')
    expect(service.serving()).toBe(NEW)
  })

  test('a release that fails its health check leaves the previous version serving', async () => {
    const service = fakeService(OLD, ['/releases/old'])
    const result = await switchRelease(service.ports, NEW, OPTIONS)
    expect(result.status).toBe('rolled_back')
    expect(service.serving()).toBe(OLD)
    expect(await service.ports.probe(targetOfPlist(OLD))).toBeNull()
  })

  test('the failed deploy stays inside one heartbeat cadence', async () => {
    const service = fakeService(OLD, ['/releases/old'])
    const result = await switchRelease(service.ports, NEW, OPTIONS)
    expect(result.status === 'rolled_back' && result.gapMs).toBeLessThan(60_000)
  })

  test('a start that throws rolls back too', async () => {
    const service = fakeService(OLD, ['/releases/old'])
    const start = service.ports.start.bind(service.ports)
    service.ports.start = async (plist) => {
      if (plist === NEW) throw new Error('bootstrap failed')
      await start(plist)
    }
    const result = await switchRelease(service.ports, NEW, OPTIONS)
    expect(result).toMatchObject({ status: 'rolled_back', reason: 'bootstrap failed' })
    expect(service.serving()).toBe(OLD)
  })

  test('a first stop that fails after unloading restores the previous release', async () => {
    const service = fakeService(OLD, ['/releases/old', '/releases/new'])
    const stop = service.ports.stop.bind(service.ports)
    let calls = 0
    service.ports.stop = async () => {
      await stop()
      if (++calls === 1) throw new Error('port still busy')
    }
    const result = await switchRelease(service.ports, NEW, OPTIONS)
    expect(result).toMatchObject({ status: 'rolled_back', reason: 'port still busy' })
    expect(calls).toBe(1)
    expect(service.serving()).toBe(OLD)
  })

  test('a job that never unloads still serves the previous release', async () => {
    const service = fakeService(OLD, ['/releases/old', '/releases/new'])
    service.ports.stop = async () => {
      throw new Error('still loaded')
    }
    service.ports.start = async () => {
      service.state.plist = OLD
      throw new Error('bootstrap failed')
    }
    const result = await switchRelease(service.ports, NEW, OPTIONS)
    expect(result.status).toBe('rolled_back')
    expect(service.serving()).toBe(OLD)
  })

  test('says so when the rollback does not serve either', async () => {
    const service = fakeService(OLD, [])
    expect((await switchRelease(service.ports, NEW, OPTIONS)).status).toBe('down')
  })

  test('with nothing installed before, a failed release is left stopped', async () => {
    const service = fakeService(null, [])
    expect((await switchRelease(service.ports, NEW, OPTIONS)).status).toBe('down')
    expect(service.serving()).toBeNull()
  })

  test('does not restart a release that already serves', async () => {
    const service = fakeService(NEW, ['/releases/new'])
    expect(await switchRelease(service.ports, NEW, OPTIONS)).toEqual({ status: 'unchanged' })
    expect(service.state.stops).toBe(0)
  })

  test('restarts the same release when it is stopped', async () => {
    const service = fakeService(NEW, ['/releases/new'])
    service.state.running = false
    expect((await switchRelease(service.ports, NEW, OPTIONS)).status).toBe('switched')
  })
})

describe('plist reading', () => {
  test('a plist from before releases has no sha', () => {
    expect(targetOfPlist(plistFor('/src/linewatch', null))).toEqual({
      dir: '/src/linewatch',
      sha: null,
    })
  })

  test('the shipped template names what the deploy reads', () => {
    const template = readFileSync(
      join(import.meta.dir, '..', 'collector', 'com.jkrumm.linewatch-app.plist.template'),
      'utf-8',
    )
    expect(targetOfPlist(template)).toEqual({ dir: '__REPO_DIR__', sha: '__SHA__' })
    expect(databaseOfPlist(template)).toBe('__HOME__/.local/share/linewatch/linewatch.db')
  })
})

test('pruning keeps only what it is told to keep', () => {
  expect(releasesToPrune(['a', 'b', 'c', '.tmp-d'], ['c', 'b'])).toEqual(['a', '.tmp-d'])
})

describe('bun a plist names', () => {
  test('Homebrew bun wins over the bun on PATH', () => {
    expect(bunForPlist(() => true, '/Users/x/.bun/bin/bun', '/usr/bin/bun')).toBe(HOMEBREW_BUN)
  })

  test('without Homebrew, the bun on PATH, then this process', () => {
    expect(bunForPlist(() => false, '/usr/local/bin/bun', '/x/bun')).toBe('/usr/local/bin/bun')
    expect(bunForPlist(() => false, null, '/x/bun')).toBe('/x/bun')
  })
})
