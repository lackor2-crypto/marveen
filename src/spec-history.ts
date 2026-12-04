// Specification history and the approval snapshot check (#1053, phase 1: data model + pure check, NOT wired in).
//
// A specification version is stored WHOLE in an append-only row (`spec_versions.content`): the approved snapshot
// can never change afterwards (UPDATE and DELETE abort in the database, not only in code). Every step of its life
// is an append-only event (`spec_events`). An `approved` event is accepted by the database ONLY for the system
// owner's session (see owner-model.ts) and only for a version that exists with the same hash. `dev_item_state` is
// a cache that can be rebuilt from the events; it is never the truth.
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { getDb } from './db.js'

export const SPEC_EVENT_KINDS = ['proposed', 'approved', 'rejected', 'superseded', 'implemented', 'verified', 'reopened'] as const
export type SpecEventKind = typeof SPEC_EVENT_KINDS[number]
export const SPEC_EVENT_ACTOR_KINDS = ['session', 'token', 'device', 'system'] as const

export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf-8').digest('hex')
}

export function ensureSpecTables(db: Database.Database): void {
  const kinds = SPEC_EVENT_KINDS.map((k) => `'${k}'`).join(',')
  const actors = SPEC_EVENT_ACTOR_KINDS.map((k) => `'${k}'`).join(',')
  db.exec(`
    CREATE TABLE IF NOT EXISTS spec_versions (
      id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL,
      rev INTEGER NOT NULL,
      content TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      supersedes_rev INTEGER,
      created_at INTEGER NOT NULL,
      created_by TEXT,
      UNIQUE (work_item_id, rev)
    );
    CREATE TABLE IF NOT EXISTS spec_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_item_id TEXT NOT NULL,
      rev INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN (${kinds})),
      by_kind TEXT NOT NULL CHECK (by_kind IN (${actors})),
      by_user TEXT,
      content_sha256 TEXT,
      note TEXT,
      created_at INTEGER NOT NULL,
      CHECK (kind <> 'approved' OR (by_kind = 'session' AND by_user IS NOT NULL AND by_user <> '' AND content_sha256 IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_spec_events_item ON spec_events (work_item_id, id);
    CREATE TABLE IF NOT EXISTS dev_item_state (
      work_item_id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      rev INTEGER,
      rebuilt_at INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS spec_versions_no_update BEFORE UPDATE ON spec_versions
      BEGIN SELECT RAISE(ABORT, 'spec_versions_append_only'); END;
    CREATE TRIGGER IF NOT EXISTS spec_versions_no_delete BEFORE DELETE ON spec_versions
      BEGIN SELECT RAISE(ABORT, 'spec_versions_append_only'); END;
    CREATE TRIGGER IF NOT EXISTS spec_events_no_update BEFORE UPDATE ON spec_events
      BEGIN SELECT RAISE(ABORT, 'spec_events_append_only'); END;
    CREATE TRIGGER IF NOT EXISTS spec_events_no_delete BEFORE DELETE ON spec_events
      BEGIN SELECT RAISE(ABORT, 'spec_events_append_only'); END;
    -- INSERT OR REPLACE removes the old row WITHOUT firing the delete triggers: refuse a taken key before that.
    CREATE TRIGGER IF NOT EXISTS spec_versions_no_replace BEFORE INSERT ON spec_versions
      BEGIN
        SELECT RAISE(ABORT, 'spec_versions_append_only') WHERE EXISTS (SELECT 1 FROM spec_versions v
          WHERE v.id = NEW.id OR v.rowid = NEW.rowid OR (v.work_item_id = NEW.work_item_id AND v.rev = NEW.rev));
      END;
    CREATE TRIGGER IF NOT EXISTS spec_events_no_replace BEFORE INSERT ON spec_events
      BEGIN SELECT RAISE(ABORT, 'spec_events_append_only') WHERE EXISTS (SELECT 1 FROM spec_events e WHERE e.id = NEW.id); END;
    CREATE TRIGGER IF NOT EXISTS spec_events_approved_owner_only BEFORE INSERT ON spec_events
      WHEN NEW.kind = 'approved'
      BEGIN
        SELECT RAISE(ABORT, 'approved_requires_system_owner')
          WHERE NOT EXISTS (
            SELECT 1 FROM system_owner o JOIN dashboard_users u ON u.username = o.username COLLATE NOCASE
            WHERE o.username = NEW.by_user COLLATE NOCASE AND u.disabled = 0);
        SELECT RAISE(ABORT, 'approved_requires_matching_snapshot')
          WHERE NOT EXISTS (
            SELECT 1 FROM spec_versions v
            WHERE v.work_item_id = NEW.work_item_id AND v.rev = NEW.rev AND v.content_sha256 = NEW.content_sha256);
      END;
  `)
}

export interface SpecVersionRow {
  id: string
  work_item_id: string
  rev: number
  content: string
  content_sha256: string
  supersedes_rev: number | null
  created_at: number
  created_by: string | null
}
export interface SpecEventRow {
  id: number
  work_item_id: string
  rev: number
  kind: SpecEventKind
  by_kind: string
  by_user: string | null
  content_sha256: string | null
  note: string | null
  created_at: number
}

