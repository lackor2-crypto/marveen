// #1053 phase 1: the owner data model and the one-time code limits (tables, triggers, pure/DB functions; no flow).
import { describe, it, expect, beforeEach } from 'vitest'
import { initDatabase, getDb } from '../db.js'
import { ensureWorkspaceModel } from '../dev-workspaces.js'
import {
  getSystemOwner, canApproveSpecs, isOwnerEligible, issueOwnerCode, verifyOwnerCode,
  OWNER_CODE_TTL_SECONDS, OWNER_CODE_MAX_ATTEMPTS, OWNER_CODE_MAX_NEW_PER_HOUR,
} from '../owner-model.js'

const user = (n: string) => getDb().prepare("INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES (?, 'x', 1, 1)").run(n)
const setOwner = (n: string, kind = 'session') =>
  getDb().prepare('INSERT INTO system_owner (username, designated_at, designated_by_kind, designated_by_user) VALUES (?, 10, ?, ?)').run(n, kind, n)
const NOW = 1_800_000_000

describe('closed eligibility list and the single owner row', () => {
  beforeEach(() => { initDatabase(':memory:'); user('boss'); user('regi-letiltott'); getDb().prepare("UPDATE dashboard_users SET disabled = 1 WHERE username='regi-letiltott'").run(); ensureWorkspaceModel() })

  it('the first run captures only the existing, active accounts; nobody is designated automatically', () => {
    expect(isOwnerEligible('boss')).toBe(true)
    expect(isOwnerEligible('regi-letiltott')).toBe(false)
    expect(getSystemOwner()).toBeNull()
  })
  it('an account created later is never eligible (also after another startup)', () => {
    user('uj'); ensureWorkspaceModel()
    expect(isOwnerEligible('uj')).toBe(false)
    expect(() => setOwner('uj')).toThrow(/owner_not_eligible/)
  })
  it('a token-made account cannot be put on the list, even by hand', () => {
    user('agent-fiok')
    getDb().prepare("INSERT INTO user_origin (username, kind, at) VALUES ('agent-fiok', 'token', 5)").run()
    expect(() => getDb().prepare("INSERT INTO owner_eligible (username, captured_at) VALUES ('agent-fiok', 5)").run()).toThrow(/eligible_token_account/)
    expect(() => getDb().prepare("INSERT INTO owner_eligible (username, captured_at) VALUES ('ismeretlen', 5)").run()).toThrow(/eligible_origin_unknown/)
    expect(() => setOwner('agent-fiok')).toThrow(/owner_not_eligible/)
  })
  it('the first designation needs an interactive session and an eligible user', () => {
    expect(() => setOwner('boss', 'token')).toThrow(/owner_designation_requires_session/)
    expect(() => setOwner('boss', 'device')).toThrow(/owner_designation_requires_session/)
    setOwner('boss')
    expect(getSystemOwner()!.username).toBe('boss')
  })
  it('only one owner row; it can never be deleted or replaced directly', () => {
    setOwner('boss'); user('masik')
    expect(() => setOwner('masik')).toThrow(/owner_already_set/)
    expect(() => getDb().prepare('DELETE FROM system_owner').run()).toThrow(/owner_cannot_be_removed/)
    expect(() => getDb().prepare("UPDATE system_owner SET username = 'masik'").run()).toThrow(/owner_change_requires_confirmed_transfer/)
    expect(getSystemOwner()!.username).toBe('boss')
  })
  it('the closed list and the origin records cannot be edited or deleted', () => {
    expect(() => getDb().prepare('DELETE FROM owner_eligible').run()).not.toThrow() // list shrinking is allowed (revocation); growth is guarded
    expect(() => getDb().prepare("UPDATE user_origin SET kind = 'session'").run()).toThrow(/user_origin_immutable/)
    expect(() => getDb().prepare('DELETE FROM user_origin').run()).toThrow(/user_origin_immutable/)
  })
  it('the owner log is append-only', () => {
    getDb().prepare("INSERT INTO owner_log (kind, by_kind, at) VALUES ('designated', 'session', 1)").run()
    expect(() => getDb().prepare("UPDATE owner_log SET kind = 'refused'").run()).toThrow(/owner_log_append_only/)
    expect(() => getDb().prepare('DELETE FROM owner_log').run()).toThrow(/owner_log_append_only/)
  })
})

