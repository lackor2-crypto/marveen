// #1057 / #1070, plan v15: the hand-out's failure, continuation and expiry behaviour against a REAL database.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyRoles } from '../context-broker.js'

const state = vi.hoisted(() => ({
  avail: [] as Array<{ agent: string; available: boolean }>,
  gate: null as null | Promise<void>,
  calls: 0,
}))

vi.mock('../web/agent-availability-watch.js', () => ({
  currentAvailability: async () => {
    state.calls++
    if (state.gate) await state.gate
    return state.avail
  },
}))
vi.mock('../web/context-broker-store.js', async (orig) => {
  const real = await orig<typeof import('../web/context-broker-store.js')>()
  return {
    ...real,
    resolveEffectiveBroker: () => ({ effective: 'issuer' }),
    readBrokerConfig: () => ({ designated: 'issuer', updatedAt: null, cleanStart: false, handBackAfterSeconds: 0, roles: { ...emptyRoles(), implementer: ['coder'] } }),
  }
})

import { createAgentMessage, createKanbanCard, getDb, initDatabase, onAgentMessageCreated } from '../db.js'
import { ensureSplitSchema } from '../split-schema.js'
import { CARD_CLAIM_TTL_MS, claimCardWork, ensureClaimTable, releaseCardWork, releaseClaimById } from '../web/card-work-guard.js'
import { releaseCardClaims, releaseSplitParts } from '../web/split-release.js'
import { AVAILABILITY_CAP_MS, SPLIT_LEASE_MS, partKey, runSplitDispatch } from '../web/split-dispatch.js'

const CARD = 'ab9d1f19-0000-4000-8000-000000001057'
const OTHER_CARD = 'cd9d1f19-0000-4000-8000-000000001059'
const A = (agent: string, available = true) => ({ agent, available })
const parts = (n: number, prefix = 'resz') => Array.from({ length: n }, (_, i) => ({ title: `${prefix} ${i + 1}`, brief: `leiras ${i + 1}` }))
const count = (sql: string, ...args: unknown[]) => (getDb().prepare(sql).get(...args) as { n: number }).n
const all = (sql: string, ...args: unknown[]) => getDb().prepare(sql).all(...args) as Record<string, unknown>[]
const sentMessages = () => count('SELECT count(*) AS n FROM agent_messages WHERE split_ref IS NOT NULL')
const partRows = () => count('SELECT count(*) AS n FROM split_parts')
const status = (id: string) => (getDb().prepare('SELECT status FROM split_dispatches WHERE request_id = ?').get(id) as { status: string } | undefined)?.status
const liveClaims = () => all('SELECT * FROM card_work_claims WHERE released_at IS NULL')
const run = (body: Record<string, unknown>, deps = {}) => runSplitDispatch('issuer', body, deps)

