/**
 * #1053 phase 1 -- backup and restore of the workspace data model on a real (temporary) instance, using the
 * same backup/restore code as the product: records, approval history, content hashes, owner rows, card links
 * and the database TRIGGERS all survive a restore into an empty install with other paths.
 */
import { describe, it, expect, afterAll } from 'vitest'
import Database from 'better-sqlite3'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { createBackup } from '../backup/create.js'
import { generateRecoveryKey } from '../backup/crypto.js'
import { inspectBackup } from '../backup/inspect.js'
import { buildRestorePlan, pauseStagedSchedules } from '../backup/restore.js'
import { runRestore } from '../backup/restore-runner.js'
import { populatedInstall, emptyInstall, makeDb } from './backup-fixture.js'
import { ensureWorkspaceTablesOn } from '../dev-workspaces.js'
import { sha256Hex } from '../spec-history.js'

const roots: string[] = []
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }) })
const key = generateRecoveryKey()

const TABLES = ['project_workspaces', 'spec_versions', 'spec_events', 'dev_item_state', 'card_specs', 'spec_link_log', 'owner_eligible', 'system_owner', 'owner_transfers', 'owner_log', 'owner_codes', 'user_origin', 'owner_meta']
const A_TEXT = 'Specifikacio, 1. valtozat'
const B_TEXT = 'Specifikacio, 2. valtozat, modositva'

async function backupOfModelInstance() {
  const A = populatedInstall('ws-a')
  roots.push(A.root)
  const db = new Database(join(A.storeDir, 'claudeclaw.db'))
  db.exec(`ALTER TABLE dashboard_users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE dashboard_users ADD COLUMN password_hash TEXT; ALTER TABLE dashboard_users ADD COLUMN created_at INTEGER; ALTER TABLE dashboard_users ADD COLUMN updated_at INTEGER;
    CREATE TABLE work_items (id TEXT PRIMARY KEY, project_id TEXT, title TEXT);`)
  db.prepare("INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES ('boss', 'x', 1, 1)").run()
  db.prepare("INSERT INTO work_items (id, project_id, title) VALUES ('i1', 'p1', 'Fejlesztesi munkadarab')").run()
  ensureWorkspaceTablesOn(db)
  const h1 = sha256Hex(A_TEXT), h2 = sha256Hex(B_TEXT)
  db.prepare("INSERT INTO project_workspaces (id, project_id, type, name, created_at) VALUES ('w1', 'p1', 'development', 'Fejlesztes', 1)").run()
  db.prepare("INSERT INTO spec_versions (id, work_item_id, rev, content, content_sha256, created_at) VALUES ('v1','i1',1,?,?,1),('v2','i1',2,?,?,2)").run(A_TEXT, h1, B_TEXT, h2)
  db.prepare("INSERT INTO system_owner (username, designated_at, designated_by_kind, designated_by_user) VALUES ('boss', 3, 'session', 'boss')").run()
  db.prepare("INSERT INTO spec_events (work_item_id, rev, kind, by_kind, by_user, content_sha256, created_at) VALUES ('i1',1,'proposed','system',NULL,NULL,1),('i1',1,'approved','session','boss',?,4),('i1',1,'superseded','system',NULL,NULL,5),('i1',2,'proposed','system',NULL,NULL,5)").run(h1)
  db.prepare("INSERT INTO card_specs (card_id, work_item_id, spec_rev, project_id, linked_at, linked_by) VALUES ('c1','i1',1,'p1',6,'boss')").run()
  db.prepare("INSERT INTO owner_log (kind, by_kind, by_user, at) VALUES ('designated','session','boss',3)").run()
  db.close()
  const r = await createBackup({ kind: 'manual', ctx: A.ctx, recoveryKey: key, encrypt: { kdfN: 1024 }, appCommit: 't', appVersion: '1.29.0' })
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return { A, file: r.file! }
}

