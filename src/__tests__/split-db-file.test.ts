// #1057 / #1070, plan v15: schema protection, revert and retention on a REAL database FILE, with a second connection.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { emptyRoles } from '../context-broker.js'

const state = vi.hoisted(() => ({ gate: null as null | Promise<void>, retention: '0' }))

vi.mock('../web/agent-availability-watch.js', () => ({
  currentAvailability: async () => {
    if (state.gate) await state.gate
    return [{ agent: 'issuer', available: true }, { agent: 'coder', available: true }, { agent: 'rev', available: true }]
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
vi.mock('../settings-store.js', async (orig) => {
  const real = await orig<typeof import('../settings-store.js')>()
  return { ...real, getEffectiveSettingValue: (key: string) => (key === 'AGENT_MESSAGE_RETENTION_DAYS' ? state.retention : real.getEffectiveSettingValue(key)) }
})

import {
  createAgentMessage, createKanbanCard, getDb, initDatabase, markMessageDelivered, markMessageDone, markMessageFailed,
  pruneAgentMessages, stampMessageTrace,
} from '../db.js'
import { SPLIT_GUARD_TRIGGERS, dropSplitGuardTriggers, ensureSplitSchema } from '../split-schema.js'
import { claimCardWork, ensureClaimTable, releaseCardWork, releaseClaimById } from '../web/card-work-guard.js'
import { releaseCardClaims } from '../web/split-release.js'
import { runSplitDispatch } from '../web/split-dispatch.js'
import { planSplit } from '../work-split.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const CARD = 'ab9d1f19-0000-4000-8000-000000001057'
const parts = (n: number, prefix = 'resz') => Array.from({ length: n }, (_, i) => ({ title: `${prefix} ${i + 1}`, brief: `leiras ${i + 1}` }))
const all = (sql: string, ...args: unknown[]) => getDb().prepare(sql).all(...args) as Record<string, unknown>[]
const count = (sql: string, ...args: unknown[]) => (getDb().prepare(sql).get(...args) as { n: number }).n
const triggers = () => count("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'split\\_guard\\_%' ESCAPE '\\'")
const run = (body: Record<string, unknown>) => runSplitDispatch('issuer', body)

let dir = ''
let file = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'split-db-'))
  file = join(dir, 'test.db')
  state.gate = null
  state.retention = '0'
  initDatabase(file)
  ensureClaimTable()
  ensureSplitSchema(getDb())
  createKanbanCard({ id: CARD, title: 'Parhuzamos kiosztas', status: 'in_progress' })
})
afterEach(() => {
  try { getDb().close() } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true })
})

/** A card hand-out (message 1, claim, part) and a cardless one. */
async function seed(): Promise<void> {
  expect((await run({ requestId: 'c1', card: CARD, parts: parts(2) })).body.sent).toBe(1)
  expect((await run({ requestId: 'n1', parts: parts(2, 'nocard') })).body.sent).toBe(1)
}
const linkedClaim = () => (getDb().prepare("SELECT claim_id AS id FROM split_parts WHERE card_id IS NOT NULL").get() as { id: number }).id
const linkedMessage = () => (getDb().prepare("SELECT message_id AS id FROM split_parts WHERE card_id IS NOT NULL").get() as { id: number }).id

describe('T3.18 another connection holds the database', () => {
  it('T3.18 locked before the request is taken: it fails with a sentence, nothing is written', async () => {
    getDb().pragma('busy_timeout = 100')
    const other = new Database(file)
    other.exec('BEGIN IMMEDIATE')
    const out = await run({ requestId: 'busy1', card: CARD, parts: parts(2) })
    other.exec('ROLLBACK')
    other.close()
    expect(out.status).toBe(500)
    expect(String(out.body.message)).toContain('nem sikerült')
    expect(count('SELECT count(*) AS n FROM split_dispatches')).toBe(0)
  })
  it('T3.18 locked after the availability read: nothing goes out and nothing half-written stays', async () => {
    getDb().pragma('busy_timeout = 100')
    let release!: () => void
    state.gate = new Promise<void>((r) => { release = r })
    const pending = run({ requestId: 'busy2', card: CARD, parts: parts(2) })
    const other = new Database(file)
    other.exec('BEGIN IMMEDIATE')
    release()
    const out = await pending
    other.exec('ROLLBACK')
    other.close()
    expect(out.status).toBe(503)
    expect(String(out.body.message)).toContain('semmi nem ment el')
    expect(count('SELECT count(*) AS n FROM agent_messages')).toBe(0)
    expect(count('SELECT count(*) AS n FROM split_parts')).toBe(0)
  })
})

