import { describe, expect, test } from 'bun:test'
import { spawnBounded } from './bounded-spawn.js'

describe('spawnBounded', () => {
  test('returns stdout of a command that finishes in time', async () => {
    const result = await spawnBounded(['echo', 'hello'], 5_000)
    expect(result).toMatchObject({ stdout: 'hello\n', timedOut: false })
  })

  test('kills a hung command at the deadline and says so', async () => {
    const started = Date.now()
    const result = await spawnBounded(['sleep', '30'], 200)
    expect(result.timedOut).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  test('reports when a killed child has been reaped', async () => {
    const result = await spawnBounded(['sleep', '30'], 200)
    expect(result.timedOut).toBe(true)
    expect(await result.reaped).not.toBe(0)
  })

  test('returns at the deadline when a grandchild keeps stdout open after the kill', async () => {
    // The shell is killed; its backgrounded sleep inherits stdout and holds the pipe open.
    const started = Date.now()
    const result = await spawnBounded(['sh', '-c', 'sleep 10 & wait'], 200)
    expect(result).toMatchObject({ stdout: '', timedOut: true })
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  test('returns what a child printed before the deadline killed it', async () => {
    // exec replaces the shell, so the kill reaches the sleep itself and nothing is left holding the pipe.
    const result = await spawnBounded(['sh', '-c', 'echo partial-line; exec sleep 30'], 1_000)
    expect(result.timedOut).toBe(true)
    expect(result.stdout).toContain('partial-line')
  })
})
