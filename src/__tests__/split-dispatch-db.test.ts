// #1057 / #1070, plan v15: the parallel hand-out against a REAL database (no mocked db.js).
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyRoles } from '../context-broker.js'

const state = vi.hoisted(() => ({
  avail: [] as Array<{ agent: string; available: boolean }>,
  gate: null as null | Promise<void>,
  broker: 'issuer',
}))

vi.mock('../web/agent-availability-watch.js', () => ({
  currentAvailability: async () => {
    if (state.gate) await state.gate
    return state.avail
  },
}))
vi.mock('../web/context-broker-store.js', async (orig) => {
  const real = await orig<typeof import('../web/context-broker-store.js')>()
  return {
    ...real,
    resolveEffectiveBroker: () => ({ effective: state.broker }),
    readBrokerConfig: () => ({ designated: state.broker, updatedAt: null, cleanStart: false, handBackAfterSeconds: 0, roles: { ...emptyRoles(), implementer: ['coder'] } }),
  }
})

import { createKanbanCard, getDb, initDatabase, onAgentMessageCreated } from '../db.js'
import { ensureSplitSchema, dropSplitGuardTriggers, SPLIT_GUARD_TRIGGERS } from '../split-schema.js'
import { CARD_CLAIM_TTL_MS, checkCardWork, ensureClaimTable, releaseClaimById } from '../web/card-work-guard.js'
import { partKey, runSplitDispatch } from '../web/split-dispatch.js'

const CARD = 'ab9d1f19-0000-4000-8000-000000001057'
const A = (agent: string, available = true) => ({ agent, available })
const parts = (n: number, prefix = 'resz') => Array.from({ length: n }, (_, i) => ({ title: `${prefix} ${i + 1}`, brief: `leiras ${i + 1}` }))
const count = (sql: string, ...args: unknown[]) => (getDb().prepare(sql).get(...args) as { n: number }).n

beforeEach(() => {
  initDatabase(':memory:')
  state.avail = [A('issuer'), A('coder'), A('rev'), A('down', false)]
  state.gate = null
  state.broker = 'issuer'
  ensureClaimTable()
  ensureSplitSchema(getDb())
  createKanbanCard({ id: CARD, title: 'Parhuzamos kiosztas', status: 'in_progress' })
})

describe('H1/H4: who may hand out', () => {
  it('a name in the body that is not the caller is refused, nothing is written', async () => {
    const out = await runSplitDispatch('issuer', { dispatcher: 'rev', parts: parts(2) })
    expect(out.status).toBe(403)
    expect(count('SELECT count(*) AS n FROM split_dispatches')).toBe(0)
  })
  it('a caller that is not the effective broker (an owner name included) is refused', async () => {
    const out = await runSplitDispatch('boss', { parts: parts(2) })
    expect(out.status).toBe(403)
    expect(out.body.error).toBe('not_broker')
  })
})

describe('T3.4 bad bodies write nothing', () => {
  for (const bad of [null, [], 42, 'x', {}, { parts: [{ title: 7, brief: 'x' }] }, { parts: [] }]) {
    it(`400 for ${JSON.stringify(bad)}`, async () => {
      const out = await runSplitDispatch('issuer', bad)
      expect(out.status).toBe(400)
      expect(count('SELECT count(*) AS n FROM split_dispatches')).toBe(0)
    })
  }
})

describe('T3.1 two parallel requests on one card', () => {
  it('exactly one is accepted, the other gets 409, every message goes out once', async () => {
    let release!: () => void
    state.gate = new Promise<void>((r) => { release = r })
    const first = runSplitDispatch('issuer', { card: CARD, requestId: 'r1', parts: parts(3) })
    const second = runSplitDispatch('issuer', { card: CARD, requestId: 'r2', parts: parts(3, 'masik') })
    const secondOut = await second
    expect(secondOut.status).toBe(409)
    release()
    const firstOut = await first
    expect(firstOut.status).toBe(200)
    expect(count("SELECT count(*) AS n FROM agent_messages WHERE split_ref IS NOT NULL")).toBe(2)
  })
})