describe('T3.21 two requests on the same card with the same parts', () => {
  it('T3.21 exactly one message goes out', async () => {
    let release!: () => void
    state.gate = new Promise<void>((r) => { release = r })
    const one = run({ requestId: 'x1', card: CARD, parts: parts(2) })
    const two = run({ requestId: 'x2', card: CARD, parts: parts(2) })
    release()
    const results = await Promise.all([one, two])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(count('SELECT count(*) AS n FROM agent_messages')).toBe(1)
    expect(count('SELECT count(*) AS n FROM split_parts')).toBe(1)
  })
})

describe('T3.47 the schema refuses mixed rows', () => {
  it('T3.47 CHECK and UNIQUE', async () => {
    await seed()
    const db = getDb()
    // The link trigger would answer first; take it away so that the table's own constraints are measured.
    db.exec('DROP TRIGGER split_guard_parts_insert')
    const ins = db.prepare('INSERT INTO split_parts (dispatcher, card_id, part_key, request_id, idx, to_agent, message_id, created_at, claim_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)')
    expect(() => ins.run('issuer', null, 'k', 'r', 1, 'coder', 99, 77, 5)).toThrow(/CHECK/)
    expect(() => ins.run('issuer', CARD, 'k', 'r', 1, 'coder', 99, null, null)).toThrow(/CHECK/)
    expect(() => ins.run('issuer', null, 'k', 'r', 1, 'coder', 99, null, null)).toThrow(/CHECK/)
    expect(() => ins.run('issuer', CARD, 'k', 'r', 1, 'coder', 99, 77, 5)).toThrow(/CHECK/)
    expect(() => ins.run('issuer', null, 'k', 'n1', 1, 'coder', 99, null, 5)).toThrow(/UNIQUE/)
    expect(() => ins.run('issuer', CARD, 'k', 'r2', 1, 'coder', 99, linkedClaim(), null)).toThrow(/UNIQUE/)
  })
})

describe('T3.51 the order inside a part', () => {
  it('T3.51 claim, then message, then part row; the part row names that message', async () => {
    const db = getDb()
    db.exec('CREATE TABLE order_log (n INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT)')
    db.exec("CREATE TRIGGER l1 AFTER INSERT ON agent_messages BEGIN INSERT INTO order_log (what) VALUES ('message'); END")
    db.exec("CREATE TRIGGER l2 AFTER INSERT ON split_parts BEGIN INSERT INTO order_log (what) VALUES ('part'); END")
    db.exec("CREATE TRIGGER l3 AFTER INSERT ON card_work_claims WHEN NEW.kind = 'split-part' BEGIN INSERT INTO order_log (what) VALUES ('claim'); END")
    await run({ requestId: 'o1', card: CARD, parts: parts(2) })
    expect(all('SELECT what FROM order_log ORDER BY n').map((r) => r.what)).toEqual(['claim', 'message', 'part'])
    expect(count('SELECT count(*) AS n FROM split_parts p JOIN agent_messages m ON m.id = p.message_id')).toBe(1)
  })
})

