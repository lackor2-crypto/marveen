// Card <-> specification link tables (#1053, phase 1: TABLES ONLY).
// `card_specs` says which approved specification revision a Kanban card builds; `spec_link_log` is its append-only
// trail. The business rules (one open main card per specification, sub-task chain, the approval gate) are NOT here:
// they come in phase 2 with their own approval. Kanban itself is not touched by this file.
import type Database from 'better-sqlite3'

export function ensureCardSpecTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS card_specs (
      card_id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL,
      spec_rev INTEGER NOT NULL,
      project_id TEXT,
      linked_at INTEGER NOT NULL,
      linked_by TEXT,
      exception_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_card_specs_item ON card_specs (work_item_id, spec_rev);
    CREATE TABLE IF NOT EXISTS spec_link_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      action TEXT NOT NULL,
      work_item_id TEXT,
      spec_rev INTEGER,
      by_user TEXT,
      detail TEXT,
      at INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS spec_link_log_no_update BEFORE UPDATE ON spec_link_log
      BEGIN SELECT RAISE(ABORT, 'spec_link_log_append_only'); END;
    CREATE TRIGGER IF NOT EXISTS spec_link_log_no_delete BEFORE DELETE ON spec_link_log
      BEGIN SELECT RAISE(ABORT, 'spec_link_log_append_only'); END;
    -- INSERT OR REPLACE removes the old row WITHOUT firing the delete triggers: refuse a taken id before that.
    CREATE TRIGGER IF NOT EXISTS spec_link_log_no_replace BEFORE INSERT ON spec_link_log
      BEGIN SELECT RAISE(ABORT, 'spec_link_log_append_only') WHERE EXISTS (SELECT 1 FROM spec_link_log l WHERE l.id = NEW.id); END;
  `)
}
