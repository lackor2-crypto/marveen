// Workspaces of a project (#1053, phase 1: data model only; NO live code reads or writes this yet).
// `project_workspaces` lists the workspaces of a project (type from workspace-types.ts); `work_items.workspace_id` is a
// NULLABLE column nothing writes: NULL = the project's administrative workspace, exactly how every work item behaves
// today (no data migration, no data moved). `ensureWorkspaceModel()` is the ONE call made at startup; it creates the
// tables of all four new modules (workspaces, specification history, card links, owner model). It is idempotent.
import type Database from 'better-sqlite3'
import { getDb } from './db.js'
import { ensureWorkbenchTables } from './workbench.js'
import { WORKSPACE_TYPES } from './workspace-types.js'
import { ensureSpecTables } from './spec-history.js'
import { ensureCardSpecTables } from './card-specs.js'
import { ensureOwnerTables } from './owner-model.js'

export interface WorkspaceRow {
  id: string
  project_id: string
  type: string
  name: string
  folder_rel: string | null
  created_at: number
  archived_at: number | null
}

export function ensureWorkspaceTablesOn(db: Database.Database): void {
  const types = WORKSPACE_TYPES.map((t) => `'${t}'`).join(',')
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_workspaces (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN (${types})),
      name TEXT NOT NULL,
      folder_rel TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER,
      UNIQUE (project_id, name)
    );
    CREATE INDEX IF NOT EXISTS idx_project_workspaces_project ON project_workspaces (project_id);
  `)
  const hasItems = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_items'").get()
  if (hasItems) {
    const cols = new Set((db.prepare('PRAGMA table_info(work_items)').all() as { name: string }[]).map((c) => c.name))
    if (!cols.has('workspace_id')) db.exec('ALTER TABLE work_items ADD COLUMN workspace_id TEXT')
  }
  ensureSpecTables(db)
  ensureCardSpecTables(db)
  ensureOwnerTables(db)
}

/** The single startup call. */
export function ensureWorkspaceModel(): void {
  ensureWorkbenchTables()
  ensureWorkspaceTablesOn(getDb())
}

export function createWorkspace(input: { id: string; projectId: string; type: string; name: string; folderRel?: string | null; now?: number }): WorkspaceRow {
  const db = getDb()
  db.prepare('INSERT INTO project_workspaces (id, project_id, type, name, folder_rel, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(input.id, input.projectId, input.type, input.name, input.folderRel ?? null, input.now ?? Math.floor(Date.now() / 1000))
  return db.prepare('SELECT * FROM project_workspaces WHERE id = ?').get(input.id) as WorkspaceRow
}

export function listWorkspaces(projectId: string): WorkspaceRow[] {
  return getDb().prepare('SELECT * FROM project_workspaces WHERE project_id = ? AND archived_at IS NULL ORDER BY created_at, rowid').all(projectId) as WorkspaceRow[]
}
