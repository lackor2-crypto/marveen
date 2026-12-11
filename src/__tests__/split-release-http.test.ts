// #1057 / #1070, plan v15: the two owner-only release endpoints and the dispatch endpoint over real HTTP, through the
// real auth gate (resolveAuth), the real route handlers and the real owner model. Only the availability and the broker
// choice are faked. The little server below mirrors what src/web.ts does between the gate and a route.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { emptyRoles } from '../context-broker.js'

vi.mock('../web/agent-availability-watch.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-availability-watch.js')>()),
  currentAvailability: async () => ['issuer', 'coder', 'rev', 'rev2'].map((agent) => ({ agent, available: true })),
}))
vi.mock('../web/context-broker-store.js', async (orig) => {
  const real = await orig<typeof import('../web/context-broker-store.js')>()
  return {
    ...real,
    resolveEffectiveBroker: () => ({ effective: 'issuer' }),
    readBrokerConfig: () => ({ designated: 'issuer', updatedAt: null, cleanStart: false, handBackAfterSeconds: 0, roles: { ...emptyRoles(), implementer: ['coder'] } }),
  }
})
const spies = vi.hoisted(() => ({ card: 0, parts: 0 }))
vi.mock('../web/split-release.js', async (orig) => {
  const real = await orig<typeof import('../web/split-release.js')>()
  return {
    ...real,
    releaseCardClaims: (...a: Parameters<typeof real.releaseCardClaims>) => { spies.card++; return real.releaseCardClaims(...a) },
    releaseSplitParts: (...a: Parameters<typeof real.releaseSplitParts>) => { spies.parts++; return real.releaseSplitParts(...a) },
  }
})

import { createKanbanCard, getDb, initDatabase } from '../db.js'
import { ensureWorkspaceModel } from '../dev-workspaces.js'
import { ensureSplitSchema } from '../split-schema.js'
import { ensureAgentKeyTable } from '../web/agent-keys.js'
import { resolveAuth } from '../web/auth-gate.js'
import { createDeviceKey } from '../web/auth-device-keys.js'
import { createSession } from '../web/auth-sessions.js'
import { ensureClaimTable } from '../web/card-work-guard.js'
import { tryHandleKanban } from '../web/routes/kanban.js'
import { tryHandleSettings } from '../web/routes/settings.js'
import type { RouteContext } from '../web/routes/types.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const CARD = 'ab9d1f19-0000-4000-8000-000000001057'
const TOKEN = 'dashboard-test-token'
const AGENT_KEY = 'mvak_test-key-of-issuer'
const parts = (n: number, prefix = 'resz') => Array.from({ length: n }, (_, i) => ({ title: `${prefix} ${i + 1}`, brief: `leiras ${i + 1}` }))
const all = (sql: string, ...args: unknown[]) => getDb().prepare(sql).all(...args) as Record<string, unknown>[]
const count = (sql: string, ...args: unknown[]) => (getDb().prepare(sql).get(...args) as { n: number }).n
const fingerprint = () => JSON.stringify(['card_work_claims', 'split_parts', 'split_dispatches', 'agent_messages', 'split_release_log'].map((t) => all(`SELECT * FROM ${t} ORDER BY 1`)))
const NOT_OWNER_HU = 'Ezt csak a rendszer tulajdonosa teheti meg.'
const NOT_OWNER_EN = 'Only the system owner can do this.'

let server: http.Server
let base = ''
const handled = async (ctx: RouteContext) => (await tryHandleKanban(ctx)) || (await tryHandleSettings(ctx))

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const method = req.method ?? 'GET'
    const auth = resolveAuth(req, url, url.pathname, method, TOKEN)
    if (auth.kind === 'none') { res.writeHead(401); res.end('{"error":"Unauthorized"}'); return }
    void handled({ req, res, path: url.pathname, method, url, auth } as unknown as RouteContext)
      .then((done) => { if (!done) { res.writeHead(404); res.end('{}') } })
      .catch((err) => { res.writeHead(500); res.end(JSON.stringify({ error: String(err) })) })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => { server.close() })

const addUser = (name: string) => Number(getDb().prepare("INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES (?, 'x', 1, 1)").run(name).lastInsertRowid)
const designate = (name: string) => getDb().prepare("INSERT INTO system_owner (username, designated_at, designated_by_kind, designated_by_user) VALUES (?, 10, 'session', ?)").run(name, name)
const cookieFor: Record<string, string> = {}
const session = (name: string) => ({ cookie: `mv_session=${cookieFor[name]}` })

