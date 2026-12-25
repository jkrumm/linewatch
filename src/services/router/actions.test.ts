import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LiveExecutor, NullExecutor, type KnownWan } from './actions.js'
import { RouterSessionLostError, RouterUnreachableError } from './client.js'
import { isRouterBusy, runExclusive } from './lock.js'
import type { RouterActionIntent, RouterActionResponse } from './client.js'
import { ADT_WAN_ROWS } from './fixtures.js'
import { redactRow } from './redact.js'

const moduleDir = dirname(fileURLToPath(import.meta.url))
const THIS_FILE = 'actions.test.ts'

/**
 * A fake with the two methods the executor uses and nothing else, so a test
 * cannot accidentally prove something about a surface the executor does not
 * have.
 */
class FakeClient {
  readonly sent: Array<{ intent: RouterActionIntent; stack: string }> = []
  sessions = 0
  constructor(
    private readonly rows: Array<Record<string, string>> = ADT_WAN_ROWS,
    private readonly answer: (intent: RouterActionIntent) => RouterActionResponse = (intent) => ({
      ok: true,
      errorcode: '0',
      httpStatus: 200,
      oid: `OID_FOR_${intent}`,
    }),
  ) {}

  startSession(): Promise<void> {
    this.sessions += 1
    return Promise.resolve()
  }

  read(): Promise<Array<Record<string, string>>> {
    return Promise.resolve(this.rows.map(redactRow))
  }

  sendAction(input: { intent: RouterActionIntent; stack: string }): Promise<RouterActionResponse> {
    this.sent.push(input)
    return Promise.resolve(this.answer(input.intent))
  }
}

// The executor takes a RouterClient; the fake implements the three members it
// actually calls. Structural typing would reject the missing ones, and widening
// the constructor's type to accept less would weaken the real call site.
const asClient = (fake: FakeClient) =>
  fake as unknown as ConstructorParameters<typeof LiveExecutor>[0]
const executor = (fake: FakeClient) => new LiveExecutor(asClient(fake), () => Promise.resolve())

const DESTRUCTIVE = /ACT[A-Z_]*(FACTORY|RESET|RESTORE|DEFAULT|UPGRADE|FIRMWARE)/i

