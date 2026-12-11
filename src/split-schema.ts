// Schema of the parallel hand-out (#1057 / #1070, plan v15): the durable request rows, the part rows, and the guard
// triggers that keep the rows a part points at from being deleted or rewritten later.
//
// REVERT NOTE: a Git revert runs no SQL, so the triggers would stay in an existing database after the code is rolled
// back. dropSplitGuardTriggers() removes them by name (idempotent); the reverted app's startup calls it right after the
// database is opened, BEFORE the startup migration, the retention purge and any claimCardWork caller. Tables and data
// stay. scripts/split-schema-revert.mjs is the manual path to the same effect.
import type Database from 'better-sqlite3'
import { ensureClaimTable, releaseClaimById } from './web/card-work-guard.js'

export const SPLIT_GUARD_TRIGGERS = [
  'split_guard_claims_delete',
  'split_guard_claims_update',
  'split_guard_messages_delete',
  'split_guard_messages_update',
  'split_guard_parts_delete',
  'split_guard_parts_insert',
  'split_guard_parts_update',
] as const

/** Removes the guard triggers by name. Safe on any database, any number of times. Tables and rows are not touched. */
export function dropSplitGuardTriggers(db: Database.Database): void {
  for (const name of SPLIT_GUARD_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`)
}

/**
 * running -> abandoned for one request whose lease ran out (plan v5/v6): the status, the owner token and the
 * dispatcher's own 'split' claim change together, or not at all. The caller must already be inside a transaction.
 * 'abandoned' is final.
 */
export function abandonExpiredDispatch(db: Database.Database, requestId: string, now: number): boolean {
  const row = db.prepare('SELECT dispatcher FROM split_dispatches WHERE request_id = ?').get(requestId) as { dispatcher: string } | undefined
  if (!row) return false
  const changed = db.prepare("UPDATE split_dispatches SET status = 'abandoned', owner_token = '', updated_at = ? WHERE request_id = ? AND status = 'running' AND lease_until < ?").run(now, requestId, now).changes
  if (changed === 0) return false
  const claims = db.prepare("SELECT id FROM card_work_claims WHERE holder = ? AND kind = 'split' AND ref = ? AND released_at IS NULL").all(row.dispatcher, requestId) as { id: number }[]
  for (const c of claims) releaseClaimById(c.id)
  return true
}

let schemaDb: unknown = null

/** Creates the hand-out tables and triggers once per database instance. */
export function ensureSplitSchema(db: Database.Database): void {
  if (schemaDb === db) return
  ensureClaimTable()
  db.exec(`
    CREATE TABLE IF NOT EXISTS split_dispatches (
      request_id TEXT PRIMARY KEY,
      dispatcher TEXT NOT NULL,
      card_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('running','done','abandoned','aborted')),
      owner_token TEXT NOT NULL,
      lease_until INTEGER NOT NULL,
      parts_json TEXT NOT NULL,
      sent_json TEXT,
      response_json TEXT,
      boot_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      continues TEXT
    )
  `)
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_split_dispatches_card_running ON split_dispatches(card_id) WHERE status = 'running' AND card_id IS NOT NULL`)
  db.exec(`
    CREATE TABLE IF NOT EXISTS split_parts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dispatcher TEXT NOT NULL,
      card_id TEXT,
      part_key TEXT NOT NULL,
      request_id TEXT NOT NULL,
      idx INTEGER NOT NULL,
      to_agent TEXT NOT NULL,
      message_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      claim_id INTEGER,
      expires_at INTEGER,
      released_at INTEGER,
      -- no REFERENCES here on purpose: a foreign key stays after the triggers are dropped (revert) and would stop
      -- the older retention purge. The split_guard triggers check and keep these links.
      -- a card part has a card AND its own claim; a cardless part has neither (plan v15 H5)
      CHECK ((card_id IS NULL) = (claim_id IS NULL)),
      -- plan v8: a card part's life is the claim's life, so it carries no expiry and no release of its own;
      -- a cardless part has its own expiry
      CHECK ((card_id IS NULL) = (expires_at IS NOT NULL)),
      CHECK (card_id IS NULL OR released_at IS NULL),
      CHECK (idx >= 0),
      CHECK (length(part_key) > 0)
    )
  `)
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_split_parts_request_idx ON split_parts(request_id, idx)')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_split_parts_claim ON split_parts(claim_id) WHERE claim_id IS NOT NULL')
  // Release log: one row per call that really changed state (plan v15: the log records only actual changes).
  db.exec(`
    CREATE TABLE IF NOT EXISTS split_release_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      username TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      target TEXT NOT NULL,
      rows_changed INTEGER NOT NULL
    )
  `)
  db.exec('CREATE INDEX IF NOT EXISTS idx_split_parts_key ON split_parts(dispatcher, part_key)')

  // Guard triggers. A linked claim or message is evidence of what was handed out: it may not be deleted, and its
  // identity fields may not change. A claim's released_at may go from NULL to a time (that is the release).
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS split_guard_claims_delete BEFORE DELETE ON card_work_claims
    WHEN EXISTS (SELECT 1 FROM split_parts p WHERE p.claim_id = OLD.id)
    BEGIN SELECT RAISE(ABORT, 'split_guard: a claim linked to a hand-out part cannot be deleted'); END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS split_guard_claims_update BEFORE UPDATE ON card_work_claims
    WHEN EXISTS (SELECT 1 FROM split_parts p WHERE p.claim_id = OLD.id)
      AND (NEW.id IS NOT OLD.id OR NEW.card_id IS NOT OLD.card_id OR NEW.holder IS NOT OLD.holder OR NEW.kind IS NOT OLD.kind
        OR NEW.ref IS NOT OLD.ref OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
        OR (OLD.released_at IS NOT NULL AND NEW.released_at IS NOT OLD.released_at))
    BEGIN SELECT RAISE(ABORT, 'split_guard: a claim linked to a hand-out part cannot be rewritten'); END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS split_guard_messages_delete BEFORE DELETE ON agent_messages
    WHEN EXISTS (SELECT 1 FROM split_parts p WHERE p.message_id = OLD.id)
    BEGIN SELECT RAISE(ABORT, 'split_guard: a message linked to a hand-out part cannot be deleted'); END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS split_guard_messages_update BEFORE UPDATE ON agent_messages
    WHEN EXISTS (SELECT 1 FROM split_parts p WHERE p.message_id = OLD.id)
      AND (NEW.id IS NOT OLD.id OR NEW.from_agent IS NOT OLD.from_agent OR NEW.to_agent IS NOT OLD.to_agent OR NEW.split_ref IS NOT OLD.split_ref)
    BEGIN SELECT RAISE(ABORT, 'split_guard: a message linked to a hand-out part cannot be rewritten'); END
  `)
  // A part row may only be written together with the message and the claim it names (plan v15 H5, "kapcsolat-trigger"):
  // the message must exist with split_ref '<request>:<idx>', from the dispatcher to the recipient; a card part's claim
  // must exist for the same card, the recipient as holder, kind 'split-part', ref '<request>:<idx>', not released.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS split_guard_parts_insert BEFORE INSERT ON split_parts
    WHEN NOT EXISTS (SELECT 1 FROM agent_messages m WHERE m.id = NEW.message_id AND m.split_ref = NEW.request_id || ':' || NEW.idx
                       AND m.from_agent = NEW.dispatcher AND m.to_agent = NEW.to_agent)
      OR (NEW.claim_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM card_work_claims c WHERE c.id = NEW.claim_id AND c.card_id IS NEW.card_id
                       AND c.holder = NEW.to_agent AND c.kind = 'split-part' AND c.ref = NEW.request_id || ':' || NEW.idx AND c.released_at IS NULL))
    BEGIN SELECT RAISE(ABORT, 'split_guard: a part row must match its message and claim'); END
  `)
  // The part rows themselves: never deleted; only released_at may go from NULL to a time.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS split_guard_parts_delete BEFORE DELETE ON split_parts
    BEGIN SELECT RAISE(ABORT, 'split_guard: hand-out part rows are never deleted'); END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS split_guard_parts_update BEFORE UPDATE ON split_parts
    WHEN NEW.id IS NOT OLD.id OR NEW.dispatcher IS NOT OLD.dispatcher OR NEW.card_id IS NOT OLD.card_id OR NEW.part_key IS NOT OLD.part_key
      OR NEW.request_id IS NOT OLD.request_id OR NEW.idx IS NOT OLD.idx OR NEW.to_agent IS NOT OLD.to_agent
      OR NEW.message_id IS NOT OLD.message_id OR NEW.created_at IS NOT OLD.created_at OR NEW.claim_id IS NOT OLD.claim_id
      OR NEW.expires_at IS NOT OLD.expires_at OR (OLD.released_at IS NOT NULL AND NEW.released_at IS NOT OLD.released_at)
    BEGIN SELECT RAISE(ABORT, 'split_guard: a hand-out part row can only be released'); END
  `)
  schemaDb = db
}