beforeEach(() => {
  spies.card = 0
  spies.parts = 0
  initDatabase(':memory:')
  ensureClaimTable()
  ensureSplitSchema(getDb())
  for (const name of ['tulaj', 'masik']) cookieFor[name] = createSession({ userId: addUser(name), username: name })
  ensureWorkspaceModel()
  designate('tulaj')
  const db = getDb()
  ensureAgentKeyTable(db)
  db.prepare('INSERT INTO agent_keys (agent, key_sha256, created_at) VALUES (?, ?, 1)').run('issuer', createHash('sha256').update(AGENT_KEY).digest('hex'))
  createKanbanCard({ id: CARD, title: 'Parhuzamos kiosztas', status: 'in_progress' })
})

async function post(path: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}) })
  return { status: res.status, body: await res.json() as Record<string, any> }
}
const dispatch = (body: Record<string, unknown>, headers: Record<string, string> = { authorization: `Bearer ${AGENT_KEY}` }) => post('/api/context-broker/split-dispatch', headers, body)
const releaseClaims = (headers: Record<string, string>, body?: unknown, card = CARD) => post(`/api/kanban/${card}/release-claims`, headers, body)
const releaseParts = (id: string, headers: Record<string, string>, body?: unknown) => post(`/api/context-broker/split-dispatch/${id}/release-parts`, headers, body)

/** A card hand-out and a cardless one, both finished, with live holds. */
async function seed(): Promise<void> {
  expect((await dispatch({ requestId: 'c1', card: CARD, parts: parts(2) })).body.sent).toBe(1)
  expect((await dispatch({ requestId: 'n1', parts: parts(3, 'nocard') })).body.sent).toBe(2)
}

describe('T3.84 the two rights never mix', () => {
  it('only an agent key may hand out; an owner session, the shared token and a device key may not', async () => {
    const device = createDeviceKey('telefon').key
    for (const headers of [session('tulaj'), { authorization: `Bearer ${TOKEN}` }, { authorization: `Bearer ${device}` }]) {
      const out = await dispatch({ requestId: 'no', parts: parts(2) }, headers as Record<string, string>)
      expect([out.status, out.body.error]).toEqual([403, 'not_dispatcher'])
    }
    expect(count('SELECT count(*) AS n FROM split_dispatches')).toBe(0)
  })
  it('an agent key opens nothing else: on the release endpoints it is not a login at all', async () => {
    await seed()
    const before = fingerprint()
    const h = { authorization: `Bearer ${AGENT_KEY}` }
    expect((await releaseClaims(h)).status).toBe(401)
    expect((await releaseParts('n1', h)).status).toBe(401)
    expect(fingerprint()).toBe(before)
  })
})

describe('T3.57 / T3.71 / T3.75 / T3.81 / T3.82 / T3.86 / T3.89 who may release', () => {
  it('every non-owner gets its own refusal, and the data stays byte for byte; the release function is never reached', async () => {
    await seed()
    const device = createDeviceKey('telefon').key
    const before = fingerprint()
    const callers: [string, Record<string, string>, number][] = [
      ['another user', session('masik'), 403],
      ['shared token', { authorization: `Bearer ${TOKEN}` }, 403],
      ['device key', { authorization: `Bearer ${device}` }, 403],
      ['agent key', { authorization: `Bearer ${AGENT_KEY}` }, 401],
      ['federation token', { authorization: 'Bearer federation-peer-token' }, 401],
      ['nobody', {}, 401],
    ]
    for (const [name, headers, status] of callers) {
      for (const out of [await releaseClaims(headers, { username: 'tulaj', from: 'tulaj', dispatcher: 'tulaj' }), await releaseParts('n1', headers, { username: 'tulaj' })]) {
        expect(out.status, name).toBe(status)
        if (status === 403) expect(out.body.message, name).toBe(NOT_OWNER_HU)
      }
    }
    expect(fingerprint()).toBe(before)
    expect([spies.card, spies.parts]).toEqual([0, 0])
  })
  it('a 403 does not reveal whether the card or the request exists', async () => {
    const a = await releaseClaims(session('masik'), {}, '99999999')
    const b = await releaseParts('nincs-ilyen', session('masik'))
    expect([a.status, b.status]).toEqual([403, 403])
    expect(a.body.message).toBe(NOT_OWNER_HU)
  })
  it('the route itself refuses each non-session kind, whatever the gate would say', async () => {
    for (const auth of [undefined, { kind: 'token' }, { kind: 'device', device: 'd' }, { kind: 'agent', agent: 'issuer' }, { kind: 'federation', peer: 'p' }, { kind: 'autofill', client: 'c' }]) {
      let status = 0
      const res = { writeHead(s: number) { status = s; return res }, end() {}, setHeader() {} }
      const url = new URL(`http://localhost/api/kanban/${CARD}/release-claims`)
      await tryHandleKanban({ req: { headers: {} }, res, path: url.pathname, method: 'POST', url, auth } as unknown as RouteContext)
      expect(status, auth?.kind ?? 'no auth').toBe(403)
    }
    expect(spies.card).toBe(0)
  })
  it('T3.89 the sentence follows the language of the request', async () => {
    for (const headers of [{ ...session('masik'), 'x-ui-lang': 'en' }, { ...session('masik'), 'x-ui-lang': 'hu' }]) {
      const out = await releaseClaims(headers)
      expect(out.body.message).toBe(headers['x-ui-lang'] === 'en' ? NOT_OWNER_EN : NOT_OWNER_HU)
    }
    const query = await post(`/api/kanban/${CARD}/release-claims?lang=en`, session('masik'))
    expect(query.body.message).toBe(NOT_OWNER_EN)
  })
  it('T3.80 with no owner designated both endpoints say so, in both languages, even to a logged-in user', async () => {
    initDatabase(':memory:')
    ensureClaimTable()
    ensureSplitSchema(getDb())
    const cookie = { cookie: `mv_session=${createSession({ userId: addUser('elso'), username: 'elso' })}` }
    ensureWorkspaceModel()
    for (const [lang, sentence] of [['hu', 'Még nincs kijelölt tulajdonos.'], ['en', 'No owner has been designated yet.']] as const) {
      for (const out of [await releaseClaims({ ...cookie, 'x-ui-lang': lang }), await releaseParts('x', { ...cookie, 'x-ui-lang': lang })]) {
        expect([out.status, out.body.message]).toEqual([403, sentence])
      }
    }
  })
})