/** Blanks comments, keeping line numbers. Naive on purpose: `//` inside a string only hides the rest of that line. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .split('\n')
    .map((line) => line.replace(/(^|\s)\/\/.*$/, ''))
    .join('\n')
}

function destructiveNameOffenders(name: string, source: string): string[] {
  const quoted = new RegExp(`['"\`]\\s*${DESTRUCTIVE.source}`, 'i')
  const rawLines = source.split('\n')
  const offenders: string[] = []
  for (const [index, code] of stripComments(source).split('\n').entries()) {
    if (quoted.test(rawLines[index] ?? '') || DESTRUCTIVE.test(code)) {
      offenders.push(`${name}:${index + 1}: ${(rawLines[index] ?? '').trim()}`)
    }
  }
  return offenders
}

const catches = (code: string) => destructiveNameOffenders('probe.ts', code).length > 0

describe('the write whitelist', () => {
  /**
   * The rule this enforces is not a style preference. `/js/gdprProxy.js` routes
   * `go`, `gl`, `gs`, `so`, `ao`, `do`, `op` and `cgi` to the same
   * `/cgi_gdpr?9` with the verb inside an AES-encrypted body, so a factory
   * reset and a line-statistics read are indistinguishable to any firewall,
   * proxy or URL allowlist. Code is the only layer where the distinction can
   * exist, and the destructive constants are lexical neighbours of the useful
   * ones in the router's own JavaScript — one careless paste away.
   */
  it('contains no destructive operation name anywhere in the router module', () => {
    // Two nets. Any single-, double- or backtick-quoted literal (whitespace after
    // the quote included) is caught anywhere, comments too, because this module's
    // own commentary deliberately names the constants unquoted. And the names are
    // caught bare once comments are stripped, so concatenation, an object key or
    // a template fragment cannot slip through the quote rule.
    const offenders: string[] = []
    for (const name of readdirSync(moduleDir)) {
      if (!name.endsWith('.ts') || name === THIS_FILE) continue
      const source = readFileSync(join(moduleDir, name), 'utf-8')
      offenders.push(...destructiveNameOffenders(name, source))
    }
    expect(offenders).toEqual([])
  })

  it('the destructive-name check catches every literal form', () => {
    expect(catches("const a = 'ACT_FACTORY_RESET'")).toBe(true)
    expect(catches('const a = "ACT_FACTORY_RESET"')).toBe(true)
    expect(catches('const a = `ACT_FACTORY_RESET`')).toBe(true)
    expect(catches('const a = `${x}ACT_RESET_ALL`')).toBe(true)
    expect(catches("const a = 'ACT_' + 'FACTORY'")).toBe(false)
    expect(catches('const k = { ACT_OP_FACTORY_RESET: 1 }')).toBe(true)
    expect(catches('// the constant ACT_OP_FACTORY_RESET is named in prose')).toBe(false)
    expect(catches("const a = 'ACT_REBOOT'")).toBe(false)
  })

  /**
   * The set of operations this codebase can send, asserted against the source
   * rather than an export, so widening it is a deliberate diff that fails a
   * test rather than a quiet addition to a map.
   */
  it('sends exactly four operations, and they are these four', () => {
    const source = readFileSync(join(moduleDir, 'client.ts'), 'utf-8')
    const found = new Set(
      stripComments(source)
        .match(/['"`]ACT_[A-Z_]+['"`]/g)
        ?.map((match) => match.slice(1, -1)) ?? [],
    )
    // Wire values, not the firmware's identifier names for them: the device's
    // own gdprProxy.js declares `var ACT_OP_PPP_CONN = "ACT_PPP_CONN"`, and
    // sending the identifier gets HTTP 200 with errorcode 1.
    expect([...found].toSorted()).toEqual([
      'ACT_DHCP_RENEW',
      'ACT_PPP_CONN',
      'ACT_PPP_DISCONN',
      'ACT_REBOOT',
    ])
  })

  it('exposes no way to name an operation from outside client.ts', () => {
    const source = readFileSync(join(moduleDir, 'client.ts'), 'utf-8')
    // The map and the assertion set are module-private: neither is exported,
    // and `sendAction` takes an intent, never an oid.
    expect(source).not.toMatch(/export\s+const\s+ACTION_OIDS/)
    expect(source).toMatch(/sendAction\(input:\s*\{\s*intent:\s*RouterActionIntent/)
    expect(source).not.toMatch(/sendAction\([^)]*oid:\s*string/)
  })
})

describe('NullExecutor', () => {
  it('exercises the whole path and sends nothing', async () => {
    const result = await new NullExecutor().reconnect()
    expect(result).toMatchObject({
      ok: true,
      capability: 'null',
      outcome: 'not_executed',
      steps: [],
    })
  })
})

const withKnown = (fake: FakeClient, last: KnownWan | null) =>
  new LiveExecutor(
    asClient(fake),
    () => Promise.resolve(),
    () => last,
  )

describe('LiveExecutor.reconnect', () => {
  it('bounces PPP using the connection stack, not the interface stack', async () => {
    const fake = new FakeClient()
    const result = await executor(fake).reconnect()

    expect(result.outcome).toBe('executed')
    // DEV2_IP_INTF's ppp0 is stack 4. Using it here would address the wrong object.
    expect(fake.sent).toEqual([
      { intent: 'ppp_disconnect', stack: '3,0,0,0,0,0' },
      { intent: 'ppp_connect', stack: '3,0,0,0,0,0' },
    ])
    expect(result.before?.connType).toBe('PPPoE')
  })

  it('reads the connection fresh on the session it acts over', async () => {
    const fake = new FakeClient()
    await executor(fake).reconnect()
    expect(fake.sessions).toBe(1)
  })

  it('renews the lease instead when the connection is DHCP', async () => {
    const dhcp = ADT_WAN_ROWS.map((row) =>
      row['name'] === 'ipoe_ptm_0_0_d' ? { ...row, connType: 'DHCP' } : row,
    )
    const fake = new FakeClient(dhcp)
    await executor(fake).reconnect()
    expect(fake.sent.map((s) => s.intent)).toEqual(['dhcp_renew'])
  })

  it('refuses a connType it does not recognise rather than guessing a verb', async () => {
    const odd = ADT_WAN_ROWS.map((row) =>
      row['name'] === 'ipoe_ptm_0_0_d' ? { ...row, connType: 'L2TP' } : row,
    )
    const fake = new FakeClient(odd)
    const result = await executor(fake).reconnect()
    expect(result.outcome).toBe('refused')
    expect(fake.sent).toEqual([])
  })

  it('refuses when there is no live connection at all', async () => {
    const fake = new FakeClient([])
    const result = await executor(fake).reconnect()
    expect(result.outcome).toBe('refused')
    expect(fake.sent).toEqual([])
  })

  /**
   * Acting on a connection the router did not vouch for means acting on a stack
   * carried forward from a previous poll. That is exactly the state a WAN
   * failure produces, and it is the wrong moment to start guessing.
   */
  it('refuses when every connection reports disconnected', async () => {
    const allDown = ADT_WAN_ROWS.map((row) => ({
      ...row,
      connStatusV4: 'Disconnected',
      connStatusV6: 'Disconnected',
    }))
    const fake = new FakeClient(allDown)
    const result = await executor(fake).reconnect()
    expect(result.outcome).toBe('refused')
    expect(fake.sent).toEqual([])
  })

  describe('when no instance is connected — the PPPoE session down, the line up', () => {
    const allDown: Array<Record<string, string>> = ADT_WAN_ROWS.map((row) => ({
      ...row,
      connStatusV4: 'Disconnected',
      connStatusV6: 'Disconnected',
    }))
    const known: KnownWan = { name: 'ipoe_ptm_0_0_d', stack: '3,0,0,0,0,0' }

    it('acts on the row matching the last known connection by name and stack', async () => {
      const fake = new FakeClient(allDown)
      const result = await withKnown(fake, known).reconnect()
      expect(result.outcome).toBe('executed')
      expect(fake.sent).toEqual([
        { intent: 'ppp_disconnect', stack: '3,0,0,0,0,0' },
        { intent: 'ppp_connect', stack: '3,0,0,0,0,0' },
      ])
      expect(result.before?.selectedBy).toBe('continuity')
      expect(result.detail).toContain('last known connection')
    })

    it('says the status path was used when an instance is connected', async () => {
      const fake = new FakeClient()
      const result = await withKnown(fake, known).reconnect()
      expect(result.detail).toContain('selected by connection status')
    })

    it('refuses when no row matches the last known connection', async () => {
      const fake = new FakeClient(allDown)
      for (const last of [
        { name: 'ipoe_ptm_0_0_d', stack: '9,0,0,0,0,0' },
        { name: 'renamed_profile', stack: '3,0,0,0,0,0' },
      ]) {
        const result = await withKnown(fake, last).reconnect()
        expect(result.outcome).toBe('refused')
        expect(result.detail).toContain('0 rows match')
      }
      expect(fake.sent).toEqual([])
    })

    it('refuses when two rows match the last known connection', async () => {
      const dup = allDown.flatMap((row) => (row['name'] === known.name ? [row, { ...row }] : [row]))
      const fake = new FakeClient(dup)
      const result = await withKnown(fake, known).reconnect()
      expect(result.outcome).toBe('refused')
      expect(result.detail).toContain('2 rows match')
      expect(fake.sent).toEqual([])
    })

    it('refuses without a stored connection, or one with no stack', async () => {
      const fake = new FakeClient(allDown)
      for (const last of [
        null,
        { name: known.name, stack: null },
        { name: null, stack: known.stack },
      ]) {
        const result = await withKnown(fake, last).reconnect()
        expect(result.outcome).toBe('refused')
      }
      expect(fake.sent).toEqual([])
    })

    it('refuses a connected instance with no stack instead of falling back', async () => {
      const noStack = allDown.map((row) => {
        if (row['name'] === 'pppoe_40_2') return { ...row, connStatusV6: 'Connected', stack: '' }
        return row
      })
      const fake = new FakeClient(noStack)
      const result = await withKnown(fake, known).reconnect()
      expect(result.outcome).toBe('refused')
      expect(result.detail).toContain('no stack')
      expect(fake.sent).toEqual([])
    })

    it('refuses a matching row whose connType has no reconnect plan', async () => {
      const odd = allDown.map((row) =>
        row['name'] === known.name ? { ...row, connType: 'L2TP' } : row,
      )
      const fake = new FakeClient(odd)
      const result = await withKnown(fake, known).reconnect()
      expect(result.outcome).toBe('refused')
      expect(fake.sent).toEqual([])
    })
  })

  /** Half a disconnect/connect pair is a state nobody asked for. */
  it('does not fire the connect when the disconnect failed', async () => {
    const fake = new FakeClient(ADT_WAN_ROWS, (intent) => ({
      ok: intent !== 'ppp_disconnect',
      errorcode: intent === 'ppp_disconnect' ? '9001' : '0',
      httpStatus: 200,
      oid: `OID_FOR_${intent}`,
    }))
    const result = await executor(fake).reconnect()
    expect(result.outcome).toBe('failed')
    expect(fake.sent.map((s) => s.intent)).toEqual(['ppp_disconnect'])
  })
})

describe('LiveExecutor.reboot', () => {
  /**
   * This used to refuse outright, on two grounds. Both are now settled from the
   * device rather than reasoned about, so the refusal would be superstition.
   *
   * The name: `gdprProxy.js` on the live router declares
   * `var ACT_OP_REBOOT = "ACT_REBOOT"` — the same identifier-versus-value rule
   * that already cost one live request on the PPP pair, so `restart.htm` and
   * `sysMode.htm` were never in disagreement.
   *
   * The silence: an operation the firmware does not recognise comes back HTTP
   * 200 with errorcode 1, measured. A reboot that goes through kills the
   * transport. Those are opposite observations, not the same one.
   */
  it('sends the reboot against the device stack, not a connection instance', async () => {
    const fake = new FakeClient()
    const result = await executor(fake).reboot()

    expect(result.outcome).toBe('executed')
    // 0,0,0,0,0,0 is the root of the object tree. A reboot addresses the device,
    // so unlike the WAN instance's 3,0,0,0,0,0 this cannot drift.
    expect(fake.sent).toEqual([{ intent: 'reboot', stack: '0,0,0,0,0,0' }])
  })

  it('takes the pre-action snapshot the reboot is about to destroy', async () => {
    // Showtime, every byte counter and the host table are reset by a reboot,
    // and they are precisely what diagnosed the 2026-08-01 incident. No
    // snapshot, no action.
    const result = await executor(new FakeClient()).reboot()
    expect(result.before?.connType).toBe('PPPoE')
    expect(result.before?.uptimeV6S).not.toBeNull()
  })

  it('refuses when the WAN state cannot be read at all', async () => {
    const fake = new FakeClient([])
    const result = await executor(fake).reboot()
    expect(result.outcome).toBe('refused')
    expect(fake.sent).toEqual([])
  })

  it('reboots when every WAN instance reports disconnected — the wedged signature', async () => {
    const wedged = ADT_WAN_ROWS.map((row) => ({
      ...row,
      connStatusV4: 'Disconnected',
      connStatusV6: 'Disconnected',
    }))
    const fake = new FakeClient(wedged)
    const result = await executor(fake).reboot()
    expect(result.outcome).toBe('executed')
    expect(result.before).not.toBeNull()
    expect(fake.sent).toEqual([{ intent: 'reboot', stack: '0,0,0,0,0,0' }])
  })

  it('reads a transport that died as a lost session as unknown, not failed', async () => {
    const fake = new FakeClient(ADT_WAN_ROWS, () => {
      throw new RouterSessionLostError('socket closed under the request')
    })
    const result = await executor(fake).reboot()
    expect(result.outcome).toBe('unknown')
  })

  it('reads an answer with no errorcode as unknown, not failed', async () => {
    const fake = new FakeClient(ADT_WAN_ROWS, () => ({
      ok: false,
      errorcode: null,
      httpStatus: 200,
      oid: 'X',
    }))
    const result = await executor(fake).reboot()
    expect(result.outcome).toBe('unknown')
    expect(result.steps).toHaveLength(1)
  })

  it('reads a rejected operation as a failure, because nothing rebooted', async () => {
    // The wrong-name signature, and the reason this is shippable: the device
    // validates the operation before acting on it.
    const fake = new FakeClient(ADT_WAN_ROWS, () => ({
      ok: false,
      errorcode: '1',
      httpStatus: 200,
      oid: 'X',
    }))
    const result = await executor(fake).reboot()
    expect(result.outcome).toBe('failed')
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('nothing rebooted')
  })

  it('reads a dead transport as unknown — the expected signature of success', async () => {
    const fake = new FakeClient(ADT_WAN_ROWS, () => {
      throw new RouterUnreachableError('socket closed')
    })
    const result = await executor(fake).reboot()
    // Not `executed`: that would claim knowledge this process does not have.
    // Not `failed`: that claims the opposite. The probe record settles it.
    expect(result.outcome).toBe('unknown')
    expect(result.ok).toBe(true)
    expect(result.before).not.toBeNull()
    // No step is recorded, because naming the operation here would put the only
    // OID literal outside client.ts — the boundary the whitelist rests on.
    expect(result.steps).toEqual([])
  })

  it('lets a genuine transport fault through rather than calling it a reboot', async () => {
    const fake = new FakeClient(ADT_WAN_ROWS, () => {
      throw new Error('TLS handshake failed')
    })
    await expect(executor(fake).reboot()).rejects.toThrow('TLS handshake')
  })
})

describe('a failure before the first write', () => {
  it.each(['reconnect', 'reboot'] as const)('refuses the %s and sends nothing', async (kind) => {
    const noLogin = new FakeClient()
    noLogin.startSession = () => Promise.reject(new Error('router login failed with status 500'))
    const noRead = new FakeClient()
    noRead.read = () => Promise.reject(new RouterSessionLostError('evicted'))
    for (const [fake, why] of [
      [noLogin, 'login failed'],
      [noRead, 'evicted'],
    ] as const) {
      const result = await executor(fake)[kind]()
      expect(result).toMatchObject({ ok: false, outcome: 'refused', steps: [], before: null })
      expect(result.detail).toContain(why)
      expect(fake.sent).toEqual([])
    }
  })
})

describe('LiveExecutor.reconnect partial failure', () => {
  it('returns the steps already sent when the connect throws', async () => {
    let calls = 0
    const fake = new FakeClient(ADT_WAN_ROWS, (intent) => {
      calls += 1
      if (calls === 2) throw new RouterUnreachableError('socket closed')
      return { ok: true, errorcode: '0', httpStatus: 200, oid: `OID_FOR_${intent}` }
    })
    const result = await executor(fake).reconnect()
    expect(result.outcome).toBe('failed')
    expect(result.steps).toHaveLength(1)
    expect(result.steps[0]?.ok).toBe(true)
    expect(result.detail).toContain('left disconnected')
  })
})

const noop = () => {}

describe('the router lock', () => {
  it('keeps an action and a poll from interleaving', async () => {
    const order: string[] = []
    let release: () => void = noop
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fake = new FakeClient(ADT_WAN_ROWS, (intent) => {
      order.push(`send:${intent}`)
      return { ok: true, errorcode: '0', httpStatus: 200, oid: 'X' }
    })
    const slow = {
      startSession: async () => {
        order.push('action:start')
        await gate
      },
      read: fake.read.bind(fake),
      sendAction: async (input: { intent: RouterActionIntent; stack: string }) => {
        const response = await fake.sendAction(input)
        order.push('action:end')
        return response
      },
    }
    const action = executor(slow as unknown as FakeClient).reconnect()
    const poll = runExclusive(async () => {
      order.push('poll')
    })
    await Bun.sleep(5)
    expect(isRouterBusy()).toBe(true)
    expect(order).toEqual(['action:start'])
    release()
    await Promise.all([action, poll])
    expect(order.at(-1)).toBe('poll')
    expect(order.indexOf('action:end')).toBeLessThan(order.indexOf('poll'))
    expect(isRouterBusy()).toBe(false)
  })
})