describe('workspace model: backup A, restore into empty B', async () => {
  const { A, file } = await backupOfModelInstance()
  const B = emptyInstall('ws-b')
  roots.push(B.root)
  makeDb(join(B.storeDir, 'claudeclaw.db'), 0, 0)
  const ctx = { projectRoot: B.projectRoot, storeDir: B.storeDir, home: B.home }
  const ins = await inspectBackup({ file, recoveryKey: key, ctx, appVersion: '1.29.0', currentDb: join(B.storeDir, 'claudeclaw.db') })
  const plan = buildRestorePlan({ id: 'ws1', file, stagingDir: ins.stagingDir, manifest: ins.manifest, ctx })
  plan.pausedTaskIds = pauseStagedSchedules(plan.items.find((i) => i.category === 'database')!.staged)
  const out = await runRestore(plan, { stop: () => {}, start: () => {}, sleep: async () => {} })
  const open = () => new Database(join(B.storeDir, 'claudeclaw.db'))

  it('the restore succeeds', () => { expect(out, JSON.stringify(out)).toMatchObject({ ok: true }); expect(A.root).not.toBe(B.root) })

  it('every table and every record came back with the same counts', () => {
    const db = open()
    const n = (t: string) => (db.prepare(`SELECT count(*) n FROM ${t}`).get() as { n: number }).n
    for (const t of TABLES) expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t), t).toBeTruthy()
    expect([n('project_workspaces'), n('spec_versions'), n('spec_events'), n('card_specs'), n('system_owner'), n('owner_log')]).toEqual([1, 2, 4, 1, 1, 1])
    expect((db.prepare("PRAGMA table_info(work_items)").all() as { name: string }[]).map((c) => c.name)).not.toContain('workspace_id')
    db.close()
  })

  it('the stored specification texts still hash to their stored and approved hashes', () => {
    const db = open()
    const vs = db.prepare('SELECT rev, content, content_sha256 FROM spec_versions ORDER BY rev').all() as { rev: number; content: string; content_sha256: string }[]
    for (const v of vs) expect(sha256Hex(v.content)).toBe(v.content_sha256)
    expect(vs.map((v) => v.content)).toEqual([A_TEXT, B_TEXT])
    const ap = db.prepare("SELECT content_sha256 FROM spec_events WHERE kind='approved'").get() as { content_sha256: string }
    expect(ap.content_sha256).toBe(vs[0]!.content_sha256)
    db.close()
  })

  it('the rules still work in the restored database (triggers came back and fire)', () => {
    const db = open()
    const trig = (db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as { name: string }[]).map((t) => t.name)
    for (const t of ['spec_events_approved_owner_only', 'system_owner_no_delete', 'system_owner_insert_guard', 'owner_codes_insert_guard', 'owner_log_no_update']) expect(trig).toContain(t)
    expect(() => db.prepare("UPDATE spec_versions SET content = 'x'").run()).toThrow(/spec_versions_append_only/)
    expect(() => db.prepare('DELETE FROM system_owner').run()).toThrow(/owner_cannot_be_removed/)
    expect(() => db.prepare("UPDATE spec_events SET kind = 'verified'").run()).toThrow(/spec_events_append_only/)
    db.prepare("INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES ('masik','x',1,1)").run()
    expect(() => db.prepare("INSERT INTO spec_events (work_item_id, rev, kind, by_kind, by_user, content_sha256, created_at) VALUES ('i1',2,'approved','session','masik',?,9)").run(sha256Hex(B_TEXT))).toThrow(/approved_requires_system_owner/)
    expect(() => db.prepare("INSERT INTO spec_events (work_item_id, rev, kind, by_kind, by_user, content_sha256, created_at) VALUES ('i1',2,'approved','session','boss',?,9)").run(sha256Hex('mas'))).toThrow(/approved_requires_matching_snapshot/)
    db.prepare("INSERT INTO spec_events (work_item_id, rev, kind, by_kind, by_user, content_sha256, created_at) VALUES ('i1',2,'approved','session','boss',?,9)").run(sha256Hex(B_TEXT))
    db.close()
  })

  it('the connection between a card and its approved specification version survived', () => {
    const db = open()
    expect(db.prepare('SELECT card_id, work_item_id, spec_rev FROM card_specs').get()).toEqual({ card_id: 'c1', work_item_id: 'i1', spec_rev: 1 })
    db.prepare("INSERT INTO spec_link_log (card_id, action, at) VALUES ('c1','linked',1)").run()
    expect(() => db.prepare('DELETE FROM spec_link_log').run()).toThrow(/append_only/)
    expect(() => db.prepare("UPDATE spec_link_log SET action = 'x'").run()).toThrow(/append_only/)
    db.close()
  })
})