describe('T3.52 foreign keys', () => {
  it('T3.52 the connection has foreign_keys on; the protection holds with it off as well; claims exist before parts', async () => {
    const measured = getDb().pragma('foreign_keys', { simple: true })
    console.log(`measured PRAGMA foreign_keys = ${measured}`)
    expect(measured).toBe(1)
    await seed()
    getDb().pragma('foreign_keys = OFF')
    expect(() => getDb().prepare('DELETE FROM card_work_claims WHERE id = ?').run(linkedClaim())).toThrow(/split_guard/)
    expect(() => getDb().prepare('DELETE FROM agent_messages WHERE id = ?').run(linkedMessage())).toThrow(/split_guard/)
    const fresh = join(dir, 'fresh.db')
    initDatabase(fresh)
    ensureSplitSchema(getDb())
    expect(count("SELECT count(*) AS n FROM sqlite_master WHERE name = 'card_work_claims'")).toBe(1)
  })
  it('why there is no REFERENCES: after a revert a foreign key would break the old retention delete', () => {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    db.exec(`CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, status TEXT);
      CREATE TABLE split_parts (id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES agent_messages(id));
      INSERT INTO agent_messages VALUES (1, 'done'), (2, 'done'); INSERT INTO split_parts VALUES (1, 1);`)
    expect(() => db.prepare("DELETE FROM agent_messages WHERE status IN ('done','failed')").run()).toThrow(/FOREIGN KEY/)
    expect((db.prepare('SELECT count(*) AS n FROM agent_messages').get() as { n: number }).n).toBe(2)
    db.close()
  })
})

describe('T3.53 / T3.54 a part row must match its claim and its message', () => {
  function fixture() {
    const db = getDb()
    const msg = (ref: string, to = 'coder') => createAgentMessage('issuer', to, 'x', null, null, false, { redirect: false, splitRef: ref }).id
    const claim = (card: string, holder: string, kind: string, ref: string) =>
      Number(db.prepare('INSERT INTO card_work_claims (card_id, holder, kind, ref, created_at, expires_at) VALUES (?, ?, ?, ?, 1, ?)').run(card, holder, kind, ref, Date.now() + 1000).lastInsertRowid)
    const part = (request: string, card: string | null, messageId: number, claimId: number | null) =>
      db.prepare("INSERT INTO split_parts (dispatcher, card_id, part_key, request_id, idx, to_agent, message_id, created_at, claim_id, expires_at) VALUES ('issuer', ?, 'k', ?, 1, 'coder', ?, 1, ?, ?)")
        .run(card, request, messageId, claimId, card ? null : Date.now() + 1000)
    return { msg, claim, part }
  }
  it('T3.53 wrong claim: unknown id, other card, other holder, other kind, other ref, released', () => {
    const { msg, claim, part } = fixture()
    const good = msg('q:1')
    const bad = [
      9999,
      claim('masik-kartya', 'coder', 'split-part', 'q:1'),
      claim(CARD, 'rev', 'split-part', 'q:1'),
      claim(CARD, 'coder', 'dispatch', 'q:1'),
      claim(CARD, 'coder', 'split-part', 'q:2'),
    ]
    const released = claim(CARD, 'coder', 'split-part', 'q:1')
    releaseClaimById(released)
    for (const c of [...bad, released]) expect(() => part('q', CARD, good, c)).toThrow(/split_guard/)
    expect(part('q', CARD, good, claim(CARD, 'coder', 'split-part', 'q:1')).changes).toBe(1)
  })
  it('T3.54 wrong message: unknown id, other recipient, other split_ref -- with and without a card', () => {
    const { msg, claim, part } = fixture()
    for (const [request, card] of [['a', CARD], ['b', null]] as const) {
      const claimId = () => (card ? claim(CARD, 'coder', 'split-part', `${request}:1`) : null)
      for (const m of [9999, msg(`${request}:9`, 'rev'), msg(`${request}:8`)]) expect(() => part(request, card, m, claimId())).toThrow(/split_guard/)
      expect(part(request, card, msg(`${request}:1`), claimId()).changes).toBe(1)
    }
  })
})

