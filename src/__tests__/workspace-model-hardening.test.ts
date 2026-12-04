// #1053 review fix: the holes found in the phase 1 data model. The "cannot be changed" rules could be walked around
// with INSERT OR REPLACE (it deletes the old row WITHOUT firing delete triggers), the owner could be set or moved to
// an account that cannot log in, an old confirmed transfer stayed usable, the new tables broke permanent deletion and
// the rebuild from the project folders, they changed every administrative item's snapshot file, and the workspace
// registry did not know the file names of an English install.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDatabase, getDb } from '../db.js'
import { createProject, updateProject } from '../projects.js'
import { createWorkItem, getWorkItem, purgeWorkItem, setWorkItemDeleted } from '../workbench.js'
import { SNAPSHOT_FALLBACK_DIR, restoreFromFolders, sweepSnapshots } from '../workbench-snapshot.js'
import { ensureWorkspaceModel } from '../dev-workspaces.js'
import { itemFileAllowed } from '../workspace-types.js'
import { CONTEXT_PREFIX_HU, CONTEXT_PREFIX_EN, TODO_PREFIX_HU, TODO_PREFIX_EN } from '../workbench-note-names.js'
import { addSpecVersion, recordSpecEvent, listSpecVersions, listSpecEvents } from '../spec-history.js'
import { getSystemOwner, isOwnerEligible, issueOwnerCode, verifyOwnerCode } from '../owner-model.js'

const NOW = 1_800_000_000
const DEV_TABLES = ['spec_versions', 'spec_events', 'dev_item_state', 'card_specs', 'spec_link_log']

const user = (n: string) => getDb().prepare("INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES (?, 'x', 1, 1)").run(n)
const disable = (n: string) => getDb().prepare('UPDATE dashboard_users SET disabled = 1 WHERE username = ?').run(n)
const setOwner = (n: string) =>
  getDb().prepare("INSERT INTO system_owner (username, designated_at, designated_by_kind, designated_by_user) VALUES (?, 10, 'session', ?)").run(n, n)
const moveOwner = (n: string) => getDb().prepare('UPDATE system_owner SET username = ?, designated_at = 50').run(n)
const request = (from: string, to: string) => Number(getDb().prepare(
  "INSERT INTO owner_transfers (from_username, to_username, status, requested_at, requested_by_user) VALUES (?, ?, 'requested', 20, ?)").run(from, to, from).lastInsertRowid)
const confirm = (id: number) => getDb().prepare(
  "UPDATE owner_transfers SET status = 'confirmed', confirmed_at = 30, confirmed_by_user = from_username WHERE id = ?").run(id)
const run = (sql: string, ...args: unknown[]) => () => getDb().prepare(sql).run(...args)