describe('T3.7/T3.8 messages and part rows agree', () => {
  it('sent count = messages with the request prefix = part rows; replay sends nothing', async () => {
    const out = await runSplitDispatch('issuer', { card: CARD, requestId: 'req-a', parts: parts(3) })
    expect(out.status).toBe(200)
    expect(out.body.sent).toBe(2)
    expect(count("SELECT count(*) AS n FROM agent_messages WHERE substr(split_ref, 1, length(?)) = ?", 'req-a:', 'req-a:')).toBe(2)
    expect(count('SELECT count(*) AS n FROM split_parts WHERE request_id = ?', 'req-a')).toBe(2)
    const again = await runSplitDispatch('issuer', { card: CARD, requestId: 'req-a', parts: parts(3) })
    expect(again.status).toBe(200)
    expect(count("SELECT count(*) AS n FROM agent_messages WHERE split_ref IS NOT NULL")).toBe(2)
  })
  it('the same requestId with different content is a conflict, nothing is sent', async () => {
    await runSplitDispatch('issuer', { card: CARD, requestId: 'req-b', parts: parts(2) })
    const out = await runSplitDispatch('issuer', { card: CARD, requestId: 'req-b', parts: parts(2, 'mas') })
    expect(out.status).toBe(409)
    expect(count("SELECT count(*) AS n FROM agent_messages WHERE split_ref IS NOT NULL")).toBe(1)
  })
})

describe('T3.12/T3.16 listener', () => {
  it('a hand-out notifies exactly once per sent message, after commit', async () => {
    const seen: number[] = []
    onAgentMessageCreated((m) => { seen.push(m.id) })
    await runSplitDispatch('issuer', { card: CARD, requestId: 'req-n', parts: parts(3) })
    expect(seen).toHaveLength(2)
  })
})

describe('T3.20/T3.21/T3.23 duplicate parts', () => {
  it('the same part on the same card under a new requestId is refused while its claim lives', async () => {
    await runSplitDispatch('issuer', { card: CARD, requestId: 'one', parts: parts(2) })
    const out = await runSplitDispatch('issuer', { card: CARD, requestId: 'two', parts: parts(2) })
    expect(out.status).toBe(409)
    expect(count("SELECT count(*) AS n FROM agent_messages WHERE split_ref IS NOT NULL")).toBe(1)
  })
  it('after the claim expired the same part can be handed out again', async () => {
    await runSplitDispatch('issuer', { card: CARD, requestId: 'one', parts: parts(2) })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + CARD_CLAIM_TTL_MS + 1)
    try {
      const out = await runSplitDispatch('issuer', { card: CARD, requestId: 'two', parts: parts(2) })
      expect(out.status).toBe(200)
      expect(out.body.sent).toBe(1)
    } finally {
      clock.mockRestore()
    }
    expect(count("SELECT count(*) AS n FROM agent_messages WHERE split_ref IS NOT NULL")).toBe(2)
  })
  it('T3.34 a part whose claim the recipient released can be handed out again, without touching the part row', async () => {
    await runSplitDispatch('issuer', { card: CARD, requestId: 'one', parts: parts(2) })
    const claim = getDb().prepare("SELECT id FROM card_work_claims WHERE kind = 'split-part'").get() as { id: number }
    releaseClaimById(claim.id)
    const out = await runSplitDispatch('issuer', { card: CARD, requestId: 'two', parts: parts(2) })
    expect(out.status).toBe(200)
    expect(out.body.sent).toBe(1)
    expect((out.body.reissued as unknown[]).length).toBe(1)
    expect(count('SELECT count(*) AS n FROM split_parts WHERE released_at IS NOT NULL')).toBe(0)
  })
  it('T3.49 a cardless part and a card part with the same text do not block each other', async () => {
    expect((await runSplitDispatch('issuer', { requestId: 'nc', parts: parts(2) })).body.sent).toBe(1)
    const out = await runSplitDispatch('issuer', { card: CARD, requestId: 'c', parts: parts(2) })
    expect(out.status).toBe(200)
    expect(out.body.sent).toBe(1)
  })
  it('a live claim is seen even when the code bridge table does not exist yet (fresh install)', async () => {
    getDb().exec('DROP TABLE IF EXISTS code_tasks')
    await runSplitDispatch('issuer', { card: CARD, requestId: 'one', parts: parts(2) })
    expect(checkCardWork(CARD, { skipLanded: true }).kind).toBe('active')
  })
})