describe('T3.55 / T3.63-T3.67 what is linked cannot be deleted or rewritten', () => {
  for (const fk of ['ON', 'OFF'] as const) {
    it(`foreign_keys=${fk}, on a second connection`, async () => {
      await seed()
      const unlinkedMessage = createAgentMessage('issuer', 'coder', 'szabad').id
      const unlinkedClaim = claimCardWork({ cardId: CARD, holder: 'rev', kind: 'dispatch' }).id
      const other = new Database(file)
      other.pragma(`foreign_keys = ${fk}`)
      const claimId = linkedClaim()
      const messageId = linkedMessage()
      const refused = (sql: string, ...args: unknown[]) => expect(() => other.prepare(sql).run(...args), sql).toThrow(/split_guard/)
      // T3.55: part rows
      refused('DELETE FROM split_parts')
      for (const col of ['id', 'dispatcher', 'card_id', 'part_key', 'request_id', 'idx', 'to_agent', 'message_id', 'created_at', 'claim_id', 'expires_at']) {
        const value = col === 'expires_at' ? '5' : `${col} + 1000` // a card part's expires_at is NULL
        const sql = ['dispatcher', 'part_key', 'request_id', 'to_agent', 'card_id'].includes(col)
          ? `UPDATE split_parts SET ${col} = ${col} || 'x' WHERE card_id IS NOT NULL`
          : `UPDATE split_parts SET ${col} = ${value} WHERE card_id IS NOT NULL`
        expect(() => other.prepare(sql).run(), col).toThrow(/split_guard|CHECK/)
      }
      // T3.63 / T3.64: claims
      refused('DELETE FROM card_work_claims WHERE id = ?', claimId)
      for (const sql of ['id = id + 1000', "card_id = 'x'", "holder = 'x'", "kind = 'x'", "ref = 'x'", 'created_at = created_at + 1', 'expires_at = expires_at + 1']) {
        refused(`UPDATE card_work_claims SET ${sql} WHERE id = ?`, claimId)
      }
      expect(other.prepare('DELETE FROM card_work_claims WHERE id = ?').run(unlinkedClaim).changes).toBe(1)
      // T3.65 / T3.66: messages
      refused('DELETE FROM agent_messages WHERE id = ?', messageId)
      for (const sql of ['id = id + 1000', "from_agent = 'x'", "to_agent = 'x'", "split_ref = 'x'"]) refused(`UPDATE agent_messages SET ${sql} WHERE id = ?`, messageId)
      expect(other.prepare('DELETE FROM agent_messages WHERE id = ?').run(unlinkedMessage).changes).toBe(1)
      other.close()
    })
  }
  it('T3.64 released_at may be set once, by each of the three release paths, and never overwritten', async () => {
    for (const [n, free] of [
      [1, () => releaseCardWork({ cardId: CARD, holder: 'coder' })],
      [2, () => releaseClaimById(linkedClaim())],
      [3, () => releaseCardClaims(CARD, 'tulaj')],
    ] as const) {
      initDatabase(join(dir, `r${n}.db`))
      ensureSplitSchema(getDb())
      createKanbanCard({ id: CARD, title: 'k', status: 'in_progress' })
      await run({ requestId: 'c1', card: CARD, parts: parts(2) })
      free()
      const claim = getDb().prepare('SELECT released_at FROM card_work_claims WHERE id = ?').get(linkedClaim()) as { released_at: number | null }
      expect(claim.released_at, String(n)).not.toBeNull()
      expect(() => getDb().prepare('UPDATE card_work_claims SET released_at = released_at + 1 WHERE id = ?').run(linkedClaim())).toThrow(/split_guard/)
      expect(() => getDb().prepare('UPDATE card_work_claims SET released_at = NULL WHERE id = ?').run(linkedClaim())).toThrow(/split_guard/)
    }
  })
  it('T3.66 delivery bookkeeping still works on a linked message', async () => {
    await seed()
    const id = linkedMessage()
    expect(stampMessageTrace(id, 't', 's', null)).toBe(true)
    expect(markMessageDelivered(id)).toBe(true)
    expect(markMessageDone(id, 'kesz')).toBe(true)
    expect(markMessageFailed(id, 'megsem')).toBe(true)
  })
})