describe('the append-only rules hold against INSERT OR REPLACE too', () => {
  beforeEach(() => { initDatabase(':memory:'); user('boss'); ensureWorkspaceModel(); setOwner('boss') })

  it('an approved specification text cannot be swapped by replacing the row (by id, by item+rev, by rowid)', () => {
    const v = addSpecVersion({ id: 'v1', workItemId: 'i1', content: 'A' })
    const replace = (id: string, item: string, rev: number, rowid: number | null = null) => run(
      `INSERT OR REPLACE INTO spec_versions (${rowid === null ? '' : 'rowid, '}id, work_item_id, rev, content, content_sha256, created_at) VALUES (${rowid === null ? '' : `${rowid}, `}?, ?, ?, 'HAMIS', ?, 1)`, id, item, rev, v.content_sha256)
    expect(replace('v1', 'masik', 9)).toThrow(/spec_versions_append_only/)
    expect(replace('uj', 'i1', 1)).toThrow(/spec_versions_append_only/)
    expect(replace('uj', 'masik', 9, 1)).toThrow(/spec_versions_append_only/)
    expect(listSpecVersions('i1').map((x) => x.content)).toEqual(['A'])
    expect(addSpecVersion({ id: 'v2', workItemId: 'i1', content: 'B' }).rev).toBe(2) // normal adding still works
  })

  it('events and the two logs cannot be rewritten by replacing a row', () => {
    addSpecVersion({ id: 'v1', workItemId: 'i1', content: 'A' })
    run("INSERT INTO owner_log (kind, by_kind, at) VALUES ('designated', 'session', 1)")()
    run("INSERT INTO spec_link_log (card_id, action, at) VALUES ('c1', 'linked', 1)")()
    expect(run("INSERT OR REPLACE INTO spec_events (id, work_item_id, rev, kind, by_kind, created_at) VALUES (1, 'i1', 1, 'verified', 'system', 1)")).toThrow(/spec_events_append_only/)
    expect(run("INSERT OR REPLACE INTO owner_log (id, kind, by_kind, at) VALUES (1, 'refused', 'token', 2)")).toThrow(/owner_log_append_only/)
    expect(run("INSERT OR REPLACE INTO spec_link_log (id, card_id, action, at) VALUES (1, 'c1', 'unlinked', 2)")).toThrow(/spec_link_log_append_only/)
    expect(listSpecEvents('i1').map((e) => e.kind)).toEqual(['proposed'])
  })

  it('a token account cannot be turned into a session account by replacing its origin row', () => {
    run("INSERT INTO user_origin (username, kind, at) VALUES ('agent', 'token', 5)")()
    expect(run("INSERT OR REPLACE INTO user_origin (username, kind, at) VALUES ('AGENT', 'session', 6)")).toThrow(/user_origin_immutable/)
    expect(run("INSERT OR REPLACE INTO user_origin (rowid, username, kind, at) VALUES ((SELECT rowid FROM user_origin WHERE username = 'agent'), 'x', 'session', 6)")).toThrow(/user_origin_immutable/)
    expect(run("INSERT OR REPLACE INTO owner_eligible (username, captured_at) VALUES ('boss', 99)")).toThrow(/owner_eligible_immutable/)
    expect(isOwnerEligible('agent')).toBe(false)
  })

  it('the 5 tries of a code cannot be reset by replacing the code row, nor can a code be erased by moving rowids', () => {
    const a = issueOwnerCode({ username: 'boss', purpose: 'designate', sessionId: 's1', now: NOW })
    const b = issueOwnerCode({ username: 'boss', purpose: 'designate', sessionId: 's1', now: NOW + 1 })
    if (!a.ok || !b.ok) throw new Error('code')
    const wrong = a.code === '00000000' ? '11111111' : '00000000'
    const type = (code: string) => verifyOwnerCode({ id: a.id, username: 'boss', purpose: 'designate', sessionId: 's1', code, now: NOW + 5 })
    for (let i = 0; i < 5; i++) type(wrong)
    expect(run("INSERT OR REPLACE INTO owner_codes (id, username, purpose, session_hash, code_hash, created_at, expires_at) SELECT id, username, purpose, session_hash, code_hash, created_at, expires_at FROM owner_codes WHERE id = ?", a.id)).toThrow(/owner_code_immutable/)
    expect(run('UPDATE OR REPLACE owner_codes SET rowid = (SELECT rowid FROM owner_codes WHERE id = ?) WHERE id = ?', a.id, b.id)).toThrow(/owner_code_immutable/)
    expect(type(a.code)).toMatchObject({ ok: false, reason: 'too_many_attempts' })
  })

  it('a stored transfer row cannot be overwritten', () => {
    user('uj'); const id = request('boss', 'uj')
    expect(run("INSERT OR REPLACE INTO owner_transfers (id, from_username, to_username, status, requested_at, requested_by_user) VALUES (?, 'boss', 'uj', 'requested', 999, 'boss')", id)).toThrow(/owner_transfer_immutable/)
  })

  it('the one-time capture still works when an origin row is already there', () => {
    initDatabase(':memory:'); user('boss'); ensureWorkspaceModel()
    getDb().exec("DELETE FROM owner_meta")
    expect(() => ensureWorkspaceModel()).not.toThrow()
    expect(isOwnerEligible('boss')).toBe(true)
  })
})

