// System owner data model, one-time codes and their limits (#1053, phase 1: TABLES, TRIGGERS and PURE/DB functions
// that nothing calls yet). The designation FLOW (screens, endpoints, sending the code to the owner's channel, the
// user-delete guard) is phase 2 and NOT here.
//
// Why it exists (the owner's rule, Telegram 8551/8558/8563/8568): only the real owner may approve a specification, and the owner
// must be set on purpose, once, through a separate flow; nobody is designated automatically; an agent that can
// create dashboard accounts with the bearer token must not be able to become the owner by creating one.
// So the rules live IN THE DATABASE (triggers), not only in screens:
//   - `owner_eligible` is a CLOSED list: filled once, at the first run, from the accounts that already exist;
//     accounts made later (or by the bearer token) never get on it;
//   - `system_owner` holds one row: first INSERT only for an eligible user by a `session`, never deleted, changed
//     only by a CONFIRMED transfer the current owner requested and confirmed (each transfer row works once);
//   - `user_origin` records how an account came to be (token / session / setup / legacy); `token` is never eligible;
//   - `owner_log` is append-only; `owner_codes` carry the approved limits (10 minutes, 5 tries, 3 new codes an hour).
// Honest limit: a process that opens the database file itself can drop triggers; nothing here claims otherwise.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import type Database from 'better-sqlite3'
import { getDb } from './db.js'

/** The limits the owner approved (Telegram 8568). They are enforced by the database, not by a screen. */
export const OWNER_CODE_TTL_SECONDS = 600
export const OWNER_CODE_MAX_ATTEMPTS = 5
export const OWNER_CODE_MAX_NEW_PER_HOUR = 3
export const OWNER_CODE_PURPOSES = ['designate', 'transfer_request', 'transfer_confirm'] as const
export type OwnerCodePurpose = typeof OWNER_CODE_PURPOSES[number]
export const USER_ORIGIN_KINDS = ['token', 'session', 'setup', 'legacy'] as const
export const OWNER_LOG_KINDS = ['designated', 'transfer_requested', 'transfer_confirmed', 'code_sent', 'code_failed', 'refused', 'eligibility_revoked'] as const

const q = (list: readonly string[]): string => list.map((x) => `'${x}'`).join(',')