describe('T3.69 startup does not touch hand-out rows; a federated recipient is never picked', () => {
  it('T3.69', async () => {
    await seed()
    const dump = () => JSON.stringify([all('SELECT * FROM agent_messages'), all('SELECT * FROM split_parts'), all('SELECT * FROM card_work_claims'), all('SELECT * FROM split_dispatches')])
    const before = dump()
    initDatabase(file)
    expect(dump()).toBe(before)
    const plan = planSplit(parts(3), 'issuer', [{ agent: 'Masik/coder', available: true }, { agent: 'coder', available: true }], emptyRoles())
    expect(plan.recipients).toEqual(['coder'])
  })
})

describe('T3.70 retention', () => {
  it('T3.70 keeps the linked done/failed messages, removes the others by the old rule', async () => {
    await seed()
    const old = createAgentMessage('issuer', 'coder', 'regi').id
    const oldFailed = createAgentMessage('issuer', 'coder', 'regi2').id
    const young = createAgentMessage('issuer', 'coder', 'uj').id
    getDb().prepare("UPDATE agent_messages SET status = 'done', created_at = 1 WHERE id <> ?").run(young)
    getDb().prepare("UPDATE agent_messages SET status = 'failed' WHERE id = ?").run(oldFailed)
    state.retention = '30'
    expect(pruneAgentMessages()).toBe(2)
    const left = all('SELECT id FROM agent_messages').map((r) => r.id)
    expect(left).not.toContain(old)
    expect(left).toContain(young)
    expect(count('SELECT count(*) AS n FROM split_parts p JOIN agent_messages m ON m.id = p.message_id')).toBe(2)
  })
})

describe('T3.74 revert on a real file', () => {
  const OLD_RETENTION = "DELETE FROM agent_messages WHERE created_at < ? AND status IN ('done','failed')"
  const counts = () => ['split_parts', 'split_dispatches', 'agent_messages', 'card_work_claims'].map((t) => count(`SELECT count(*) AS n FROM ${t}`))

  async function oldApplicationWorks(): Promise<void> {
    // d) the old retention statement runs and removes the formerly protected messages
    getDb().prepare("UPDATE agent_messages SET status = 'done', created_at = 1").run()
    expect(getDb().prepare(OLD_RETENTION).run(100).changes).toBe(2)
    // e) the old renewal of claimCardWork rewrote the holder's live row
    expect(() => getDb().prepare("UPDATE card_work_claims SET expires_at = expires_at + 1000, ref = 'megujitva' WHERE released_at IS NULL").run()).not.toThrow()
  }

  it('negative control: with the triggers in place the old statement fails', async () => {
    await seed()
    getDb().prepare("UPDATE agent_messages SET status = 'done', created_at = 1").run()
    expect(() => getDb().prepare(OLD_RETENTION).run(100)).toThrow(/split_guard/)
  })
  it('startup path: drop by name, tables and rows stay, twice without error', async () => {
    await seed()
    const before = counts()
    expect(triggers()).toBe(SPLIT_GUARD_TRIGGERS.length)
    initDatabase(file) // the startup migration runs with the triggers still there
    dropSplitGuardTriggers(getDb())
    dropSplitGuardTriggers(getDb())
    expect(triggers()).toBe(0)
    expect(counts()).toEqual(before)
    initDatabase(file)
    expect(triggers()).toBe(0)
    await oldApplicationWorks()
  })
  it('script path: scripts/split-schema-revert.mjs does the same from outside, twice', async () => {
    await seed()
    const before = counts()
    getDb().close()
    for (let i = 0; i < 2; i++) {
      expect(execFileSync(process.execPath, [join(ROOT, 'scripts/split-schema-revert.mjs'), file], { encoding: 'utf8' })).toContain('OK')
    }
    initDatabase(file)
    expect(triggers()).toBe(0)
    expect(counts()).toEqual(before)
    await oldApplicationWorks()
  })
})