describe('the owner can never end up on an account that cannot log in', () => {
  beforeEach(() => { initDatabase(':memory:'); user('boss'); user('masik'); user('harmadik'); ensureWorkspaceModel() })

  it('a disabled or deleted account cannot be designated, even if it is on the eligible list', () => {
    disable('masik')
    expect(() => setOwner('masik')).toThrow(/owner_account_not_active/)
    run("DELETE FROM dashboard_users WHERE username = 'harmadik'")()
    expect(() => setOwner('harmadik')).toThrow(/owner_account_not_active/)
    expect(getSystemOwner()).toBeNull()
  })

  it('a transfer is refused when the target was disabled after the request', () => {
    setOwner('boss'); confirm(request('boss', 'masik')); disable('masik')
    expect(() => moveOwner('masik')).toThrow(/owner_account_not_active/)
    expect(getSystemOwner()!.username).toBe('boss')
  })

  it('an old confirmed transfer dies when the owner changes by a later one', () => {
    setOwner('boss')
    const stale = request('boss', 'masik'); confirm(stale) // confirmed but never applied
    confirm(request('boss', 'harmadik')); moveOwner('harmadik')
    confirm(request('harmadik', 'boss')); moveOwner('boss')
    expect(() => moveOwner('masik')).toThrow(/owner_transfer_stale/)
    expect(getSystemOwner()!.username).toBe('boss')
    confirm(request('boss', 'masik')); moveOwner('masik') // a fresh one works
    expect(getSystemOwner()!.username).toBe('masik')
  })
})