/** A temporary SQLite trigger that makes one kind of write fail; returns the remover. */
function failOn(table: string, op: 'INSERT' | 'UPDATE'): () => void {
  getDb().exec(`CREATE TRIGGER test_fail BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
  return () => getDb().exec('DROP TRIGGER test_fail')
}

/** Leaves a request abandoned after `sendCount` parts went out: the clock jumps past the lease right after that part. */
async function abandonAfter(sendCount: number, body: Record<string, unknown>) {
  const real = Date.now()
  let done = 0
  const out = await run(body, { afterPart: () => { if (++done === sendCount) vi.setSystemTime(real + SPLIT_LEASE_MS + 1000) } })
  vi.setSystemTime(real)
  // The clock went back for the test's sake; the row stays dead.
  getDb().prepare("UPDATE split_dispatches SET lease_until = 0 WHERE status = 'running' AND request_id = ?").run(body.requestId)
  return out
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  initDatabase(':memory:')
  state.avail = [A('issuer'), A('coder'), A('rev'), A('rev2'), A('rev3'), A('down', false)]
  state.gate = null
  state.calls = 0
  ensureClaimTable()
  ensureSplitSchema(getDb())
  createKanbanCard({ id: CARD, title: 'Parhuzamos kiosztas', status: 'in_progress' })
  createKanbanCard({ id: OTHER_CARD, title: 'Masik kartya', status: 'in_progress' })
})
afterEach(() => { vi.useRealTimers() })

describe('T3.6 a failing write inside a part leaves no message behind', () => {
  it('T3.6 the part-row write fails: the message is rolled back, the answer says it did not go out', async () => {
    const undo = failOn('split_parts', 'INSERT')
    const out = await run({ requestId: 'f1', card: CARD, parts: parts(3) })
    undo()
    expect(out.status).toBe(200)
    expect(out.body.sent).toBe(0)
    const kept = (out.body.assignments as { kind: string; to: string; reason: string | null }[]).slice(1)
    expect(kept.map((a) => [a.kind, a.to, a.reason])).toEqual([['kept', 'issuer', 'delivery_failed'], ['kept', 'issuer', 'delivery_failed']])
    expect(sentMessages()).toBe(0)
    expect(partRows()).toBe(0)
    expect(count("SELECT count(*) AS n FROM card_work_claims WHERE kind = 'split-part'")).toBe(0)
  })
  it('T3.33 / T3.48 a failure at the claim, the message or the part row rolls the whole part back', async () => {
    for (const [table, card] of [['card_work_claims', CARD], ['agent_messages', CARD], ['split_parts', CARD], ['agent_messages', undefined], ['split_parts', undefined]] as const) {
      initDatabase(':memory:')
      ensureClaimTable()
      ensureSplitSchema(getDb())
      createKanbanCard({ id: CARD, title: 'k', status: 'in_progress' })
      // The dispatcher's own claim goes in before the failure is armed.
      let undo = () => {}
      let release!: () => void
      state.gate = new Promise<void>((r) => { release = r })
      const pending = run({ requestId: 'f2', card, parts: parts(2) })
      undo = failOn(table, 'INSERT')
      release()
      const out = await pending
      state.gate = null
      undo()
      expect(out.status, `${table}/${card ?? 'cardless'}`).toBe(200)
      expect(out.body.sent).toBe(0)
      expect([sentMessages(), partRows(), count("SELECT count(*) AS n FROM card_work_claims WHERE kind = 'split-part'")]).toEqual([0, 0, 0])
    }
  })
})

describe('T3.8 / T3.17 the split_ref', () => {
  it('T3.8 the same split_ref cannot be used by two messages', () => {
    createAgentMessage('issuer', 'coder', 'egy', null, null, false, { redirect: false, splitRef: 'z:1' })
    expect(() => createAgentMessage('issuer', 'rev', 'ketto', null, null, false, { redirect: false, splitRef: 'z:1' })).toThrow(/UNIQUE/)
  })
  it('T3.17 look-alike request ids do not count as the same request', async () => {
    createAgentMessage('issuer', 'coder', 'x', null, null, false, { redirect: false, splitRef: 'aXb:1' })
    createAgentMessage('issuer', 'coder', 'x', null, null, false, { redirect: false, splitRef: 'abc:1' })
    for (const id of ['a_b', 'a-b']) {
      const out = await run({ requestId: id, parts: parts(2, id) })
      expect(out.status).toBe(200)
      expect(out.body.sent).toBe(1)
    }
    // '%' is not a legal request id at all
    expect((await run({ requestId: 'a%', parts: parts(2) })).status).toBe(400)
  })
})

describe('T3.14 / T3.15 the availability read outlives the lease', () => {
  it('T3.14 resolves after the lease ran out: nothing is sent, the card is free again, no 500', async () => {
    let release!: () => void
    state.gate = new Promise<void>((r) => { release = r })
    const pending = run({ requestId: 's1', card: CARD, parts: parts(3) })
    vi.setSystemTime(Date.now() + SPLIT_LEASE_MS + 1)
    release()
    const out = await pending
    expect(out.status).toBe(503)
    expect(out.body.error).toBe('lease_expired')
    expect(String(out.body.message)).toContain('30')
    expect(sentMessages()).toBe(0)
    expect(status('s1')).toBe('aborted')
    expect(liveClaims()).toEqual([])
  })
  it('T3.14 a read that never answers ends after the cap with a sentence saying so', async () => {
    state.gate = new Promise<void>(() => {})
    const pending = run({ requestId: 's2', card: CARD, parts: parts(3) })
    await vi.advanceTimersByTimeAsync(AVAILABILITY_CAP_MS + 1)
    const out = await pending
    expect(out.status).toBe(503)
    expect(String(out.body.message)).toContain(String(AVAILABILITY_CAP_MS / 1000))
    expect(status('s2')).toBe('aborted')
    expect(sentMessages()).toBe(0)
  })
  it('T3.15 / T3.30 another request takes the card over meanwhile: the first one sends nothing', async () => {
    let release!: () => void
    state.gate = new Promise<void>((r) => { release = r })
    const first = run({ requestId: 't1', card: CARD, parts: parts(3) })
    vi.setSystemTime(Date.now() + SPLIT_LEASE_MS + 1)
    state.gate = null
    const second = await run({ requestId: 't2', card: CARD, parts: parts(3, 'uj') })
    expect(second.status).toBe(200)
    const afterSecond = sentMessages()
    release()
    const out = await first
    expect(out.status).toBe(409)
    expect(out.body.error).toBe('request_abandoned')
    expect(sentMessages()).toBe(afterSecond)
    expect(count("SELECT count(*) AS n FROM agent_messages WHERE split_ref LIKE 't1:%'")).toBe(0)
  })
})

describe('T3.11 / T3.26-T3.28 an abandoned running request', () => {
  it('T3.11 the same id answers 409 with what went out and what is left; nothing continues by itself', async () => {
    await abandonAfter(2, { requestId: 'ab', card: CARD, parts: parts(5) })
    const before = sentMessages()
    const out = await run({ requestId: 'ab', card: CARD, parts: parts(5) })
    expect(out.status).toBe(409)
    expect(out.body.error).toBe('request_abandoned')
    expect((out.body.sent as unknown[]).length).toBe(2)
    expect((out.body.remainingParts as { index: number }[]).map((p) => p.index)).toEqual([3, 4])
    expect(sentMessages()).toBe(before)
  })
  it('T3.27 if releasing the claim fails, nothing of the takeover happens', async () => {
    await abandonAfter(1, { requestId: 'ab2', card: CARD, parts: parts(3) })
    getDb().prepare("UPDATE split_dispatches SET status = 'running', owner_token = 'tok', lease_until = 0 WHERE request_id = 'ab2'").run()
    getDb().prepare("UPDATE card_work_claims SET released_at = NULL WHERE kind = 'split' AND ref = 'ab2'").run()
    const undo = failOn('card_work_claims', 'UPDATE')
    const out = await run({ requestId: 'uj', card: CARD, parts: parts(2, 'x') })
    undo()
    expect(out.status).toBe(500)
    expect(status('ab2')).toBe('running')
    expect(status('uj')).toBeUndefined()
  })
  it('T3.28 after the takeover the abandoned request holds no claim of its own, and a new request goes through', async () => {
    await abandonAfter(1, { requestId: 'ab3', card: CARD, parts: parts(3) })
    for (const c of all("SELECT id FROM card_work_claims WHERE kind = 'split-part'")) releaseClaimById(c.id as number)
    const out = await run({ requestId: 'next', card: CARD, parts: parts(2, 'x') })
    expect(out.status).toBe(200)
    expect(status('ab3')).toBe('abandoned')
    expect(count("SELECT count(*) AS n FROM card_work_claims WHERE kind = 'split' AND ref = 'ab3' AND released_at IS NULL")).toBe(0)
  })
})

describe('T3.19 / T3.24 / T3.31 / T3.36 / T3.37 continuing', () => {
  it('T3.19 / T3.24 / T3.31 all parts again is refused, only the missing ones go through, old rows stay byte for byte', async () => {
    await abandonAfter(2, { requestId: 'a1', card: CARD, parts: parts(5) })
    const oldClaims = JSON.stringify(all("SELECT * FROM card_work_claims WHERE kind = 'split-part' ORDER BY id"))
    const everything = await run({ requestId: 'a2', continues: 'a1', card: CARD, parts: parts(5) })
    expect(everything.status).toBe(409)
    expect(everything.body.error).toBe('duplicate_part')
    expect((everything.body.remainingParts as { title: string }[]).map((p) => p.title)).toEqual(['resz 4', 'resz 5'])
    expect(sentMessages()).toBe(2)
    // the dispatcher keeps its own first part, the two missing ones are handed out
    const missing = await run({ requestId: 'a2', continues: 'a1', card: CARD, parts: [{ title: 'sajat', brief: 'sajat' }, ...parts(5).slice(3)] })
    expect(missing.status).toBe(200)
    expect(missing.body.sent).toBe(2)
    expect(sentMessages()).toBe(4)
    expect(JSON.stringify(all("SELECT * FROM card_work_claims WHERE kind = 'split-part' ORDER BY id").slice(0, 2))).toBe(oldClaims)
  })
  it('T3.20 without continues the repeat is refused', async () => {
    await abandonAfter(2, { requestId: 'b1', card: CARD, parts: parts(5) })
    const out = await run({ requestId: 'b2', card: CARD, parts: parts(5) })
    expect(out.status).toBe(409)
    expect(sentMessages()).toBe(2)
  })
  it('T3.38 without continues the live claims block, and the answer names one', async () => {
    await abandonAfter(1, { requestId: 'c1', card: CARD, parts: parts(3) })
    const out = await run({ requestId: 'c2', card: CARD, parts: parts(3, 'mas') })
    expect(out.status).toBe(409)
    expect(out.body.error).toBe('card_busy')
    expect((out.body.blockers as { kind: string; ref: string }[])[0]).toMatchObject({ kind: 'split-part', ref: 'c1:1' })
    expect(String(out.body.message)).toContain('c1:1')
  })
  it('T3.36 / T3.37 a chain A -> B -> C goes through; every part exists once; earlier claims are untouched', async () => {
    const own = { title: 'sajat', brief: 'sajat' }
    const rest = parts(4, 'lanc')
    await abandonAfter(1, { requestId: 'A', card: CARD, parts: [own, ...rest] })
    await abandonAfter(1, { requestId: 'B', continues: 'A', card: CARD, parts: [own, ...rest.slice(1)] })
    const before = JSON.stringify(all("SELECT * FROM card_work_claims WHERE kind = 'split-part' ORDER BY id"))
    const out = await run({ requestId: 'C', continues: 'B', card: CARD, parts: [own, ...rest.slice(2)] })
    expect(out.status).toBe(200)
    expect(out.body.sent).toBe(2)
    expect(count('SELECT count(DISTINCT part_key) AS n FROM split_parts')).toBe(4)
    expect(partRows()).toBe(4)
    expect(JSON.stringify(all("SELECT * FROM card_work_claims WHERE kind = 'split-part' ORDER BY id").slice(0, 2))).toBe(before)
  })
  it('T3.50 cardless chains continue too; mixing cardless and card is refused', async () => {
    await abandonAfter(1, { requestId: 'n1', parts: parts(3) })
    const mixed = await run({ requestId: 'n2', continues: 'n1', card: CARD, parts: [{ title: 'sajat', brief: 'sajat' }, parts(3)[2]!] })
    expect(mixed.status).toBe(409)
    expect(mixed.body.error).toBe('continues_invalid')
    expect(sentMessages()).toBe(1)
    const ok = await run({ requestId: 'n3', continues: 'n1', parts: [{ title: 'sajat', brief: 'sajat' }, parts(3)[2]!] })
    expect(ok.status).toBe(200)
    expect(ok.body.sent).toBe(1)
  })
  it('T3.35 invalid continues: unknown, running, done, aborted, other dispatcher, other card -- nothing goes out', async () => {
    const insert = getDb().prepare("INSERT INTO split_dispatches (request_id, dispatcher, card_id, status, owner_token, lease_until, parts_json, created_at, updated_at) VALUES (?, ?, ?, ?, 't', ?, '[]', 1, 1)")
    const later = Date.now() + SPLIT_LEASE_MS
    insert.run('run', 'issuer', null, 'running', later)
    insert.run('fin', 'issuer', null, 'done', later)
    insert.run('abo', 'issuer', null, 'aborted', later)
    insert.run('foreign', 'rev', null, 'abandoned', 0)
    insert.run('othercard', 'issuer', OTHER_CARD, 'abandoned', 0)
    for (const bad of ['nincs', 'run', 'fin', 'abo', 'foreign', 'othercard']) {
      const out = await run({ requestId: `new-${bad}`, continues: bad, parts: parts(2) })
      expect(out.status, bad).toBe(409)
      expect(out.body.error, bad).toBe('continues_invalid')
    }
    expect(sentMessages()).toBe(0)
  })
  it('T3.35 an invalid link in the middle of the chain refuses the whole chain', async () => {
    const insert = getDb().prepare("INSERT INTO split_dispatches (request_id, dispatcher, card_id, status, owner_token, lease_until, parts_json, created_at, updated_at, continues) VALUES (?, ?, NULL, ?, 't', 0, '[]', 1, 1, ?)")
    insert.run('root', 'rev', 'abandoned', null)
    insert.run('mid', 'issuer', 'abandoned', 'root')
    const out = await run({ requestId: 'tip', continues: 'mid', parts: parts(2) })
    expect(out.body.error).toBe('continues_invalid')
    expect(sentMessages()).toBe(0)
  })
})

describe('T3.21 / T3.32 / T3.34 / T3.39 clashes', () => {
  it('T3.21 / T3.42 two requests running side by side with the same part: it is sent once', async () => {
    let release!: () => void
    state.gate = new Promise<void>((r) => { release = r })
    const one = run({ requestId: 'p1', parts: parts(2) })
    const two = run({ requestId: 'p2', parts: parts(2) })
    release()
    const [x, y] = await Promise.all([one, two])
    expect((x.body.sent as number) + (y.body.sent as number)).toBe(1)
    expect(sentMessages()).toBe(1)
    const kept = [x, y].find((r) => r.body.sent === 0)!
    expect((kept.body.assignments as { reason: string | null }[])[1]!.reason).toBe('duplicate_part')
  })
  it('T3.32 an independent agent claim blocks with 409; once released the hand-out goes through', async () => {
    const claim = claimCardWork({ cardId: CARD, holder: 'rev', kind: 'dispatch' })
    expect((await run({ requestId: 'i1', card: CARD, parts: parts(2) })).status).toBe(409)
    releaseClaimById(claim.id)
    expect((await run({ requestId: 'i2', card: CARD, parts: parts(2) })).status).toBe(200)
  })
  it('T3.34 releasing a claim in any of the three ways (or letting it expire) frees the part, with no write to split_parts', async () => {
    const ways: [string, () => void][] = [
      ['releaseClaimById', () => { for (const c of all("SELECT id FROM card_work_claims WHERE kind = 'split-part'")) releaseClaimById(c.id as number) }],
      ['releaseCardWork', () => { releaseCardWork({ cardId: CARD, holder: 'coder' }) }],
      ['owner', () => { releaseCardClaims(CARD, 'tulaj') }],
      ['expiry', () => { vi.setSystemTime(Date.now() + CARD_CLAIM_TTL_MS + 1) }],
    ]
    let n = 0
    for (const [name, free] of ways) {
      const body = { card: CARD, parts: parts(2, `szabad-${name}`) }
      expect((await run({ ...body, requestId: `w${++n}` })).body.sent, name).toBe(1)
      const rows = JSON.stringify(all('SELECT * FROM split_parts ORDER BY id'))
      free()
      expect(JSON.stringify(all('SELECT * FROM split_parts ORDER BY id'))).toBe(rows)
      // the dispatcher's own claim from the finished request is ignored for itself
      const again = await run({ ...body, requestId: `w${++n}` })
      expect(again.status, name).toBe(200)
      expect(again.body.sent, name).toBe(1)
      for (const c of all("SELECT id FROM card_work_claims WHERE released_at IS NULL")) releaseClaimById(c.id as number)
    }
  })
})

describe('T3.43 / T3.45 / T3.47 / T3.61 / T3.65 re-issue', () => {
  const claimRows = () => JSON.stringify(all("SELECT * FROM card_work_claims WHERE kind = 'split-part' ORDER BY id").slice(0, 1))
  for (const [label, card, ttl] of [['card', CARD, CARD_CLAIM_TTL_MS], ['cardless', undefined, CARD_CLAIM_TTL_MS]] as const) {
    it(`T3.43 ${label}: after 6 h + 1 ms the part can be handed out again; the old rows stay as they were`, async () => {
      const first = await run({ requestId: 'e1', card, parts: parts(2) })
      const firstId = (first.body.assignments as { messageId: number }[])[1]!.messageId
      const snapshot = () => [claimRows(), JSON.stringify(all('SELECT * FROM split_parts WHERE request_id = ?', 'e1')), JSON.stringify(all('SELECT * FROM agent_messages WHERE id = ?', firstId))]
      const before = snapshot()
      vi.setSystemTime(Date.now() + ttl + 1)
      const out = await run({ requestId: 'e2', card, parts: parts(2) })
      expect(out.status).toBe(200)
      expect(out.body.sent).toBe(1)
      expect(snapshot()).toEqual(before)
      const reissued = (out.body.reissued as { previous: { requestId: string; messageId: number; reason: string; message: string } }[])[0]!.previous
      expect(reissued).toMatchObject({ requestId: 'e1', messageId: firstId, reason: 'expired' })
      expect(reissued.message).toMatch(/lejárt/)
      expect(reissued.message).not.toMatch(/elkészült|befejez/i)
    })
  }
  it('T3.45 / T3.61 a card part released by the owner: reason "released", and the card comment says it too', async () => {
    await run({ requestId: 'e3', card: CARD, parts: parts(2) })
    releaseCardClaims(CARD, 'tulaj')
    const out = await run({ requestId: 'e4', card: CARD, parts: parts(2) })
    const previous = (out.body.reissued as { previous: { reason: string; message: string } }[])[0]!.previous
    expect(previous.reason).toBe('released')
    const comments = all('SELECT content FROM kanban_comments WHERE card_id = ? ORDER BY id', CARD).map((r) => String(r.content))
    expect(comments.at(-1)).toContain(previous.message)
    expect(comments.at(-1)).not.toMatch(/elkészült|befejez/i)
  })
  it('T3.61 a cardless part released by the owner is reported as released too', async () => {
    await run({ requestId: 'e5', parts: parts(2) })
    expect(releaseSplitParts('e5', 'tulaj').body.changed).toBe(1)
    const out = await run({ requestId: 'e6', parts: parts(2) })
    expect((out.body.reissued as { previous: { reason: string } }[])[0]!.previous.reason).toBe('released')
  })
})

describe('T3.56 the boundary: now === expires_at is already expired, in both scopes', () => {
  for (const [label, card] of [['card', CARD], ['cardless', undefined]] as const) {
    it(`${label}: -1 ms live, 0 and +1 ms expired`, async () => {
      for (const [offset, live] of [[-1, true], [0, false], [1, false]] as const) {
        initDatabase(':memory:')
        ensureClaimTable()
        ensureSplitSchema(getDb())
        createKanbanCard({ id: CARD, title: 'k', status: 'in_progress' })
        const start = Date.now()
        await run({ requestId: 'g1', card, parts: parts(2) })
        vi.setSystemTime(start + CARD_CLAIM_TTL_MS + offset)
        const out = await run({ requestId: 'g2', card, parts: parts(2) })
        expect(out.status === 409, `${label} ${offset}`).toBe(live)
        vi.setSystemTime(start)
      }
    })
  }
})

describe('T3.68 an ordinary card claim next to a live split part', () => {
  it('adds its own row; the split-part row stays byte for byte', async () => {
    await run({ requestId: 'k1', card: CARD, parts: parts(2) })
    const row = () => JSON.stringify(all("SELECT * FROM card_work_claims WHERE kind = 'split-part'"))
    const before = row()
    const own = claimCardWork({ cardId: CARD, holder: 'coder', kind: 'dispatch', ref: 'uzenet' })
    expect(own.kind).toBe('dispatch')
    expect(row()).toBe(before)
  })
})

describe('T3.13 / T3.16 notification', () => {
  it('T3.13 a rolled-back part notifies nobody; a committed one notifies once', async () => {
    const seen: number[] = []
    const off = onAgentMessageCreated((m) => { seen.push(m.id) })
    const undo = failOn('split_parts', 'INSERT')
    await run({ requestId: 'm1', parts: parts(2) })
    undo()
    expect(seen).toEqual([])
    await run({ requestId: 'm2', parts: parts(2, 'jo') })
    off()
    expect(seen.length).toBe(1)
  })
})

describe('partKey', () => {
  it('ignores case and spacing only', () => {
    expect(partKey({ title: ' A  b', brief: 'C' })).toBe(partKey({ title: 'a B', brief: 'c ' }))
    expect(partKey({ title: 'a', brief: 'b' })).not.toBe(partKey({ title: 'ab', brief: '' }))
  })
})
