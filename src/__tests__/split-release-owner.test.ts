// #1057 / #1070, plan v15 (T3.85-T3.90): the two owner-only release endpoints and the shared requireOwner().
import { beforeEach, describe, expect, it, vi } from 'vitest'

const auth = vi.hoisted(() => ({ ok: false, owner: null as string | null }))
vi.mock('../owner-model.js', async (orig) => {
  const real = await orig<typeof import('../owner-model.js')>()
  return { ...real, canApproveSpecs: () => auth.ok, getSystemOwner: () => auth.owner }
})

import { createKanbanCard, getDb, initDatabase } from '../db.js'
import { ensureSplitSchema } from '../split-schema.js'
import { claimCardWork } from '../web/card-work-guard.js'
import { releaseCardClaims, releaseSplitParts, requireOwner } from '../web/split-release.js'

const CARD = 'ab9d1f19-0000-4000-8000-000000001058'
const logCount = () => (getDb().prepare('SELECT count(*) AS n FROM split_release_log').get() as { n: number }).n

function seedClaim(): number {
  const db = getDb()
  return Number(db.prepare("INSERT INTO card_work_claims (card_id, holder, kind, ref, created_at, expires_at) VALUES (?, 'coder', 'split-part', 'r:1', ?, ?)").run(CARD, Date.now(), Date.now() + 3_600_000).lastInsertRowid)
}

beforeEach(() => {
  initDatabase(':memory:')
  auth.ok = true
  auth.owner = 'tulaj'
  ensureSplitSchema(getDb())
  createKanbanCard({ id: CARD, title: 'Feloldas', status: 'in_progress' })
})

describe('requireOwner', () => {
  it('403 no_owner when nobody is designated, with the HU sentence', () => {
    auth.ok = false
    auth.owner = null
    const r = requireOwner({ auth: { kind: 'session', user: 'x' } } as any)
    expect(r).toMatchObject({ ok: false, status: 403, error: 'no_owner' })
  })
  it('403 owner_only for another active user, a disabled owner and a non-session caller', () => {
    auth.ok = false
    for (const a of [{ kind: 'session', user: 'masik' }, { kind: 'token' }, { kind: 'agent', agent: 'coder' }]) {
      expect(requireOwner({ auth: a } as any)).toMatchObject({ ok: false, status: 403, error: 'owner_only' })
    }
  })
  it('ok for the designated owner session', () => {
    expect(requireOwner({ auth: { kind: 'session', user: 'tulaj' } } as any)).toEqual({ ok: true, username: 'tulaj' })
  })
})

describe('releaseCardClaims', () => {
  it('releases the live claim, writes exactly one log row; the repeat call writes none', () => {
    const id = seedClaim()
    const first = releaseCardClaims(CARD, 'tulaj')
    expect(first.status).toBe(200)
    expect(first.body.changed).toBe(1)
    expect((getDb().prepare('SELECT released_at FROM card_work_claims WHERE id = ?').get(id) as { released_at: number | null }).released_at).not.toBeNull()
    expect(logCount()).toBe(1)
    const second = releaseCardClaims(CARD, 'tulaj')
    expect(second.status).toBe(200)
    expect(second.body.changed).toBe(0)
    expect(logCount()).toBe(1)
  })
  it('T3.90 a failure after the release rolls the release and the log back', () => {
    const id = seedClaim()
    expect(() => releaseCardClaims(CARD, 'tulaj', { afterRelease: () => { throw new Error('boom') } })).toThrow('boom')
    expect((getDb().prepare('SELECT released_at FROM card_work_claims WHERE id = ?').get(id) as { released_at: number | null }).released_at).toBeNull()
    expect(logCount()).toBe(0)
    expect(() => releaseCardClaims(CARD, 'tulaj', { afterLog: () => { throw new Error('boom2') } })).toThrow('boom2')
    expect((getDb().prepare('SELECT released_at FROM card_work_claims WHERE id = ?').get(id) as { released_at: number | null }).released_at).toBeNull()
    expect(logCount()).toBe(0)
  })
  it('404 for an unknown card, nothing logged', () => {
    expect(releaseCardClaims('99999999', 'tulaj').status).toBe(404)
    expect(logCount()).toBe(0)
  })
  it('claimCardWork keeps working beside the split claim (a split claim is never renewed by it)', () => {
    const split = seedClaim()
    const before = getDb().prepare('SELECT expires_at, ref FROM card_work_claims WHERE id = ?').get(split)
    const own = claimCardWork({ cardId: CARD, holder: 'coder', kind: 'dispatch' })
    expect(own.id).not.toBe(split)
    expect(getDb().prepare('SELECT expires_at, ref FROM card_work_claims WHERE id = ?').get(split)).toEqual(before)
  })
})

describe('releaseSplitParts', () => {
  function seedCardless(status: string): void {
    const db = getDb()
    db.prepare("INSERT INTO split_dispatches (request_id, dispatcher, card_id, status, owner_token, lease_until, parts_json, created_at, updated_at) VALUES ('q1', 'issuer', NULL, ?, 't', ?, '[]', 1, 1)").run(status, Date.now() + 30_000)
    const msg = db.prepare("INSERT INTO agent_messages (from_agent, to_agent, content, created_at, split_ref) VALUES ('issuer', 'coder', 'x', 1, 'q1:1')").run()
    db.prepare("INSERT INTO split_parts (dispatcher, card_id, part_key, request_id, idx, to_agent, message_id, created_at, claim_id, expires_at) VALUES ('issuer', NULL, 'k', 'q1', 1, 'coder', ?, 1, NULL, ?)").run(Number(msg.lastInsertRowid), Date.now() + 1000)
  }
  it('releases cardless parts of a finished request, one log row, repeat is a no-op', () => {
    seedCardless('done')
    expect(releaseSplitParts('q1', 'tulaj').body.changed).toBe(1)
    expect(logCount()).toBe(1)
    expect(releaseSplitParts('q1', 'tulaj').body.changed).toBe(0)
    expect(logCount()).toBe(1)
  })
  it('409 while the request still runs, 404 for an unknown one, nothing changes', () => {
    seedCardless('running')
    expect(releaseSplitParts('q1', 'tulaj').status).toBe(409)
    expect(releaseSplitParts('nincs', 'tulaj').status).toBe(404)
    expect(logCount()).toBe(0)
  })
})
