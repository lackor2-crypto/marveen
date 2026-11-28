/**
 * #1004: a one-year Claude key per account. It is made from the Accounts page
 * and never appears in a log, a command line or an answer to the page.
 * #1007: it is the default -- a new key is switched on, tried out at once, and a
 * good sign-in goes straight on to the key approval.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { execFileSync } from 'node:child_process'

const h = vi.hoisted(() => ({
  store: '', screen: '', tmuxUp: false, spawned: [] as string[][], logged: [] as string[],
  probe: 'ok' as 'ok' | 'auth-rejected' | 'inconclusive', probed: [] as string[],
}))

vi.mock('../web/claude-credentials-guard.js', async (orig) => {
  const real = await orig<typeof import('../web/claude-credentials-guard.js')>()
  return {
    ...real,
    liveProbeAuth: async (env: Record<string, string>) => { h.probed.push(env.CLAUDE_CODE_OAUTH_TOKEN); return h.probe },
  }
})

vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>()
  return {
    ...real,
    execFile: (_bin: string, args: string[], _opts: unknown, cb: (e: Error | null, out: string) => void) => {
      setTimeout(() => {
        if (args[0] === 'auth') return cb(null, JSON.stringify({ loggedIn: true, email: 'owner@example.com' }))
        if (args[0] === 'new-session') { h.tmuxUp = true; h.spawned.push(args) }
        if (args[0] === 'kill-session') h.tmuxUp = false
        if (args[0] === 'has-session' && !h.tmuxUp) return cb(new Error('no session'), '')
        cb(null, args[0] === 'capture-pane' ? h.screen : '')
      }, 2)
    },
  }
})

vi.mock('../platform.js', async (orig) => {
  const real = await orig<typeof import('../platform.js')>()
  return { ...real, makeLazyBinResolver: (name: string) => () => name }
})

vi.mock('../config.js', async (orig) => {
  const real = await orig<typeof import('../config.js')>()
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  h.store = fs.mkdtempSync(path.join(os.tmpdir(), 'm1004-'))
  return { ...real, STORE_DIR: h.store }
})

vi.mock('../logger.js', () => {
  const log = (...a: unknown[]) => { h.logged.push(JSON.stringify(a)) }
  const logger = { info: log, warn: log, error: log, debug: log, trace: log, fatal: log, child: () => logger }
  return { logger }
})

const keys = await import('../web/claude-year-key.js')
const runner = await import('../web/claude-auth-runner.js')
const { readSetupToken } = await import('../claude-auth.js')
const { readCredentialFreshness } = await import('../web/credential-freshness.js')
const { buildMainSessionRespawnCmd } = await import('../web/channel-monitor.js')
const { tryHandleAccounts } = await import('../web/routes/accounts.js')

const TOKEN = 'sk-ant-oat01-' + 'Ab3_-xyz'.repeat(8)
const success = (token = TOKEN) => [
  'Long-lived authentication token created successfully!',
  '',
  'Your OAuth token (valid for 1 year):',
  '',
  token,
  '',
  "Store this token securely. You won't be able to see it again.",
  'Use this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=<token>',
].join('\n')
const DAY = 24 * 60 * 60 * 1000
const root = join(__dirname, '..', '..')

afterAll(() => { rmSync(h.store, { recursive: true, force: true }) })

beforeEach(() => {
  rmSync(keys.yearKeyDir(), { recursive: true, force: true })
  keys._resetYearKeyCacheForTest()
  runner._resetClaudeAuthForTest()
  h.screen = ''
  h.tmuxUp = false
  h.spawned.length = 0
  h.logged.length = 0
  h.probe = 'ok'
  h.probed.length = 0
})

describe('reading the key from the CLI screen (#1004)', () => {
  it('takes a complete key', () => {
    expect(readSetupToken(success())).toBe(TOKEN)
  })

  it('refuses a key that is cut off or stands alone', () => {
    expect(readSetupToken(success().split('Store this')[0])).toBeNull()
    expect(readSetupToken(TOKEN)).toBeNull()
    // Broken in two by a narrow terminal: half a key must not be saved.
    expect(readSetupToken(success(`${TOKEN.slice(0, 40)}\n${TOKEN.slice(40)}`))).toBeNull()
  })
})

describe('the stored key (#1004)', () => {
  it('a switched-off key sits in a private file and is used only after the switch', () => {
    keys.saveYearKey(keys.MAIN_SLOT, TOKEN)
    keys.setYearKeyEnabled(keys.MAIN_SLOT, false)
    expect(statSync(keys.yearKeyTokenPath(keys.MAIN_SLOT)).mode & 0o777).toBe(0o600)
    expect(keys.activeYearKeyFile(null)).toBeNull()
    expect(keys.yearKeyShellExport(null)).toBe('')
    expect(keys.yearKeyProcessEnv(null)).toEqual({})

    keys.setYearKeyEnabled(keys.MAIN_SLOT, true)
    const line = keys.yearKeyShellExport(null)
    expect(line).toContain(keys.yearKeyTokenPath(keys.MAIN_SLOT))
    expect(line).not.toContain(TOKEN)
    expect(keys.yearKeyProcessEnv(null)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN })
  })

  it('an expired key is not used, and a removed one is gone', () => {
    keys.saveYearKey(keys.MAIN_SLOT, TOKEN, { now: Date.now() - 366 * DAY })
    keys.setYearKeyEnabled(keys.MAIN_SLOT, true)
    expect(keys.yearKeyInfo(keys.MAIN_SLOT)?.state).toBe('expired')
    expect(keys.activeYearKeyFile(null)).toBeNull()
    expect(keys.removeYearKey(keys.MAIN_SLOT)).toBe(true)
    expect(existsSync(keys.yearKeyTokenPath(keys.MAIN_SLOT))).toBe(false)
    expect(keys.listYearKeys()).toEqual([])
  })

  it('a directory with its own unrelated login gets no key', () => {
    keys.saveYearKey(keys.MAIN_SLOT, TOKEN)
    keys.setYearKeyEnabled(keys.MAIN_SLOT, true)
    expect(keys.activeYearKeyFile(join(h.store, 'somebody-else'))).toBeNull()
  })

  it('refuses a slot that would leave the directory', () => {
    for (const slot of ['../x', 'a/b', 'index.json', '']) expect(keys.isValidSlot(slot)).toBe(false)
  })

  it('a fresh login is still proven by the login file, not by the key', () => {
    vi.stubEnv('HOME', join(h.store, 'home'))
    const dir = join(h.store, 'home', '.claude')
    keys.saveYearKey(keys.MAIN_SLOT, TOKEN)
    keys.setYearKeyEnabled(keys.MAIN_SLOT, true)
    // No login file at all: the key keeps the agent signed in ...
    expect(readCredentialFreshness(dir).verdict).toBe('valid')
    // ... but it must not pass as proof that a pasted login code went through.
    expect(readCredentialFreshness(dir, Date.now(), { loginFileOnly: true }).verdict).toBe('missing')
    vi.unstubAllEnvs()
  })

  it('the main agent respawn exports the key after the fleet token', () => {
    const cmd = buildMainSessionRespawnCmd({
      projectDir: '/p', claudePath: 'claude', pluginId: 'telegram@x', model: '',
      fleetToken: true, yearKeyFile: '/k/__main__.token',
    } as unknown as Parameters<typeof buildMainSessionRespawnCmd>[0])
    const year = cmd.indexOf("cat '/k/__main__.token'")
    expect(year).toBeGreaterThan(cmd.lastIndexOf('.claude-oauth-token'))
    expect(year).toBeLessThan(cmd.lastIndexOf('claude --'))
  })
})

describe('making a key from the page (#1004)', () => {
  it('runs setup-token in a throwaway dir, saves the key switched on and tells nobody its value', async () => {
    expect(await runner.startYearKey(null)).toEqual({ ok: true })
    const spawned = h.spawned[0].join(' ')
    expect(spawned).toContain('setup-token')
    const setupDir = join(h.store, 'claude-login', `setup-${keys.MAIN_SLOT}`)
    expect(spawned).toContain(setupDir)
    const waiting = await runner.loginStatus()
    expect(waiting).toMatchObject({ active: true, yearKeySlot: keys.MAIN_SLOT })

    h.screen = success()
    const done = await runner.loginStatus()
    expect(done.yearKeyResult).toMatchObject({ ok: true, slot: keys.MAIN_SLOT })
    expect(keys.readYearKey(keys.MAIN_SLOT)).toBe(TOKEN)
    expect(keys.yearKeyInfo(keys.MAIN_SLOT)?.enabled).toBe(true)
    expect(existsSync(setupDir)).toBe(false)
    expect(h.tmuxUp).toBe(false)
    expect(JSON.stringify(done)).not.toContain(TOKEN)
    expect(h.logged.join('')).not.toContain(TOKEN)
    // A page that asks later still learns how it ended.
    expect((await runner.loginStatus()).yearKeyResult?.ok).toBe(true)
  })

  it.each([
    ['ok', true],
    ['inconclusive', true],
    ['auth-rejected', false],
  ] as const)('tries the new key at once; answer %s leaves it on: %s (#1007)', async (answer, stays) => {
    h.probe = answer
    await runner.startYearKey(null)
    h.screen = success()
    await runner.loginStatus()
    await vi.waitFor(() => expect(runner.yearKeyTestingSlots()).toEqual([]))
    expect(h.probed).toEqual([TOKEN])
    expect(keys.yearKeyInfo(keys.MAIN_SLOT)).toMatchObject({ enabled: stays, test: { result: answer } })
    expect(keys.activeYearKeyFile(null) !== null).toBe(stays)
    expect(h.logged.join('')).not.toContain(TOKEN)
  })

  it('throws away a key approved by another account', async () => {
    await runner.startYearKey(null)
    writeFileSync(
      join(h.store, 'claude-login', `setup-${keys.MAIN_SLOT}`, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'someone-else@example.com' } }),
    )
    h.screen = success()
    const done = await runner.loginStatus()
    expect(done.yearKeyResult).toMatchObject({ ok: false, reason: 'other_account', actual: 'someone-else@example.com' })
    expect(keys.readYearKey(keys.MAIN_SLOT)).toBeNull()
  })

  it('reports a CLI that gave up, and cancel leaves nothing behind', async () => {
    await runner.startYearKey(null)
    h.screen = '\nMARVEEN_LOGIN_EXIT=1\n'
    expect((await runner.loginStatus()).yearKeyResult).toMatchObject({ ok: false, reason: 'failed' })

    await runner.startYearKey(null)
    await runner.cancelLogin()
    expect(existsSync(join(h.store, 'claude-login', `setup-${keys.MAIN_SLOT}`))).toBe(false)
    expect((await runner.loginStatus()).active).toBe(false)
  })

  it('the page routes switch and remove a key without ever returning it', async () => {
    keys.saveYearKey(keys.MAIN_SLOT, TOKEN)
    const call = async (method: string, path: string, body?: unknown) => {
      let status = 0
      let text = ''
      const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { headers: {}, method })
      const res = {
        writeHead: (s: number) => { status = s; return res },
        setHeader: () => {}, getHeader: () => undefined,
        end: (b?: unknown) => { text = String(b ?? '') },
      }
      const url = new URL(`http://x${path}`)
      await tryHandleAccounts({ req, res, method, url, path: url.pathname } as unknown as Parameters<typeof tryHandleAccounts>[0])
      expect(text).not.toContain(TOKEN)
      return { status, body: JSON.parse(text) }
    }
    expect((await call('GET', '/api/accounts/claude')).body.yearKeys).toMatchObject([{ slot: keys.MAIN_SLOT, enabled: true }])
    expect((await call('GET', '/api/accounts/claude/year-key/preview?planId=')).body.ok).toBe(true)
    expect((await call('POST', '/api/accounts/claude/year-key/enabled', { planId: '', enabled: true })).status).toBe(200)
    expect(keys.activeYearKeyFile(null)).not.toBeNull()
    expect((await call('POST', '/api/accounts/claude/year-key/remove', { planId: '' })).status).toBe(200)
    expect(keys.activeYearKeyFile(null)).toBeNull()
    expect((await call('POST', '/api/accounts/claude/year-key/enabled', { planId: '', enabled: true })).status).toBe(404)
    expect((await call('POST', '/api/accounts/claude/year-key/remove', { planId: '../x' })).status).toBe(400)
  })
})

describe('the shell launchers (#1004)', () => {
  const run = (dir: string) => execFileSync('bash', ['-c',
    `. '${root}/scripts/lib/year-key-env.sh'; year_key_env '${dir}' '${dir}/node' --config-dir ''`], { encoding: 'utf-8' })

  it('export the key file only when a key is switched on', () => {
    const dir = join(h.store, 'install')
    mkdirSync(join(dir, 'store', 'claude-year-keys'), { recursive: true })
    mkdirSync(join(dir, 'dist', 'web'), { recursive: true })
    writeFileSync(join(dir, 'dist', 'web', 'claude-year-key.js'), '')
    const file = join(dir, 'store', 'claude-year-keys', '__main__.token')
    writeFileSync(file, TOKEN)
    // Stands in for node: it answers on the contract descriptor.
    writeFileSync(join(dir, 'node'), `#!/bin/sh\necho noise\necho '${file}' >&3\n`)
    chmodSync(join(dir, 'node'), 0o755)
    const index = join(dir, 'store', 'claude-year-keys', 'index.json')

    expect(run(dir)).toBe('')
    writeFileSync(index, JSON.stringify({ keys: { __main__: { enabled: false } } }, null, 2))
    expect(run(dir)).toBe('')
    writeFileSync(index, JSON.stringify({ keys: { __main__: { enabled: true } } }, null, 2))
    expect(run(dir)).toBe(`export CLAUDE_CODE_OAUTH_TOKEN="$(cat '${file}')" && `)
  })

  it('every launcher that builds its own sign-in uses it', () => {
    for (const f of ['channels.sh', 'channel-watchdog.sh', 'stuck-modal-guard.sh', 'watchdog.sh']) {
      expect(readFileSync(join(root, 'scripts', f), 'utf-8')).toContain('year_key_env "$INSTALL_DIR"')
    }
  })
})

describe('the Accounts page row', () => {
  const app = readFileSync(join(process.cwd(), 'web', 'app.js'), 'utf8')
  const start = app.indexOf('function _accYearKeyDate(')
  const end = app.indexOf('async function _accYearKeyPost(')
  const render = (keys: unknown[]): string => new Function(
    't', 'escapeHtml', 'escapeAttr', 'window', '_claudeYearKeys', '_claudeYearTesting',
    `${app.slice(start, end)}\nreturn _accYearKeyHtml`,
  )((k: string) => k, String, String, { _lang: 'hu' }, keys, new Set())({ id: 'acc-b', isDefault: false }, 'b@example.com') as string
  const buttons = (html: string) => [...html.matchAll(/data-yk="(\w+)"/g)].map(m => m[1])
  const key = { slot: 'acc-b', expiresAt: Date.now(), daysLeft: 200, state: 'ok', enabled: false, approvedEmail: null, test: null }

  it('offers only creation while there is no key', () => {
    expect(buttons(render([]))).toEqual(['create'])
  })
  it('offers the switch that matches the state, and says what is unknown', () => {
    const off = render([key])
    expect(buttons(off)).toEqual(['test', 'on', 'renew', 'remove'])
    expect(off).toContain('yearkey.owner_unknown')
    expect(buttons(render([{ ...key, enabled: true }]))).toEqual(['test', 'off', 'renew', 'remove'])
  })
  it('does not offer to switch an expired key on', () => {
    const html = render([{ ...key, state: 'expired' }])
    expect(buttons(html)).toEqual(['test', 'renew', 'remove'])
    expect(html).toContain('yearkey.pill_expired')
  })
})

describe('a sign-in goes on to the yearly key (#1007)', () => {
  const app = readFileSync(join(root, 'web', 'app.js'), 'utf8')
  const fn = (name: string) => {
    const m = new RegExp(`^(async )?function ${name}\\b[\\s\\S]*?^}\\n`, 'm').exec(app)
    if (!m) throw new Error(`no ${name}`)
    return m[0]
  }
  const build = (stored: unknown[], starts = true) => {
    const log: string[] = []
    const api = new Function('log', 'stored', 'starts', `
      const _claudeYearKeys = stored
      let _claudeYearAfter = null
      let _claudeYearStarting = false
      const t = (k) => k
      const showToast = () => {}
      const _accYearKeyStart = async (slot, who, host, afterLogin) => { log.push('key ' + slot + ' ' + afterLogin); return starts }
      ${fn('_accYearKeyRunAfter')}
      ${fn('_accYearKeyAfterLogin')}
      return { after: _accYearKeyAfterLogin, run: _accYearKeyRunAfter }
    `)(log, stored, starts) as {
      after: (slot: string, who: string, host: null, then: (() => void) | null) => Promise<boolean>
      run: () => void
    }
    return { log, ...api }
  }

  it('starts it when there is no key or only an expired one, and holds the follow-up until it ends', async () => {
    for (const stored of [[], [{ slot: 'a', state: 'expired', enabled: true }]]) {
      const p = build(stored)
      expect(await p.after('a', 'A', null, () => p.log.push('restart'))).toBe(true)
      expect(p.log).toEqual(['key a true'])
      p.run()
      p.run()
      expect(p.log).toEqual(['key a true', 'restart'])
    }
  })

  it('leaves a usable key alone, also one the owner switched off', async () => {
    for (const enabled of [true, false]) {
      const p = build([{ slot: 'a', state: 'ok', enabled }])
      expect(await p.after('a', 'A', null, () => p.log.push('restart'))).toBe(false)
      expect(p.log).toEqual([])
    }
  })

  it('does not swallow the follow-up when the key step cannot start', async () => {
    const p = build([], false)
    expect(await p.after('a', 'A', null, () => p.log.push('restart'))).toBe(false)
    p.run()
    expect(p.log).toEqual(['key a true'])
  })

  it('every sign-in success path calls it, and the box works outside the Accounts page', () => {
    expect(fn('_claudeAuthTick').match(/_accYearKeyAfterLogin\(/g)).toHaveLength(2)
    expect(app.match(/await _accYearKeyAfterLogin\(/g)).toHaveLength(3)
    expect(fn('_claudeAuthStartFlow')).toContain('_claudeAuthWireFlowBox()')
    expect(fn('renderWizardStep')).toContain('_claudeAuthReturnFlowHome()')
  })
})
