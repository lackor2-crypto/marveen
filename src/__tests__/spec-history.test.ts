// #1053 phase 1: specification versions, approval events, the append-only rules, the snapshot check.
import { describe, it, expect, beforeEach } from 'vitest'
import { initDatabase, getDb } from '../db.js'
import { ensureWorkspaceModel } from '../dev-workspaces.js'
import {
  addSpecVersion, recordSpecEvent, listSpecVersions, listSpecEvents, deriveSpecState, rebuildDevItemState,
  checkApprovedSnapshot, verifyApprovedSpec, sha256Hex,
} from '../spec-history.js'

function owner(name = 'boss'): void {
  const db = getDb()
  db.prepare("INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES (?, 'x', 1, 1)").run(name)
}
function makeOwner(name = 'boss'): void {
  // the closed list is captured at the first run: create the account BEFORE the model
  owner(name)
  ensureWorkspaceModel()
  getDb().prepare("INSERT INTO system_owner (username, designated_at, designated_by_kind, designated_by_user) VALUES (?, 1, 'session', ?)").run(name, name)
}
const approve = (item: string, rev: number, by: string, hash: string) =>
  recordSpecEvent({ workItemId: item, rev, kind: 'approved', byKind: 'session', byUser: by, contentSha256: hash })

describe('versions and events', () => {
  beforeEach(() => { initDatabase(':memory:'); makeOwner() })

  it('every change is a new version; the earlier one is superseded; both stay readable', () => {
    const v1 = addSpecVersion({ id: 'v1', workItemId: 'i1', content: 'A' })
    const v2 = addSpecVersion({ id: 'v2', workItemId: 'i1', content: 'B' })
    expect([v1.rev, v2.rev]).toEqual([1, 2])
    expect(v2.supersedes_rev).toBe(1)
    expect(v1.content_sha256).toBe(sha256Hex('A'))
    expect(listSpecVersions('i1').map((v) => v.content)).toEqual(['A', 'B'])
    expect(listSpecEvents('i1').map((e) => `${e.rev}:${e.kind}`)).toEqual(['1:proposed', '1:superseded', '2:proposed'])
    expect(deriveSpecState(listSpecEvents('i1'), 1)).toBe('superseded')
    expect(deriveSpecState(listSpecEvents('i1'), 2)).toBe('proposed')
  })

  it('versions of two items do not mix', () => {
    addSpecVersion({ id: 'a1', workItemId: 'ia', content: 'x' })
    addSpecVersion({ id: 'b1', workItemId: 'ib', content: 'y' })
    expect(listSpecVersions('ia')).toHaveLength(1)
    expect(listSpecVersions('ib')[0]!.rev).toBe(1)
  })

  it('versions and events can never be changed or deleted (the database refuses)', () => {
    addSpecVersion({ id: 'v1', workItemId: 'i1', content: 'A' })
    const db = getDb()
    expect(() => db.prepare("UPDATE spec_versions SET content = 'Z'").run()).toThrow(/spec_versions_append_only/)
    expect(() => db.prepare('DELETE FROM spec_versions').run()).toThrow(/spec_versions_append_only/)
    expect(() => db.prepare("UPDATE spec_events SET kind = 'verified'").run()).toThrow(/spec_events_append_only/)
    expect(() => db.prepare('DELETE FROM spec_events').run()).toThrow(/spec_events_append_only/)
    expect(listSpecVersions('i1')[0]!.content).toBe('A')
  })

  it('the state cache is rebuilt from the events and is disposable', () => {
    const v = addSpecVersion({ id: 'v1', workItemId: 'i1', content: 'A' })
    approve('i1', 1, 'boss', v.content_sha256)
    expect(rebuildDevItemState('i1')).toEqual({ rev: 1, state: 'approved' })
    getDb().prepare('DELETE FROM dev_item_state').run()
    recordSpecEvent({ workItemId: 'i1', rev: 1, kind: 'implemented', byKind: 'system' })
    expect(rebuildDevItemState('i1')).toEqual({ rev: 1, state: 'implemented' })
    recordSpecEvent({ workItemId: 'i1', rev: 1, kind: 'reopened', byKind: 'system' })
    expect(rebuildDevItemState('i1').state).toBe('proposed')
    expect(rebuildDevItemState('nincs')).toEqual({ rev: null, state: 'none' })
  })
})