export function ensureOwnerTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS owner_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS user_origin (
      username TEXT PRIMARY KEY COLLATE NOCASE,
      kind TEXT NOT NULL CHECK (kind IN (${q(USER_ORIGIN_KINDS)})),
      at INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS user_origin_no_update BEFORE UPDATE ON user_origin
      BEGIN SELECT RAISE(ABORT, 'user_origin_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS user_origin_no_delete BEFORE DELETE ON user_origin
      BEGIN SELECT RAISE(ABORT, 'user_origin_immutable'); END;

    CREATE TABLE IF NOT EXISTS owner_eligible (
      username TEXT PRIMARY KEY COLLATE NOCASE,
      captured_at INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS owner_eligible_insert_guard BEFORE INSERT ON owner_eligible
      BEGIN
        SELECT RAISE(ABORT, 'eligible_origin_unknown')
          WHERE NOT EXISTS (SELECT 1 FROM user_origin o WHERE o.username = NEW.username COLLATE NOCASE);
        SELECT RAISE(ABORT, 'eligible_token_account')
          WHERE EXISTS (SELECT 1 FROM user_origin o WHERE o.username = NEW.username COLLATE NOCASE AND o.kind = 'token');
      END;
    CREATE TRIGGER IF NOT EXISTS owner_eligible_no_update BEFORE UPDATE ON owner_eligible
      BEGIN SELECT RAISE(ABORT, 'owner_eligible_immutable'); END;

    CREATE TABLE IF NOT EXISTS system_owner (
      username TEXT PRIMARY KEY COLLATE NOCASE,
      designated_at INTEGER NOT NULL,
      designated_by_kind TEXT NOT NULL,
      designated_by_user TEXT
    );
    CREATE TABLE IF NOT EXISTS owner_transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_username TEXT NOT NULL COLLATE NOCASE,
      to_username TEXT NOT NULL COLLATE NOCASE,
      status TEXT NOT NULL CHECK (status IN ('requested','confirmed')),
      requested_at INTEGER NOT NULL,
      requested_by_user TEXT NOT NULL,
      confirmed_at INTEGER,
      confirmed_by_user TEXT,
      applied_at INTEGER
    );
    CREATE TRIGGER IF NOT EXISTS system_owner_insert_guard BEFORE INSERT ON system_owner
      BEGIN
        SELECT RAISE(ABORT, 'owner_already_set') WHERE (SELECT COUNT(*) FROM system_owner) > 0;
        SELECT RAISE(ABORT, 'owner_designation_requires_session') WHERE NEW.designated_by_kind <> 'session';
        SELECT RAISE(ABORT, 'owner_not_eligible')
          WHERE NOT EXISTS (SELECT 1 FROM owner_eligible e WHERE e.username = NEW.username COLLATE NOCASE);
      END;
    CREATE TRIGGER IF NOT EXISTS system_owner_no_delete BEFORE DELETE ON system_owner
      BEGIN SELECT RAISE(ABORT, 'owner_cannot_be_removed'); END;
    CREATE TRIGGER IF NOT EXISTS system_owner_update_guard BEFORE UPDATE ON system_owner
      BEGIN
        SELECT RAISE(ABORT, 'owner_change_requires_confirmed_transfer')
          WHERE NOT EXISTS (SELECT 1 FROM owner_transfers t
            WHERE t.status = 'confirmed' AND t.applied_at IS NULL
              AND t.from_username = OLD.username COLLATE NOCASE AND t.to_username = NEW.username COLLATE NOCASE);
      END;
    CREATE TRIGGER IF NOT EXISTS system_owner_after_update AFTER UPDATE ON system_owner
      BEGIN
        UPDATE owner_transfers SET applied_at = NEW.designated_at
          WHERE status = 'confirmed' AND applied_at IS NULL
            AND from_username = OLD.username COLLATE NOCASE AND to_username = NEW.username COLLATE NOCASE;
      END;

    CREATE TRIGGER IF NOT EXISTS owner_transfers_insert_guard BEFORE INSERT ON owner_transfers
      BEGIN
        SELECT RAISE(ABORT, 'transfer_must_start_requested') WHERE NEW.status <> 'requested' OR NEW.confirmed_at IS NOT NULL OR NEW.applied_at IS NOT NULL;
        SELECT RAISE(ABORT, 'transfer_only_from_current_owner')
          WHERE NOT EXISTS (SELECT 1 FROM system_owner o WHERE o.username = NEW.from_username COLLATE NOCASE);
        SELECT RAISE(ABORT, 'transfer_requested_by_owner_only') WHERE NEW.requested_by_user <> NEW.from_username COLLATE NOCASE;
        SELECT RAISE(ABORT, 'transfer_to_same_user') WHERE NEW.to_username = NEW.from_username COLLATE NOCASE;
        SELECT RAISE(ABORT, 'transfer_target_not_active_account')
          WHERE NOT EXISTS (SELECT 1 FROM dashboard_users u WHERE u.username = NEW.to_username COLLATE NOCASE AND u.disabled = 0);
        SELECT RAISE(ABORT, 'transfer_target_token_account')
          WHERE EXISTS (SELECT 1 FROM user_origin o WHERE o.username = NEW.to_username COLLATE NOCASE AND o.kind = 'token');
      END;
    CREATE TRIGGER IF NOT EXISTS owner_transfers_update_guard BEFORE UPDATE ON owner_transfers
      BEGIN
        SELECT RAISE(ABORT, 'owner_transfer_immutable') WHERE NOT (
          NEW.id IS OLD.id AND NEW.from_username IS OLD.from_username AND NEW.to_username IS OLD.to_username
          AND NEW.requested_at IS OLD.requested_at AND NEW.requested_by_user IS OLD.requested_by_user
          AND (
            (OLD.status = 'requested' AND NEW.status = 'confirmed' AND NEW.confirmed_at IS NOT NULL
              AND NEW.confirmed_by_user = OLD.from_username COLLATE NOCASE AND OLD.applied_at IS NULL AND NEW.applied_at IS NULL
              AND EXISTS (SELECT 1 FROM system_owner o WHERE o.username = OLD.from_username COLLATE NOCASE))
            OR
            (OLD.status = 'confirmed' AND NEW.status = 'confirmed' AND OLD.applied_at IS NULL AND NEW.applied_at IS NOT NULL
              AND NEW.confirmed_at IS OLD.confirmed_at AND NEW.confirmed_by_user IS OLD.confirmed_by_user)
          ));
      END;
    CREATE TRIGGER IF NOT EXISTS owner_transfers_no_delete BEFORE DELETE ON owner_transfers
      BEGIN SELECT RAISE(ABORT, 'owner_transfer_immutable'); END;

    CREATE TABLE IF NOT EXISTS owner_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN (${q(OWNER_LOG_KINDS)})),
      by_kind TEXT NOT NULL,
      by_user TEXT,
      subject TEXT,
      detail TEXT,
      at INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS owner_log_no_update BEFORE UPDATE ON owner_log
      BEGIN SELECT RAISE(ABORT, 'owner_log_append_only'); END;
    CREATE TRIGGER IF NOT EXISTS owner_log_no_delete BEFORE DELETE ON owner_log
      BEGIN SELECT RAISE(ABORT, 'owner_log_append_only'); END;

    CREATE TABLE IF NOT EXISTS owner_codes (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE,
      purpose TEXT NOT NULL CHECK (purpose IN (${q(OWNER_CODE_PURPOSES)})),
      session_hash TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT ${OWNER_CODE_MAX_ATTEMPTS},
      used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_owner_codes_user ON owner_codes (username, created_at);
    CREATE TRIGGER IF NOT EXISTS owner_codes_insert_guard BEFORE INSERT ON owner_codes
      BEGIN
        SELECT RAISE(ABORT, 'owner_code_bad_start') WHERE NEW.attempts <> 0 OR NEW.used_at IS NOT NULL OR NEW.max_attempts > ${OWNER_CODE_MAX_ATTEMPTS} OR NEW.max_attempts < 1;
        SELECT RAISE(ABORT, 'owner_code_bad_lifetime') WHERE NEW.expires_at <= NEW.created_at OR NEW.expires_at - NEW.created_at > ${OWNER_CODE_TTL_SECONDS};
        SELECT RAISE(ABORT, 'owner_code_rate_limited')
          WHERE (SELECT COUNT(*) FROM owner_codes c WHERE c.username = NEW.username COLLATE NOCASE AND c.created_at > NEW.created_at - 3600) >= ${OWNER_CODE_MAX_NEW_PER_HOUR};
      END;
    CREATE TRIGGER IF NOT EXISTS owner_codes_update_guard BEFORE UPDATE ON owner_codes
      BEGIN
        SELECT RAISE(ABORT, 'owner_code_immutable') WHERE
          NEW.id IS NOT OLD.id OR NEW.username IS NOT OLD.username OR NEW.purpose IS NOT OLD.purpose
          OR NEW.session_hash IS NOT OLD.session_hash OR NEW.code_hash IS NOT OLD.code_hash
          OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at OR NEW.max_attempts IS NOT OLD.max_attempts
          OR NEW.attempts < OLD.attempts OR NEW.attempts > NEW.max_attempts
          OR (OLD.used_at IS NOT NULL AND NEW.used_at IS NOT OLD.used_at);
      END;
    CREATE TRIGGER IF NOT EXISTS owner_codes_no_delete BEFORE DELETE ON owner_codes
      BEGIN SELECT RAISE(ABORT, 'owner_code_immutable'); END;

    -- INSERT OR REPLACE (and UPDATE OR REPLACE onto another rowid) removes a row WITHOUT firing the delete
    -- triggers, so every "cannot be changed" table refuses a taken key before that happens.
    CREATE TRIGGER IF NOT EXISTS user_origin_no_replace BEFORE INSERT ON user_origin
      BEGIN SELECT RAISE(ABORT, 'user_origin_immutable') WHERE EXISTS (SELECT 1 FROM user_origin o WHERE o.username = NEW.username COLLATE NOCASE OR o.rowid = NEW.rowid); END;
    CREATE TRIGGER IF NOT EXISTS owner_eligible_no_replace BEFORE INSERT ON owner_eligible
      BEGIN SELECT RAISE(ABORT, 'owner_eligible_immutable') WHERE EXISTS (SELECT 1 FROM owner_eligible e WHERE e.username = NEW.username COLLATE NOCASE OR e.rowid = NEW.rowid); END;
    CREATE TRIGGER IF NOT EXISTS owner_transfers_no_replace BEFORE INSERT ON owner_transfers
      BEGIN SELECT RAISE(ABORT, 'owner_transfer_immutable') WHERE EXISTS (SELECT 1 FROM owner_transfers t WHERE t.id = NEW.id); END;
    CREATE TRIGGER IF NOT EXISTS owner_log_no_replace BEFORE INSERT ON owner_log
      BEGIN SELECT RAISE(ABORT, 'owner_log_append_only') WHERE EXISTS (SELECT 1 FROM owner_log l WHERE l.id = NEW.id); END;
    CREATE TRIGGER IF NOT EXISTS owner_codes_no_replace BEFORE INSERT ON owner_codes
      BEGIN SELECT RAISE(ABORT, 'owner_code_immutable') WHERE EXISTS (SELECT 1 FROM owner_codes c WHERE c.id = NEW.id OR c.rowid = NEW.rowid); END;
    CREATE TRIGGER IF NOT EXISTS owner_codes_rowid_guard BEFORE UPDATE ON owner_codes WHEN NEW.rowid IS NOT OLD.rowid
      BEGIN SELECT RAISE(ABORT, 'owner_code_immutable'); END;

    -- The owner can never be removed, so it must never land on an account that cannot log in (or a token one).
    CREATE TRIGGER IF NOT EXISTS system_owner_insert_active BEFORE INSERT ON system_owner
      BEGIN
        SELECT RAISE(ABORT, 'owner_account_not_active')
          WHERE NOT EXISTS (SELECT 1 FROM dashboard_users u WHERE u.username = NEW.username COLLATE NOCASE AND u.disabled = 0);
      END;
    CREATE TRIGGER IF NOT EXISTS system_owner_update_active BEFORE UPDATE ON system_owner
      BEGIN
        SELECT RAISE(ABORT, 'owner_account_not_active')
          WHERE NOT EXISTS (SELECT 1 FROM dashboard_users u WHERE u.username = NEW.username COLLATE NOCASE AND u.disabled = 0)
             OR EXISTS (SELECT 1 FROM user_origin o WHERE o.username = NEW.username COLLATE NOCASE AND o.kind = 'token');
      END;
    -- A confirmed transfer that was never applied dies once a later one is applied: it can not be replayed when
    -- the same person is the owner again.
    CREATE TRIGGER IF NOT EXISTS system_owner_update_fresh BEFORE UPDATE ON system_owner
      BEGIN
        SELECT RAISE(ABORT, 'owner_transfer_stale')
          WHERE EXISTS (SELECT 1 FROM owner_transfers t
              WHERE t.status = 'confirmed' AND t.applied_at IS NULL
                AND t.from_username = OLD.username COLLATE NOCASE AND t.to_username = NEW.username COLLATE NOCASE)
            AND NOT EXISTS (SELECT 1 FROM owner_transfers t
              WHERE t.status = 'confirmed' AND t.applied_at IS NULL
                AND t.from_username = OLD.username COLLATE NOCASE AND t.to_username = NEW.username COLLATE NOCASE
                AND t.id > COALESCE((SELECT MAX(a.id) FROM owner_transfers a WHERE a.applied_at IS NOT NULL), 0));
      END;
  `)
  captureEligibleOnce(db)
}

/**
 * The one-time capture (the closed list): the first run records the accounts that ALREADY exist as origin `legacy`
 * ("older than this model, origin unknown") and, when not disabled, as owner-eligible. A marker row makes it run
 * once; accounts created later are never added by this function. Nobody is designated owner here.
 */
function captureEligibleOnce(db: Database.Database): void {
  if (db.prepare("SELECT 1 FROM owner_meta WHERE key = 'eligible_captured'").get()) return
  const hasUsers = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dashboard_users'").get()
  if (!hasUsers) return // no accounts table yet: capture later, nothing is marked done
  const now = Math.floor(Date.now() / 1000)
  db.transaction(() => {
    const users = db.prepare('SELECT username, disabled FROM dashboard_users').all() as { username: string; disabled: number }[]
    // WHERE NOT EXISTS, not OR IGNORE: the no-replace triggers abort on a taken name.
    const origin = db.prepare(`INSERT INTO user_origin (username, kind, at)
      SELECT @name, 'legacy', @now WHERE NOT EXISTS (SELECT 1 FROM user_origin WHERE username = @name COLLATE NOCASE)`)
    const elig = db.prepare(`INSERT INTO owner_eligible (username, captured_at)
      SELECT @name, @now WHERE NOT EXISTS (SELECT 1 FROM owner_eligible WHERE username = @name COLLATE NOCASE)
        AND NOT EXISTS (SELECT 1 FROM user_origin WHERE username = @name COLLATE NOCASE AND kind = 'token')`)
    for (const u of users) {
      origin.run({ name: u.username, now })
      if (!u.disabled) elig.run({ name: u.username, now })
    }
    db.prepare("INSERT INTO owner_meta (key, value) VALUES ('eligible_captured', ?)").run(String(now))
  })()
}

export function getSystemOwner(): { username: string; designated_at: number } | null {
  return (getDb().prepare('SELECT username, designated_at FROM system_owner LIMIT 1').get() as { username: string; designated_at: number } | undefined) ?? null
}

/** May this caller approve a specification? Session only (never token/device), the designated owner, still active. */
export function canApproveSpecs(auth: { kind?: string; user?: string | null } | null | undefined): boolean {
  if (!auth || auth.kind !== 'session' || !auth.user) return false
  const row = getDb().prepare(`SELECT 1 FROM system_owner o JOIN dashboard_users u ON u.username = o.username COLLATE NOCASE
    WHERE o.username = ? COLLATE NOCASE AND u.disabled = 0`).get(auth.user)
  return !!row
}

export function isOwnerEligible(username: string): boolean {
  const row = getDb().prepare(`SELECT 1 FROM owner_eligible e WHERE e.username = ? COLLATE NOCASE
    AND NOT EXISTS (SELECT 1 FROM user_origin o WHERE o.username = e.username AND o.kind = 'token')`).get(username)
  return !!row
}

// ---- one-time codes ------------------------------------------------------------------------------------------

const sha = (s: string): string => createHash('sha256').update(s, 'utf-8').digest('hex')
const codeHash = (id: string, code: string): string => sha(`${id}:${code}`)

export type IssueCodeResult = { ok: true; id: string; code: string; expiresAt: number } | { ok: false; reason: 'rate_limited' }

/**
 * Makes a code bound to a user, a purpose and the starting session. The PLAINTEXT is returned ONCE, to the caller that
 * sends it to the owner's channel; only its salted hash is stored. Callers must never put it in an API answer,
 * a log line or an agent's context. The hourly limit is also a database trigger.
 */
export function issueOwnerCode(input: { username: string; purpose: OwnerCodePurpose; sessionId: string; now?: number }): IssueCodeResult {
  const db = getDb()
  const now = input.now ?? Math.floor(Date.now() / 1000)
  const recent = db.prepare('SELECT COUNT(*) AS n FROM owner_codes WHERE username = ? COLLATE NOCASE AND created_at > ?').get(input.username, now - 3600) as { n: number }
  if (recent.n >= OWNER_CODE_MAX_NEW_PER_HOUR) return { ok: false, reason: 'rate_limited' }
  const id = randomBytes(12).toString('hex')
  const code = String(randomInt(0, 100_000_000)).padStart(8, '0')
  db.prepare('INSERT INTO owner_codes (id, username, purpose, session_hash, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, input.username, input.purpose, sha(input.sessionId), codeHash(id, code), now, now + OWNER_CODE_TTL_SECONDS)
  return { ok: true, id, code, expiresAt: now + OWNER_CODE_TTL_SECONDS }
}

export type VerifyCodeResult =
  | { ok: true }
  | { ok: false; reason: 'unknown_code' | 'wrong_user' | 'wrong_purpose' | 'wrong_session' | 'used' | 'expired' | 'too_many_attempts' | 'wrong_code'; attemptsLeft?: number }

/**
 * Checks a typed code. A code of another user, purpose or session is refused AND counts as a try (no free probing);
 * a used or expired code is refused; after the 5th wrong try the code is dead. Success uses the code up.
 */
export function verifyOwnerCode(input: { id: string; username: string; purpose: OwnerCodePurpose; sessionId: string; code: string; now?: number }): VerifyCodeResult {
  const db = getDb()
  const now = input.now ?? Math.floor(Date.now() / 1000)
  return db.transaction((): VerifyCodeResult => {
    const row = db.prepare('SELECT * FROM owner_codes WHERE id = ?').get(input.id) as
      { id: string; username: string; purpose: string; session_hash: string; code_hash: string; expires_at: number; attempts: number; max_attempts: number; used_at: number | null } | undefined
    if (!row) return { ok: false, reason: 'unknown_code' }
    if (row.used_at !== null) return { ok: false, reason: 'used' }
    if (now >= row.expires_at) return { ok: false, reason: 'expired' }
    if (row.attempts >= row.max_attempts) return { ok: false, reason: 'too_many_attempts' }
    const miss = (reason: 'wrong_user' | 'wrong_purpose' | 'wrong_session' | 'wrong_code'): VerifyCodeResult => {
      db.prepare('UPDATE owner_codes SET attempts = attempts + 1 WHERE id = ?').run(row.id)
      return { ok: false, reason, attemptsLeft: row.max_attempts - row.attempts - 1 }
    }
    if (row.username.toLowerCase() !== input.username.toLowerCase()) return miss('wrong_user')
    if (row.purpose !== input.purpose) return miss('wrong_purpose')
    if (row.session_hash !== sha(input.sessionId)) return miss('wrong_session')
    const a = Buffer.from(codeHash(row.id, input.code), 'hex')
    const b = Buffer.from(row.code_hash, 'hex')
    if (a.length !== b.length || !timingSafeEqual(a, b)) return miss('wrong_code')
    db.prepare('UPDATE owner_codes SET used_at = ? WHERE id = ?').run(now, row.id)
    return { ok: true }
  })()
}