describe('owner transfer rules (data level; no flow exists)', () => {
  beforeEach(() => { initDatabase(':memory:'); user('boss'); user('masik'); ensureWorkspaceModel(); setOwner('boss'); user('uj') })
  const request = (from: string, to: string, by = from) => getDb().prepare(
    "INSERT INTO owner_transfers (from_username, to_username, status, requested_at, requested_by_user) VALUES (?, ?, 'requested', 20, ?)").run(from, to, by)

  it('only the current owner can start one, to an active, non-token account', () => {
    expect(() => request('masik', 'boss')).toThrow(/transfer_only_from_current_owner/)
    expect(() => request('boss', 'boss')).toThrow(/transfer_to_same_user/)
    expect(() => request('boss', 'nincs')).toThrow(/transfer_target_not_active_account/)
    expect(() => request('boss', 'masik', 'masik')).toThrow(/transfer_requested_by_owner_only/)
    user('tok'); getDb().prepare("INSERT INTO user_origin (username, kind, at) VALUES ('tok', 'token', 5)").run()
    expect(() => request('boss', 'tok')).toThrow(/transfer_target_token_account/)
    getDb().prepare("UPDATE dashboard_users SET disabled = 1 WHERE username='masik'").run()
    expect(() => request('boss', 'masik')).toThrow(/transfer_target_not_active_account/)
  })
  it('an unconfirmed request does not move the owner; a confirmed one works exactly once', () => {
    request('boss', 'uj')
    expect(() => getDb().prepare("UPDATE system_owner SET username = 'uj'").run()).toThrow(/owner_change_requires_confirmed_transfer/)
    getDb().prepare("UPDATE owner_transfers SET status = 'confirmed', confirmed_at = 30, confirmed_by_user = 'boss'").run()
    getDb().prepare("UPDATE system_owner SET username = 'uj', designated_at = 31").run()
    expect(getSystemOwner()!.username).toBe('uj')
    expect((getDb().prepare('SELECT applied_at FROM owner_transfers').get() as { applied_at: number }).applied_at).toBe(31)
    // replay: the same transfer cannot be used to move it back or again
    expect(() => getDb().prepare("UPDATE system_owner SET username = 'boss'").run()).toThrow(/owner_change_requires_confirmed_transfer/)
  })
  it('a transfer can be confirmed only by the owner who requested it, and rows cannot be edited or deleted', () => {
    request('boss', 'uj')
    expect(() => getDb().prepare("UPDATE owner_transfers SET status = 'confirmed', confirmed_at = 30, confirmed_by_user = 'uj'").run()).toThrow(/owner_transfer_immutable/)
    expect(() => getDb().prepare("UPDATE owner_transfers SET to_username = 'masik'").run()).toThrow(/owner_transfer_immutable/)
    expect(() => getDb().prepare('DELETE FROM owner_transfers').run()).toThrow(/owner_transfer_immutable/)
  })
})

describe('who may approve specifications (pure rule over the stored owner)', () => {
  beforeEach(() => { initDatabase(':memory:'); user('boss'); user('masik'); ensureWorkspaceModel(); setOwner('boss') })
  it('only the owner\'s own session', () => {
    expect(canApproveSpecs({ kind: 'session', user: 'boss' })).toBe(true)
    expect(canApproveSpecs({ kind: 'session', user: 'BOSS' })).toBe(true)
    expect(canApproveSpecs({ kind: 'session', user: 'masik' })).toBe(false)
    expect(canApproveSpecs({ kind: 'token', user: 'boss' })).toBe(false)
    expect(canApproveSpecs({ kind: 'device', user: 'boss' })).toBe(false)
    expect(canApproveSpecs({ kind: 'session', user: null })).toBe(false)
    expect(canApproveSpecs(null)).toBe(false)
  })
  it('a disabled owner may not, and nobody else takes over', () => {
    getDb().prepare("UPDATE dashboard_users SET disabled = 1 WHERE username='boss'").run()
    expect(canApproveSpecs({ kind: 'session', user: 'boss' })).toBe(false)
    expect(canApproveSpecs({ kind: 'session', user: 'masik' })).toBe(false)
  })
  it('with no owner designated nobody may', () => {
    initDatabase(':memory:'); user('boss'); ensureWorkspaceModel()
    expect(canApproveSpecs({ kind: 'session', user: 'boss' })).toBe(false)
  })
})