/** A new version: the next rev of the item, its hash computed here, the earlier one superseded, in ONE transaction. */
export function addSpecVersion(input: { workItemId: string; content: string; by?: string | null; now?: number; id: string }): SpecVersionRow {
  const db = getDb()
  const now = input.now ?? Math.floor(Date.now() / 1000)
  const hash = sha256Hex(input.content)
  return db.transaction(() => {
    const last = db.prepare('SELECT MAX(rev) AS r FROM spec_versions WHERE work_item_id = ?').get(input.workItemId) as { r: number | null }
    const rev = (last.r ?? 0) + 1
    db.prepare('INSERT INTO spec_versions (id, work_item_id, rev, content, content_sha256, supersedes_rev, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(input.id, input.workItemId, rev, input.content, hash, last.r ?? null, now, input.by ?? null)
    if (last.r) {
      db.prepare("INSERT INTO spec_events (work_item_id, rev, kind, by_kind, by_user, content_sha256, note, created_at) VALUES (?, ?, 'superseded', 'system', NULL, NULL, ?, ?)")
        .run(input.workItemId, last.r, `superseded by rev ${rev}`, now)
    }
    db.prepare("INSERT INTO spec_events (work_item_id, rev, kind, by_kind, by_user, content_sha256, note, created_at) VALUES (?, ?, 'proposed', 'system', ?, ?, NULL, ?)")
      .run(input.workItemId, rev, input.by ?? null, hash, now)
    return db.prepare('SELECT * FROM spec_versions WHERE work_item_id = ? AND rev = ?').get(input.workItemId, rev) as SpecVersionRow
  })()
}

export function recordSpecEvent(input: { workItemId: string; rev: number; kind: SpecEventKind; byKind: string; byUser?: string | null; contentSha256?: string | null; note?: string | null; now?: number }): void {
  getDb().prepare('INSERT INTO spec_events (work_item_id, rev, kind, by_kind, by_user, content_sha256, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(input.workItemId, input.rev, input.kind, input.byKind, input.byUser ?? null, input.contentSha256 ?? null, input.note ?? null, input.now ?? Math.floor(Date.now() / 1000))
}

export function listSpecVersions(workItemId: string): SpecVersionRow[] {
  return getDb().prepare('SELECT * FROM spec_versions WHERE work_item_id = ? ORDER BY rev').all(workItemId) as SpecVersionRow[]
}
export function listSpecEvents(workItemId: string): SpecEventRow[] {
  return getDb().prepare('SELECT * FROM spec_events WHERE work_item_id = ? ORDER BY id').all(workItemId) as SpecEventRow[]
}

/** Where a version stands now, from its events alone (pure). `reopened` puts it back to `proposed`. */
export function deriveSpecState(events: readonly Pick<SpecEventRow, 'rev' | 'kind'>[], rev: number): SpecEventKind | 'none' {
  let state: SpecEventKind | 'none' = 'none'
  for (const e of events) {
    if (e.rev !== rev) continue
    state = e.kind === 'reopened' ? 'proposed' : e.kind
  }
  return state
}

/** Rebuild the cache row of one item from the events (the cache is disposable). Returns the state written. */
export function rebuildDevItemState(workItemId: string, now: number = Math.floor(Date.now() / 1000)): { rev: number | null; state: string } {
  const db = getDb()
  const events = listSpecEvents(workItemId)
  const rev = events.length ? Math.max(...events.map((e) => e.rev)) : null
  const state = rev === null ? 'none' : deriveSpecState(events, rev)
  db.prepare('INSERT INTO dev_item_state (work_item_id, state, rev, rebuilt_at) VALUES (?, ?, ?, ?) ON CONFLICT(work_item_id) DO UPDATE SET state = excluded.state, rev = excluded.rev, rebuilt_at = excluded.rebuilt_at')
    .run(workItemId, state, rev, now)
  return { rev, state }
}

export type SnapshotCheck =
  | { ok: true; rev: number }
  | { ok: false; reason: 'approval_missing' | 'snapshot_missing' | 'snapshot_hash_mismatch' | 'approval_hash_mismatch' | 'approval_withdrawn' | 'current_content_changed'; rev?: number }

/**
 * The check a coding start will run (PURE: it gets the rows, it reads nothing). OK only when ALL hold:
 * the LATEST approved event of the item points at a stored version that exists (a); sha256(content of that
 * version) equals the stored hash (b) AND the hash in the approved event (c); no later superseded/rejected/reopened
 * event has withdrawn that approval; and the CURRENT live specification hashes to the approved hash (d).
 * Anything else stops the start, and the reason says which part failed.
 */
export function checkApprovedSnapshot(input: {
  versions: readonly Pick<SpecVersionRow, 'rev' | 'content' | 'content_sha256'>[]
  events: readonly Pick<SpecEventRow, 'rev' | 'kind' | 'content_sha256'>[]
  currentContent: string
}): SnapshotCheck {
  const approved = [...input.events].reverse().find((e) => e.kind === 'approved')
  if (!approved) return { ok: false, reason: 'approval_missing' }
  const idx = input.events.lastIndexOf(approved)
  const withdrawn = input.events.slice(idx + 1).some((e) => e.rev === approved.rev && (e.kind === 'superseded' || e.kind === 'rejected' || e.kind === 'reopened'))
  if (withdrawn) return { ok: false, reason: 'approval_withdrawn', rev: approved.rev }
  const version = input.versions.find((v) => v.rev === approved.rev)
  if (!version) return { ok: false, reason: 'snapshot_missing', rev: approved.rev }
  const actual = sha256Hex(version.content)
  if (actual !== version.content_sha256) return { ok: false, reason: 'snapshot_hash_mismatch', rev: approved.rev }
  if (actual !== approved.content_sha256) return { ok: false, reason: 'approval_hash_mismatch', rev: approved.rev }
  if (sha256Hex(input.currentContent) !== actual) return { ok: false, reason: 'current_content_changed', rev: approved.rev }
  return { ok: true, rev: approved.rev }
}

/** The same check against the database (still not wired anywhere). */
export function verifyApprovedSpec(workItemId: string, currentContent: string): SnapshotCheck {
  return checkApprovedSnapshot({ versions: listSpecVersions(workItemId), events: listSpecEvents(workItemId), currentContent })
}