describe('T3.76-T3.79 / T3.83 the owner', () => {
  const transfer = (from: string, to: string) => {
    const db = getDb()
    const id = db.prepare("INSERT INTO owner_transfers (from_username, to_username, status, requested_at, requested_by_user) VALUES (?, ?, 'requested', 20, ?)").run(from, to, from).lastInsertRowid
    db.prepare("UPDATE owner_transfers SET status = 'confirmed', confirmed_at = 21, confirmed_by_user = ? WHERE id = ?").run(from, id)
    db.prepare('UPDATE system_owner SET username = ?, designated_at = 22 WHERE username = ?').run(to, from)
  }
  it('T3.76 after a confirmed transfer the old owner gets 403 and the new one 200', async () => {
    await seed()
    transfer('tulaj', 'masik')
    expect((await releaseClaims(session('tulaj'))).status).toBe(403)
    expect((await releaseClaims(session('masik'))).status).toBe(200)
  })
  it('T3.77 a disabled owner cannot release, although the session is still alive', async () => {
    await seed()
    // The owner row refuses nothing here: disabling the account is a change of dashboard_users.
    getDb().prepare("UPDATE dashboard_users SET disabled = 1 WHERE username = 'tulaj'").run()
    const before = fingerprint()
    const out = await releaseClaims(session('tulaj'))
    expect([401, 403]).toContain(out.status)
    expect(fingerprint()).toBe(before)
  })
  it('T3.78 / T3.79 no second owner and no way to be left without one', () => {
    expect(() => designate('masik')).toThrow(/owner_already_set/)
    expect(() => getDb().prepare("INSERT OR REPLACE INTO system_owner (username, designated_at, designated_by_kind) VALUES ('masik', 11, 'session')").run()).toThrow(/owner_already_set/)
    expect(() => getDb().prepare("UPDATE system_owner SET username = 'masik'").run()).toThrow(/owner_change_requires_confirmed_transfer/)
    expect(() => getDb().prepare('DELETE FROM system_owner').run()).toThrow(/owner_cannot_be_removed/)
    expect(count('SELECT count(*) AS n FROM system_owner')).toBe(1)
  })
  it('T3.82 / T3.83 only the owner starts a transfer, and never to a token-made account', () => {
    const db = getDb()
    const request = (from: string, to: string, by: string) => db.prepare("INSERT INTO owner_transfers (from_username, to_username, status, requested_at, requested_by_user) VALUES (?, ?, 'requested', 20, ?)").run(from, to, by)
    expect(() => request('masik', 'tulaj', 'masik')).toThrow(/transfer_only_from_current_owner/)
    expect(() => request('tulaj', 'masik', 'masik')).toThrow(/transfer_requested_by_owner_only/)
    addUser('gep')
    db.prepare("INSERT INTO user_origin (username, kind, at) VALUES ('gep', 'token', 5)").run()
    expect(() => request('tulaj', 'gep', 'tulaj')).toThrow(/transfer_target_token_account/)
  })
})