describe('T3.41 cardless hand-out', () => {
  it('writes no card claim, has its own expiry, and the same part is refused for the same dispatcher', async () => {
    const out = await runSplitDispatch('issuer', { requestId: 'nc-1', parts: parts(2) })
    expect(out.status).toBe(200)
    const row = getDb().prepare('SELECT card_id, claim_id, expires_at FROM split_parts WHERE request_id = ?').get('nc-1') as { card_id: unknown; claim_id: unknown; expires_at: number }
    expect(row.card_id).toBeNull()
    expect(row.claim_id).toBeNull()
    expect(row.expires_at).toBeGreaterThan(Date.now() + CARD_CLAIM_TTL_MS - 60_000)
    const again = await runSplitDispatch('issuer', { requestId: 'nc-2', parts: parts(2) })
    expect(again.status).toBe(409)
  })
})

describe('T3.52-T3.55 guard triggers', () => {
  it('a part row is never deleted and only released_at may be set', async () => {
    await runSplitDispatch('issuer', { card: CARD, requestId: 'g-1', parts: parts(2) })
    const db = getDb()
    expect(() => db.prepare('DELETE FROM split_parts').run()).toThrow(/split_guard/)
    expect(() => db.prepare("UPDATE split_parts SET to_agent = 'x'").run()).toThrow(/split_guard/)
    // A card part has no release of its own: the claim is the single state (plan v8).
    expect(() => db.prepare('UPDATE split_parts SET released_at = ?').run(1)).toThrow(/CHECK/)
  })
  it('a cardless part may be released exactly once', async () => {
    await runSplitDispatch('issuer', { requestId: 'g-nc', parts: parts(2) })
    const db = getDb()
    expect(db.prepare('UPDATE split_parts SET released_at = ?').run(1).changes).toBe(1)
    expect(() => db.prepare('UPDATE split_parts SET released_at = ?').run(2)).toThrow(/split_guard/)
  })
  it('a linked message and a linked claim cannot be deleted', async () => {
    await runSplitDispatch('issuer', { card: CARD, requestId: 'g-2', parts: parts(2) })
    const db = getDb()
    expect(() => db.prepare('DELETE FROM agent_messages WHERE split_ref IS NOT NULL').run()).toThrow(/split_guard/)
    expect(() => db.prepare("DELETE FROM card_work_claims WHERE kind = 'split-part'").run()).toThrow(/split_guard/)
  })
})

describe('T3.74 revert: the triggers can be dropped by name, tables and rows stay', () => {
  it('dropSplitGuardTriggers removes every guard trigger and keeps the data', async () => {
    await runSplitDispatch('issuer', { card: CARD, requestId: 'rv-1', parts: parts(2) })
    const db = getDb()
    dropSplitGuardTriggers(db)
    for (const name of SPLIT_GUARD_TRIGGERS) {
      expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name)).toEqual({ n: 0 })
    }
    db.prepare("UPDATE agent_messages SET status = 'done'").run()
    // The retention purge exactly as it is on main, before the hand-out existed.
    expect(db.prepare("DELETE FROM agent_messages WHERE created_at < ? AND status IN ('done','failed')").run(Math.floor(Date.now() / 1000) + 60).changes).toBe(1)
    expect(db.prepare('DELETE FROM card_work_claims').run().changes).toBeGreaterThan(0)
    expect(count('SELECT count(*) AS n FROM split_parts')).toBe(1)
  })
})

describe('partKey', () => {
  it('ignores case and whitespace', () => {
    expect(partKey({ title: ' A  b ', brief: 'X' })).toBe(partKey({ title: 'a b', brief: 'x' }))
  })
})