describe('the new tables do not disturb what already exists', () => {
  let dir = ''
  let pid = ''

  const freshDb = () => { initDatabase(':memory:'); user('boss'); ensureWorkspaceModel() }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ws-hard-'))
    process.env['MARVEEN_DEPOT'] = dir
    freshDb(); setOwner('boss')
    const p = createProject({ name: 'Proba' })
    if (!p.ok || !updateProject(p.project.id, { folder_path: 'Projektek/Proba' }).ok) throw new Error('project')
    pid = p.project.id
    mkdirSync(join(dir, 'Projektek', 'Proba'), { recursive: true })
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); delete process.env['MARVEEN_DEPOT'] })

  const note = (title: string): string => {
    const r = createWorkItem({ project_id: pid, title, type: 'note' })
    if (!r.ok) throw new Error('item')
    return r.item.id
  }
  const withSpec = (id: string): void => {
    const v = addSpecVersion({ id: `v-${id}`, workItemId: id, content: 'Specifikacio' })
    recordSpecEvent({ workItemId: id, rev: 1, kind: 'approved', byKind: 'session', byUser: 'boss', contentSha256: v.content_sha256 })
    run("INSERT INTO card_specs (card_id, work_item_id, spec_rev, linked_at, exception_reason) VALUES (?, ?, 1, 1, 'kivetel')", `c-${id}`, id)()
    run("INSERT INTO spec_link_log (card_id, action, work_item_id, at) VALUES (?, 'linked', ?, 1)", `c-${id}`, id)()
  }
  const snapshot = (id: string) => JSON.parse(readFileSync(join(dir, 'Projektek', 'Proba', SNAPSHOT_FALLBACK_DIR, `${id}.json`), 'utf8'))
  const count = (t: string) => (getDb().prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n

  it('an item with specification history can still be deleted for good; the history stays', () => {
    const id = note('Fejlesztes'); withSpec(id)
    setWorkItemDeleted(id, true)
    expect(purgeWorkItem(id)).toMatchObject({ ok: true })
    expect(getWorkItem(id)).toBeUndefined()
    expect([count('spec_versions'), count('spec_events'), count('spec_link_log')]).toEqual([1, 2, 1])
  })

  it('an administrative item\'s snapshot file names none of the development tables; a development one keeps them', () => {
    const admin = note('Level'); const dev = note('Funkcio'); withSpec(dev)
    sweepSnapshots({ force: true })
    for (const t of DEV_TABLES) expect(Object.keys(snapshot(admin).schema)).not.toContain(t)
    expect(Object.keys(snapshot(dev).schema)).toEqual(expect.arrayContaining(['spec_versions', 'spec_events']))
    expect(snapshot(dev).tables.spec_versions[0].content).toBe('Specifikacio')
  })

  it('rebuild without an owner: the item and its texts come back, no approval comes out of a file', async () => {
    const id = note('Funkcio'); withSpec(id)
    sweepSnapshots({ force: true })
    freshDb()
    const r = await restoreFromFolders()
    expect(r).toMatchObject({ restored: 1, failed: 0 })
    expect(getWorkItem(id)!.title).toBe('Funkcio')
    expect(listSpecVersions(id).map((v) => v.content)).toEqual(['Specifikacio'])
    expect(listSpecEvents(id).map((e) => e.kind)).toEqual(['proposed'])
  })

  it('rebuild with an owner present: a file on disk still cannot create an approval or a card link', async () => {
    const id = note('Funkcio'); withSpec(id)
    sweepSnapshots({ force: true })
    freshDb(); setOwner('boss')
    expect((await restoreFromFolders()).restored).toBe(1)
    expect(listSpecEvents(id).map((e) => e.kind)).toEqual(['proposed'])
    expect([count('card_specs'), count('spec_link_log'), count('dev_item_state')]).toEqual([0, 0, 0])
  })

  it('rebuild when the history rows are still in the database does not fail on them', async () => {
    const id = note('Funkcio'); withSpec(id)
    sweepSnapshots({ force: true })
    getDb().prepare('DELETE FROM work_items WHERE id = ?').run(id)
    expect(await restoreFromFolders()).toMatchObject({ restored: 1, failed: 0 })
    expect([count('spec_versions'), count('spec_events')]).toEqual([1, 2])
  })
  it('a hand-written file can neither fill other tables (the owner ones) nor run extra SQL', async () => {
    const id = note('Level')
    sweepSnapshots({ force: true })
    const file = join(dir, 'Projektek', 'Proba', SNAPSHOT_FALLBACK_DIR, `${id}.json`)
    const forged = snapshot(id)
    freshDb() // nobody is designated yet
    forged.tables = {
      system_owner: [{ username: 'boss', designated_at: 1, designated_by_kind: 'session', designated_by_user: 'boss' }],
      dashboard_users: [{ username: 'betolakodo', password_hash: 'x', created_at: 1, updated_at: 1 }],
      user_origin: [{ username: 'betolakodo', kind: 'session', at: 1 }],
    }
    forged.schema = {
      nincs_ilyen: 'CREATE TABLE nincs_ilyen (work_item_id TEXT); DROP TRIGGER owner_log_no_delete;',
      masolat: 'CREATE TABLE masolat AS SELECT * FROM dashboard_users',
    }
    writeFileSync(file, JSON.stringify(forged))
    await restoreFromFolders()
    expect(count('system_owner')).toBe(0)
    expect(count('user_origin')).toBe(1) // only the captured 'boss'
    expect(getDb().prepare("SELECT 1 FROM dashboard_users WHERE username = 'betolakodo'").get()).toBeUndefined()
    expect(getDb().prepare("SELECT name FROM sqlite_master WHERE name = 'owner_log_no_delete'").get()).toBeTruthy()
    expect(getDb().prepare("SELECT name FROM sqlite_master WHERE name = 'masolat'").get()).toBeUndefined()
  })
})

describe('the workspace registry knows the file names the app really generates, in both languages', () => {
  it('context and to-do files of a Hungarian and an English install', () => {
    for (const type of ['administrative', 'development']) {
      for (const prefix of [CONTEXT_PREFIX_HU, CONTEXT_PREFIX_EN, TODO_PREFIX_HU, TODO_PREFIX_EN]) {
        expect(itemFileAllowed(type, `${prefix} - Level.md`), `${type} ${prefix}`).toBe(true)
      }
    }
    expect(itemFileAllowed('development', 'Specification - Feature.md')).toBe(true)
    expect(itemFileAllowed('administrative', 'Specification - Feature.md')).toBe(false)
    expect(itemFileAllowed('administrative', 'Legal context.md')).toBe(false)
  })
})