describe('T3.87 release-claims on real data', () => {
  it('releases exactly the live claims of that card, logs the authenticated name once, and the repeat changes nothing', async () => {
    await seed()
    createKanbanCard({ id: 'cd9d1f19-0000-4000-8000-000000001059', title: 'Masik', status: 'in_progress' })
    const db = getDb()
    const add = db.prepare('INSERT INTO card_work_claims (card_id, holder, kind, created_at, expires_at, released_at) VALUES (?, ?, ?, ?, ?, ?)')
    add.run('cd9d1f19-0000-4000-8000-000000001059', 'coder', 'dispatch', 1, Date.now() + 100000, null)
    add.run(CARD, 'rev', 'dispatch', 1, Date.now() + 100000, 5)
    add.run(CARD, 'rev2', 'dispatch', 1, 2, null)
    const live = all('SELECT id FROM card_work_claims WHERE card_id = ? AND released_at IS NULL AND expires_at > ? ORDER BY id', CARD, Date.now()).map((r) => r.id)
    const others = JSON.stringify(all(`SELECT * FROM card_work_claims WHERE id NOT IN (${live.join(',')}) ORDER BY id`))
    const out = await releaseClaims(session('tulaj'), { username: 'valaki-mas' })
    expect(out.status).toBe(200)
    expect([...out.body.released].sort()).toEqual(live)
    expect(JSON.stringify(all(`SELECT * FROM card_work_claims WHERE id NOT IN (${live.join(',')}) ORDER BY id`))).toBe(others)
    expect(all('SELECT username, endpoint, target, rows_changed FROM split_release_log')).toEqual([{ username: 'tulaj', endpoint: 'release-claims', target: CARD, rows_changed: live.length }])
    const stamps = JSON.stringify(all('SELECT id, released_at FROM card_work_claims ORDER BY id'))
    const again = await releaseClaims(session('tulaj'))
    expect([again.status, again.body.changed]).toEqual([200, 0])
    expect(count('SELECT count(*) AS n FROM split_release_log')).toBe(1)
    expect(JSON.stringify(all('SELECT id, released_at FROM card_work_claims ORDER BY id'))).toBe(stamps)
  })
})

describe('T3.46 / T3.58-T3.62 / T3.72 / T3.88 release-parts on real data', () => {
  it('T3.58 / T3.60 / T3.62 releases only the live cardless parts of that request; everything else stays byte for byte, one log row (user, request, count); then it can be re-issued', async () => {
    await seed()
    expect((await dispatch({ requestId: 'n2', parts: parts(2, 'masik') })).body.sent).toBe(1)
    getDb().prepare("UPDATE split_parts SET released_at = 5 WHERE id = (SELECT min(id) FROM split_parts WHERE request_id = 'n1')").run()
    const untouched = () => JSON.stringify([all("SELECT * FROM split_parts WHERE request_id <> 'n1' ORDER BY id"), all('SELECT * FROM agent_messages ORDER BY id'), all('SELECT * FROM card_work_claims ORDER BY id')])
    const identity = () => JSON.stringify(all('SELECT id, dispatcher, card_id, part_key, request_id, idx, to_agent, message_id, created_at, claim_id, expires_at FROM split_parts ORDER BY id'))
    const before = [untouched(), identity()]
    const out = await releaseParts('n1', session('tulaj'), { from: 'valaki-mas' })
    expect([out.status, out.body.changed]).toEqual([200, 1])
    expect([untouched(), identity()]).toEqual(before)
    expect(all("SELECT released_at = 5 AS old FROM split_parts WHERE request_id = 'n1' ORDER BY id")).toEqual([{ old: 1 }, { old: 0 }])
    expect(all('SELECT username, target, rows_changed FROM split_release_log')).toEqual([{ username: 'tulaj', target: 'n1', rows_changed: 1 }])
    const stamps = JSON.stringify(all('SELECT released_at FROM split_parts ORDER BY id'))
    const again = await releaseParts('n1', session('tulaj'))
    expect([again.status, again.body.changed]).toEqual([200, 0])
    expect(count('SELECT count(*) AS n FROM split_release_log')).toBe(1)
    expect(JSON.stringify(all('SELECT released_at FROM split_parts ORDER BY id'))).toBe(stamps)
    const reissue = await dispatch({ requestId: 'n3', parts: parts(3, 'nocard') })
    expect(reissue.status).toBe(200)
    expect(reissue.body.reissued.map((r: any) => r.previous.reason)).toEqual(['released', 'released'])
  })
  it('T3.59 a running hand-out is refused with 409 and keeps sending', async () => {
    await seed()
    getDb().prepare("UPDATE split_dispatches SET status = 'running', owner_token = 't', lease_until = ? WHERE request_id = 'n1'").run(Date.now() + 30_000)
    const before = fingerprint()
    const out = await releaseParts('n1', session('tulaj'))
    expect([out.status, out.body.error]).toEqual([409, 'request_running'])
    expect(fingerprint()).toBe(before)
  })
  it('a request that died (lease over) is not "running": its parts can be released', async () => {
    await seed()
    getDb().prepare("UPDATE split_dispatches SET status = 'running', owner_token = 't', lease_until = 0 WHERE request_id = 'n1'").run()
    const out = await releaseParts('n1', session('tulaj'))
    expect([out.status, out.body.changed]).toEqual([200, 2])
  })
  it('an unknown request is 404 for the owner and logs nothing', async () => {
    expect((await releaseParts('nincs', session('tulaj'))).status).toBe(404)
    expect(count('SELECT count(*) AS n FROM split_release_log')).toBe(0)
  })
})

