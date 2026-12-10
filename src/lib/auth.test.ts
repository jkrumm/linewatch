import { describe, expect, test } from 'bun:test'

// `config` is one module shared by every test file, so whichever file loads it first
// fixes `dbPath` for the whole run.
process.env['LINEWATCH_DB'] = ':memory:'
process.env['LINEWATCH_TOKEN'] ??= 'test-token-not-the-real-one-padded'

const { config } = await import('../config.js')
const { hasValidBearer } = await import('./auth.js')

const check = (authorization: string) => hasValidBearer({ authorization })

describe('hasValidBearer', () => {
  test('accepts the configured token', () => {
    expect(check(`Bearer ${config.token}`)).toBe(true)
  })

  test('rejects a wrong token of the same length', () => {
    const last = config.token.endsWith('x') ? 'y' : 'x'
    expect(check(`Bearer ${config.token.slice(0, -1)}${last}`)).toBe(false)
  })

  test('rejects a shorter token', () => {
    expect(check(`Bearer ${config.token.slice(0, -1)}`)).toBe(false)
  })

  test('rejects a longer token', () => {
    expect(check(`Bearer ${config.token}x`)).toBe(false)
  })

  test('rejects a request with no authorization header', () => {
    expect(hasValidBearer({})).toBe(false)
  })

  test('rejects the right token under the Basic scheme', () => {
    expect(check(`Basic ${config.token}`)).toBe(false)
  })
})