describe('one-time codes and their approved limits', () => {
  beforeEach(() => { initDatabase(':memory:'); user('boss'); ensureWorkspaceModel() })
  const issue = (over: Partial<{ purpose: 'designate' | 'transfer_request' | 'transfer_confirm'; sessionId: string; now: number; username: string }> = {}) => {
    const r = issueOwnerCode({ username: 'boss', purpose: 'designate', sessionId: 's1', now: NOW, ...over })
    if (!r.ok) throw new Error('rate_limited')
    return r
  }
  const typed = (c: { id: string; code: string }, over: Record<string, unknown> = {}) =>
    verifyOwnerCode({ id: c.id, username: 'boss', purpose: 'designate', sessionId: 's1', code: c.code, now: NOW + 5, ...over } as Parameters<typeof verifyOwnerCode>[0])

  it('the limits are the ones the owner approved', () => {
    expect([OWNER_CODE_TTL_SECONDS, OWNER_CODE_MAX_ATTEMPTS, OWNER_CODE_MAX_NEW_PER_HOUR]).toEqual([600, 5, 3])
  })
  it('the plain code is 8 digits and only its hash is stored', () => {
    const c = issue()
    expect(c.code).toMatch(/^\d{8}$/)
    const row = getDb().prepare('SELECT * FROM owner_codes WHERE id = ?').get(c.id) as Record<string, unknown>
    expect(JSON.stringify(row)).not.toContain(c.code)
    expect(c.expiresAt - NOW).toBe(600)
  })
  it('the right code, user, purpose and session works once; a second use is refused', () => {
    const c = issue()
    expect(typed(c)).toEqual({ ok: true })
    expect(typed(c)).toMatchObject({ ok: false, reason: 'used' })
  })
  it('another user, purpose or session is refused and counts as a try', () => {
    const c = issue()
    expect(typed(c, { username: 'masik' })).toMatchObject({ ok: false, reason: 'wrong_user', attemptsLeft: 4 })
    expect(typed(c, { purpose: 'transfer_confirm' })).toMatchObject({ ok: false, reason: 'wrong_purpose', attemptsLeft: 3 })
    expect(typed(c, { sessionId: 'masik-session' })).toMatchObject({ ok: false, reason: 'wrong_session', attemptsLeft: 2 })
    expect(typed(c)).toEqual({ ok: true })
  })
  it('a wrong code is refused; after the 5th wrong try even the right one is dead', () => {
    const c = issue()
    for (let i = 0; i < 5; i++) expect(typed(c, { code: '00000000' === c.code ? '11111111' : '00000000' })).toMatchObject({ ok: false, reason: 'wrong_code' })
    expect(typed(c)).toMatchObject({ ok: false, reason: 'too_many_attempts' })
  })
  it('an expired code is refused (exactly at the 10 minute mark)', () => {
    const c = issue()
    expect(typed(c, { now: NOW + 599 })).toEqual({ ok: true })
    const d = issue({ now: NOW + 1000 })
    expect(typed(d, { now: NOW + 1000 + 600 })).toMatchObject({ ok: false, reason: 'expired' })
  })
  it('unknown code id is refused', () => {
    expect(verifyOwnerCode({ id: 'nincs', username: 'boss', purpose: 'designate', sessionId: 's1', code: '12345678', now: NOW })).toMatchObject({ ok: false, reason: 'unknown_code' })
  })
  it('at most 3 new codes an hour; the 4th is refused, an hour later it works again', () => {
    issue({ now: NOW }); issue({ now: NOW + 10 }); issue({ now: NOW + 20 })
    expect(issueOwnerCode({ username: 'boss', purpose: 'designate', sessionId: 's1', now: NOW + 30 })).toEqual({ ok: false, reason: 'rate_limited' })
    expect(issueOwnerCode({ username: 'boss', purpose: 'designate', sessionId: 's1', now: NOW + 3700 }).ok).toBe(true)
  })
  it('the hourly limit and the other limits hold in the DATABASE too (a bypass of the function still fails)', () => {
    const ins = (id: string, created: number, over: Record<string, unknown> = {}) => getDb().prepare(
      'INSERT INTO owner_codes (id, username, purpose, session_hash, code_hash, created_at, expires_at, attempts, max_attempts, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, 'boss', 'designate', 's', 'h', created, over['exp'] ?? created + 600, over['attempts'] ?? 0, over['max'] ?? 5, over['used'] ?? null)
    ins('a', NOW); ins('b', NOW + 1); ins('c', NOW + 2)
    expect(() => ins('d', NOW + 3)).toThrow(/owner_code_rate_limited/)
    expect(() => ins('e', NOW + 9999, { exp: NOW + 9999 + 601 })).toThrow(/owner_code_bad_lifetime/)
    expect(() => ins('f', NOW + 9999, { max: 50 })).toThrow(/owner_code_bad_start/)
    expect(() => ins('g', NOW + 9999, { attempts: 3 })).toThrow(/owner_code_bad_start/)
  })
  it('the database keeps attempts only rising, within the cap, and the code row unchangeable and undeletable', () => {
    const c = issue(); const db = getDb()
    expect(() => db.prepare('UPDATE owner_codes SET attempts = 0').run()).not.toThrow() // 0 -> 0 is not a decrease
    db.prepare('UPDATE owner_codes SET attempts = 2').run()
    expect(() => db.prepare('UPDATE owner_codes SET attempts = 1').run()).toThrow(/owner_code_immutable/)
    expect(() => db.prepare('UPDATE owner_codes SET attempts = 6').run()).toThrow(/owner_code_immutable/)
    expect(() => db.prepare('UPDATE owner_codes SET expires_at = expires_at + 100').run()).toThrow(/owner_code_immutable/)
    expect(() => db.prepare("UPDATE owner_codes SET code_hash = 'x'").run()).toThrow(/owner_code_immutable/)
    expect(() => db.prepare("UPDATE owner_codes SET username = 'masik'").run()).toThrow(/owner_code_immutable/)
    db.prepare('UPDATE owner_codes SET used_at = 7').run()
    expect(() => db.prepare('UPDATE owner_codes SET used_at = NULL').run()).toThrow(/owner_code_immutable/)
    expect(() => db.prepare('DELETE FROM owner_codes').run()).toThrow(/owner_code_immutable/)
    expect(typed(c)).toMatchObject({ ok: false, reason: 'used' })
  })
})