describe('only the system owner\'s session can approve', () => {
  beforeEach(() => { initDatabase(':memory:'); makeOwner('boss') })

  it('the owner session approves a stored version with the right hash', () => {
    const v = addSpecVersion({ id: 'v1', workItemId: 'i1', content: 'A' })
    expect(() => approve('i1', 1, 'boss', v.content_sha256)).not.toThrow()
    expect(() => approve('i1', 1, 'BOSS', v.content_sha256)).not.toThrow() // user names are case-insensitive
  })
  it('another logged-in user, a token, a device, a system actor are all refused', () => {
    const v = addSpecVersion({ id: 'v1', workItemId: 'i1', content: 'A' })
    getDb().prepare("INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES ('masik', 'x', 1, 1)").run()
    expect(() => approve('i1', 1, 'masik', v.content_sha256)).toThrow(/approved_requires_system_owner/)
    for (const byKind of ['token', 'device', 'system']) {
      expect(() => recordSpecEvent({ workItemId: 'i1', rev: 1, kind: 'approved', byKind, byUser: 'boss', contentSha256: v.content_sha256 })).toThrow(/CHECK/)
    }
    expect(() => recordSpecEvent({ workItemId: 'i1', rev: 1, kind: 'approved', byKind: 'session', byUser: null, contentSha256: v.content_sha256 })).toThrow(/CHECK|NOT NULL|approved_requires_system_owner/)
  })
  it('a disabled owner cannot approve (and is not replaced by anybody)', () => {
    const v = addSpecVersion({ id: 'v1', workItemId: 'i1', content: 'A' })
    getDb().prepare("UPDATE dashboard_users SET disabled = 1 WHERE username = 'boss'").run()
    expect(() => approve('i1', 1, 'boss', v.content_sha256)).toThrow(/approved_requires_system_owner/)
    expect((getDb().prepare('SELECT username FROM system_owner').get() as { username: string }).username).toBe('boss')
  })
  it('approval of a version that does not exist, or with another hash, is refused', () => {
    addSpecVersion({ id: 'v1', workItemId: 'i1', content: 'A' })
    expect(() => approve('i1', 7, 'boss', sha256Hex('A'))).toThrow(/approved_requires_matching_snapshot/)
    expect(() => approve('i1', 1, 'boss', sha256Hex('MAS'))).toThrow(/approved_requires_matching_snapshot/)
  })
})

describe('the approval snapshot check (not wired anywhere yet)', () => {
  const live = (content: string) => ({
    versions: [{ rev: 1, content, content_sha256: sha256Hex(content) }],
    events: [{ rev: 1, kind: 'approved' as const, content_sha256: sha256Hex(content) }],
    currentContent: content,
  })
  it('passes when snapshot, both hashes and the live specification agree', () => {
    expect(checkApprovedSnapshot(live('A'))).toEqual({ ok: true, rev: 1 })
  })
  it('stops, with the reason, when the approval is missing', () => {
    expect(checkApprovedSnapshot({ ...live('A'), events: [] })).toEqual({ ok: false, reason: 'approval_missing' })
  })
  it('stops when the stored snapshot is missing', () => {
    expect(checkApprovedSnapshot({ ...live('A'), versions: [] })).toMatchObject({ ok: false, reason: 'snapshot_missing' })
  })
  it('stops when the stored snapshot text no longer matches its hash (tampered)', () => {
    const l = live('A')
    expect(checkApprovedSnapshot({ ...l, versions: [{ rev: 1, content: 'A!', content_sha256: sha256Hex('A') }] })).toMatchObject({ ok: false, reason: 'snapshot_hash_mismatch' })
  })
  it('stops when the hash in the approval differs from the snapshot', () => {
    const l = live('A')
    expect(checkApprovedSnapshot({ ...l, events: [{ rev: 1, kind: 'approved', content_sha256: sha256Hex('B') }] })).toMatchObject({ ok: false, reason: 'approval_hash_mismatch' })
  })
  it('stops when the live specification changed after the approval', () => {
    expect(checkApprovedSnapshot({ ...live('A'), currentContent: 'A, changed' })).toMatchObject({ ok: false, reason: 'current_content_changed' })
  })
  it('stops when a later event withdrew the approval', () => {
    for (const kind of ['superseded', 'rejected', 'reopened'] as const) {
      const l = live('A')
      expect(checkApprovedSnapshot({ ...l, events: [...l.events, { rev: 1, kind, content_sha256: null }] })).toMatchObject({ ok: false, reason: 'approval_withdrawn' })
    }
  })
  it('the database variant reads the stored rows', () => {
    initDatabase(':memory:'); makeOwner()
    const v = addSpecVersion({ id: 'v1', workItemId: 'i1', content: 'A' })
    expect(verifyApprovedSpec('i1', 'A')).toMatchObject({ ok: false, reason: 'approval_missing' })
    approve('i1', 1, 'boss', v.content_sha256)
    expect(verifyApprovedSpec('i1', 'A')).toEqual({ ok: true, rev: 1 })
    expect(verifyApprovedSpec('i1', 'B')).toMatchObject({ ok: false, reason: 'current_content_changed' })
    addSpecVersion({ id: 'v2', workItemId: 'i1', content: 'B' })
    expect(verifyApprovedSpec('i1', 'B')).toMatchObject({ ok: false, reason: 'approval_withdrawn' })
  })
})
