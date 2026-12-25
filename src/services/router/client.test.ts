import { describe, expect, it } from 'bun:test'
import {
  RouterClient,
  RouterLoginError,
  RouterSessionLostError,
  RouterUnreachableError,
} from './client.js'

/**
 * `post` and `fetch` are the two transport seams; everything above them (the
 * envelope parse, the classification) is what these tests exercise. No socket
 * is opened.
 */
interface Seams {
  session: unknown
  post: (...args: unknown[]) => Promise<{ status: number; body: string }>
  fetch: (...args: unknown[]) => Promise<{ status: number }>
}

function clientWith(options: {
  post: Seams['post']
  fetch?: Seams['fetch']
  loggedIn?: boolean
}): RouterClient {
  const client = new RouterClient({
    baseUrl: 'http://router.invalid',
    user: 'user',
    password: 'not-a-real-password',
    requestTimeoutMs: 100,
  })
  const seams = client as unknown as Seams
  seams.session =
    options.loggedIn === false
      ? null
      : { key: 'k', iv: 'i', hash: 'h', nn: 'n', ee: 'e', seq: 0, cookie: '', tokenId: 't' }
  seams.post = options.post
  seams.fetch = options.fetch ?? (() => Promise.resolve({ status: 200 }))
  return client
}

const answer = (status: number, body: string) => () => Promise.resolve({ status, body })

describe('RouterClient.sendAction errorcode parsing', () => {
  it('reads errorcode 0 as ok', async () => {
    const client = clientWith({ post: answer(200, '{"errorcode":0}') })
    const response = await client.sendAction({ intent: 'reboot', stack: '0,0,0,0,0,0' })
    expect(response).toMatchObject({ ok: true, errorcode: '0', httpStatus: 200 })
  })

  it('reads errorcode 1 as an explicit rejection', async () => {
    const client = clientWith({ post: answer(200, '{"errorcode":1}') })
    const response = await client.sendAction({ intent: 'reboot', stack: '0,0,0,0,0,0' })
    expect(response).toMatchObject({ ok: false, errorcode: '1', httpStatus: 200 })
  })

  it('treats an envelope without errorcode as 0, as reads do', async () => {
    const client = clientWith({ post: answer(200, '{}') })
    const response = await client.sendAction({ intent: 'dhcp_renew', stack: '3,0,0,0,0,0' })
    expect(response).toMatchObject({ ok: true, errorcode: '0' })
  })

  it('leaves errorcode null for an unparsable body and never calls it ok', async () => {
    const client = clientWith({ post: answer(200, 'not json') })
    const response = await client.sendAction({ intent: 'reboot', stack: '0,0,0,0,0,0' })
    expect(response).toMatchObject({ ok: false, errorcode: null, httpStatus: 200 })
  })

  it('does not call a non-200 ok even with errorcode 0', async () => {
    const client = clientWith({ post: answer(500, '{"errorcode":0}') })
    const response = await client.sendAction({ intent: 'reboot', stack: '0,0,0,0,0,0' })
    expect(response.ok).toBe(false)
    expect(response.httpStatus).toBe(500)
  })

  it('throws a lost session when no session is held', async () => {
    const client = clientWith({ post: answer(200, '{}'), loggedIn: false })
    await expect(client.sendAction({ intent: 'reboot', stack: 'x' })).rejects.toBeInstanceOf(
      RouterSessionLostError,
    )
  })
})

const dies = () => Promise.reject(new Error('socket closed'))

describe('RouterClient transport failure classification', () => {
  it('is a lost session, and drops the session, while the router still answers', async () => {
    const client = clientWith({ post: dies, fetch: () => Promise.resolve({ status: 200 }) })
    await expect(client.sendAction({ intent: 'reboot', stack: 'x' })).rejects.toBeInstanceOf(
      RouterSessionLostError,
    )
    expect(client.status().loggedIn).toBe(false)
  })

  it('is unreachable when the router answers nobody', async () => {
    const client = clientWith({ post: dies, fetch: () => Promise.reject(new Error('refused')) })
    await expect(client.sendAction({ intent: 'reboot', stack: 'x' })).rejects.toBeInstanceOf(
      RouterUnreachableError,
    )
  })

  it('is unreachable when the router answers with a 5xx', async () => {
    const client = clientWith({ post: dies, fetch: () => Promise.resolve({ status: 503 }) })
    await expect(client.sendAction({ intent: 'reboot', stack: 'x' })).rejects.toBeInstanceOf(
      RouterUnreachableError,
    )
  })
})

describe('RouterClient.startSession', () => {
  const refuse = () => Promise.reject(new Error('no TokenID in the logged-in shell'))

  function loginClient(fetch: Seams['fetch']): RouterClient {
    const client = clientWith({ post: answer(200, '{}'), fetch, loggedIn: false })
    ;(client as unknown as { login: () => Promise<unknown> }).login = refuse
    return client
  }

  it('throws a refused login when the router answers', async () => {
    const client = loginClient(() => Promise.resolve({ status: 200 }))
    await expect(client.startSession()).rejects.toBeInstanceOf(RouterLoginError)
  })

  it('throws unreachable when the router answers nobody', async () => {
    const client = loginClient(() => Promise.reject(new Error('refused')))
    await expect(client.startSession()).rejects.toBeInstanceOf(RouterUnreachableError)
  })
})

describe('RouterClient.read', () => {
  it('refuses to read without a session, and does not log in', async () => {
    const client = clientWith({ post: answer(200, '{}'), loggedIn: false })
    await expect(client.read('DEV2_ADT_WAN', 'gl')).rejects.toBeInstanceOf(RouterSessionLostError)
    expect(client.status().logins).toBe(0)
  })

  it.each([
    ['an unreadable body', 200, '<html>'],
    ['a 401', 401, ''],
  ])('drops the session on %s', async (_name, status, body) => {
    const client = clientWith({ post: answer(status, body) })
    await expect(client.read('DEV2_ADT_WAN', 'gl')).rejects.toBeInstanceOf(RouterSessionLostError)
    expect(client.status().loggedIn).toBe(false)
  })

  it('falls back to the other operation on errorcode 9003', async () => {
    const operations: string[] = []
    const client = clientWith({
      post: (_session, _path, plain) => {
        const { operation } = JSON.parse(String(plain)) as { operation: string }
        operations.push(operation)
        const body = operation === 'gl' ? '{"errorcode":9003}' : '{"data":{"status":"Up"}}'
        return Promise.resolve({ status: 200, body })
      },
    })
    expect(await client.read('DEV2_DEV_INFO', 'gl')).toEqual([{ status: 'Up' }])
    expect(operations).toEqual(['gl', 'go'])
  })

  it('returns rows redacted', async () => {
    const client = clientWith({
      post: answer(200, '{"data":[{"PPPPassword":"not-a-real-one","status":"Up"}]}'),
    })
    expect(await client.read('DEV2_ADT_WAN', 'gl')).toEqual([
      { PPPPassword: '<redacted:secret>', status: 'Up' },
    ])
  })
})