describe('T3.3 a slow request body', () => {
  it('T3.3 holds nothing until it has arrived: another hand-out on the same card goes first', async () => {
    const payload = JSON.stringify({ requestId: 'slow', card: CARD, parts: parts(2, 'lassu') })
    let req!: http.ClientRequest
    const answer = new Promise<{ status: number; body: any }>((done) => {
      req = http.request(`${base}/api/context-broker/split-dispatch`, { method: 'POST', headers: { authorization: `Bearer ${AGENT_KEY}`, 'content-type': 'application/json' } }, (res) => {
        let data = ''
        res.on('data', (d) => { data += d })
        res.on('end', () => done({ status: res.statusCode!, body: JSON.parse(data) }))
      })
    })
    req.write(payload.slice(0, 20))
    await new Promise((r) => setTimeout(r, 100))
    expect(count('SELECT count(*) AS n FROM split_dispatches')).toBe(0)
    expect((await dispatch({ requestId: 'gyors', card: CARD, parts: parts(2) })).status).toBe(200)
    expect(count("SELECT count(*) AS n FROM split_dispatches WHERE request_id = 'slow'")).toBe(0)
    req.end(payload.slice(20))
    expect((await answer).status).toBe(409)
  })
})

describe('T3.40 / T3.73 / T3.85 source pins', () => {
  const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')
  const sources = (dir: string): string[] => readdirSync(join(ROOT, dir), { withFileTypes: true })
    .flatMap((e) => e.isDirectory() ? (e.name === '__tests__' ? [] : sources(`${dir}/${e.name}`)) : e.name.endsWith('.ts') ? [`${dir}/${e.name}`] : [])
  it('T3.40 the Hungarian and English files carry the same split.* keys, none empty', () => {
    const keys = (path: string) => [...read(path).matchAll(/^\s*['"](split\.[A-Za-z0-9_.]+)['"]\s*:\s*(['"`])((?:\\.|(?!\2).)*)\2/gm)].map((m) => { expect(m[3]!.length, m[1]).toBeGreaterThan(0); return m[1]! }).sort()
    const hu = keys('web/lang/hu.js')
    expect(hu.length).toBeGreaterThan(20)
    expect(keys('web/lang/en.js')).toEqual(hu)
  })
  it('T3.73 who counts as a verified owner message is unchanged', () => {
    expect(read('src/web/routes/messages.ts')).toContain("const ownerVerified = ctx.auth?.kind === 'session' && isOwnerSender && !storedTo.includes('/')")
  })
  it('T3.85 one requireOwner, two callers; nothing else releases, and the synthetic workbench session cannot get there', () => {
    const files = sources('src').filter((f) => f !== 'src/web/split-release.ts')
    const using = (needle: RegExp) => files.filter((f) => needle.test(read(f))).sort()
    expect(using(/\brequireOwner\(/)).toEqual(['src/web/routes/kanban.ts', 'src/web/routes/settings.ts'])
    expect(using(/\brelease(CardClaims|SplitParts)\b/)).toEqual(['src/web/routes/kanban.ts', 'src/web/routes/settings.ts'])
    for (const f of files.filter((x) => /workbench/.test(x))) expect(read(f), f).not.toMatch(/tryHandleKanban|tryHandleSettings|release-claims|release-parts/)
  })
})
