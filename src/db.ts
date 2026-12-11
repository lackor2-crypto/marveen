import Database from 'better-sqlite3'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, chmodSync, openSync, closeSync, statSync } from 'node:fs'
import { STORE_DIR, DB_FILENAME, ALLOWED_CHAT_ID, OLLAMA_URL, APP_TZ } from './config.js'
import { getEffectiveSettingValue } from './settings-store.js'
import { logger } from './logger.js'
import { TOOL_TIMEOUTS, OLLAMA_EMBED_FAILFAST } from './tool-timeouts.js'
import { EMBED_MODEL } from './embedding-model.js'
import { NoLiveAgentError, redirectedContent, returnsReportToAuthor, type RecipientDecision } from './agent-live-gate.js'

let db: Database.Database

// The file the live handle was opened on; null for ':memory:'. Read by
// getDbFileSizeMb() so the size is measured on the SAME file, never re-derived.
let openedDbPath: string | null = null

// Lock the DB file and its sidecars (WAL, SHM, rollback journal) down to
// owner-only. better-sqlite3 opens the main file with the process umask
// (typically 0o644), which leaves a TOCTOU window where any other local
// process -- malicious npm postinstall, rogue shell script, unrelated
// tool running under the operator's UID -- can open() it for read BEFORE
// we narrow the mode. The narrowed chmod would not revoke an already-
// opened fd. Defense in depth:
//   (1) Pre-create the main DB file via openSync('wx', 0o600) so better-
//       sqlite3 inherits the tight mode on fresh installs and the race
//       window is closed entirely.
//   (2) After Database() + PRAGMA wal, chmod the sidecars (WAL/SHM/
//       journal) -- they were created during the pragma call at umask.
//       This path also fixes older installs whose files sit at 0o644.
function tightenDbPermissions(dbPath: string): void {
  const sidecars = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]
  for (const path of sidecars) {
    if (!existsSync(path)) continue
    try { chmodSync(path, 0o600) } catch (err) {
      logger.warn({ err, path }, 'Failed to tighten DB file permissions')
    }
  }
}

// dbPathOverride is for tests: pass ':memory:' (or a temp file path) to open an
// isolated database instead of the real store/claudeclaw.db. ':memory:' has no
// path to chmod, so the file-precreate (openSync 'wx') and tightenDbPermissions
// steps are skipped for it. A real on-disk override path (e.g. a /tmp temp file)
// STILL gets pre-create + tighten -- this lets the permission tests exercise the
// tightening logic on a throwaway file instead of touching the prod DB. The
// STORE_DIR mkdir stays prod-only; a temp-file override owns its own directory.
export function initDatabase(dbPathOverride?: string): void {
  const useOverride = dbPathOverride !== undefined
  const isMemory = dbPathOverride === ':memory:'
  if (!useOverride) mkdirSync(STORE_DIR, { recursive: true })
  // Idempotent re-init: close a previous handle before opening a new one
  // so repeated calls (tests, hot-reload, recovery paths) do not leak
  // the old better-sqlite3 fd.
  if (db) {
    try { db.close() } catch { /* already closed */ }
  }
  const dbPath = useOverride ? dbPathOverride! : join(STORE_DIR, DB_FILENAME)
  openedDbPath = isMemory ? null : dbPath
  // Step 1: close the TOCTOU window on fresh installs. openSync with 'wx'
  // + 0o600 creates the file ONLY if it doesn't exist and sets the strict
  // mode atomically. better-sqlite3 then opens the existing file rather
  // than creating one at the default umask. Skipped only for ':memory:'.
  if (!isMemory && !existsSync(dbPath)) {
    try {
      closeSync(openSync(dbPath, 'wx', 0o600))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      // EEXIST: a concurrent startup won the race and created it. The
      // tightenDbPermissions call below will correct its mode.
      if (code !== 'EEXIST') {
        logger.warn({ err, dbPath }, 'Pre-create of DB file failed, continuing; mode will be tightened post-open')
      }
    }
  }
  db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  // Performance pragmas: safe with WAL, applied after journal_mode is set.
  // cache_size: negative value = kibibytes; -65536 → 64 MB page cache.
  // mmap_size: memory-mapped I/O in bytes; 256 MB. Skipped for :memory: (no file to map).
  // synchronous = NORMAL: safe under WAL (only full-fsync skipped, not the WAL checkpoint).
  db.pragma('cache_size = -65536')
  if (!isMemory) db.pragma('mmap_size = 268435456')
  db.pragma('synchronous = NORMAL')
  if (!isMemory) tightenDbPermissions(dbPath)

  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      chat_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0
    )
  `)

  // Migráció: message_count oszlop hozzáadása meglévő DB-hez
  try {
    db.exec('ALTER TABLE sessions ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0')
  } catch {
    // már létezik, rendben
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      topic_key TEXT,
      content TEXT NOT NULL,
      sector TEXT NOT NULL CHECK(sector IN ('semantic','episodic')),
      salience REAL NOT NULL DEFAULT 1.0,
      created_at INTEGER NOT NULL,
      accessed_at INTEGER NOT NULL
    )
  `)

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      content,
      content='memories',
      content_rowid='id'
    )
  `)

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
    END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.id, old.content);
    END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.id, old.content);
      INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
    END
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule TEXT NOT NULL,
      next_run INTEGER NOT NULL,
      last_run INTEGER,
      last_result TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused')),
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_status_next ON scheduled_tasks(status, next_run)`)

  // --- Kanban ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_cards (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','in_progress','testing','waiting','done')),
      assignee TEXT,
      priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
      project TEXT,
      due_date INTEGER,
      sort_order REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER
    )
  `)
  // Migration: add project column to kanban_cards for installs created
  // before #89 (whose CREATE TABLE IF NOT EXISTS ran without `project`
  // and is a no-op on the next boot). Without this, createKanbanCard
  // and updateKanbanCard fail with `table kanban_cards has no column
  // named project` and no card can be saved.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN project TEXT')
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN parent_id TEXT REFERENCES kanban_cards(id)')
  } catch {
    // column already exists
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_kanban_parent ON kanban_cards(parent_id)')
  // Migration: add dispatched_at to kanban_cards (kanban -> agent dispatch
  // once-only guard). Older installs created the table without it.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN dispatched_at INTEGER')
  } catch {
    // column already exists
  }
  // Migration: add 'testing' status to kanban_cards CHECK constraint.
  // SQLite can't ALTER a CHECK constraint, so we recreate the table when the
  // current schema doesn't yet include 'testing'. Idempotent on fresh DBs.
  try {
    const kcSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='kanban_cards'").get() as { sql: string } | undefined
    if (kcSchema?.sql && !kcSchema.sql.includes("'testing'")) {
      db.exec(`
        CREATE TABLE kanban_cards_new (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT,
          status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','in_progress','testing','waiting','done')),
          assignee TEXT,
          priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
          project TEXT,
          due_date INTEGER,
          sort_order REAL NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          archived_at INTEGER,
          parent_id TEXT REFERENCES kanban_cards_new(id),
          dispatched_at INTEGER
        );
        INSERT INTO kanban_cards_new
          SELECT id, title, description, status, assignee, priority, project, due_date,
                 sort_order, created_at, updated_at, archived_at, parent_id, dispatched_at
          FROM kanban_cards;
        DROP TABLE kanban_cards;
        ALTER TABLE kanban_cards_new RENAME TO kanban_cards;
      `)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_parent ON kanban_cards(parent_id)`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_status ON kanban_cards(status, archived_at)`)
    }
  } catch (err) {
    logger.warn({ err }, 'kanban_cards testing-status migration failed -- continuing')
  }
  // Migration: add agent_id, category, auto_generated columns to memories
  try {
    db.exec("ALTER TABLE memories ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'marveen'")
  } catch {
    // column already exists
  }
  try {
    db.exec("ALTER TABLE memories ADD COLUMN category TEXT NOT NULL DEFAULT 'general' CHECK(category IN ('user_pref','project','feedback','learning','shared','general'))")
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE memories ADD COLUMN auto_generated INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }

  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_agent ON memories(agent_id, category)`)

  // --- Conversation-continuity ledger (deterministic; P0 2026-06-02) ---
  // A durable ROLLING TRANSCRIPT of every channel turn -- inbound user messages
  // AND outbound replies -- per agent_id + chat_id. On a respawn (a fresh
  // --channels session with no memory of the live conversation) the SessionStart
  // replay hook injects the last ~20 turns of context PLUS highlights the open
  // question (the most recent inbound with no later outbound), so the fresh
  // session continues exactly where the connection dropped -- ZERO agent
  // discretion. Generic across all three channel agents (marveen/dia/erno-ba);
  // agent_id is derived from the session cwd so each session only sees its own
  // chat. Written by the settings.json hooks (UserPromptSubmit capture +
  // PostToolUse outbound). UNIQUE(...) makes inbound capture idempotent; outbound
  // rows carry message_id=NULL so they are never deduped against each other.
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('in','out')),
      message_id TEXT,
      text TEXT,
      ts TEXT,
      created_at INTEGER NOT NULL,
      attachment_kind TEXT,
      attachment_file_id TEXT,
      reply_to_message_id TEXT,
      UNIQUE(agent_id, chat_id, direction, message_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_convlog_agent ON conversation_log(agent_id, created_at)`)
  // Pure-created_at index for the daily retention prune -- idx_convlog_agent is
  // (agent_id, created_at), so its leading column makes it useless for an
  // agent-agnostic `WHERE created_at < ?` sweep.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_convlog_created ON conversation_log(created_at)`)
  // Migration for pre-existing DBs (merged by hand from upstream, #375):
  // transcript-less voice/video_note inbounds keep their attachment identity
  // so a respawned session can still download and transcribe them;
  // reply_to_message_id lets an inbound quote be retraced after the fact.
  // Mirrors _MIGRATION_COLUMNS in scripts/hooks/ledger_lib.py.
  for (const col of ['attachment_kind', 'attachment_file_id', 'reply_to_message_id']) {
    const cols = db.prepare("PRAGMA table_info(conversation_log)").all() as { name: string }[]
    if (!cols.some(c => c.name === col)) {
      db.exec(`ALTER TABLE conversation_log ADD COLUMN ${col} TEXT`)
    }
  }

  // --- PR-throughput ledger (#418, rebuilt from upstream 3877c61d) ---------
  // One row per CLOSED pull request across one GitHub owner's repositories;
  // src/web/pr-ledger-runner.ts upserts daily and re-derives is_live, because
  // a release retroactively makes earlier develop merges live. Never deleted.
  // Single writer: unlike upstream there is no standalone collector with a
  // second copy of this CREATE.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pr_ledger (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      closed_date TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      author TEXT,
      additions INTEGER,
      deletions INTEGER,
      files INTEGER,
      state TEXT NOT NULL,
      title TEXT,
      is_live INTEGER NOT NULL DEFAULT 0,
      live_since TEXT,
      measured_at INTEGER NOT NULL,
      UNIQUE(repo, number)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pr_ledger_date ON pr_ledger(closed_date)`)

  // Migration: hot/warm/cold/shared tier system with an enforced CHECK.
  // Rebuilds the table whenever its current schema doesn't include the
  // canonical CHECK -- covers both the legacy ('user_pref'...) and the
  // post-refactor-no-check states, and is idempotent on fresh DBs.
  try {
    const current = db.prepare("SELECT sql FROM sqlite_master WHERE name='memories'").get() as { sql: string } | undefined
    const hasCanonicalCheck = !!current?.sql?.match(/CHECK\s*\(\s*category\s+IN\s*\(\s*'hot'\s*,\s*'warm'\s*,\s*'cold'\s*,\s*'shared'\s*\)\s*\)/i)
    if (current?.sql && !hasCanonicalCheck) {
      // Preserve keywords if the column exists; older DBs rebuilt this table
      // before the keywords ADD COLUMN ran, so NULL out in that case.
      const cols = db.prepare("PRAGMA table_info(memories)").all() as { name: string }[]
      const keywordsExpr = cols.some(c => c.name === 'keywords') ? 'keywords' : 'NULL'
      db.exec(`
        CREATE TABLE memories_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_id TEXT NOT NULL,
          topic_key TEXT,
          content TEXT NOT NULL,
          sector TEXT NOT NULL CHECK(sector IN ('semantic','episodic')),
          salience REAL NOT NULL DEFAULT 1.0,
          created_at INTEGER NOT NULL,
          accessed_at INTEGER NOT NULL,
          agent_id TEXT NOT NULL DEFAULT 'marveen',
          category TEXT NOT NULL DEFAULT 'warm' CHECK(category IN ('hot','warm','cold','shared')),
          auto_generated INTEGER NOT NULL DEFAULT 0,
          keywords TEXT
        );
        INSERT INTO memories_new SELECT id, chat_id, topic_key, content, sector, salience, created_at, accessed_at, agent_id,
          CASE category
            WHEN 'hot' THEN 'hot'
            WHEN 'warm' THEN 'warm'
            WHEN 'cold' THEN 'cold'
            WHEN 'shared' THEN 'shared'
            WHEN 'user_pref' THEN 'warm'
            WHEN 'project' THEN 'warm'
            WHEN 'general' THEN 'warm'
            WHEN 'feedback' THEN 'cold'
            WHEN 'learning' THEN 'cold'
            ELSE 'warm'
          END,
          auto_generated,
          ${keywordsExpr}
        FROM memories;
        DROP TABLE memories;
        ALTER TABLE memories_new RENAME TO memories;
      `)
      // Recreate FTS and triggers for new schema (now includes keywords)
      db.exec(`DROP TABLE IF EXISTS memories_fts`)
      db.exec(`CREATE VIRTUAL TABLE memories_fts USING fts5(content, keywords, content='memories', content_rowid='id')`)
      db.exec(`DROP TRIGGER IF EXISTS memories_ai`)
      db.exec(`DROP TRIGGER IF EXISTS memories_ad`)
      db.exec(`DROP TRIGGER IF EXISTS memories_au`)
      db.exec(`CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN INSERT INTO memories_fts(rowid, content, keywords) VALUES (new.id, new.content, new.keywords); END`)
      db.exec(`CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN INSERT INTO memories_fts(memories_fts, rowid, content, keywords) VALUES('delete', old.id, old.content, old.keywords); END`)
      db.exec(`CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN INSERT INTO memories_fts(memories_fts, rowid, content, keywords) VALUES('delete', old.id, old.content, old.keywords); INSERT INTO memories_fts(rowid, content, keywords) VALUES (new.id, new.content, new.keywords); END`)
      db.exec(`INSERT INTO memories_fts(memories_fts) VALUES('rebuild')`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_agent ON memories(agent_id, category)`)
    }
  } catch (err) {
    // Previously this silently swallowed every error which masked the
    // CHECK-constraint drop that Bug #2 described. Log loudly instead so
    // a broken migration is obvious in the dashboard log.
    const msg = err instanceof Error ? err.message : String(err)
    if (!/already exists/i.test(msg)) {
      console.error('[db] memories migration failed:', msg)
    }
  }

  // If the table already has the new schema but no keywords column (edge case)
  try {
    db.exec('ALTER TABLE memories ADD COLUMN keywords TEXT')
  } catch {
    // column already exists
  }

  // Migration: embedding column for vector search
  try {
    db.exec('ALTER TABLE memories ADD COLUMN embedding TEXT')
  } catch {
    // column already exists
  }

  // Daily logs table
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      date TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_daily_logs_date ON daily_logs(agent_id, date)`)

  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_status ON kanban_cards(status, archived_at)`)

  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      author TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_comments_card ON kanban_comments(card_id)`)

  // Status-change audit trail: one row per real status transition so the board
  // can answer "who moved this card, when, from/to status". Written by
  // moveKanbanCard only when the status actually changes.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_card_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      actor TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_events_card ON kanban_card_events(card_id, created_at)`)

  // Timestamp TYPE gate (rebuilt from upstream 7774ba41, #413). SQLite's INTEGER affinity converts a numeric string
  // ('1788721449') on the way in, so strftime('%s','now') lands as an integer
  // and nobody notices the difference -- but datetime('now') yields
  // '2026-08-29 18:29:48', which is not a well-formed integer, so it is stored
  // AS TEXT in a column declared INTEGER NOT NULL.
  //
  // Why that is not cosmetic: every sweep and every audit detector on this
  // table compares a timestamp with an integer (`updated_at < strftime(...)`),
  // and SQLite compares a TEXT value with an INTEGER by TYPE ORDER, not by
  // value -- text always sorts above numbers. So a TEXT row silently lands on
  // the same side of EVERY such comparison: it always looks fresh, never looks
  // stuck, and quietly drops out of the stale-card sweeps and the audit
  // instead of raising anything. The failure has no exception and no log line,
  // which is why it survived from 2026-08-29 to 2026-09-07 unnoticed.
  //
  // The write path cannot be fixed at a call site: the application writers all
  // pass Date.now()/1000, and the rows that went wrong were written by an
  // agent's own ad-hoc `sqlite3 ... INSERT` with datetime('now') -- measured
  // 2026-09-07, twelve cards and fifteen comments from one evening, all
  // carrying UTC datetime strings. The writer is "anyone with a shell", so the
  // guard belongs to the table.
  //
  // Self-healing rather than a CHECK constraint: agents write this table with
  // raw sqlite3 and rarely inspect exit codes, so a rejected INSERT would lose
  // the card silently.
  // Normalising keeps the row AND makes it comparable.
  //
  // Loop safety: the corrective UPDATE writes integers, so the re-fired WHEN
  // clause is false even with PRAGMA recursive_triggers=ON.
  //
  // A REAL is cast, not parsed: strftime() would read a bare number as a
  // Julian day and turn 1788721449 into a date in the year 4.8 million. Text
  // that strftime cannot parse falls back to now() rather than to NULL, which
  // the NOT NULL column would reject -- losing the whole write to save a
  // timestamp.
  const tsNormalise = (col: string) => `
    CASE typeof(NEW.${col})
      WHEN 'integer' THEN NEW.${col}
      WHEN 'real' THEN CAST(NEW.${col} AS INTEGER)
      ELSE CAST(COALESCE(strftime('%s', NEW.${col}), strftime('%s','now')) AS INTEGER)
    END`
  const tsGateWhen = `typeof(NEW.created_at) != 'integer' OR typeof(NEW.updated_at) != 'integer'`
  const tsGateBody = `
    BEGIN
      UPDATE kanban_cards SET
        created_at = ${tsNormalise('created_at')},
        updated_at = ${tsNormalise('updated_at')}
      WHERE id = NEW.id;
    END
  `
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_timestamp_type_gate_insert
    AFTER INSERT ON kanban_cards
    FOR EACH ROW WHEN ${tsGateWhen}
    ${tsGateBody}
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_timestamp_type_gate_update
    AFTER UPDATE OF created_at, updated_at ON kanban_cards
    FOR EACH ROW WHEN ${tsGateWhen}
    ${tsGateBody}
  `)

  // Same defect, same evening, same writer: kanban_comments.created_at carried
  // fifteen TEXT rows next to the twelve card rows -- one agent's ad-hoc
  // sqlite3 session, not an application path. Gating only the cards would leave
  // the protection half-built against a hazard that is demonstrably table-wide,
  // and a comment timestamp is what orders a card's history and dates its
  // entries; a TEXT one sorts above every integer sibling, so the newest
  // comment on such a card is whichever one went in wrong.
  //
  // Comments have no updated_at, so the gate is single-column; everything else
  // (self-healing over CHECK, loop safety, CAST for REAL, now() fallback over
  // NULL) is the argument written above, unchanged.
  const commentTsGateBody = `
    BEGIN
      UPDATE kanban_comments SET created_at = ${tsNormalise('created_at')} WHERE id = NEW.id;
    END
  `
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_comments_timestamp_type_gate_insert
    AFTER INSERT ON kanban_comments
    FOR EACH ROW WHEN typeof(NEW.created_at) != 'integer'
    ${commentTsGateBody}
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_comments_timestamp_type_gate_update
    AFTER UPDATE OF created_at ON kanban_comments
    FOR EACH ROW WHEN typeof(NEW.created_at) != 'integer'
    ${commentTsGateBody}
  `)

  // Rows that went in wrong BEFORE the gate existed stay TEXT until something
  // rewrites them (measured here 2026-09-27: 2 kanban_comments rows). A no-op
  // self-assignment fires the UPDATE gates above and heals them; on a clean
  // table it matches nothing.
  db.exec(`UPDATE kanban_cards SET created_at = created_at, updated_at = updated_at
           WHERE typeof(created_at) != 'integer' OR typeof(updated_at) != 'integer'`)
  db.exec(`UPDATE kanban_comments SET created_at = created_at WHERE typeof(created_at) != 'integer'`)

  // --- Kanban labels (tags) -----------------------------------------------
  // Labels are a separate registry (not hardcoded per-card strings) so the
  // same label can be reused across many cards and recolored in one place.
  // The colour itself is validated against the configured palette
  // (KANBAN_LABEL_COLORS) at the route layer, not hardcoded here.
  db.exec(`
    CREATE TABLE IF NOT EXISTS labels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_card_labels (
      card_id TEXT NOT NULL,
      label_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (card_id, label_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_card_labels_label ON kanban_card_labels(label_id)`)

  // --- Agent Messages ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_agent TEXT NOT NULL,
      to_agent TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','done','failed')),
      result TEXT,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      completed_at INTEGER
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_messages_status ON agent_messages(status, to_agent)`)
  // Composite index for thread-listing queries that filter on (from_agent, to_agent) without a status
  // predicate -- the status index above does not cover these and causes full table scans at scale.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_messages_thread ON agent_messages(from_agent, to_agent, created_at)`)
  // Card 06f062e4: the bus has no sender authentication -- from_agent is
  // self-declared and every sub-agent spawned under a parent shares that
  // parent's from_agent string, invisibly to the parent session and its
  // siblings (the 2026-07-12 self-fill-sweep incident's root cause: a
  // uat sub-session's message was indistinguishable from any other uat
  // session's, producing an unpinnable ~15-message contradictory dispute).
  // This does NOT add authentication (that needs per-agent bus credentials,
  // a bigger cross-fleet rollout, tracked separately) -- it's the cheap
  // half: an OPTIONAL, caller-supplied free-text tag a sub-agent can set to
  // distinguish itself from siblings sharing its parent identity, carried
  // through to delivery so a human/agent reading the message has SOMETHING
  // to go on. Self-declared, so it's an attributability aid, not a trust
  // boundary -- do not treat a present origin_note as proof of anything.
  try {
    db.exec('ALTER TABLE agent_messages ADD COLUMN origin_note TEXT')
  } catch {
    // column already exists
  }
  // #1003: 1 = typed in a browser signed in by name and password, under the
  // owner's name. Set only by the in-process messages route; delivered as an
  // owner request instead of untrusted data.
  try {
    db.exec('ALTER TABLE agent_messages ADD COLUMN owner_verified INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }
  // Card def5a189: distributed trace context propagated by message-router middleware.
  // trace_id: root trace identifier spanning an entire agent chain (e.g. morning-chain).
  // span_id: this message's own span identifier (nanoid).
  // parent_span_id: sender's span_id -- links child back to parent in the waterfall.
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN trace_id TEXT') } catch { /* exists */ }
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN span_id TEXT') } catch { /* exists */ }
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN parent_span_id TEXT') } catch { /* exists */ }
  // #1057 / #1070 (plan v15): "<requestId>:<index>" of a parallel hand-out part. The partial UNIQUE index makes a
  // part's message insert idempotent, so a crash between commit and notify can never produce a second copy.
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN split_ref TEXT') } catch { /* exists */ }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_messages_split_ref ON agent_messages(split_ref) WHERE split_ref IS NOT NULL')

  // INVARIANT: a row that says 'delivered' must carry a delivered_at.
  //
  // On 2026-07-27 an operator bulk-closed a 28-row backlog with raw SQL that
  // set status without a timestamp. Nothing broke loudly -- but the queue,
  // which is the only signal we have for "what actually went out", started
  // claiming that messages had been delivered when they never left. It took an
  // hour of log archaeology to work out which of them the recipients had
  // genuinely received and which they had only read out of band, and the answer
  // was recoverable that day purely by luck.
  //
  // Enforced with a trigger rather than a CHECK constraint because SQLite
  // cannot add a CHECK to an existing table without rebuilding it, and this is
  // not worth a rebuild of the message log. Self-healing rather than ABORT:
  // aborting would turn a bookkeeping slip into a failed operation for the
  // caller, and the point is to keep the RECORD honest, not to police writers.
  // The row gets a timestamp AND -- if nothing else explains it -- a marker
  // saying it was closed without ever being delivered, so the distinction
  // survives in the data instead of in someone's memory.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS agent_messages_delivered_needs_ts
    AFTER UPDATE OF status ON agent_messages
    FOR EACH ROW WHEN NEW.status = 'delivered' AND NEW.delivered_at IS NULL
    BEGIN
      UPDATE agent_messages
         SET delivered_at = CAST(strftime('%s','now') AS INTEGER),
             result = COALESCE(result, 'closed-without-delivery')
       WHERE id = NEW.id;
    END
  `)

  // One-time L1 backfill: federation system ids are now stored lowercase, but
  // rows written by a pre-L1 build (an install that federated with a
  // display-cased id like "Teodor/agent") keep their old case. Left alone,
  // thread grouping and conversation history key on the exact string and
  // silently SPLIT such a peer into two threads once new lowercase rows
  // arrive. Fold the SYSTEM prefix of qualified rows in place (the agent
  // segment keeps its case -- it is the peer's namespace). Idempotent: an
  // already-lowercase prefix compares equal and is skipped, so this is a
  // safe no-op after the first run and on fresh installs.
  db.exec(`
    UPDATE agent_messages
       SET from_agent = lower(substr(from_agent, 1, instr(from_agent, '/') - 1)) || substr(from_agent, instr(from_agent, '/'))
     WHERE instr(from_agent, '/') > 0
       AND substr(from_agent, 1, instr(from_agent, '/') - 1) <> lower(substr(from_agent, 1, instr(from_agent, '/') - 1))
  `)
  db.exec(`
    UPDATE agent_messages
       SET to_agent = lower(substr(to_agent, 1, instr(to_agent, '/') - 1)) || substr(to_agent, instr(to_agent, '/'))
     WHERE instr(to_agent, '/') > 0
       AND substr(to_agent, 1, instr(to_agent, '/') - 1) <> lower(substr(to_agent, 1, instr(to_agent, '/') - 1))
  `)

  // --- Pending Channel Requests (Slack channel opt-in workflow) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_channel_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      channel_name TEXT,
      user_id TEXT,
      requested_at INTEGER NOT NULL,
      resolved_at INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','denied'))
    )
  `)
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pcr_agent_channel ON pending_channel_requests(agent, channel_id) WHERE status = 'pending'`)
  try { db.exec('ALTER TABLE pending_channel_requests ADD COLUMN resolved_at INTEGER') } catch { /* already exists */ }

  // --- Task Run History ---
  // Log every scheduled-task firing so the dashboard overview's "tasksToday"
  // survives dashboard restarts. Replaces the old store/task-run-history.json
  // which had a plain read-modify-write race under concurrent/restart.
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      agent TEXT NOT NULL,
      ts INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_task_runs_ts ON task_runs(ts)`)
  // Migration: add status column to task_runs (introduced 2026-06-13)
  try { db.exec(`ALTER TABLE task_runs ADD COLUMN status TEXT NOT NULL DEFAULT 'fired'`) } catch { /* already present */ }

  // --- Pending Scheduled Task Retries ---
  // Busy-skipped scheduled tasks used to live in an in-memory Map. On a
  // dashboard restart (or crash), the queue was lost -- even though the
  // operator had asked for the task to run, it silently disappeared.
  // This table persists each busy-retry across restarts so nothing is
  // dropped. When a row crosses the alert threshold, the alerting layer
  // stamps alert_sent_at before each Telegram send and clears it on
  // delivery failure, yielding at-least-once delivery with no double-
  // alerting on concurrent ticks. The scheduler itself never abandons:
  // it keeps retrying until the session frees up or the operator
  // cancels from the UI.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_task_retries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_name TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      first_attempt INTEGER NOT NULL,
      last_attempt INTEGER NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 1,
      last_reason TEXT,
      alert_sent_at INTEGER,
      UNIQUE(task_name, agent_name)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pending_retries_first_attempt ON pending_task_retries(first_attempt)`)

  db.exec(`
    CREATE TABLE IF NOT EXISTS background_tasks (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','done','failed','timeout')),
      tmux_session TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      output TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_bg_tasks_agent ON background_tasks(agent_id, status)`)

  // --- Token Usage Monitoring ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS token_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT NOT NULL,
      session_id TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      content_preview TEXT,
      tool_name TEXT,
      task_title TEXT,
      project TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_token_usage_agent ON token_usage(agent)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_token_usage_ts ON token_usage(timestamp)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_token_usage_agent_ts ON token_usage(agent, timestamp)`)
  // Migrations for columns added after initial release
  try { db.exec('ALTER TABLE token_usage ADD COLUMN thinking_tokens INTEGER NOT NULL DEFAULT 0') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE token_usage ADD COLUMN model TEXT') } catch { /* already exists */ }

  // Deduplicate existing rows before creating unique index
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_token_usage_dedup ON token_usage(agent, session_id, timestamp, input_tokens, output_tokens)`)
  } catch {
    db.exec(`
      DELETE FROM token_usage WHERE id NOT IN (
        SELECT MIN(id) FROM token_usage
        GROUP BY agent, session_id, timestamp, input_tokens, output_tokens
      )
    `)
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_token_usage_dedup ON token_usage(agent, session_id, timestamp, input_tokens, output_tokens)`)
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS token_usage_cursors (
      file_path TEXT PRIMARY KEY,
      last_line INTEGER NOT NULL DEFAULT 0,
      last_size INTEGER NOT NULL DEFAULT 0
    )
  `)

  // --- Idea Box ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_box (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL DEFAULT 'Egyéb',
      status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','reviewed','kanban','rejected')),
      source TEXT NOT NULL DEFAULT 'marveen',
      kanban_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_box_status ON idea_box(status)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_box_category ON idea_box(category)`)
  // impact/effort scoring -- added after initial release; safe ALTER on existing DBs
  try { db.exec('ALTER TABLE idea_box ADD COLUMN impact INTEGER') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE idea_box ADD COLUMN effort INTEGER') } catch { /* already exists */ }
  // #422: archive instead of delete. An archived idea leaves every list; only
  // from the archive can it be deleted for good.
  try { db.exec('ALTER TABLE idea_box ADD COLUMN archived_at INTEGER') } catch { /* already exists */ }

  // --- Idea Comments ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idea_id TEXT NOT NULL,
      author TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_comments_idea ON idea_comments(idea_id)`)

  // --- Idea Status Log ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_status_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idea_id TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'system',
      note TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_status_log_idea ON idea_status_log(idea_id, created_at)`)

  // --- Tool Call Log (auto-recorder) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_call_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      input_summary TEXT,
      success INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_log_session ON tool_call_log(session_id, created_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_log_ts ON tool_call_log(created_at)`)
  // Idempotent column additions -- guard with PRAGMA so second run does not error.
  const toolLogCols = (db.prepare('PRAGMA table_info(tool_call_log)').all() as { name: string }[]).map(r => r.name)
  if (!toolLogCols.includes('agent_id'))    db.exec('ALTER TABLE tool_call_log ADD COLUMN agent_id TEXT')
  if (!toolLogCols.includes('trace_id'))    db.exec('ALTER TABLE tool_call_log ADD COLUMN trace_id TEXT')
  if (!toolLogCols.includes('duration_ms')) db.exec('ALTER TABLE tool_call_log ADD COLUMN duration_ms INTEGER')

  // --- Skill Usage Log (persistent, no prune -- feeds dream-engine skill health) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      trigger_type TEXT NOT NULL CHECK(trigger_type IN ('tool_call', 'skill_read')),
      session_id TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_skill_usage_agent ON skill_usage(agent_id, created_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_skill_usage_skill ON skill_usage(skill_name, created_at)`)

  // --- Config Change Log (audit trail for /api/settings writes) ---
  // Background-only: no UI surfaces this table yet (product decision). For
  // secret settings, callers must pass null for old_value/new_value -- this
  // table only ever holds plaintext for non-secret registry entries.
  db.exec(`
    CREATE TABLE IF NOT EXISTS config_change_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      actor TEXT NOT NULL DEFAULT 'unknown',
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_config_change_log_key ON config_change_log(key, created_at)`)

  // --- Store File Audit (fs-watch events on store/) ---
  // Records every write/rename in the store/ directory. Content is NEVER
  // stored -- only path, event type and file size. Sensitive files
  // (.dashboard-token, vault.json, .vault-key) are flagged so the UI can
  // render them without leaking values.
  db.exec(`
    CREATE TABLE IF NOT EXISTS store_file_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rel_path TEXT NOT NULL,
      event_type TEXT NOT NULL,
      is_sensitive INTEGER NOT NULL DEFAULT 0,
      file_size INTEGER,
      agent TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_store_file_audit_ts ON store_file_audit(created_at)`)
  // Migration: add agent column to installs that created the table before this column existed.
  try { db.exec(`ALTER TABLE store_file_audit ADD COLUMN agent TEXT`) } catch { /* column already exists */ }

  // --- CostOps (local cost ledger) ---
  // Read-mostly, FOCUS-inspired. cost_sources = provider/subscription origin,
  // cost_line_items = individual charge rows (estimate or provider-sourced).
  // No secrets/account IDs stored raw. Budgets are config-driven (costops/config.ts's
  // BudgetEntry, from store/costops-config.json) -- there is deliberately no separate
  // `budgets` DB table: an earlier draft of this schema had one, but it was never
  // read from or written to (config.budgets was always the actual source), so it was
  // a dead, unused second source of truth. Removed rather than wired up, since the
  // config file already covers this fully and a DB table would just be a sync burden
  // for no benefit.
  db.exec(`
    CREATE TABLE IF NOT EXISTS cost_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      source_type TEXT NOT NULL,
      account_ref TEXT,
      currency TEXT NOT NULL DEFAULT 'HUF',
      active INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS cost_line_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id TEXT NOT NULL REFERENCES cost_sources(id),
      charge_period_start INTEGER NOT NULL,
      charge_period_end INTEGER NOT NULL,
      charge_category TEXT NOT NULL,
      service_name TEXT,
      usage_type TEXT,
      consumed_quantity REAL,
      consumed_unit TEXT,
      billed_cost REAL NOT NULL,
      effective_cost REAL,
      currency TEXT NOT NULL DEFAULT 'HUF',
      confidence TEXT NOT NULL,
      data_freshness INTEGER NOT NULL,
      source_ref TEXT,
      dedup_key TEXT UNIQUE,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cost_line_items_period ON cost_line_items(charge_period_start, charge_period_end)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cost_line_items_source ON cost_line_items(source_id)`)

  // --- Vault SSH Keys (shared pool) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_ssh_keys (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      username TEXT NOT NULL,
      vault_key_id TEXT NOT NULL,
      public_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      key_type TEXT NOT NULL DEFAULT 'ed25519',
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_vault_ssh_keys_label ON vault_ssh_keys(label)`)

  // --- Vault SSH Servers ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_ssh_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 22,
      username TEXT NOT NULL,
      ssh_key_id TEXT REFERENCES vault_ssh_keys(id),
      description TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_vault_ssh_servers_name ON vault_ssh_servers(name)`)
  // Migrations for installs that ran earlier schema versions. MUST run before
  // the ssh_key_id index below: on an install where vault_ssh_servers already
  // existed (pre-dating this column), CREATE TABLE IF NOT EXISTS above is a
  // no-op and never adds ssh_key_id -- indexing it before this ALTER TABLE
  // runs throws "no such column: ssh_key_id" and crashes startup entirely
  // (2026-07-01 incident: dashboard 502'd, crash-looped on every restart).
  // Drop legacy per-server key columns that are no longer written or read.
  // On older installs these were added via ALTER TABLE; fresh installs never had them.
  // SQLite 3.35+ is required; try-catch makes this a no-op on either scenario.
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN key_type') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN fingerprint') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN vault_key_id') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN key_expires_at') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers ADD COLUMN ssh_key_id TEXT REFERENCES vault_ssh_keys(id)') } catch { /* already exists */ }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_vault_ssh_servers_key ON vault_ssh_servers(ssh_key_id)`)

  // --- Approvals (HITL) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      category TEXT NOT NULL,
      action_description TEXT NOT NULL,
      action_payload TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','approved','rejected','timeout','withdrawn')),
      timeout_at INTEGER,
      telegram_message_id INTEGER,
      requested_at INTEGER NOT NULL DEFAULT (unixepoch()),
      resolved_at INTEGER,
      resolved_by TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, requested_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_approvals_agent ON approvals(agent_id, requested_at)`)
  // Optional free-text reason the resolver (usually a rejection) attaches when
  // deciding -- Boss 2026-08-05: rejecting with no reason left the requesting
  // agent with nothing to act on.
  try { db.exec('ALTER TABLE approvals ADD COLUMN resolution_reason TEXT') } catch { /* already exists */ }

  // --- Approval verifications (Boss 2026-08-08): before approving, dispatch
  // the review to 1+ agents (usually the free-tier ones) and let each report
  // pass/fail + a short write-up, so the "Jóváhagyások" page can show a green
  // check once every dispatched agent came back clean. One row per
  // (approval, agent) pair -- re-verifying replaces that agent's row rather
  // than piling up history, since only the LATEST check matters for the
  // green-check gate.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_verifications (
      id TEXT PRIMARY KEY,
      approval_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','pass','fail','noresponse')),
      -- 'verify' = read-only review (the original behaviour, hence the
      -- default), 'fix' = the agent was asked to repair what a review found.
      -- Stored per row because the page has to say which one a finished line
      -- actually was: "checked it and it is fine" and "was told to repair it
      -- and reports done" are not the same green tick.
      mode TEXT NOT NULL DEFAULT 'verify'
        CHECK(mode IN ('verify','fix')),
      report TEXT,
      requested_at INTEGER NOT NULL DEFAULT (unixepoch()),
      resolved_at INTEGER,
      reminded_at INTEGER,
      -- How many nudges this row has already had. The sweep needs it to STOP:
      -- an agent that is idle but silent would otherwise be messaged every
      -- ninety seconds for four hours (kanban 2a32b51e, tulajdonosi kikotes 2026-08-28).
      reminder_count INTEGER NOT NULL DEFAULT 0
        CHECK(reminder_count >= 0),
      UNIQUE(approval_id, agent)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_approval_verifications_approval ON approval_verifications(approval_id)`)

  // Migration (Boss 2026-08-23): a dispatched agent that never calls back used
  // to leave its row 'pending' FOREVER -- the approvals page still showed
  // "Folyamatban (0/4)" on requests from two weeks earlier, and the counter
  // could never resolve. Two additions fix that: 'noresponse' as a real,
  // terminal status (the agent got the task and did not answer -- NOT a
  // verdict on the change, which is why the UI marks it amber, never red),
  // and reminded_at so the sweep nudges an agent exactly once before giving
  // up on it. Table rebuild because the status CHECK constraint is part of
  // the schema; idempotent (guarded on the constraint text).
  // 2026-08-28 (mode): the same rebuild now also runs for a database that has
  // 'noresponse' but no `mode` column. It has to be a REBUILD and not just an
  // ALTER, because SQLite cannot attach a CHECK constraint to an added column
  // -- and a install whose constraint depends on how old the database is is
  // exactly the kind of difference nobody notices until it matters. The column
  // list is read from the live table rather than written out, so all three
  // shapes (pre-noresponse, pre-reminded_at, pre-mode) copy correctly and a
  // missing column falls back to the value the new schema would have given it.
  try {
    const avSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_verifications'").get() as { sql: string } | undefined
    const needsRebuild = Boolean(avSchema?.sql) && (
      !avSchema!.sql.includes("'noresponse'")
      || !/\bmode\b/.test(avSchema!.sql)
      || !/\breminder_count\b/.test(avSchema!.sql)
    )
    if (needsRebuild) {
      const have = new Set(
        (db.prepare('PRAGMA table_info(approval_verifications)').all() as { name: string }[]).map(c => c.name),
      )
      // column -> what to SELECT for it when the old table does not have it.
      const carry: Array<[string, string]> = [
        ['id', 'id'], ['approval_id', 'approval_id'], ['agent', 'agent'], ['status', 'status'],
        ['mode', "'verify'"], ['report', 'report'],
        ['requested_at', 'requested_at'], ['resolved_at', 'resolved_at'], ['reminded_at', 'NULL'],
        // A row that already carries a reminded_at HAS been nudged once -- the
        // old schema just could not count past one. Backfilling 1 rather than 0
        // keeps the escalation honest for rows in flight during the upgrade.
        // The expression has to be guarded on the column EXISTING: the oldest
        // shape has no reminded_at at all, and naming it in the SELECT would
        // throw, which this block swallows -- leaving the table un-rebuilt and
        // its CHECK constraints quietly missing. (Found by the migration test,
        // not in production, which is the whole point of testing every shape.)
        ['reminder_count', have.has('reminded_at') ? 'CASE WHEN reminded_at IS NOT NULL THEN 1 ELSE 0 END' : '0'],
      ]
      const cols = carry.map(([name]) => name).join(', ')
      const src = carry.map(([name, fallback]) => (have.has(name) ? name : fallback)).join(', ')
      db.exec(`
        CREATE TABLE approval_verifications_new (
          id TEXT PRIMARY KEY,
          approval_id TEXT NOT NULL,
          agent TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK(status IN ('pending','pass','fail','noresponse')),
          mode TEXT NOT NULL DEFAULT 'verify'
            CHECK(mode IN ('verify','fix')),
          report TEXT,
          requested_at INTEGER NOT NULL DEFAULT (unixepoch()),
          resolved_at INTEGER,
          reminded_at INTEGER,
          reminder_count INTEGER NOT NULL DEFAULT 0
            CHECK(reminder_count >= 0),
          UNIQUE(approval_id, agent)
        );
        INSERT INTO approval_verifications_new (${cols}) SELECT ${src} FROM approval_verifications;
        DROP TABLE approval_verifications;
        ALTER TABLE approval_verifications_new RENAME TO approval_verifications;
      `)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_approval_verifications_approval ON approval_verifications(approval_id)`)
    }
  } catch (err) {
    logger.warn({ err }, 'approval_verifications schema migration failed -- continuing')
  }

  // Migration (Boss 2026-09-03): a pending kanban_done approval used to be
  // resolved with status 'timeout' when its card LEFT the waiting column, even
  // though nothing timed out (timeout_at was null) -- it was WITHDRAWN by the
  // move. Boss saw an approval read "Lejárt" and vanish from the queue and
  // rightly called it a bug: a withdrawal must not look like a spontaneous
  // expiry. 'withdrawn' is now a real terminal status. Table rebuild because
  // the status CHECK constraint is part of the schema; idempotent (guarded on
  // the constraint text). The column list is read from the live table so a
  // pre-resolution_reason database copies correctly too.
  try {
    const apSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approvals'").get() as { sql: string } | undefined
    if (apSchema?.sql && !apSchema.sql.includes("'withdrawn'")) {
      const have = new Set(
        (db.prepare('PRAGMA table_info(approvals)').all() as { name: string }[]).map(c => c.name),
      )
      const carry: Array<[string, string]> = [
        ['id', 'id'], ['agent_id', 'agent_id'], ['category', 'category'],
        ['action_description', 'action_description'], ['action_payload', 'action_payload'],
        ['status', 'status'], ['timeout_at', 'timeout_at'],
        ['telegram_message_id', 'telegram_message_id'], ['requested_at', 'requested_at'],
        ['resolved_at', 'resolved_at'], ['resolved_by', 'resolved_by'],
        ['resolution_reason', 'NULL'],
      ]
      const cols = carry.map(([name]) => name).join(', ')
      const src = carry.map(([name, fallback]) => (have.has(name) ? name : fallback)).join(', ')
      db.exec(`
        CREATE TABLE approvals_new (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          category TEXT NOT NULL,
          action_description TEXT NOT NULL,
          action_payload TEXT,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK(status IN ('pending','approved','rejected','timeout','withdrawn')),
          timeout_at INTEGER,
          telegram_message_id INTEGER,
          requested_at INTEGER NOT NULL DEFAULT (unixepoch()),
          resolved_at INTEGER,
          resolved_by TEXT,
          resolution_reason TEXT
        );
        INSERT INTO approvals_new (${cols}) SELECT ${src} FROM approvals;
        DROP TABLE approvals;
        ALTER TABLE approvals_new RENAME TO approvals;
      `)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, requested_at)`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_approvals_agent ON approvals(agent_id, requested_at)`)
    }
  } catch (err) {
    logger.warn({ err }, 'approvals schema migration (withdrawn status) failed -- continuing')
  }
  // Older DBs that already had 'noresponse' but not the column (never shipped,
  // but cheap to be safe about).
  try { db.exec('ALTER TABLE approval_verifications ADD COLUMN reminded_at INTEGER') } catch { /* already exists */ }

  // `mode` on an existing database. Deliberately AFTER the rebuild above: that
  // block carries its own literal column list, so a DB that goes through the
  // noresponse rebuild in this same startup comes out without `mode` and picks
  // it up right here. DEFAULT 'verify' is what makes the backfill correct --
  // every row that predates the fix mode WAS a read-only review.
  try { db.exec("ALTER TABLE approval_verifications ADD COLUMN mode TEXT NOT NULL DEFAULT 'verify'") } catch { /* already exists */ }

  // Same belt-and-braces for reminder_count. NOTE the asymmetry with the
  // rebuild above, and it is deliberate: SQLite cannot attach a CHECK to an
  // added column, so a database that lands here gets the column WITHOUT the
  // `>= 0` guard. The rebuild is the path that gives every install the same
  // constraint; this line only guarantees the column exists so nothing crashes
  // if the rebuild was skipped. Backfill mirrors the rebuild's: a row that was
  // already nudged once counts as one.
  try {
    db.exec('ALTER TABLE approval_verifications ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0')
    db.exec('UPDATE approval_verifications SET reminder_count = 1 WHERE reminded_at IS NOT NULL')
  } catch { /* already exists */ }

  // --- Dashboard browser login (OPTIONAL; the bearer token stays primary) ---
  // Zero rows here = exactly the token-only behavior. A row is created only when
  // the operator opts in (Settings card or the dashboard-user CLI). No seeded
  // credentials -- the byte-copy-fresh-install rule forbids any default user.
  // password_hash is a PHC string (see web/password-hash.ts). username is
  // UNIQUE COLLATE NOCASE so logins are case-insensitive.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dashboard_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      disabled INTEGER NOT NULL DEFAULT 0
    )
  `)
  // Browser login sessions. NOT named `sessions` -- that table already maps
  // Telegram chats to Claude session ids. Only sha256(session_id) is stored, so
  // a DB leak does not hand out live sessions. Rows survive dashboard restarts;
  // the in-memory cache in web/auth-sessions.ts rehydrates from here lazily.
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      user_agent TEXT,
      remote_note TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id)`)

  // Per-device dashboard keys (AUTHPLAN1 #1). One row per enrolled device
  // (Bridge install, phone) so a single device can be revoked without rotating
  // the shared dashboard token. Only sha256(key) is stored -- the raw value is
  // shown once at mint time. expires_at is OPT-IN (null = lives until revoked;
  // a rarely used phone must not die silently). Zero rows = feature off; the
  // auth gate falls through exactly as before, so fresh installs see no change.
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      expires_at INTEGER,
      install_id TEXT
    )
  `)
  // Bridge pairing (AUTHPLAN1 #2): links a device key to the SSH enrollment's
  // marveen-remote:<uuid> so revoking the key can drop the authorized_keys
  // line in the same step. Null for keys minted outside the pairing flow.
  try { db.exec(`ALTER TABLE device_keys ADD COLUMN install_id TEXT`) } catch { /* column already exists */ }

  // --- Browser autofill (card 21311fdb / #96) ---
  // The Chrome extension's own credential, the short pairing code that mints
  // it, and the log of what was actually handed out. Kept apart from
  // device_keys on purpose: an autofill client is NOT a dashboard principal,
  // it may only reach /api/autofill/* (auth-gate.ts scopes it there). Only
  // sha256() of the token and of the pairing code is stored.
  // Zero rows on a fresh install = the feature is simply not paired yet, and
  // every endpoint says so in words instead of failing blank.
  db.exec(`
    CREATE TABLE IF NOT EXISTS autofill_clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS autofill_pairings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS autofill_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER,
      client_name TEXT NOT NULL,
      host TEXT NOT NULL,
      entry_id TEXT,
      entry_label TEXT,
      outcome TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)

  // --- OTel Distributed Tracing (card def5a189) ---
  // SQLite-native span store. No external OTel SDK: spans are written via
  // /api/spans and the message-router middleware injects trace context into
  // agent_messages rows transparently (agents don't need to know about tracing).
  // trace_id: root identifier shared across the entire chain (generated once
  //   by the message-router for the root message, inherited by all children).
  // span_id: per-message unique id (nanoid).
  // parent_span_id: null for root; sender's span_id for downstream messages.
  // The tool_call_log.trace_id column (added by #274) holds the Claude Code
  // native tool_use_id (per-call span) -- a DIFFERENT, narrower concept. The
  // waterfall UI joins otel_spans (inter-agent latency) with tool_call_log
  // (intra-agent tool timing) via agent_id + time overlap.
  db.exec(`
    CREATE TABLE IF NOT EXISTS otel_spans (
      trace_id        TEXT NOT NULL,
      span_id         TEXT NOT NULL,
      parent_span_id  TEXT,
      agent_id        TEXT NOT NULL,
      operation       TEXT NOT NULL,
      start_ms        INTEGER NOT NULL,
      end_ms          INTEGER,
      status          TEXT NOT NULL DEFAULT 'ok' CHECK(status IN ('ok','error','timeout','running')),
      attributes      TEXT,
      PRIMARY KEY (trace_id, span_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_otel_spans_trace ON otel_spans(trace_id, start_ms)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_otel_spans_agent ON otel_spans(agent_id, start_ms)`)
  // Same reason as idx_convlog_created: the retention sweep filters on start_ms
  // alone, which neither composite index above can serve.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_otel_spans_start ON otel_spans(start_ms)`)

  // One-shot migration from the old JSON file (which had a read-modify-write
  // race). Import rows if they exist, then rename the file so we don't keep
  // re-importing. Wrapped in a transaction so a crash mid-import is safe.
  migrateTaskRunsFromJson()
}

function migrateTaskRunsFromJson(): void {
  const legacyPath = join(STORE_DIR, 'task-run-history.json')
  if (!existsSync(legacyPath)) return
  const existingCount = (db.prepare('SELECT COUNT(*) as c FROM task_runs').get() as { c: number }).c
  if (existingCount > 0) {
    // Already migrated in a previous run. Rename the file out of the way if
    // still present so the migration doesn't keep re-running with zero effect.
    try { renameSync(legacyPath, `${legacyPath}.migrated`) } catch { /* fine */ }
    return
  }
  try {
    const raw = readFileSync(legacyPath, 'utf-8')
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return
    const insert = db.prepare('INSERT INTO task_runs (name, agent, ts) VALUES (?, ?, ?)')
    const tx = db.transaction((rows: unknown[]) => {
      for (const e of rows) {
        if (!e || typeof e !== 'object') continue
        const { name, agent, ts } = e as { name?: unknown; agent?: unknown; ts?: unknown }
        if (typeof name !== 'string' || typeof agent !== 'string' || typeof ts !== 'number') continue
        insert.run(name, agent, ts)
      }
    })
    tx(arr)
    try { renameSync(legacyPath, `${legacyPath}.migrated`) } catch { /* fine */ }
  } catch { /* corrupt file, skip */ }
}

export function getDb(): Database.Database {
  return db
}

// --- Munkamenetek ---

export function getSession(chatId: string): { sessionId: string; messageCount: number } | undefined {
  const row = db
    .prepare('SELECT session_id, message_count FROM sessions WHERE chat_id = ?')
    .get(chatId) as { session_id: string; message_count: number } | undefined
  if (!row) return undefined
  return { sessionId: row.session_id, messageCount: row.message_count }
}

export function setSession(chatId: string, sessionId: string, messageCount = 0): void {
  db.prepare(
    'INSERT OR REPLACE INTO sessions (chat_id, session_id, updated_at, message_count) VALUES (?, ?, ?, ?)'
  ).run(chatId, sessionId, Math.floor(Date.now() / 1000), messageCount)
}

export function incrementSessionCount(chatId: string): number {
  db.prepare('UPDATE sessions SET message_count = message_count + 1 WHERE chat_id = ?').run(chatId)
  const row = db.prepare('SELECT message_count FROM sessions WHERE chat_id = ?').get(chatId) as { message_count: number } | undefined
  return row?.message_count ?? 0
}

export function clearSession(chatId: string): void {
  db.prepare('DELETE FROM sessions WHERE chat_id = ?').run(chatId)
}

// --- Dashboard users (optional browser login) ---

export interface DashboardUser {
  id: number
  username: string
  password_hash: string
  created_at: number
  updated_at: number
  disabled: number
}

export type DashboardUserPublic = Omit<DashboardUser, 'password_hash'>

export function createDashboardUser(username: string, passwordHash: string): DashboardUser {
  const now = Math.floor(Date.now() / 1000)
  const info = db
    .prepare('INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(username, passwordHash, now, now)
  return { id: Number(info.lastInsertRowid), username, password_hash: passwordHash, created_at: now, updated_at: now, disabled: 0 }
}

export function getDashboardUser(username: string): DashboardUser | undefined {
  return db
    .prepare('SELECT * FROM dashboard_users WHERE username = ? COLLATE NOCASE')
    .get(username) as DashboardUser | undefined
}

export function listDashboardUsers(): DashboardUserPublic[] {
  return db
    .prepare('SELECT id, username, created_at, updated_at, disabled FROM dashboard_users ORDER BY username COLLATE NOCASE')
    .all() as DashboardUserPublic[]
}

// enabled-only count feeds `login_available`; total count feeds `setup_required`.
export function countDashboardUsers(includeDisabled = false): number {
  const sql = includeDisabled
    ? 'SELECT COUNT(*) AS c FROM dashboard_users'
    : 'SELECT COUNT(*) AS c FROM dashboard_users WHERE disabled = 0'
  return (db.prepare(sql).get() as { c: number }).c
}

export function updateDashboardUserPassword(userId: number, passwordHash: string): void {
  db.prepare('UPDATE dashboard_users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .run(passwordHash, Math.floor(Date.now() / 1000), userId)
}

export function deleteDashboardUser(username: string): boolean {
  const info = db.prepare('DELETE FROM dashboard_users WHERE username = ? COLLATE NOCASE').run(username)
  return info.changes > 0
}

// --- Memória ---

export interface Memory {
  id: number
  chat_id: string
  topic_key: string | null
  content: string
  sector: 'semantic' | 'episodic'
  salience: number
  created_at: number
  accessed_at: number
  agent_id: string
  category: string  // 'hot' | 'warm' | 'cold' | 'shared'
  auto_generated: number
  keywords: string | null
  embedding: string | null
}

export function saveMemory(
  chatId: string,
  content: string,
  sector: 'semantic' | 'episodic',
  topicKey?: string
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO memories (chat_id, topic_key, content, sector, salience, created_at, accessed_at) VALUES (?, ?, ?, ?, 1.0, ?, ?)'
  ).run(chatId, topicKey ?? null, content, sector, now, now)

  // No embedding request here (#776). The row stays embedding=NULL and the
  // nightly backfill (scheduleNightlyEmbeddingBackfill) vectorises it, so a
  // burst of saves never wakes the embedding server one request at a time.
}

// Build a safe FTS5 MATCH expression from a free-form user query.
//
// FTS5 treats AND / OR / NOT / NEAR as reserved operators only when uppercase
// and unquoted -- so we lowercase everything, which turns them into ordinary
// search terms. We also cap the number and length of tokens to bound query
// cost (the sanitizer previously allowed an arbitrary-length prefix expansion
// that could make a single request scan the entire index).
export function buildFtsMatchExpression(query: string, join: 'and' | 'or' = 'and'): string {
  const MAX_TOKENS = 20
  const MAX_TOKEN_LEN = 64
  const sanitized = query
    .toLowerCase()
    // Replace punctuation with a space (not delete) so "rank-check" / "serper.dev"
    // tokenize the same way unicode61 indexed them (rank + check), instead of
    // fusing into a single unfindable token "rankcheck".
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
  if (!sanitized) return ''
  const tokens = sanitized
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, MAX_TOKENS)
    .map((t) => t.slice(0, MAX_TOKEN_LEN) + '*')
  return tokens.join(join === 'or' ? ' OR ' : ' ')
}

// -- Relaxed retry (#413, rebuilt from upstream eb33ee35 + e9dba111) --
//
// A space between FTS5 terms is an implicit AND, so every word of a naturally
// phrased question had to occur in one memory: "meddig tart a felmondasi ido"
// found nothing while "felmondasi ido" found the right memory first. When the
// strict query finds nothing and there are at least two terms, the search runs
// once more with OR. That changes which rows can come back, so it is SAID:
// lastSearchRelaxed() reports it for the call that just ran (the search
// functions are synchronous, so the flag cannot leak into another request).
let lastRelaxed = false
export function lastSearchRelaxed(): boolean { return lastRelaxed }
function ftsWithRelax<T>(query: string, run: (terms: string) => T[]): T[] {
  lastRelaxed = false
  const strict = buildFtsMatchExpression(query, 'and')
  if (!strict) return []
  const rows = run(strict)
  if (rows.length > 0) return rows
  const loose = buildFtsMatchExpression(query, 'or')
  if (!loose.includes(' OR ')) return rows
  const relaxedRows = run(loose)
  if (relaxedRows.length > 0) lastRelaxed = true
  return relaxedRows
}

// -- Recency-weighted retrieval (Roitman 17.4.2) --
//
// score = λ·relevance + (1−λ)·recency, where recency = exp(−age/τ). Pure
// keyword rank returns whichever memory FTS scores highest regardless of age,
// so a stale fact ("reply tool down") can outrank its own correction ("reply
// tool up"). The blend keeps relevance dominant (λ = 0.7) but breaks
// near-ties in favour of the newer memory.
//
// FTS5 `rank` is bm25: negative, more negative = better. Normalized to 0..1
// via −rank/(1−rank) (monotonic, no unbounded tail). The blend runs in JS on
// an oversampled candidate set rather than in SQL so it does not depend on
// SQLite being compiled with math functions, and stays unit-testable.
export const RECENCY_LAMBDA = 0.7
export const RECENCY_TAU_SEC = 7 * 86400
// Candidates fetched per requested row before re-ranking. Bounded so a broad
// query still touches at most 4x the requested rows.
const RECENCY_OVERSAMPLE = 4

export interface RecencyRankable {
  rank: number
  created_at: number
}

export function recencyWeightedScore(
  row: RecencyRankable,
  nowSec: number,
  lambda = RECENCY_LAMBDA,
  tauSec = RECENCY_TAU_SEC,
): number {
  const relevance = row.rank < 0 ? -row.rank / (1 - row.rank) : 0
  const ageSec = Math.max(0, nowSec - row.created_at)
  const recency = Math.exp(-ageSec / tauSec)
  return lambda * relevance + (1 - lambda) * recency
}

export function reRankByRecency<T extends RecencyRankable>(
  rows: T[],
  limit: number,
  nowSec: number = Math.floor(Date.now() / 1000),
): T[] {
  return rows
    .map((row) => ({ row, score: recencyWeightedScore(row, nowSec) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.row)
}

// Strip the FTS rank column the oversampled queries select for re-ranking, so
// the public return shape stays exactly Memory.
function withoutRank<T extends { rank: number }>(rows: T[]): Omit<T, 'rank'>[] {
  return rows.map(({ rank: _rank, ...rest }) => rest)
}

export function searchMemories(query: string, chatId: string, limit = 3): Memory[] {
  try {
    const candidates = ftsWithRelax(query, (terms) => db
      .prepare(
        `SELECT m.*, f.rank AS rank FROM memories m
         JOIN memories_fts f ON m.id = f.rowid
         WHERE f.content MATCH ? AND m.chat_id = ?
         ORDER BY rank
         LIMIT ?`
      )
      .all(terms, chatId, limit * RECENCY_OVERSAMPLE) as (Memory & { rank: number })[])
    return withoutRank(reRankByRecency(candidates, limit)) as Memory[]
  } catch {
    return []
  }
}

export function recentMemories(chatId: string, limit = 5): Memory[] {
  return db
    .prepare('SELECT * FROM memories WHERE chat_id = ? ORDER BY accessed_at DESC LIMIT ?')
    .all(chatId, limit) as Memory[]
}

export function touchMemory(id: number): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'UPDATE memories SET accessed_at = ?, salience = MIN(salience + 0.1, 5.0) WHERE id = ?'
  ).run(now, id)
}

// Mark a batch of memories as just-recalled (bumps accessed_at only). Used by
// the agent-memory read endpoint so that accessed_at reflects real usage --
// without this, agent memories keep accessed_at == created_at forever and any
// "not accessed in N days" staleness check (e.g. the Dream Engine hygiene pass)
// treats even freshly-recalled memories as stale. Salience is intentionally
// left untouched here; this is a lightweight recency stamp, not a ranking bump.
export function touchMemoriesAccessed(ids: number[]): void {
  if (ids.length === 0) return
  const now = Math.floor(Date.now() / 1000)
  const placeholders = ids.map(() => '?').join(',')
  db.prepare(`UPDATE memories SET accessed_at = ? WHERE id IN (${placeholders})`).run(now, ...ids)
}

export function decayMemories(): void {
  const oneWeekAgo = Math.floor(Date.now() / 1000) - 7 * 86400
  // Gentler decay: 0.5% per day, only for memories older than 1 week
  // Never delete -- salience just goes lower but memories persist
  db.prepare('UPDATE memories SET salience = MAX(salience * 0.995, 0.01) WHERE created_at < ?').run(oneWeekAgo)
}

// `offset` pages the LISTING (#413, upstream 09a4712e rebuilt): without it
// every page past the first returned the same rows. `id DESC` breaks the ties:
// accessed_at has one-second granularity, so a bulk import leaves hundreds of
// rows on the same second, and LIMIT/OFFSET over unordered ties can repeat one
// row and never return another.
export function getMemoriesForChat(chatId: string, limit = 10, offset = 0): Memory[] {
  return db
    .prepare('SELECT * FROM memories WHERE chat_id = ? ORDER BY accessed_at DESC, id DESC LIMIT ? OFFSET ?')
    .all(chatId, limit, offset) as Memory[]
}

// --- In-process memory cache (TTL-based) ---
//
// Avoids a SQLite round-trip on every context-fetch by keeping the most
// recently read agent memory lists in a Map for up to MEMORY_CACHE_TTL_MS.
// Writers are responsible for evicting what they invalidate: saveAgentMemory
// and updateMemory evict the affected agent(s), and a write touching a
// 'shared' memory clears everything, because a shared row appears in EVERY
// agent's list (see getAgentMemories). Miss an eviction and the listing serves
// pre-write data for up to a minute, with nothing in the response to show it.
// The cache is intentionally coarse-grained (per agentId+limit+category) to
// stay simple and safe under concurrent async paths.

const MEMORY_CACHE_TTL_MS = 60_000

interface MemoryCacheEntry {
  value: Memory[]
  expiresAt: number
}

const memoryCache = new Map<string, MemoryCacheEntry>()

function memoryCacheGet(key: string): Memory[] | null {
  const entry = memoryCache.get(key)
  if (!entry || Date.now() > entry.expiresAt) {
    memoryCache.delete(key)
    return null
  }
  return entry.value
}

function memoryCacheSet(key: string, value: Memory[]): void {
  memoryCache.set(key, { value, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS })
}

function memoryCacheInvalidate(agentId: string): void {
  for (const key of memoryCache.keys()) {
    if (key.startsWith(`${agentId}:`)) memoryCache.delete(key)
  }
}

/** Exposed for tests and diagnostics only. */
export function clearMemoryCache(): void {
  memoryCache.clear()
}

/** Exposed for tests only. */
export function getMemoryCacheSize(): number {
  return memoryCache.size
}

export function saveAgentMemory(
  agentId: string,
  content: string,
  category: string,  // hot, warm, cold, shared
  keywords?: string,
  autoGenerated: boolean = false
): { id: number } {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare(
    'INSERT INTO memories (chat_id, topic_key, content, sector, salience, created_at, accessed_at, agent_id, category, auto_generated, keywords) VALUES (?, ?, ?, ?, 1.0, ?, ?, ?, ?, ?, ?)'
  ).run(ALLOWED_CHAT_ID, null, content, 'semantic', now, now, agentId, category, autoGenerated ? 1 : 0, keywords ?? null)
  const id = Number(info.lastInsertRowid)

  // A new 'shared' row joins EVERY agent's list, not just the author's, so
  // evicting the author alone would leave every other agent serving a list
  // that is missing it. Same call the update path makes, for the same reason.
  if (category === 'shared') clearMemoryCache()
  else memoryCacheInvalidate(agentId)

  // No embedding request here (#776): the row stays embedding=NULL and the
  // nightly backfill vectorises it. Until then FTS search still finds it.
  return { id }
}

// The category filter belongs in SQL, ahead of the LIMIT. Filtering the rows
// afterwards would answer "the <category> ones among the N most recently
// accessed memories" instead of "the N most recent <category> memories", so an
// older-but-still-active memory would drop out of the list with no truncation
// signal -- invisible to the caller, and worst right after a restart.
// The listing never needs the embedding vector (a ~15 KB JSON text per row; the API strips it, pending-work and reflect
// ignore it). `SELECT *` made SQLite push every row's vector through the ORDER BY sorter (the whole table, about 30 MB on
// the live store) on each cache miss, on the event loop: a stall sample named exactly this under load (2.2 s). The vector
// is left out of the column list and comes back as null.
const MEMORY_LIST_COLUMNS =
  'id, chat_id, topic_key, content, sector, salience, created_at, accessed_at, agent_id, category, auto_generated, keywords, NULL AS embedding'

export function getAgentMemories(agentId: string, limit: number = 20, category?: string, offset = 0): Memory[] {
  // The offset is part of the key, or page 2 would be served page 1's rows.
  const key = `${agentId}:${limit}:${category ?? ''}:${offset}`
  const cached = memoryCacheGet(key)
  if (cached) return cached
  const result = (category
    ? db.prepare(
        `SELECT ${MEMORY_LIST_COLUMNS} FROM memories WHERE (agent_id = ? OR category = 'shared') AND category = ? ORDER BY accessed_at DESC, id DESC LIMIT ? OFFSET ?`
      ).all(agentId, category, limit, offset)
    : db.prepare(
        `SELECT ${MEMORY_LIST_COLUMNS} FROM memories WHERE (agent_id = ? OR category = 'shared') ORDER BY accessed_at DESC, id DESC LIMIT ? OFFSET ?`
      ).all(agentId, limit, offset)) as Memory[]
  memoryCacheSet(key, result)
  return result
}

export function searchAgentMemories(agentId: string, query: string, limit: number = 10): Memory[] {
  if (!buildFtsMatchExpression(query)) return []
  try {
    const candidates = ftsWithRelax(query, (terms) => db.prepare(
      `SELECT m.*, f.rank AS rank FROM memories m
       JOIN memories_fts f ON m.id = f.rowid
       WHERE f.memories_fts MATCH ? AND (m.agent_id = ? OR m.category = 'shared')
       ORDER BY rank LIMIT ?`
    ).all(terms, agentId, limit * RECENCY_OVERSAMPLE) as (Memory & { rank: number })[])
    return withoutRank(reRankByRecency(candidates, limit)) as Memory[]
  } catch {
    const pattern = `%${escapeLike(query)}%`
    return db.prepare(
      "SELECT * FROM memories WHERE (agent_id = ? OR category = 'shared') AND (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\') ORDER BY accessed_at DESC LIMIT ?"
    ).all(agentId, pattern, pattern, limit) as Memory[]
  }
}

export function getMemoryStats(): { total: number; byAgent: Record<string, number>; byTier: Record<string, number>; withEmbedding: number } {
  const total = (db.prepare('SELECT COUNT(*) as c FROM memories').get() as {c:number}).c
  const withEmbedding = (db.prepare('SELECT COUNT(*) as c FROM memories WHERE embedding IS NOT NULL').get() as {c:number}).c
  const agentRows = db.prepare('SELECT agent_id, COUNT(*) as c FROM memories GROUP BY agent_id').all() as {agent_id:string, c:number}[]
  const tierRows = db.prepare('SELECT category, COUNT(*) as c FROM memories GROUP BY category').all() as {category:string, c:number}[]
  const byAgent: Record<string, number> = {}
  const byTier: Record<string, number> = {}
  for (const r of agentRows) byAgent[r.agent_id] = r.c
  for (const r of tierRows) byTier[r.category] = r.c
  return { total, byAgent, byTier, withEmbedding }
}

export function updateMemory(id: number, content: string, category?: string, agentId?: string, keywords?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  // Read the row's CURRENT owner and category before writing. The agentId
  // parameter is optional and means "reassign to this agent", so it is absent
  // on the ordinary edit -- it cannot be used to decide whose cache went
  // stale. Only the row itself knows that.
  const before = db.prepare('SELECT agent_id, category, content, keywords FROM memories WHERE id = ?').get(id) as
    { agent_id: string | null; category: string | null; content: string | null; keywords: string | null } | undefined
  const sets: string[] = ['content = ?', 'accessed_at = ?']
  const params: unknown[] = [content, now]
  // The stored embedding was generated from the OLD text (content + ' ' +
  // keywords), so an edit silently leaves a vector describing text that is no
  // longer there, and hybrid search keeps ranking with it. Dropping it to NULL
  // hands the row back to backfillEmbeddings (WHERE embedding IS NULL), without
  // putting an Ollama call in the path of a DB write. Compared against the
  // stored values: the PUT route resends an unchanged body on a category-only
  // edit, which must not re-embed. (Rebuilt from upstream.)
  const keywordsChanged = keywords !== undefined && (before?.keywords ?? null) !== keywords
  if (before && (before.content !== content || keywordsChanged)) sets.push('embedding = NULL')
  if (category) { sets.push('category = ?'); params.push(category) }
  if (agentId) { sets.push('agent_id = ?'); params.push(agentId) }
  if (keywords !== undefined) { sets.push('keywords = ?'); params.push(keywords) }
  params.push(id)
  const changed = db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0
  if (changed) {
    if (before?.category === 'shared' || category === 'shared') {
      // A shared row is listed for every agent, so evicting one owner is not
      // enough. Same blunt call the DELETE route makes, for the same reason.
      clearMemoryCache()
    } else {
      if (before?.agent_id) memoryCacheInvalidate(before.agent_id)
      if (agentId && agentId !== before?.agent_id) memoryCacheInvalidate(agentId)
    }
  }
  return changed
}

// --- Daily logs ---

export function appendDailyLog(agentId: string, content: string): void {
  const now = Math.floor(Date.now() / 1000)
  // Budapest calendar day, not UTC -- otherwise an entry written 00:00-02:00
  // local time lands on the previous day and the "ma" recall query misses it.
  // en-CA formats as YYYY-MM-DD.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: APP_TZ })
  db.prepare('INSERT INTO daily_logs (agent_id, date, content, created_at) VALUES (?, ?, ?, ?)').run(agentId, today, content, now)
}

export function getDailyLog(agentId: string, date: string): { id: number; content: string; created_at: number }[] {
  return db.prepare('SELECT id, content, created_at FROM daily_logs WHERE agent_id = ? AND date = ? ORDER BY created_at ASC').all(agentId, date) as { id: number; content: string; created_at: number }[]
}

export function getDailyLogDates(agentId: string, limit: number = 14): string[] {
  return (db.prepare('SELECT DISTINCT date FROM daily_logs WHERE agent_id = ? ORDER BY date DESC LIMIT ?').all(agentId, limit) as { date: string }[]).map(r => r.date)
}

// --- Session Recall ---

export interface RecallResult {
  logs: { id: number; agent_id: string; date: string; content: string; created_at: number }[]
  memories: Memory[]
  dateRange: { from: string; to: string }
}

function toBudapestTs(dateStr: string, endOfDay: boolean): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: APP_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
  const refDate = new Date(`${dateStr}T${endOfDay ? '23:59:59' : '00:00:00'}`)
  const parts = fmt.formatToParts(refDate)
  const get = (t: string) => parts.find(p => p.type === t)?.value || '0'
  const localStr = `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}`
  const localMs = new Date(localStr + 'Z').getTime()
  const offsetMs = localMs - refDate.getTime()
  const target = new Date(`${dateStr}T${endOfDay ? '23:59:59' : '00:00:00'}Z`)
  return Math.floor((target.getTime() - offsetMs) / 1000)
}

// Escapes a user query for `LIKE ? ESCAPE '\\'`: without it `%` and `_` in the query are wildcards, so a search for
// q=% or q=_ matches every row.
export function escapeLike(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

export function recallByDateRange(from: string, to: string, agentId?: string): RecallResult {
  const logSql = agentId
    ? 'SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE date >= ? AND date <= ? AND agent_id = ? ORDER BY date ASC, created_at ASC'
    : 'SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE date >= ? AND date <= ? ORDER BY date ASC, created_at ASC'
  const logParams = agentId ? [from, to, agentId] : [from, to]
  const logs = db.prepare(logSql).all(...logParams) as RecallResult['logs']

  const fromTs = toBudapestTs(from, false)
  const toTs = toBudapestTs(to, true)
  const memSql = agentId
    ? "SELECT * FROM memories WHERE created_at >= ? AND created_at <= ? AND (agent_id = ? OR category = 'shared') ORDER BY created_at ASC"
    : 'SELECT * FROM memories WHERE created_at >= ? AND created_at <= ? ORDER BY created_at ASC'
  const memParams = agentId ? [fromTs, toTs, agentId] : [fromTs, toTs]
  const memories = db.prepare(memSql).all(...memParams) as Memory[]

  return { logs, memories, dateRange: { from, to } }
}

export function recallSearch(query: string, agentId?: string, limit = 50): RecallResult {
  const terms = buildFtsMatchExpression(query)
  let memories: Memory[] = []
  const escaped = escapeLike(query)
  if (terms) {
    try {
      // Was ORDER BY created_at DESC (pure recency, relevance ignored); now the
      // same λ-blend as the other search paths, so a strongly matching older
      // memory can still surface above barely-matching fresh noise.
      const sql = agentId
        ? `SELECT m.*, f.rank AS rank FROM memories m JOIN memories_fts f ON m.id = f.rowid WHERE f.memories_fts MATCH ? AND (m.agent_id = ? OR m.category = 'shared') ORDER BY rank LIMIT ?`
        : `SELECT m.*, f.rank AS rank FROM memories m JOIN memories_fts f ON m.id = f.rowid WHERE f.memories_fts MATCH ? ORDER BY rank LIMIT ?`
      const candidates = agentId
        ? db.prepare(sql).all(terms, agentId, limit * RECENCY_OVERSAMPLE) as (Memory & { rank: number })[]
        : db.prepare(sql).all(terms, limit * RECENCY_OVERSAMPLE) as (Memory & { rank: number })[]
      memories = withoutRank(reRankByRecency(candidates, limit)) as Memory[]
    } catch {
      const sql = agentId
        ? "SELECT * FROM memories WHERE (agent_id = ? OR category = 'shared') AND (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ?"
        : "SELECT * FROM memories WHERE (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ?"
      const pat = `%${escaped}%`
      memories = agentId
        ? db.prepare(sql).all(agentId, pat, pat, limit) as Memory[]
        : db.prepare(sql).all(pat, pat, limit) as Memory[]
    }
  }

  const logSql = agentId
    ? "SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE content LIKE ? ESCAPE '\\' AND agent_id = ? ORDER BY date DESC, created_at DESC LIMIT ?"
    : "SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE content LIKE ? ESCAPE '\\' ORDER BY date DESC, created_at DESC LIMIT ?"
  const logPat = `%${escaped}%`
  const logs = agentId
    ? db.prepare(logSql).all(logPat, agentId, limit) as RecallResult['logs']
    : db.prepare(logSql).all(logPat, limit) as RecallResult['logs']

  const dates = logs.map(l => l.date)
  const from = dates.length ? dates[dates.length - 1] : ''
  const to = dates.length ? dates[0] : ''

  return { logs, memories, dateRange: { from, to } }
}

// --- Background tasks ---

export interface BackgroundTask {
  id: string
  agent_id: string
  prompt: string
  status: 'running' | 'done' | 'failed' | 'timeout'
  tmux_session: string | null
  started_at: number
  finished_at: number | null
  output: string | null
}

export function createBackgroundTaskAtomic(id: string, agentId: string, prompt: string, tmuxSession: string, maxConcurrent: number): BackgroundTask | null {
  const now = Math.floor(Date.now() / 1000)
  const result = db.transaction(() => {
    const running = (db.prepare("SELECT COUNT(*) as c FROM background_tasks WHERE agent_id = ? AND status = 'running'").get(agentId) as { c: number }).c
    if (running >= maxConcurrent) return null
    db.prepare('INSERT INTO background_tasks (id, agent_id, prompt, status, tmux_session, started_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, agentId, prompt, 'running', tmuxSession, now)
    return { id, agent_id: agentId, prompt, status: 'running' as const, tmux_session: tmuxSession, started_at: now, finished_at: null, output: null }
  })()
  return result
}

export function getRunningBackgroundTasks(): BackgroundTask[] {
  return db.prepare("SELECT * FROM background_tasks WHERE status = 'running'").all() as BackgroundTask[]
}

export function finishBackgroundTask(id: string, status: 'done' | 'failed' | 'timeout', output: string | null): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare('UPDATE background_tasks SET status = ?, finished_at = ?, output = ? WHERE id = ?')
    .run(status, now, output, id)
}

export function getBackgroundTasks(agentId?: string, includeFinished = false): BackgroundTask[] {
  if (agentId) {
    const sql = includeFinished
      ? 'SELECT * FROM background_tasks WHERE agent_id = ? ORDER BY started_at DESC LIMIT 50'
      : "SELECT * FROM background_tasks WHERE agent_id = ? AND status = 'running' ORDER BY started_at DESC"
    return db.prepare(sql).all(agentId) as BackgroundTask[]
  }
  const sql = includeFinished
    ? 'SELECT * FROM background_tasks ORDER BY started_at DESC LIMIT 50'
    : "SELECT * FROM background_tasks WHERE status = 'running' ORDER BY started_at DESC"
  return db.prepare(sql).all() as BackgroundTask[]
}

export function getBackgroundTask(id: string): BackgroundTask | undefined {
  return db.prepare('SELECT * FROM background_tasks WHERE id = ?').get(id) as BackgroundTask | undefined
}

export function countRunningBackgroundTasks(agentId: string): number {
  return (db.prepare("SELECT COUNT(*) as c FROM background_tasks WHERE agent_id = ? AND status = 'running'").get(agentId) as { c: number }).c
}

export function markOrphanedTasksFailed(): number {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare("UPDATE background_tasks SET status = 'failed', finished_at = ?, output = '(orphaned on restart)' WHERE status = 'running'")
    .run(now)
  return info.changes
}

// --- Ütemezett feladatok ---

export interface ScheduledTask {
  id: string
  chat_id: string
  prompt: string
  schedule: string
  next_run: number
  last_run: number | null
  last_result: string | null
  status: 'active' | 'paused'
  created_at: number
}

export function createTask(
  id: string,
  chatId: string,
  prompt: string,
  schedule: string,
  nextRun: number
): void {
  db.prepare(
    'INSERT INTO scheduled_tasks (id, chat_id, prompt, schedule, next_run, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, chatId, prompt, schedule, nextRun, Math.floor(Date.now() / 1000))
}

export function getDueTasks(): ScheduledTask[] {
  const now = Math.floor(Date.now() / 1000)
  return db
    .prepare("SELECT * FROM scheduled_tasks WHERE status = 'active' AND next_run <= ?")
    .all(now) as ScheduledTask[]
}

export function updateTaskAfterRun(id: string, nextRun: number, result: string): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'UPDATE scheduled_tasks SET last_run = ?, next_run = ?, last_result = ? WHERE id = ?'
  ).run(now, nextRun, result, id)
}

export function listTasks(): ScheduledTask[] {
  return db
    .prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC')
    .all() as ScheduledTask[]
}

export function deleteTask(id: string): boolean {
  return db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id).changes > 0
}

export function pauseTask(id: string): boolean {
  return (
    db.prepare("UPDATE scheduled_tasks SET status = 'paused' WHERE id = ?").run(id).changes > 0
  )
}

export function resumeTask(id: string): boolean {
  return (
    db.prepare("UPDATE scheduled_tasks SET status = 'active' WHERE id = ?").run(id).changes > 0
  )
}

export function getTask(id: string): ScheduledTask | undefined {
  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as
    | ScheduledTask
    | undefined
}

export function updateTask(id: string, prompt: string, schedule: string, nextRun: number): boolean {
  return db.prepare('UPDATE scheduled_tasks SET prompt = ?, schedule = ?, next_run = ? WHERE id = ?').run(prompt, schedule, nextRun, id).changes > 0
}

// --- Kanban ---

export interface KanbanCard {
  id: string
  // Stable running number derived from the SQLite rowid (insertion order, never
  // reused) -- a human-friendly "#N" shown next to the 8-char hex id.
  seq?: number
  title: string
  description: string | null
  status: 'planned' | 'in_progress' | 'waiting' | 'testing' | 'done'
  assignee: string | null
  priority: 'low' | 'normal' | 'high' | 'urgent'
  project: string | null
  parent_id: string | null
  due_date: number | null
  sort_order: number
  created_at: number
  updated_at: number
  archived_at: number | null
  // Only in listKanbanCards(): unix seconds the card last entered "done"
  // (null for cards in other columns).
  done_at?: number | null
  // Set the first time the card is moved to in_progress and the assigned agent
  // is woken (kanban -> agent dispatch). NULL = never dispatched; the once-only
  // guard so re-dragging a card does not re-prompt the agent.
  dispatched_at: number | null
}

export interface KanbanComment {
  id: number
  card_id: string
  author: string
  content: string
  created_at: number
}

export function listKanbanCards(): KanbanCard[] {
  const archiveDays = Number(getEffectiveSettingValue('KANBAN_ARCHIVE_DONE_DAYS'))
  const archiveCutoff = Math.floor(Date.now() / 1000) - archiveDays * 86400
  // Auto-archive done cards older than KANBAN_ARCHIVE_DONE_DAYS days
  db.prepare(
    "UPDATE kanban_cards SET archived_at = ? WHERE status = 'done' AND archived_at IS NULL AND updated_at < ?"
  ).run(Math.floor(Date.now() / 1000), archiveCutoff)
  return db
    .prepare(
      // done_at: when the card last entered "done" (latest status event), so
      // the Done column can list the most recently finished card first. Cards
      // finished before status events existed fall back to updated_at.
      `SELECT rowid AS seq, *,
         CASE WHEN status = 'done' THEN COALESCE(
           (SELECT MAX(e.created_at) FROM kanban_card_events e
             WHERE e.card_id = kanban_cards.id AND e.to_status = 'done'),
           updated_at) END AS done_at
       FROM kanban_cards WHERE archived_at IS NULL ORDER BY sort_order ASC`)
    .all() as KanbanCard[]
}

export function listKanbanCardsSummary(): { status: string; title: string; assignee: string | null; priority: string; id: string }[] {
  return db
    .prepare("SELECT id, title, status, assignee, priority FROM kanban_cards WHERE archived_at IS NULL ORDER BY status, sort_order ASC")
    .all() as any[]
}

export function getKanbanCard(id: string): KanbanCard | undefined {
  return db.prepare('SELECT rowid AS seq, * FROM kanban_cards WHERE id = ?').get(id) as KanbanCard | undefined
}

export function createKanbanCard(card: {
  id: string
  title: string
  description?: string
  status?: KanbanCard['status']
  assignee?: string
  priority?: KanbanCard['priority']
  project?: string
  parent_id?: string
  due_date?: number
}): void {
  const now = Math.floor(Date.now() / 1000)
  const status = card.status ?? 'planned'
  const maxRow = db.prepare(
    'SELECT MAX(sort_order) as m FROM kanban_cards WHERE status = ? AND archived_at IS NULL'
  ).get(status) as { m: number | null }
  const sortOrder = (maxRow?.m ?? -1) + 1

  db.prepare(
    `INSERT INTO kanban_cards (id, title, description, status, assignee, priority, project, parent_id, due_date, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    card.id, card.title, card.description ?? null, status,
    card.assignee ?? null, card.priority ?? 'normal',
    card.project ?? null, card.parent_id ?? null, card.due_date ?? null, sortOrder, now, now
  )
}

// The columns updateKanbanCard actually writes. Exported so PUT /api/kanban/:id
// can validate a body against exactly this set: a key outside it was silently
// dropped by the spread below while the write still answered 200 (rebuilt from
// upstream 48b90ba6, #413).
export const KANBAN_WRITABLE_FIELDS = [
  'title', 'description', 'status', 'assignee', 'priority', 'project',
  'parent_id', 'due_date', 'sort_order', 'archived_at',
] as const

export function updateKanbanCard(id: string, fields: Partial<Omit<KanbanCard, 'id' | 'created_at'>>): boolean {
  const card = getKanbanCard(id)
  if (!card) return false
  const now = Math.floor(Date.now() / 1000)
  const f = { ...card, ...fields, updated_at: now }
  // Bump updated_at ONLY when a writable column really changes. A no-op write
  // used to stamp updated_at=now and report success, which made a card whose
  // real update was lost look freshly touched -- hiding the "stale, go look"
  // signal. A no-op is not a failure: the card exists, so return true.
  const realChange = KANBAN_WRITABLE_FIELDS.some((k) => (f as Record<string, unknown>)[k] !== (card as unknown as Record<string, unknown>)[k])
  if (!realChange) return true
  return db.prepare(
    `UPDATE kanban_cards SET title=?, description=?, status=?, assignee=?, priority=?, project=?, parent_id=?, due_date=?, sort_order=?, updated_at=?, archived_at=?
     WHERE id=?`
  ).run(f.title, f.description, f.status, f.assignee, f.priority, f.project, f.parent_id, f.due_date, f.sort_order, f.updated_at, f.archived_at, id).changes > 0
}

// Rebuilt from upstream 94765127 (#456): a card could become its own ancestor
// (A -> B -> A through PUT /api/kanban/:id). Walk upward from the PROPOSED parent
// over the existing chain; if cardId is reachable, pointing cardId at that parent
// would close a loop. A pre-existing cycle in the data (seen-set / depth cap)
// also answers true instead of extending a broken chain.
const PARENT_DEPTH_LIMIT = 16
export function parentWouldCycle(cardId: string, parentId: string): boolean {
  if (cardId === parentId) return true
  const readParent = db.prepare('SELECT parent_id FROM kanban_cards WHERE id = ?')
  const seen = new Set<string>()
  let current: string | null = parentId
  let depth = 0
  while (current) {
    if (current === cardId) return true
    if (seen.has(current) || ++depth > PARENT_DEPTH_LIMIT) return true
    seen.add(current)
    current = (readParent.get(current) as { parent_id: string | null } | undefined)?.parent_id ?? null
  }
  return false
}

export function getChildCards(parentId: string): KanbanCard[] {
  return db.prepare('SELECT * FROM kanban_cards WHERE parent_id = ? AND archived_at IS NULL ORDER BY sort_order ASC').all(parentId) as KanbanCard[]
}

// The statuses the kanban_cards CHECK constraint accepts. Exported so the HTTP
// boundary can validate a caller-supplied status (the /move route's
// `expected_status`) against exactly this set (upstream #1975, rebuilt).
export const KANBAN_STATUSES: readonly KanbanCard['status'][] = [
  'planned', 'in_progress', 'testing', 'waiting', 'done',
]

export interface MoveKanbanCardOptions {
  // Compare-and-set guard. When given, the move only happens if the card's
  // current status equals this value; otherwise nothing is written and the call
  // returns false. Without it the move is unconditional (last writer wins),
  // exactly as before.
  expectedStatus?: KanbanCard['status']
}

export function moveKanbanCard(
  id: string,
  status: KanbanCard['status'],
  sortOrder: number,
  actor?: string,
  opts?: MoveKanbanCardOptions,
): boolean {
  const now = Math.floor(Date.now() / 1000)
  // Read the previous status first so we only record an audit event on a real
  // status transition (not a pure sort_order reorder within the same column).
  const prev = (db.prepare('SELECT status FROM kanban_cards WHERE id=?').get(id) as { status: string } | undefined)?.status
  // With opts.expectedStatus the status check is part of the SAME statement
  // (WHERE id=? AND status=?), so check and write cannot be split by another
  // writer. A false return then means "missing card" OR "status mismatch"; the
  // caller tells them apart with a follow-up read (see the /move route).
  const expected = opts?.expectedStatus
  const changed = (expected === undefined
    ? db.prepare('UPDATE kanban_cards SET status=?, sort_order=?, updated_at=? WHERE id=?').run(status, sortOrder, now, id)
    : db.prepare('UPDATE kanban_cards SET status=?, sort_order=?, updated_at=? WHERE id=? AND status=?').run(status, sortOrder, now, id, expected)
  ).changes > 0
  // With the guard, a successful UPDATE proves the status WAS `expected` at the
  // write, a stronger fact than the read above.
  const from = expected ?? prev
  if (changed && from !== undefined && from !== status) {
    db.prepare(
      'INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(id, from, status, actor ?? null, now)
  }
  return changed
}

// Stamp the once-only kanban -> agent dispatch guard. Returns false if the
// card id does not exist.
export function markKanbanCardDispatched(id: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare('UPDATE kanban_cards SET dispatched_at=? WHERE id=?').run(now, id).changes > 0
}

export function archiveKanbanCard(id: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare('UPDATE kanban_cards SET archived_at=?, updated_at=? WHERE id=?').run(now, now, id).changes > 0
}

export function unarchiveKanbanCard(id: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare('UPDATE kanban_cards SET archived_at=NULL, updated_at=? WHERE id=? AND archived_at IS NOT NULL').run(now, id).changes > 0
}

export interface ArchivedKanbanCard {
  id: string
  title: string
  status: string
  project: string | null
  priority: string
  assignee: string | null
  archived_at: number
  updated_at: number
}

export function listArchivedKanbanCards(opts: {
  q?: string
  project?: string
  label?: string
  from?: number
  to?: number
  limit: number
}): ArchivedKanbanCard[] {
  const { q, project, label, from, to, limit } = opts
  let sql = `
    SELECT DISTINCT kc.id, kc.title, kc.status, kc.project, kc.priority, kc.assignee, kc.archived_at, kc.updated_at
    FROM kanban_cards kc
  `
  const params: unknown[] = []
  if (label) {
    sql += `
      JOIN kanban_card_labels kcl ON kcl.card_id = kc.id
      JOIN labels l ON l.id = kcl.label_id AND l.name = ?
    `
    params.push(label)
  }
  sql += ' WHERE kc.archived_at IS NOT NULL'
  if (project) { sql += ' AND kc.project = ?'; params.push(project) }
  if (from)    { sql += ' AND kc.archived_at >= ?'; params.push(from) }
  if (to)      { sql += ' AND kc.archived_at <= ?'; params.push(to) }
  if (q) {
    // Id is searchable too: card references are written as ids, so "find the
    // archived card this id points at" has to work -- both for the operator
    // typing an id into the archive search and for the dashboard following a
    // #<id> reference to a card that has since been archived.
    sql += ' AND (kc.title LIKE ? OR kc.project LIKE ? OR kc.assignee LIKE ? OR kc.id LIKE ?)'
    const like = `%${q}%`
    params.push(like, like, like, like)
  }
  sql += ' ORDER BY kc.archived_at DESC LIMIT ?'
  params.push(limit)
  return db.prepare(sql).all(...params) as ArchivedKanbanCard[]
}

export function listKanbanProjects(): string[] {
  const rows = db.prepare(
    "SELECT DISTINCT project FROM kanban_cards WHERE project IS NOT NULL AND project != '' AND archived_at IS NULL ORDER BY project"
  ).all() as Array<{ project: string }>
  return rows.map(r => r.project)
}

export function deleteKanbanCard(id: string): boolean {
  // Wrapped in a transaction to ensure atomicity: all mutations succeed
  // together or none of them do. Steps in FK-safe order:
  //   1. Delete comments that reference this card (FK: kanban_comments.card_id).
  //   2. Delete this card's label associations (FK: kanban_card_labels.card_id)
  //      -- the labels themselves stay in the registry, only the link goes.
  //   3. Null-out child cards that reference this card as their parent
  //      (FK: kanban_cards.parent_id). Setting parent_id = NULL keeps the
  //      children alive as root-level cards rather than leaving them with a
  //      dangling reference. FK enforcement is currently OFF by default
  //      (better-sqlite3 default), but the dangling parent_id is still a
  //      data bug -- orphaned children do not appear under any parent and
  //      are invisible in hierarchy views.
  //   4. Delete the card itself.
  return db.transaction((cardId: string) => {
    db.prepare('DELETE FROM kanban_comments WHERE card_id = ?').run(cardId)
    db.prepare('DELETE FROM kanban_card_labels WHERE card_id = ?').run(cardId)
    db.prepare('UPDATE kanban_cards SET parent_id = NULL WHERE parent_id = ?').run(cardId)
    return db.prepare('DELETE FROM kanban_cards WHERE id = ?').run(cardId).changes > 0
  })(id) as boolean
}

export function getKanbanComments(cardId: string): KanbanComment[] {
  return db.prepare('SELECT * FROM kanban_comments WHERE card_id = ? ORDER BY created_at ASC').all(cardId) as KanbanComment[]
}

export interface KanbanCardEvent {
  id: number
  card_id: string
  from_status: string | null
  to_status: string
  actor: string | null
  created_at: number
}

export function getKanbanCardEvents(cardId: string): KanbanCardEvent[] {
  return db.prepare('SELECT * FROM kanban_card_events WHERE card_id = ? ORDER BY created_at ASC, id ASC').all(cardId) as KanbanCardEvent[]
}

// Lookup a kanban card's `seq` (its sqlite rowid) by the 8-char hex id stored
// in `kanban_cards.id`. Used by the kanban-ref normalizer to rewrite hex
// references to the human-facing `#<seq>` form. Returns null when the prefix
// matches zero rows OR more than one row (ambiguous → leave the message
// untouched rather than guess). Case-insensitive: breakdown subtask ids are
// uppercased while createKanbanCard ids stay lowercase.
export function getKanbanSeqByIdPrefix(prefix: string): number | null {
  const rows = db.prepare(
    'SELECT rowid AS seq FROM kanban_cards WHERE id = ? COLLATE NOCASE LIMIT 2'
  ).all(prefix) as { seq: number }[]
  if (rows.length !== 1) return null
  return rows[0].seq
}

// Find an active (non-archived) kanban card by exact title match, or
// undefined when none exists.
export function findActiveKanbanCardByTitle(title: string): KanbanCard | undefined {
  return db.prepare(
    'SELECT rowid AS seq, * FROM kanban_cards WHERE title = ? AND archived_at IS NULL LIMIT 1'
  ).get(title) as KanbanCard | undefined
}

// Move the first active kanban card whose title equals `taskName` to the
// 'waiting' status, appending it at the end of the waiting column.
// Returns the card id when a match was found and updated, null otherwise.
// Used by the scheduled-task fire-timeout watchdog when alerting about a
// potentially stuck task.
export function markScheduledTaskKanbanWaiting(taskName: string): string | null {
  const card = findActiveKanbanCardByTitle(taskName)
  if (!card) return null
  const maxResult = db.prepare(
    "SELECT MAX(sort_order) as m FROM kanban_cards WHERE status = 'waiting' AND archived_at IS NULL"
  ).get() as { m: number | null }
  const sortOrder = (maxResult.m ?? 0) + 100
  moveKanbanCard(card.id, 'waiting', sortOrder, 'scheduler')
  return card.id
}

export function addKanbanComment(cardId: string, author: string, content: string): KanbanComment {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare(
    'INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES (?, ?, ?, ?)'
  ).run(cardId, author, content, now)
  db.prepare('UPDATE kanban_cards SET updated_at = ? WHERE id = ?').run(now, cardId)
  return { id: Number(info.lastInsertRowid), card_id: cardId, author, content, created_at: now }
}

// --- Kanban labels (tags) ---

export interface Label {
  id: string
  name: string
  color: string
  created_at: number
}

export function listLabels(): Label[] {
  return db.prepare('SELECT * FROM labels ORDER BY name ASC').all() as Label[]
}

export function getLabel(id: string): Label | undefined {
  return db.prepare('SELECT * FROM labels WHERE id = ?').get(id) as Label | undefined
}

export function createLabel(label: { id: string; name: string; color: string }): Label {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO labels (id, name, color, created_at) VALUES (?, ?, ?, ?)'
  ).run(label.id, label.name, label.color, now)
  return { ...label, created_at: now }
}

export function updateLabel(id: string, fields: Partial<Pick<Label, 'name' | 'color'>>): boolean {
  const label = getLabel(id)
  if (!label) return false
  const f = { ...label, ...fields }
  return db.prepare('UPDATE labels SET name=?, color=? WHERE id=?').run(f.name, f.color, id).changes > 0
}

export function deleteLabel(id: string): boolean {
  // Transaction: drop every card<->label link before the label row itself,
  // otherwise the join table keeps dangling references to a label that no
  // longer exists (FK enforcement is off by default, but the orphan rows
  // would still silently resurrect a "deleted" label in card detail views).
  return db.transaction((labelId: string) => {
    db.prepare('DELETE FROM kanban_card_labels WHERE label_id = ?').run(labelId)
    return db.prepare('DELETE FROM labels WHERE id = ?').run(labelId).changes > 0
  })(id) as boolean
}

export function addLabelToCard(cardId: string, labelId: string): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT OR IGNORE INTO kanban_card_labels (card_id, label_id, created_at) VALUES (?, ?, ?)'
  ).run(cardId, labelId, now)
}

export function removeLabelFromCard(cardId: string, labelId: string): boolean {
  return db.prepare(
    'DELETE FROM kanban_card_labels WHERE card_id = ? AND label_id = ?'
  ).run(cardId, labelId).changes > 0
}

export function getLabelsForCard(cardId: string): Label[] {
  return db.prepare(`
    SELECT l.* FROM labels l
    JOIN kanban_card_labels cl ON cl.label_id = l.id
    WHERE cl.card_id = ?
    ORDER BY l.name ASC
  `).all(cardId) as Label[]
}

// Bulk variant for the board list view -- one JOIN query instead of an N+1
// per-card lookup when rendering footer pills for every card at once.
export function getLabelsForAllCards(): Map<string, Label[]> {
  const rows = db.prepare(`
    SELECT cl.card_id AS card_id, l.id AS id, l.name AS name, l.color AS color, l.created_at AS created_at
    FROM kanban_card_labels cl
    JOIN labels l ON l.id = cl.label_id
    ORDER BY l.name ASC
  `).all() as Array<Label & { card_id: string }>
  const map = new Map<string, Label[]>()
  for (const row of rows) {
    const { card_id, ...label } = row
    const list = map.get(card_id)
    if (list) list.push(label)
    else map.set(card_id, [label])
  }
  return map
}

// --- Heartbeat helpers ---

export interface HeartbeatKanbanSummary {
  urgent: KanbanCard[]
  in_progress: KanbanCard[]
  waiting: KanbanCard[]
}

export function getHeartbeatKanbanSummary(): HeartbeatKanbanSummary {
  const urgent = db
    .prepare("SELECT * FROM kanban_cards WHERE archived_at IS NULL AND priority = 'urgent' AND status != 'done'")
    .all() as KanbanCard[]
  const in_progress = db
    .prepare("SELECT * FROM kanban_cards WHERE archived_at IS NULL AND status = 'in_progress'")
    .all() as KanbanCard[]
  const waiting = db
    .prepare("SELECT * FROM kanban_cards WHERE archived_at IS NULL AND status = 'waiting'")
    .all() as KanbanCard[]
  return { urgent, in_progress, waiting }
}

// #419 (rebuilt from upstream de60db9e / 34d5f57b / HBKANBANDRIFT819): the
// heartbeat metrics are computed HERE and served on
// /api/kanban/heartbeat-summary, so a heartbeat round copies numbers instead
// of composing its own queries (upstream measured that drift four times).

export const HEARTBEAT_PLANNED_COUNT_SQL =
  "SELECT COUNT(*) AS n FROM kanban_cards WHERE archived_at IS NULL AND status = 'planned'"

export function countPlannedKanbanCards(): number {
  const row = db.prepare(HEARTBEAT_PLANNED_COUNT_SQL).get() as { n: number } | undefined
  return row?.n ?? 0
}

/** Exported so a test runs the SHIPPED statement, not a re-typed one. */
export const HEARTBEAT_NEW_HOT_MEMORIES_SQL =
  "SELECT COUNT(*) AS n FROM memories WHERE agent_id = ? AND category = 'hot' AND created_at > unixepoch() - 3600"

export function countNewHotMemories(agentId: string): number {
  const row = db.prepare(HEARTBEAT_NEW_HOT_MEMORIES_SQL).get(agentId) as { n: number } | undefined
  return row?.n ?? 0
}

/**
 * DB file size in MB, or null (never 0) when it cannot be measured
 * (':memory:', stat failure). A false 0 on a growth signal looks like calm;
 * null renders as "no data".
 */
export function getDbFileSizeMb(): number | null {
  if (!openedDbPath) return null
  try {
    return Math.round((statSync(openedDbPath).size / (1024 * 1024)) * 10) / 10
  } catch (err) {
    logger.warn({ err, dbPath: openedDbPath }, 'DB size stat failed; serving null, not 0')
    return null
  }
}

// --- Agent Messages ---

export interface AgentMessage {
  id: number
  from_agent: string
  to_agent: string
  content: string
  status: 'pending' | 'delivered' | 'done' | 'failed'
  result: string | null
  created_at: number
  delivered_at: number | null
  completed_at: number | null
  // Card 06f062e4: optional, self-declared attributability tag (e.g. a
  // sub-agent's own task/branch name) -- NOT an authentication mechanism,
  // see the table-creation comment. Null for every caller that doesn't pass one.
  origin_note: string | null
  // #1003: see the column comment. Never taken from a request body.
  owner_verified: number
  // Card def5a189: distributed trace context (message-router middleware).
  trace_id: string | null
  span_id: string | null
  parent_span_id: string | null
  // #1057 / #1070: "<requestId>:<index>" for a parallel hand-out part, else null/absent.
  split_ref?: string | null
}

// Listeners told about every freshly queued inter-agent message (#377). The
// router registers one so a new message is delivered right away instead of
// waiting up to a full poll interval. A throwing listener never fails the
// insert: the row is already committed, and the poll delivers it regardless.
const agentMessageListeners = new Set<(msg: AgentMessage) => void>()

export function onAgentMessageCreated(listener: (msg: AgentMessage) => void): () => void {
  agentMessageListeners.add(listener)
  return () => { agentMessageListeners.delete(listener) }
}

// #1008: the gate that keeps work away from an agent that cannot do it. Set once
// at server start (web/agent-live-gate-runner.ts); every queued message passes it.
let agentMessageGate: ((from: string, to: string) => RecipientDecision) | null = null

export function setAgentMessageGate(gate: ((from: string, to: string) => RecipientDecision) | null): void {
  agentMessageGate = gate
}

/** The gate's verdict for a message that is already in the queue. */
export function judgeAgentMessage(from: string, to: string): RecipientDecision {
  return agentMessageGate?.(from, to) ?? { action: 'deliver' }
}

export function createAgentMessage(
  from: string,
  to: string,
  content: string,
  originNote?: string | null,
  traceCtx?: { trace_id: string; span_id: string; parent_span_id: string | null } | null,
  ownerVerified = false,
  // false: this text is about the recipient itself, so nobody else may get it.
  // splitRef (#1057 / #1070): marks a parallel hand-out part. Such an insert fires NO listener, because it runs inside
  // the caller's transaction; the caller announces it with notifyAgentMessageCreated() AFTER the commit.
  options: { redirect?: boolean; splitRef?: string } = {},
): AgentMessage {
  const verdict = agentMessageGate?.(from, to)
  if (verdict && verdict.action !== 'deliver') {
    if (verdict.action === 'refuse' || options.redirect === false || returnsReportToAuthor(from, content, verdict)) {
      throw new NoLiveAgentError(to, verdict.reason)
    }
    content = redirectedContent(to, verdict.reason, content)
    to = verdict.to
  }
  const owner_verified = ownerVerified ? 1 : 0
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare(
    'INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, origin_note, trace_id, span_id, parent_span_id, owner_verified, split_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(from, to, content, 'pending', now, originNote ?? null, traceCtx?.trace_id ?? null, traceCtx?.span_id ?? null, traceCtx?.parent_span_id ?? null, owner_verified, options.splitRef ?? null)
  const msg: AgentMessage = {
    id: Number(info.lastInsertRowid),
    from_agent: from, to_agent: to, content, status: 'pending',
    result: null, created_at: now, delivered_at: null, completed_at: null,
    origin_note: originNote ?? null,
    owner_verified,
    trace_id: traceCtx?.trace_id ?? null,
    span_id: traceCtx?.span_id ?? null,
    parent_span_id: traceCtx?.parent_span_id ?? null,
  }
  if (options.splitRef === undefined) notifyAgentMessageCreated(msg)
  return msg
}

/** Announces a stored message to the listeners (the router kick). Called by createAgentMessage itself, and by a
 *  caller that inserted with `splitRef` inside its own transaction -- AFTER that transaction committed. */
export function notifyAgentMessageCreated(msg: AgentMessage): void {
  for (const listener of agentMessageListeners) {
    try { listener(msg) } catch { /* the poll still delivers it */ }
  }
}

export function getPendingMessages(toAgent?: string): AgentMessage[] {
  if (toAgent) {
    return db.prepare("SELECT * FROM agent_messages WHERE status = 'pending' AND to_agent = ? ORDER BY created_at ASC")
      .all(toAgent) as AgentMessage[]
  }
  return db.prepare("SELECT * FROM agent_messages WHERE status = 'pending' ORDER BY created_at ASC")
    .all() as AgentMessage[]
}

// Status-guarded (pending only): the federation removal path bulk-fails
// pending rows CONCURRENTLY with an in-flight bridge send -- an unguarded
// UPDATE would flip such a row failed->delivered after the fact. If the row
// is no longer pending, this returns false and the caller must not record a
// result either.
/** Current status of one message, or null when the row is gone (#413, rebuilt
 *  from upstream 9fb22e5d). One indexed primary-key lookup of one column on
 *  purpose: the content column can hold thousands of characters. */
export function getMessageStatus(id: number): string | null {
  const row = db.prepare('SELECT status FROM agent_messages WHERE id = ?').get(id) as { status: string } | undefined
  return row ? row.status : null
}

export function markMessageDelivered(id: number): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare("UPDATE agent_messages SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'pending'").run(now, id).changes > 0
}

// Per-agent backlog: how many messages are waiting, and how old the oldest one
// is. The queue only surfaces when somebody opens a pane and notices, which is
// how an 18-row backlog went unseen on 2026-07-27 and got mistaken for data
// loss. Age matters more than count: three messages from a minute ago is a busy
// agent working normally, one message from two hours ago is an agent that is
// never going to pick it up.
export type AgentBacklog = { agent: string; pending: number; oldestAgeSeconds: number }

export function getPendingBacklogByAgent(): AgentBacklog[] {
  const now = Math.floor(Date.now() / 1000)
  const rows = db.prepare(
    `SELECT to_agent AS agent, COUNT(*) AS pending, MIN(created_at) AS oldest
       FROM agent_messages
      WHERE status = 'pending'
      GROUP BY to_agent`,
  ).all() as { agent: string; pending: number; oldest: number }[]
  return rows
    .map(r => ({ agent: r.agent, pending: r.pending, oldestAgeSeconds: Math.max(0, now - r.oldest) }))
    // oldest-first: whoever has been waiting longest is the one worth looking at
    .sort((a, b) => b.oldestAgeSeconds - a.oldestAgeSeconds)
}

// Close a pending backlog that is NOT going to be delivered -- stale rows an
// operator does not want the router to replay (an old thank-you note, a legal
// warning whose content has since changed). Separate from markMessageDelivered
// because the two mean opposite things: one records that a message went out,
// this one records that it never will. Both leave a timestamp, and this one
// leaves a reason, so the log can still answer "was this actually delivered?"
// afterwards. Without it the only way to clear a backlog is raw SQL, which is
// how the queue got 24 rows claiming delivery they never had.
export function closeMessagesWithoutDelivery(ids: number[], reason: string): number {
  if (!ids.length) return 0
  const now = Math.floor(Date.now() / 1000)
  const note = `closed-without-delivery: ${reason}`
  const stmt = db.prepare(
    `UPDATE agent_messages SET status = 'delivered', delivered_at = ?, result = ?
      WHERE id = ? AND status = 'pending'`,
  )
  const run = db.transaction((rows: number[]) => {
    let n = 0
    for (const id of rows) n += stmt.run(now, note, id).changes
    return n
  })
  return run(ids)
}

// Supplementary result text WITHOUT a status change. The federation bridge
// records the peer-assigned id on delivered rows ("fed:<peer>:<remote id>")
// so a cross-system message can be traced without a schema migration.
export function setMessageResult(id: number, result: string): boolean {
  return db.prepare('UPDATE agent_messages SET result = ? WHERE id = ?').run(result, id).changes > 0
}

// Bulk-fail PENDING federated (slash-qualified to_agent) messages -- the
// deterministic counterpart of the bridge's drip-fail on disable/removal.
// ONE statement (claimPendingForAgent idiom: no SELECT-then-UPDATE window).
// pending only: delivered/done/failed rows are conversation history.
// Per-peer scoping compares the exact prefix segment via instr/substr -- a
// LIKE pattern would treat '_' in a peer id as a wildcard ('te_dor' purging
// 'teodor'). lower() on both sides: system ids are case-insensitive, and rows
// written before the lowercase normalization may carry an uppercase prefix
// that must still be purged with its peer (ASCII-only lower() is fine -- the
// id charset is [a-zA-Z0-9_-]).
export function failPendingFederatedMessages(peerId: string | undefined, reason: string): number[] {
  const now = Math.floor(Date.now() / 1000)
  const rows = peerId === undefined
    ? db.prepare(
        `UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ?
           WHERE status = 'pending' AND instr(to_agent, '/') > 0
         RETURNING id`,
      ).all(reason, now) as Array<{ id: number }>
    : db.prepare(
        `UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ?
           WHERE status = 'pending' AND instr(to_agent, '/') > 0
             AND lower(substr(to_agent, 1, instr(to_agent, '/') - 1)) = lower(?)
         RETURNING id`,
      ).all(reason, now, peerId) as Array<{ id: number }>
  return rows.map((r) => r.id)
}

// Atomically CLAIM (pending -> delivered) the oldest `limit` pending messages
// for an agent, returning the claimed rows. A SINGLE `UPDATE ... WHERE
// status='pending' RETURNING` (NOT a SELECT-then-UPDATE) so two concurrent
// drains can never double-claim the same message (-> no ghost double-delivery).
// Backs the main-agent inbox PULL model: the main agent drains its own inbox at
// each turn (via the drain-inbox endpoint + UserPromptSubmit hook) instead of
// the router tmux-injecting into its perpetually-busy channel session.
export function claimPendingForAgent(toAgent: string, limit: number): AgentMessage[] {
  const now = Math.floor(Date.now() / 1000)
  const rows = db.prepare(
    `UPDATE agent_messages SET status = 'delivered', delivered_at = ?
       WHERE id IN (
         SELECT id FROM agent_messages
         WHERE to_agent = ? AND status = 'pending'
         ORDER BY created_at ASC, id ASC
         LIMIT ?
       )
     RETURNING id, from_agent, to_agent, content, status, result, created_at, delivered_at, completed_at, origin_note, owner_verified`,
  ).all(now, toAgent, limit) as AgentMessage[]
  // RETURNING row order is unspecified; restore FIFO (created_at, then id as the
  // tiebreaker for same-second inserts) for delivery.
  return rows.sort((a, b) => (a.created_at - b.created_at) || (a.id - b.id))
}

export function markMessageDone(id: number, result?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  // COALESCE: some done-transitions skip the delivered step entirely (e.g. a
  // still-pending row marked done directly via PUT), so backfill delivered_at
  // only when it was never set -- don't clobber a real earlier delivery time.
  return db.prepare("UPDATE agent_messages SET status = 'done', result = ?, completed_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE id = ?").run(result ?? null, now, now, id).changes > 0
}

export function markMessageFailed(id: number, error?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare("UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ?").run(error ?? null, now, id).changes > 0
}

// Status-guarded fail for the federation bridge's terminal branches: it must
// only fire (and only bounce a failure notice) when THIS call actually closed
// a still-pending row. The unguarded markMessageFailed above would also
// "succeed" on a row a concurrent disable/removal purge already failed
// (result/completed_at change -> changes>0), producing a spurious second
// notice. The drain-inbox path deliberately keeps the unguarded variant (it
// fails an already-delivered row).
export function markPendingFederatedFailed(id: number, error: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare("UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ? AND status = 'pending'").run(error, now, id).changes > 0
}

export function listAgentMessages(limit = 50): AgentMessage[] {
  return db.prepare('SELECT * FROM agent_messages ORDER BY created_at DESC LIMIT ?').all(limit) as AgentMessage[]
}

// --- Context-restart gate helpers -------------------------------------------

export interface DispatchedPendingStats {
  /** Count of messages sent by fromAgent with status pending|delivered, within staleCutoffMs. */
  count: number
  /** Any messages sent by fromAgent that WOULD have blocked but are beyond staleCutoffMs. */
  hasStale: boolean
}

/** origin_note of the context-restart gate's own persistent-block alert. */
export const GATE_ALERT_ORIGIN_NOTE = 'context-restart-gate persistent-block alert'

/**
 * Check how many outbound messages this agent dispatched that have not yet
 * received a result (status pending or delivered), separating live (within
 * staleCutoffMs) from stale (beyond it). Used by the context-restart gate.
 *
 * Only DISPATCHED WORK counts, i.e. something the agent is waiting on. Two
 * kinds of outbound row are not that, and used to hold the gate shut (#400):
 *
 *  - Rows addressed to the coordinator (the main agent). A sub-agent's
 *    messages upward are done-reports and alerts; the coordinator hands out
 *    work, it is not delegated to. Nobody closes those rows as 'done', so each
 *    report re-armed the 2h window and a busy sub-agent never got past the gate.
 *  - The gate's own persistent-block alert. It is sent FROM the blocked agent,
 *    so counting it made the block self-sustaining: every alert blocked for
 *    another 2h and produced the next alert.
 *
 *
 * A third kind was found fleet-wide (#400, global fix): nobody closes ANY
 * agent_messages row as 'done' in practice, so every delegation stayed open
 * after its answer came back (lackor2-bot->usalackor: 580 open rows). A row
 * therefore also stops counting once its recipient has sent anything back to
 * the sender after it. This is direction-agnostic: it covers the
 * coordinator's delegations and peer-to-peer requests alike, without reading
 * message content.
 *
 * Work the agent hands to any other agent still counts until it is answered,
 * the coordinator's own delegations included.
 */
export function getDispatchedPendingStats(
  fromAgent: string,
  nowMs: number,
  staleCutoffMs: number,
  coordinatorId?: string | null,
): DispatchedPendingStats {
  const cutoffEpoch = Math.floor((nowMs - staleCutoffMs) / 1000)
  // A row is answered once its recipient sent anything back to the sender
  // after it (later id, so a same-second reply counts too).
  const notWork = `AND COALESCE(origin_note, '') <> ?
         AND (? IS NULL OR to_agent <> ?)
         AND NOT EXISTS (
           SELECT 1 FROM agent_messages r
            WHERE r.from_agent = m.to_agent AND r.to_agent = m.from_agent
              AND r.id > m.id)`
  const coord = coordinatorId || null
  const liveRow = db.prepare(
    `SELECT COUNT(*) AS cnt FROM agent_messages m
       WHERE from_agent = ? AND status IN ('pending','delivered')
         AND CAST(created_at AS INTEGER) > ?
         ${notWork}`,
  ).get(fromAgent, cutoffEpoch, GATE_ALERT_ORIGIN_NOTE, coord, coord) as { cnt: number }
  const staleRow = db.prepare(
    `SELECT COUNT(*) AS cnt FROM agent_messages m
       WHERE from_agent = ? AND status IN ('pending','delivered')
         AND CAST(created_at AS INTEGER) <= ?
         ${notWork}`,
  ).get(fromAgent, cutoffEpoch, GATE_ALERT_ORIGIN_NOTE, coord, coord) as { cnt: number }
  return {
    count:    liveRow?.cnt ?? 0,
    hasStale: (staleRow?.cnt ?? 0) > 0,
  }
}

/**
 * The message id of the newest inbound that has no outbound after it, or null
 * when nothing is open. Same rule as hasOpenInboundQuestion, but it hands back
 * WHICH message, so the restart gate can ask whether the ledger drain already
 * showed it to the agent (openQuestionBlocks). '' for an open question whose
 * row carries no message id: unknown must read as unseen.
 * Rebuilt from upstream 4fb9fbcb (LEDGERACK905).
 */
export function openInboundQuestionMessageId(agentId: string): string | null {
  const row = db.prepare(
    `SELECT id, created_at, message_id FROM conversation_log
       WHERE agent_id = ? AND direction = 'in'
       ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).get(agentId) as { id: number; created_at: number; message_id: string | null } | undefined
  if (!row) return null
  const laterOut = db.prepare(
    `SELECT 1 FROM conversation_log
       WHERE agent_id = ? AND direction = 'out'
         AND (created_at > ? OR (created_at = ? AND id > ?))
       LIMIT 1`,
  ).get(agentId, row.created_at, row.created_at, row.id)
  if (laterOut) return null
  return row.message_id == null ? '' : String(row.message_id)
}

/**
 * True when the agent's last inbound channel message has no later outbound
 * (unanswered question). Used by the context-restart gate.
 */
export function hasOpenInboundQuestion(agentId: string): boolean {
  const row = db.prepare(
    `SELECT id, created_at FROM conversation_log
       WHERE agent_id = ? AND direction = 'in'
       ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).get(agentId) as { id: number; created_at: number } | undefined
  if (!row) return false
  const laterOut = db.prepare(
    `SELECT 1 FROM conversation_log
       WHERE agent_id = ? AND direction = 'out'
         AND (created_at > ? OR (created_at = ? AND id > ?))
       LIMIT 1`,
  ).get(agentId, row.created_at, row.created_at, row.id)
  return !laterOut
}

/**
 * A beszelgetes-ledger ket szelso pontja egy agensre, a felebredeskori
 * koszones-dontesehez (kanban #202 / 231cb999, lasd src/wake-greeting.ts).
 *
 * A `created_at` a tablaban MASODPERC; itt valtjuk ezredmasodpercre, hogy a
 * dontesi logika egyetlen mertekegyseggel dolgozzon.
 *
 * `inboundRows` szandekosan kulon jon: a nulla itt nem azt jelenti, hogy "nincs
 * valaszra varo uzenet", hanem hogy ehhez az agenshez EGYALTALAN nincs bejovo
 * naplo (friss telepites, vagy nincs bekotve a ledger-capture hook) -- azaz nem
 * latunk oda. A hivo ezt kulon agra kell hogy vigye.
 *
 * `oldestUnansweredAt` a LEGREGEBBI valaszra varo bejovo sor ideje -- ez donti el,
 * MENNYIT vart a tulajdonos. A `lastInboundAt` erre alkalmatlan: ha valaki 5 orayal
 * ezelott irt (valasz nelkul), majd 2 perce ujra, a legfrissebb sorbol 2 perc jon ki,
 * es az 5 oras kieses lathatatlan marad -- pont ott, ahol az eletjel a legfontosabb.
 */
export function getConversationEdge(agentId: string): {
  lastInboundAt: number | null
  oldestUnansweredAt: number | null
  answered: boolean
  inboundRows: number
} {
  const counted = db.prepare(
    `SELECT COUNT(*) AS cnt FROM conversation_log WHERE agent_id = ? AND direction = 'in'`,
  ).get(agentId) as { cnt: number } | undefined
  const inboundRows = counted?.cnt ?? 0

  const row = db.prepare(
    `SELECT id, created_at FROM conversation_log
       WHERE agent_id = ? AND direction = 'in'
       ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).get(agentId) as { id: number; created_at: number } | undefined
  if (!row) return { lastInboundAt: null, oldestUnansweredAt: null, answered: false, inboundRows }

  const laterOut = db.prepare(
    `SELECT 1 FROM conversation_log
       WHERE agent_id = ? AND direction = 'out'
         AND (created_at > ? OR (created_at = ? AND id > ?))
       LIMIT 1`,
  ).get(agentId, row.created_at, row.created_at, row.id)

  // A LEGREGEBBI meg meg nem valaszolt bejovo sor: az utolso kimeno UTAN erkezett
  // elso bejovo. Kimeno sor nelkul a legelso bejovo sor maga. Ha a legutolso
  // bejovora mar erkezett valasz, ez szuksegszeruen null -- ugyanaz az allapot,
  // csak a masik oldalrol nezve.
  const lastOut = db.prepare(
    `SELECT created_at, id FROM conversation_log
       WHERE agent_id = ? AND direction = 'out'
       ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).get(agentId) as { created_at: number; id: number } | undefined

  const oldestOpen = (lastOut
    ? db.prepare(
      `SELECT created_at FROM conversation_log
         WHERE agent_id = ? AND direction = 'in'
           AND (created_at > ? OR (created_at = ? AND id > ?))
         ORDER BY created_at ASC, id ASC LIMIT 1`,
    ).get(agentId, lastOut.created_at, lastOut.created_at, lastOut.id)
    : db.prepare(
      `SELECT created_at FROM conversation_log
         WHERE agent_id = ? AND direction = 'in'
         ORDER BY created_at ASC, id ASC LIMIT 1`,
    ).get(agentId)) as { created_at: number } | undefined

  return {
    lastInboundAt: row.created_at * 1000,
    oldestUnansweredAt: oldestOpen ? oldestOpen.created_at * 1000 : null,
    answered: !!laterOut,
    inboundRows,
  }
}

// System/automation participants that are not real conversation peers. They are
// excluded as THREAD rows in the dashboard sidebar (you don't chat with the
// heartbeat or the coordinator), but messages involving them still count toward
// the human/agent peer they are paired with (so a thread's count matches what
// getAgentConversation returns when you open it).
export const CHAT_SYSTEM_AGENTS = ['heartbeat', 'telegram-coordinator', 'channel-coordinator', 'system'] as const

const AGENT_MESSAGE_LIMIT_CAP = 200

// The actual last-N messages for ONE agent, filtered in SQL (NOT global-last-N
// then JS-filter -- that starved rarely-active agents' threads, dashboard bug
// 2026-06-03). `beforeId` pages older: pass the oldest id you already have to
// fetch the next-older batch (scroll-up pagination). Newest-first.
export function getAgentConversation(agent: string, limit = 50, beforeId?: number): AgentMessage[] {
  const cap = Math.min(Math.max(1, Math.floor(limit) || 1), AGENT_MESSAGE_LIMIT_CAP)
  if (beforeId !== undefined && Number.isFinite(beforeId)) {
    return db.prepare(
      'SELECT * FROM agent_messages WHERE (from_agent = ? OR to_agent = ?) AND id < ? ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(agent, agent, beforeId, cap) as AgentMessage[]
  }
  return db.prepare(
    'SELECT * FROM agent_messages WHERE (from_agent = ? OR to_agent = ?) ORDER BY created_at DESC, id DESC LIMIT ?'
  ).all(agent, agent, cap) as AgentMessage[]
}

export interface AgentThread {
  agent: string
  count: number
  lastMessage: AgentMessage | null
}

// One row per distinct conversation peer (from_agent OR to_agent), excluding
// CHAT_SYSTEM_AGENTS, each with its total message count and its most-recent
// message. Drives the dashboard sidebar. Recency is computed per-peer (max
// created_at) so a rarely-active peer's last message is never hidden behind the
// global recency window (the bug the JS-filter path had). Sorted newest-first.
export function getAgentConversationThreads(): AgentThread[] {
  const parties = db.prepare(`
    WITH parties AS (
      SELECT from_agent AS agent FROM agent_messages
      UNION
      SELECT to_agent AS agent FROM agent_messages
    )
    SELECT p.agent AS agent,
      (SELECT COUNT(*) FROM agent_messages m WHERE m.from_agent = p.agent OR m.to_agent = p.agent) AS count
    FROM parties p
  `).all() as { agent: string; count: number }[]

  const lastStmt = db.prepare(
    'SELECT * FROM agent_messages WHERE from_agent = ? OR to_agent = ? ORDER BY created_at DESC, id DESC LIMIT 1'
  )

  const system = new Set<string>(CHAT_SYSTEM_AGENTS)
  const threads: AgentThread[] = []
  for (const p of parties) {
    if (!p.agent || system.has(p.agent)) continue
    const lastMessage = (lastStmt.get(p.agent, p.agent) as AgentMessage | undefined) ?? null
    threads.push({ agent: p.agent, count: p.count, lastMessage })
  }
  threads.sort((a, b) => {
    const ca = a.lastMessage?.created_at ?? 0
    const cb = b.lastMessage?.created_at ?? 0
    if (cb !== ca) return cb - ca
    return (b.lastMessage?.id ?? 0) - (a.lastMessage?.id ?? 0) // tiebreak: newest id first
  })
  return threads
}

// --- Task Run History ---

export interface TaskRunEntry { name: string; agent: string; ts: number; status: string }

export interface TaskRunHistoryEntry { ts: number; status: string; tokens_est: number | null }

const TASK_RUN_TTL_MS = 30 * 24 * 60 * 60 * 1000

export function appendTaskRun(name: string, agent: string, status = 'fired'): void {
  const now = Date.now()
  db.prepare('INSERT INTO task_runs (name, agent, ts, status) VALUES (?, ?, ?, ?)').run(name, agent, now, status)
  // Opportunistic TTL prune: cheap indexed DELETE, keeps the table bounded.
  db.prepare('DELETE FROM task_runs WHERE ts < ?').run(now - TASK_RUN_TTL_MS)
}

export function listTaskRunHistory(name: string, limit: number): TaskRunHistoryEntry[] {
  const rows = db.prepare(
    'SELECT ts, status, agent FROM task_runs WHERE name = ? ORDER BY ts DESC LIMIT ?'
  ).all(name, limit) as { ts: number; status: string; agent: string }[]

  // token_usage.timestamp is in seconds; task_runs.ts is in ms -- divide by 1000
  const tokenStmt = db.prepare(
    `SELECT COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens), 0) as total
     FROM token_usage WHERE agent = ? AND timestamp >= ? AND timestamp < ?`
  )

  // Rows are DESC (newest first). For each run, approximate token usage as
  // the sum for that agent in the window [ts, next_newer_ts) capped at 1 hour.
  return rows.map((row, i) => {
    const newerTs = i > 0 ? rows[i - 1].ts : undefined
    const windowEnd = newerTs !== undefined ? Math.min(row.ts + 3600000, newerTs) : row.ts + 3600000
    const tokenRow = tokenStmt.get(row.agent, Math.floor(row.ts / 1000), Math.floor(windowEnd / 1000)) as { total: number }
    return { ts: row.ts, status: row.status, tokens_est: tokenRow.total > 0 ? tokenRow.total : null }
  })
}

// Runs that actually happened, counted once each: only the statuses that OPEN
// a run. A tick the scheduler dropped without running anything ('skipped',
// 'skipped-precheck', 'skipped-usage-limit', ...) or a 'missed' slot is a log
// line, not a run: counting them made the overview's "tasks today" tile report
// hundreds of runs on a quiet install whose 2-minute ledger drain is almost
// always skipped by its token-free preCheck. The follow-up row of a run that
// already has its own row ('missing-retrying' while a queued retry waits) is a
// state change of that run, not a new run. An allowlist, so a status added
// later is not counted until someone decides it opens a run (upstream #2631).
//   fired, fired_late: the scheduler's typed fires
//   error: a fire that failed
//   lost: a run whose pane vanished (kept: it was counted before this change)
const RUN_OPENING_STATUSES = ['fired', 'fired_late', 'error', 'lost'] as const
const RAN_STATUS_SQL = `status IN (${RUN_OPENING_STATUSES.map(s => `'${s}'`).join(', ')})`

export function countTaskRunsBetween(fromTs: number, toTs?: number): number {
  if (toTs === undefined) {
    const row = db.prepare(`SELECT COUNT(*) as c FROM task_runs WHERE ts >= ? AND ${RAN_STATUS_SQL}`).get(fromTs) as { c: number }
    return row.c
  }
  const row = db.prepare(`SELECT COUNT(*) as c FROM task_runs WHERE ts >= ? AND ts < ? AND ${RAN_STATUS_SQL}`).get(fromTs, toTs) as { c: number }
  return row.c
}

export function getAgentMessage(id: number): AgentMessage | undefined {
  return db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as AgentMessage | undefined
}

export function getActiveScheduledTaskCount(): { count: number; nextRun: number | null } {
  const row = db
    .prepare("SELECT COUNT(*) as count, MIN(next_run) as next_run FROM scheduled_tasks WHERE status = 'active'")
    .get() as { count: number; next_run: number | null }
  return { count: row.count, nextRun: row.next_run }
}

// --- Pending scheduled-task retries ------------------------------------

export interface PendingTaskRetryRow {
  id: number
  task_name: string
  agent_name: string
  first_attempt: number
  last_attempt: number
  attempt_count: number
  last_reason: string | null
  alert_sent_at: number | null
}

/**
 * Insert a busy-skipped scheduled task into the retry queue if and only if
 * no row exists for the (task_name, agent_name) pair. Returns true on
 * insert, false if a row already existed. Used for the first "busy" hit
 * from the cron loop.
 */
export function insertPendingTaskRetryIfNew(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): boolean {
  return db.prepare(`
    INSERT OR IGNORE INTO pending_task_retries
      (task_name, agent_name, first_attempt, last_attempt, attempt_count, last_reason)
    VALUES (?, ?, ?, ?, 1, ?)
  `).run(taskName, agentName, now, now, reason).changes > 0
}

/**
 * Update an existing retry row's last_attempt / attempt_count / last_reason.
 * Returns true if a row was updated, false if none existed (e.g. the
 * operator cancelled the row between a tick loading it and this call).
 * Used from the retry loop so a cancelled row isn't silently re-created.
 */
export function updatePendingTaskRetry(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): boolean {
  return db.prepare(`
    UPDATE pending_task_retries
       SET last_attempt = ?,
           attempt_count = attempt_count + 1,
           last_reason = ?
     WHERE task_name = ? AND agent_name = ?
  `).run(now, reason, taskName, agentName).changes > 0
}

/** Back-compat shim used by tests written against the original upsert
 * semantics. Internal code should use the explicit insert-if-new /
 * update-if-exists pair above. */
export function upsertPendingTaskRetry(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): void {
  if (!updatePendingTaskRetry(taskName, agentName, now, reason)) {
    insertPendingTaskRetryIfNew(taskName, agentName, now, reason)
  }
}

/** Clear the alert timestamp so the next tick is free to re-alert. Used
 * when a Telegram send failed after we stamped the row optimistically. */
export function clearPendingTaskRetryAlert(taskName: string, agentName: string): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET alert_sent_at = NULL WHERE task_name = ? AND agent_name = ?')
    .run(taskName, agentName).changes > 0
}

export function listPendingTaskRetries(): PendingTaskRetryRow[] {
  return db
    .prepare('SELECT * FROM pending_task_retries ORDER BY first_attempt ASC')
    .all() as PendingTaskRetryRow[]
}

export function getPendingTaskRetry(taskName: string, agentName: string): PendingTaskRetryRow | undefined {
  return db
    .prepare('SELECT * FROM pending_task_retries WHERE task_name = ? AND agent_name = ?')
    .get(taskName, agentName) as PendingTaskRetryRow | undefined
}

export function deletePendingTaskRetry(taskName: string, agentName: string): boolean {
  return db
    .prepare('DELETE FROM pending_task_retries WHERE task_name = ? AND agent_name = ?')
    .run(taskName, agentName).changes > 0
}

export function deletePendingTaskRetryById(id: number): boolean {
  return db
    .prepare('DELETE FROM pending_task_retries WHERE id = ?')
    .run(id).changes > 0
}

export function markPendingTaskRetryAlert(taskName: string, agentName: string, ts: number): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET alert_sent_at = ? WHERE task_name = ? AND agent_name = ? AND alert_sent_at IS NULL')
    .run(ts, taskName, agentName).changes > 0
}

// --- Vector Search (Ollama + nomic-embed-text) ---

// Re-exported so nothing has to re-type the name: the failure message that
// tells the owner WHICH model to pull is built from this constant, so a fork
// that changes the model does not end up advising the wrong `ollama pull`. It
// LIVES in src/embedding-model.ts -- a leaf module -- so the setup wizard's
// pure-data registry can read it without importing the database.
export { EMBED_MODEL }

// Why an embedding attempt failed. `null` embedding alone cannot tell the
// owner what to DO -- "not reachable" and "model not pulled" need opposite
// answers, and until 2026-09-05 the dashboard called both of them "Ollama is
// not reachable" (kanban #134).
export type EmbedFailReason = 'unreachable' | 'model_missing' | 'error'

export interface EmbedAttempt {
  embedding: number[] | null
  /** null when the embedding succeeded. */
  reason: EmbedFailReason | null
  /** The actual message from the failing side -- never a guessed cause. */
  detail?: string
}

/** True when OLLAMA_URL points somewhere other than this machine. */
export function embeddingTargetIsRemote(url: string = OLLAMA_URL): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return !(host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0')
  } catch {
    return false
  }
}

// One embedding attempt, WITH the reason when it fails. The reason is read out
// of the actual response (status + body), never inferred from the fact that we
// got nothing back: a zero-length result and an unreachable server look
// identical from the caller's side, and that is exactly the confusion this
// function exists to remove.
export async function generateEmbeddingDetailed(text: string): Promise<EmbedAttempt> {
  let resp: Response
  try {
    resp = await fetch(`${OLLAMA_URL}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EMBED_MODEL, prompt: text.slice(0, 2000) }),
      signal: AbortSignal.timeout(TOOL_TIMEOUTS['ollama-embedding']),
    })
  } catch (err) {
    // Debug-level so it doesn't spam default INFO logs when Ollama isn't
    // running (the common case on most user machines). Enables "why does
    // hybrid search only return FTS results?" diagnostics without noise.
    logger.debug({ err, ollamaUrl: OLLAMA_URL }, 'Embedding generation failed (Ollama not reachable?)')
    return { embedding: null, reason: 'unreachable', detail: err instanceof Error ? err.message : String(err) }
  }

  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    // Ollama answers a missing model with 404 and "model 'x' not found, try
    // pulling it first". That is a one-command fix, not an outage.
    const missing = resp.status === 404 || /not found|pull/i.test(body)
    const detail = body.slice(0, 300) || `HTTP ${resp.status}`
    logger.debug({ status: resp.status, body: detail, ollamaUrl: OLLAMA_URL }, 'Embedding generation rejected')
    return { embedding: null, reason: missing ? 'model_missing' : 'error', detail }
  }

  try {
    const data = await resp.json() as { embedding?: number[]; error?: string }
    if (data.embedding && data.embedding.length > 0) return { embedding: data.embedding, reason: null }
    return { embedding: null, reason: 'error', detail: data.error || 'empty embedding' }
  } catch (err) {
    return { embedding: null, reason: 'error', detail: err instanceof Error ? err.message : String(err) }
  }
}

export async function generateEmbedding(text: string): Promise<number[] | null> {
  return (await generateEmbeddingDetailed(text)).embedding
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dotProduct = 0, normA = 0, normB = 0
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB))
}

function vectorSearch(agentId: string, queryEmbedding: number[], limit: number = 10): Memory[] {
  const rows = db.prepare(
    "SELECT * FROM memories WHERE embedding IS NOT NULL AND (agent_id = ? OR category = 'shared')"
  ).all(agentId) as Memory[]

  const scored = rows.map(m => {
    try {
      const emb = JSON.parse(m.embedding!) as number[]
      return { memory: m, score: cosineSimilarity(queryEmbedding, emb) }
    } catch {
      return { memory: m, score: 0 }
    }
  })

  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map(s => s.memory)
}

/** FTS hits at which the keyword search alone is trusted (no embedding request). */
export const HYBRID_FTS_ENOUGH = 3

export async function hybridSearch(agentId: string, query: string, limit: number = 10, meta?: { relaxed?: boolean }): Promise<Memory[]> {
  const k = 60 // RRF constant

  // FTS5 results. The relaxed flag is read HERE, synchronously, before the
  // embedding await lets another request run a search of its own (#413).
  const ftsResults = searchAgentMemories(agentId, query, limit * 2)
  const lastRelaxed = lastSearchRelaxed()
  if (meta) meta.relaxed = lastRelaxed

  // Vector results, only when the keyword search is thin (#776). An embedding
  // request wakes the embedding server (a model load on a CPU-only host), so
  // an FTS answer that already has enough hits does not pay for one.
  const ftsEnough = ftsResults.length >= HYBRID_FTS_ENOUGH && !lastRelaxed
  const queryEmbedding = ftsEnough ? null : await generateEmbedding(query)
  const vecResults = queryEmbedding ? vectorSearch(agentId, queryEmbedding, limit * 2) : []

  // Reciprocal Rank Fusion
  const scores: Map<number, number> = new Map()
  const byId: Map<number, Memory> = new Map()

  ftsResults.forEach((m, rank) => {
    scores.set(m.id, (scores.get(m.id) || 0) + 1 / (k + rank + 1))
    byId.set(m.id, m)
  })

  vecResults.forEach((m, rank) => {
    scores.set(m.id, (scores.get(m.id) || 0) + 1 / (k + rank + 1))
    byId.set(m.id, m)
  })

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1])
  return ranked.slice(0, limit).map(([id]) => byId.get(id)!)
}

// The cheap question, asked BEFORE a run that could take minutes: is the
// embedding server there at all, and does it have the model? An embedding
// request answers the same question, but on the expensive deadline
// (`ollama-embedding`, 90s x OLLAMA_EMBED_FAILFAST) -- a target that accepts
// the connection and then swallows the packets would keep the owner waiting
// ~4.5 minutes for "not reachable". The probe says it in ~3 seconds.
//
// It NEVER guesses. When /api/tags answers in a shape this code does not
// understand (no `models` array -- a proxy, a different server, a future
// version), the probe returns `unknown` and the run goes ahead: the real
// embedding request is then the authority on what is wrong. A probe that
// cannot see is not the same as a probe that saw nothing.
export type EmbedProbe =
  | { ok: true }
  | { ok: false; reason: 'unreachable' | 'model_missing'; detail: string }
  | { ok: 'unknown'; detail: string }

/** `nomic-embed-text` and `nomic-embed-text:latest` are the same model. */
function sameModel(a: string, b: string): boolean {
  return a.split(':')[0] === b.split(':')[0]
}

export async function probeEmbeddingTarget(url: string = OLLAMA_URL): Promise<EmbedProbe> {
  let resp: Response
  try {
    resp = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(TOOL_TIMEOUTS['ollama-probe']) })
  } catch (err) {
    // The server's own words, not our summary of them.
    return { ok: false, reason: 'unreachable', detail: err instanceof Error ? err.message : String(err) }
  }

  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    return { ok: false, reason: 'unreachable', detail: body.slice(0, 300) || `HTTP ${resp.status}` }
  }

  let data: { models?: unknown }
  try {
    data = await resp.json() as { models?: unknown }
  } catch (err) {
    return { ok: 'unknown', detail: err instanceof Error ? err.message : String(err) }
  }

  // No `models` key at all: something answered, but not something we can read.
  // Saying "the model is missing" here would be a guess about a server we do
  // not recognise.
  if (!Array.isArray(data.models)) return { ok: 'unknown', detail: 'no models[] in /api/tags' }

  const names = (data.models as { name?: unknown }[])
    .map(m => (typeof m?.name === 'string' ? m.name : ''))
    .filter(Boolean)
  if (names.some(n => sameModel(n, EMBED_MODEL))) return { ok: true }
  return { ok: false, reason: 'model_missing', detail: `${EMBED_MODEL} not in /api/tags (${names.length} model(s) there)` }
}

// Why the backfill ended. The four "zero" cases the dashboard used to collapse
// into one red message (kanban #134):
//   nothing_to_do -- every memory already has a vector. HEALTHY, not an error.
//   no_memories   -- there is not a single memory yet (fresh install). Healthy.
//   unreachable   -- no answer from OLLAMA_URL (not running, or not from here).
//   model_missing -- the server answers but the embedding model is not pulled.
export type BackfillReason = 'ok' | 'nothing_to_do' | 'no_memories' | 'unreachable' | 'model_missing' | 'error'

export interface BackfillResult {
  /** Memories in the database, regardless of vector state. */
  total: number
  /** Memories still without a vector when the run started. */
  candidates: number
  done: number
  failed: number
  reason: BackfillReason
  /** The failing side's own message. Empty when nothing failed. */
  detail?: string
  /** Which embedding server was asked -- so the message can name it. */
  target: string
  /** Which model was asked for -- so the message can name it instead of
   *  re-typing it in a translation file. */
  model: string
  /** True when that server is not on this machine. */
  remote: boolean
}

export type BackfillProgress = (done: number, candidates: number) => void

/**
 * The backfill itself, with the REASON it ended.
 *
 * `backfillEmbeddings()` below keeps the original number-returning shape, so
 * existing callers (and forks) compile unchanged -- kanban #134 must not turn
 * into a signature change everybody has to follow.
 */
export async function runEmbeddingBackfill(onProgress?: BackfillProgress): Promise<BackfillResult> {
  const target = OLLAMA_URL
  const remote = embeddingTargetIsRemote(target)
  const total = (db.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n
  const rows = db.prepare('SELECT id, content, keywords FROM memories WHERE embedding IS NULL').all() as { id: number; content: string; keywords: string | null }[]
  const base = { total, candidates: rows.length, target, remote, model: EMBED_MODEL }

  if (rows.length === 0) {
    // Zero candidates is the GOOD outcome, and it has two distinct shapes.
    // The DB alone decides this, so a healthy install with a stopped Ollama
    // still gets the healthy message -- there is genuinely nothing to do.
    return { ...base, done: 0, failed: 0, reason: total === 0 ? 'no_memories' : 'nothing_to_do' }
  }

  // There IS work: ask the server the cheap question first (kanban 11da9dcb).
  // `unknown` is not a verdict -- the run continues and the embedding request
  // itself decides.
  const probe = await probeEmbeddingTarget(target)
  if (probe.ok === false) {
    return { ...base, done: 0, failed: 0, reason: probe.reason, detail: probe.detail }
  }

  let done = 0
  let failed = 0
  let streak = 0
  let lastReason: EmbedFailReason | null = null
  let lastDetail = ''

  for (const row of rows) {
    const text = row.content + (row.keywords ? ' ' + row.keywords : '')
    const attempt = await generateEmbeddingDetailed(text)
    if (attempt.embedding) {
      db.prepare('UPDATE memories SET embedding = ? WHERE id = ?').run(JSON.stringify(attempt.embedding), row.id)
      done++
      streak = 0
      onProgress?.(done, rows.length)
    } else {
      failed++
      streak++
      lastReason = attempt.reason
      lastDetail = attempt.detail || ''
      // Fail fast. A successful run takes ~3.5 minutes for 138 memories
      // (measured 2026-08-15); with a dead server the same loop would sit
      // there for hours re-asking a question already answered.
      if (streak >= OLLAMA_EMBED_FAILFAST) break
    }
    // Small delay to not overwhelm Ollama
    await new Promise(r => setTimeout(r, 100))
  }

  const reason: BackfillReason = failed === 0 ? 'ok' : (lastReason ?? 'error')
  return { ...base, done, failed, reason, detail: lastDetail || undefined }
}

/** The pre-#134 shape: how many memories got a vector. Kept so callers that
 *  only ever wanted the number -- and any fork's own callers -- stay valid. */
export async function backfillEmbeddings(): Promise<number> {
  return (await runEmbeddingBackfill()).done
}

// --- Pending Channel Requests ---

export interface PendingChannelRequest {
  id: number
  agent: string
  channel_id: string
  channel_name: string | null
  user_id: string | null
  requested_at: number
  status: 'pending' | 'approved' | 'denied'
}

export function upsertChannelRequest(agent: string, channelId: string, userId?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sevenDaysAgo = now - 7 * 86400
  const existing = db.prepare(
    "SELECT id FROM pending_channel_requests WHERE agent = ? AND channel_id = ? AND (status = 'pending' OR (status = 'denied' AND COALESCE(resolved_at, requested_at) > ?))"
  ).get(agent, channelId, sevenDaysAgo)
  if (existing) return false
  db.prepare(
    'INSERT INTO pending_channel_requests (agent, channel_id, user_id, requested_at, status) VALUES (?, ?, ?, ?, ?)'
  ).run(agent, channelId, userId ?? null, now, 'pending')
  return true
}

export function listPendingChannelRequests(agent: string): PendingChannelRequest[] {
  return db.prepare(
    "SELECT * FROM pending_channel_requests WHERE agent = ? AND status = 'pending' ORDER BY requested_at DESC"
  ).all(agent) as PendingChannelRequest[]
}

export function updateChannelRequestStatus(id: number, status: 'approved' | 'denied'): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(
    'UPDATE pending_channel_requests SET status = ?, resolved_at = ? WHERE id = ? AND status = ?'
  ).run(status, now, id, 'pending').changes > 0
}

export function updateChannelRequestName(id: number, channelName: string): void {
  db.prepare('UPDATE pending_channel_requests SET channel_name = ? WHERE id = ?').run(channelName, id)
}

// --- Telegram History ---

export function saveTelegramMessage(
  chatId: string,
  messageId: string,
  direction: 'in' | 'out',
  text: string,
  userId?: string,
  ts?: number,
): void {
  const now = ts ?? Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT OR IGNORE INTO telegram_history (chat_id, message_id, user_id, direction, text, ts)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(chatId, messageId, userId ?? null, direction, text, now)
}

export interface TelegramHistoryRow {
  id: number
  chat_id: string
  message_id: string
  user_id: string | null
  direction: 'in' | 'out'
  text: string
  ts: number
}

export function getTelegramHistory(chatId: string, limit: number = 50): TelegramHistoryRow[] {
  return db.prepare(
    'SELECT * FROM telegram_history WHERE chat_id = ? ORDER BY ts DESC LIMIT ?'
  ).all(chatId, limit) as TelegramHistoryRow[]
}

// --- Idea Box ---

export interface IdeaBoxRow {
  id: string
  title: string
  description: string | null
  category: string
  status: 'new' | 'reviewed' | 'kanban' | 'rejected'
  source: string
  kanban_id: string | null
  impact: number | null
  effort: number | null
  archived_at?: number | null
  created_at: number
  updated_at: number
}

/** `archived`: false (default) = only live ideas, true = only the archive. */
export function listIdeas(opts?: { status?: string; category?: string; archived?: boolean }): IdeaBoxRow[] {
  let q = `SELECT * FROM idea_box WHERE archived_at IS ${opts?.archived ? 'NOT NULL' : 'NULL'}`
  const params: string[] = []
  if (opts?.status) { q += ' AND status = ?'; params.push(opts.status) }
  if (opts?.category) { q += ' AND category = ?'; params.push(opts.category) }
  q += ' ORDER BY created_at DESC'
  return db.prepare(q).all(...params) as IdeaBoxRow[]
}

export function createIdea(idea: Omit<IdeaBoxRow, 'created_at' | 'updated_at'>): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT INTO idea_box (id, title, description, category, status, source, kanban_id, impact, effort, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(idea.id, idea.title, idea.description ?? null, idea.category, idea.status, idea.source, idea.kanban_id ?? null, idea.impact ?? null, idea.effort ?? null, now, now)
}

export function updateIdea(id: string, patch: Partial<Pick<IdeaBoxRow, 'title' | 'description' | 'category' | 'status' | 'kanban_id' | 'impact' | 'effort'>>): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sets: string[] = ['updated_at = ?']
  const params: unknown[] = [now]
  if (patch.title !== undefined) { sets.push('title = ?'); params.push(patch.title) }
  if (patch.description !== undefined) { sets.push('description = ?'); params.push(patch.description) }
  if (patch.category !== undefined) { sets.push('category = ?'); params.push(patch.category) }
  if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status) }
  if (patch.kanban_id !== undefined) { sets.push('kanban_id = ?'); params.push(patch.kanban_id) }
  if (patch.impact !== undefined) { sets.push('impact = ?'); params.push(patch.impact) }
  if (patch.effort !== undefined) { sets.push('effort = ?'); params.push(patch.effort) }
  params.push(id)
  return db.prepare(`UPDATE idea_box SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0
}

export function deleteIdea(id: string): boolean {
  return db.prepare('DELETE FROM idea_box WHERE id = ?').run(id).changes > 0
}

/** #422: archive (true) or bring back (false). False when the idea does not exist. */
export function setIdeaArchived(id: string, archived: boolean): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare('UPDATE idea_box SET archived_at = ?, updated_at = ? WHERE id = ?')
    .run(archived ? now : null, now, id).changes > 0
}

export function listIdeaCategories(): string[] {
  return (db.prepare('SELECT DISTINCT category FROM idea_box ORDER BY category').all() as { category: string }[]).map(r => r.category)
}

// --- Idea Comments ---

export interface IdeaComment {
  id: number
  idea_id: string
  author: string
  content: string
  created_at: number
}

export function getIdeaComments(ideaId: string): IdeaComment[] {
  return db.prepare('SELECT * FROM idea_comments WHERE idea_id = ? ORDER BY created_at ASC').all(ideaId) as IdeaComment[]
}

export function addIdeaComment(ideaId: string, author: string, content: string): IdeaComment {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare(
    'INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES (?, ?, ?, ?)'
  ).run(ideaId, author, content, now)
  db.prepare('UPDATE idea_box SET updated_at = ? WHERE id = ?').run(now, ideaId)
  return { id: Number(info.lastInsertRowid), idea_id: ideaId, author, content, created_at: now }
}

// --- Idea Status Log ---

export interface IdeaStatusLogRow {
  id: number
  idea_id: string
  from_status: string | null
  to_status: string
  actor: string
  note: string | null
  created_at: number
}

export function logIdeaStatusChange(
  ideaId: string,
  fromStatus: string | null,
  toStatus: string,
  actor: string,
  note?: string,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO idea_status_log (idea_id, from_status, to_status, actor, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(ideaId, fromStatus ?? null, toStatus, actor, note ?? null, now)
}

export function getIdeaStatusLog(ideaId: string): IdeaStatusLogRow[] {
  return db.prepare('SELECT * FROM idea_status_log WHERE idea_id = ? ORDER BY created_at ASC').all(ideaId) as IdeaStatusLogRow[]
}

// Revert a promoted idea back to 'reviewed' when its kanban card is deleted or archived.
// Returns the idea id if a matching idea was found and reverted, null otherwise.
export function revertIdeaFromKanban(kanbanId: string): string | null {
  const idea = db.prepare("SELECT id, status FROM idea_box WHERE kanban_id = ? AND status = 'kanban'").get(kanbanId) as { id: string; status: string } | undefined
  if (!idea) return null
  const now = Math.floor(Date.now() / 1000)
  db.prepare("UPDATE idea_box SET status = 'reviewed', kanban_id = NULL, updated_at = ? WHERE id = ?").run(now, idea.id)
  logIdeaStatusChange(idea.id, 'kanban', 'reviewed', 'system', `Kanban card removed: ${kanbanId}`)
  return idea.id
}

// --- Tool Call Log ---

export function logToolCall(
  sessionId: string,
  toolName: string,
  inputSummary: string | null,
  success = true,
  agentId: string | null = null,
  traceId: string | null = null,
  durationMs: number | null = null,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO tool_call_log (session_id, tool_name, input_summary, success, created_at, agent_id, trace_id, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(sessionId, toolName, inputSummary, success ? 1 : 0, now, agentId, traceId, durationMs)
}

export interface ToolCallLogRow {
  id: number
  session_id: string
  tool_name: string
  input_summary: string | null
  success: number
  created_at: number
  agent_id: string | null
  trace_id: string | null
  duration_ms: number | null
}

export interface WorkflowCandidate {
  session_id: string
  tool_calls: ToolCallLogRow[]
  start_ts: number
  end_ts: number
  duration_minutes: number
}

export function getRecentToolCalls(sinceSecs: number): ToolCallLogRow[] {
  const cutoff = Math.floor(Date.now() / 1000) - sinceSecs
  return db.prepare('SELECT * FROM tool_call_log WHERE created_at >= ? ORDER BY created_at ASC').all(cutoff) as ToolCallLogRow[]
}

export function analyzeWorkflowCandidates(sinceSecs = 3600, minToolCalls = 5, gapSecs = 300): WorkflowCandidate[] {
  const calls = getRecentToolCalls(sinceSecs)
  if (calls.length === 0) return []

  // Group by session_id, then split by time gaps > gapSecs
  const bySession: Map<string, ToolCallLogRow[]> = new Map()
  for (const c of calls) {
    if (!bySession.has(c.session_id)) bySession.set(c.session_id, [])
    bySession.get(c.session_id)!.push(c)
  }

  const candidates: WorkflowCandidate[] = []
  for (const [sessionId, sessionCalls] of bySession) {
    // Split into chunks by time gap
    const chunks: ToolCallLogRow[][] = []
    let current: ToolCallLogRow[] = [sessionCalls[0]]
    for (let i = 1; i < sessionCalls.length; i++) {
      if (sessionCalls[i].created_at - sessionCalls[i - 1].created_at > gapSecs) {
        chunks.push(current)
        current = []
      }
      current.push(sessionCalls[i])
    }
    chunks.push(current)

    for (const chunk of chunks) {
      if (chunk.length >= minToolCalls) {
        candidates.push({
          session_id: sessionId,
          tool_calls: chunk,
          start_ts: chunk[0].created_at,
          end_ts: chunk[chunk.length - 1].created_at,
          duration_minutes: Math.round((chunk[chunk.length - 1].created_at - chunk[0].created_at) / 60),
        })
      }
    }
  }

  return candidates
}

export function pruneToolCallLog(olderThanSecs = 86400): void {
  const cutoff = Math.floor(Date.now() / 1000) - olderThanSecs
  db.prepare('DELETE FROM tool_call_log WHERE created_at < ?').run(cutoff)
}

// --- Skill Usage Log ---

export interface SkillUsageRow {
  id: number
  agent_id: string
  skill_name: string
  trigger_type: 'tool_call' | 'skill_read'
  session_id: string | null
  created_at: number
}

export interface SkillUsageStatRow {
  skill_name: string
  call_count: number
  read_count: number
  total_count: number
  agent_count: number
  last_used_at: number
}

export function logSkillUsage(
  agentId: string,
  skillName: string,
  triggerType: 'tool_call' | 'skill_read',
  sessionId?: string | null,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO skill_usage (agent_id, skill_name, trigger_type, session_id, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(agentId, skillName, triggerType, sessionId ?? null, now)
}

export function getSkillUsageRows(opts: {
  since?: number
  agentId?: string
  skillName?: string
  limit?: number
}): SkillUsageRow[] {
  const { since, agentId, skillName, limit = 500 } = opts
  const cutoff = since ? Math.floor(Date.now() / 1000) - since : 0
  const conditions: string[] = ['created_at >= ?']
  const params: unknown[] = [cutoff]
  if (agentId) { conditions.push('agent_id = ?'); params.push(agentId) }
  if (skillName) { conditions.push('skill_name = ?'); params.push(skillName) }
  params.push(limit)
  return db.prepare(
    `SELECT * FROM skill_usage WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ?`,
  ).all(...params) as SkillUsageRow[]
}

export function getSkillUsageStats(sinceSecs?: number): SkillUsageStatRow[] {
  const cutoff = sinceSecs ? Math.floor(Date.now() / 1000) - sinceSecs : 0
  return db.prepare(`
    SELECT
      skill_name,
      SUM(CASE WHEN trigger_type = 'tool_call' THEN 1 ELSE 0 END) AS call_count,
      SUM(CASE WHEN trigger_type = 'skill_read' THEN 1 ELSE 0 END) AS read_count,
      COUNT(*) AS total_count,
      COUNT(DISTINCT agent_id) AS agent_count,
      MAX(created_at) AS last_used_at
    FROM skill_usage
    WHERE created_at >= ?
    GROUP BY skill_name
    ORDER BY total_count DESC
  `).all(cutoff) as SkillUsageStatRow[]
}

// --- Config Change Log ---
// Pass null for oldValue/newValue when the registry entry is secret:true --
// this keeps secret values out of the audit trail entirely rather than
// relying on a UI to not display them.
export function logConfigChange(
  key: string,
  oldValue: string | number | null,
  newValue: string | number | null,
  actor: string,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO config_change_log (key, old_value, new_value, actor, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(key, oldValue === null ? null : String(oldValue), newValue === null ? null : String(newValue), actor, now)
}

export interface ConfigChangeLogRow {
  id: number
  key: string
  old_value: string | null
  new_value: string | null
  actor: string
  created_at: number
}

/**
 * Mikor valtozott utoljara ez a beallitas (ms), vagy null, ha sosem.
 *
 * A sarga "ujraindulas utan lep eletbe" jelveny ebbol tudja megmondani, hogy a
 * valtozas a cel-folyamat INDULASA elott vagy utan tortent -- a puszta
 * ertek-osszehasonlitas erre nem kepes, mert az csak a vezerlopult sajat
 * boot-erteket ismeri (lasd src/settings-restart-pending.ts).
 *
 * A naplo csak a feluleten at vegzett mentest latja; kezzel szerkesztett .env
 * eseten null a valasz, es a hivo a regi, ertek-alapu osszehasonlitasra esik
 * vissza.
 */
export function getLastConfigChangeAt(key: string): number | null {
  const row = db.prepare(
    'SELECT created_at FROM config_change_log WHERE key = ? ORDER BY created_at DESC, id DESC LIMIT 1',
  ).get(key) as { created_at: number } | undefined
  if (!row || !Number.isFinite(row.created_at)) return null
  return row.created_at * 1000
}

/**
 * Milyen ertek volt ervenyben `atMs` pillanataban? (null = nem tudjuk)
 *
 * Ket iranybol probaljuk, mert a naplo mindket oldalt tarolja:
 *   1. a legutolso valtozas AZELOTT -> annak a `new_value`-ja;
 *   2. ha azelott nincs bejegyzes, az elso valtozas AZUTAN -> annak az
 *      `old_value`-ja, hiszen az eppen a valtozas elotti allapot.
 *
 * Ettol lesz kezelheto a "atallitottam, majd visszaallitottam" eset: ket
 * naplo-bejegyzes keletkezik, de a futo folyamat erteke vegul ugyanaz, tehat
 * nincs teendo. Puszta idobelyeg-osszehasonlitassal ez orokre sarga maradna.
 */
export function getConfigValueAt(key: string, atMs: number): string | null {
  const at = Math.floor(atMs / 1000)
  const before = db.prepare(
    'SELECT new_value FROM config_change_log WHERE key = ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT 1',
  ).get(key, at) as { new_value: string | null } | undefined
  if (before) return before.new_value
  const after = db.prepare(
    'SELECT old_value FROM config_change_log WHERE key = ? AND created_at > ? ORDER BY created_at ASC, id ASC LIMIT 1',
  ).get(key, at) as { old_value: string | null } | undefined
  if (after) return after.old_value
  return null
}

export function getRecentConfigChanges(limit = 200): ConfigChangeLogRow[] {
  // id DESC as a tiebreaker: created_at has 1-second resolution, so two
  // saves in the same second would otherwise sort arbitrarily.
  return db.prepare('SELECT * FROM config_change_log ORDER BY created_at DESC, id DESC LIMIT ?').all(limit) as ConfigChangeLogRow[]
}

// --- Store File Audit ---

export interface StoreFileAuditRow {
  id: number
  rel_path: string
  event_type: string
  is_sensitive: number
  file_size: number | null
  agent: string | null
  created_at: number
}

export function logStoreFileEvent(
  relPath: string,
  eventType: string,
  isSensitive: number,
  fileSize: number | null,
  agent: string | null = null,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO store_file_audit (rel_path, event_type, is_sensitive, file_size, agent, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(relPath, eventType, isSensitive, fileSize, agent, now)
}

export function getRecentStoreFileEvents(limit = 200): StoreFileAuditRow[] {
  return db.prepare('SELECT * FROM store_file_audit ORDER BY created_at DESC, id DESC LIMIT ?').all(limit) as StoreFileAuditRow[]
}

// --- Unified Audit Log Query ---

export type AuditSource = 'config' | 'idea' | 'store' | 'diary'

export interface AuditLogEntry {
  id: number
  source: AuditSource
  created_at: number
  actor?: string
  // config
  key?: string
  old_value?: string | null
  new_value?: string | null
  // idea
  idea_id?: string
  from_status?: string | null
  to_status?: string
  note?: string | null
  // store
  rel_path?: string
  event_type?: string
  is_sensitive?: number
  file_size?: number | null
  // diary (daily_logs + memories)
  agent_id?: string
  content?: string
  category?: string
  keywords?: string
  entry_type?: 'log' | 'memory'
}

export function queryAuditLog(opts: {
  sources: AuditSource[]
  from?: number
  to?: number
  q?: string
  agent?: string
  limit: number
}): AuditLogEntry[] {
  const { sources, from, to, q, agent, limit } = opts
  const all: AuditSource[] = ['config', 'idea', 'store', 'diary']
  const active = sources.length > 0 ? sources : all

  const parts: AuditLogEntry[] = []

  if (active.includes('config')) {
    let sql = 'SELECT id, key, old_value, new_value, actor, created_at FROM config_change_log WHERE 1=1'
    const params: unknown[] = []
    if (from) { sql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { sql += ' AND created_at <= ?'; params.push(to) }
    if (q)    { sql += ' AND (key LIKE ? OR old_value LIKE ? OR new_value LIKE ? OR actor LIKE ?)'; const p = `%${q}%`; params.push(p, p, p, p) }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; params.push(limit)
    const rows = db.prepare(sql).all(...params) as ConfigChangeLogRow[]
    for (const r of rows) parts.push({ ...r, source: 'config' })
  }

  if (active.includes('idea')) {
    let sql = 'SELECT id, idea_id, from_status, to_status, actor, note, created_at FROM idea_status_log WHERE 1=1'
    const params: unknown[] = []
    if (from) { sql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { sql += ' AND created_at <= ?'; params.push(to) }
    if (q)    { sql += ' AND (idea_id LIKE ? OR to_status LIKE ? OR note LIKE ? OR actor LIKE ?)'; const p = `%${q}%`; params.push(p, p, p, p) }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; params.push(limit)
    const rows = db.prepare(sql).all(...params) as Array<{ id: number; idea_id: string; from_status: string | null; to_status: string; actor: string; note: string | null; created_at: number }>
    for (const r of rows) parts.push({ ...r, source: 'idea' })
  }

  if (active.includes('store')) {
    let sql = 'SELECT id, rel_path, event_type, is_sensitive, file_size, agent, created_at FROM store_file_audit WHERE 1=1'
    const params: unknown[] = []
    if (from) { sql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { sql += ' AND created_at <= ?'; params.push(to) }
    if (agent) { sql += ' AND agent = ?'; params.push(agent) }
    if (q)    { sql += ' AND (rel_path LIKE ? OR agent LIKE ?)'; const p = `%${q}%`; params.push(p, p) }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; params.push(limit)
    const rows = db.prepare(sql).all(...params) as StoreFileAuditRow[]
    for (const r of rows) parts.push({ ...r, source: 'store' })
  }

  if (active.includes('diary')) {
    // daily_logs
    let logSql = 'SELECT id, agent_id, content, created_at FROM daily_logs WHERE 1=1'
    const logParams: unknown[] = []
    if (from)  { logSql += ' AND created_at >= ?'; logParams.push(from) }
    if (to)    { logSql += ' AND created_at <= ?'; logParams.push(to) }
    if (agent) { logSql += ' AND agent_id = ?'; logParams.push(agent) }
    if (q)     { logSql += " AND content LIKE ? ESCAPE '\\'"; logParams.push(`%${escapeLike(q)}%`) }
    logSql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; logParams.push(limit)
    const logRows = db.prepare(logSql).all(...logParams) as Array<{ id: number; agent_id: string; content: string; created_at: number }>
    for (const r of logRows) parts.push({ id: r.id, source: 'diary', created_at: r.created_at, agent_id: r.agent_id, content: r.content, entry_type: 'log' })

    // memories
    let memSql = 'SELECT id, agent_id, content, category, keywords, created_at FROM memories WHERE 1=1'
    const memParams: unknown[] = []
    if (from)  { memSql += ' AND created_at >= ?'; memParams.push(from) }
    if (to)    { memSql += ' AND created_at <= ?'; memParams.push(to) }
    if (agent) { memSql += ' AND agent_id = ?'; memParams.push(agent) }
    if (q)     { memSql += " AND (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\')"; memParams.push(`%${escapeLike(q)}%`, `%${escapeLike(q)}%`) }
    memSql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; memParams.push(limit)
    const memRows = db.prepare(memSql).all(...memParams) as Array<{ id: number; agent_id: string; content: string; category: string; keywords: string | null; created_at: number }>
    for (const r of memRows) parts.push({ id: r.id, source: 'diary', created_at: r.created_at, agent_id: r.agent_id, content: r.content, category: r.category, keywords: r.keywords ?? undefined, entry_type: 'memory' })
  }

  // Merge and sort by created_at DESC, then id DESC as tiebreaker
  parts.sort((a, b) => b.created_at - a.created_at || (b.id ?? 0) - (a.id ?? 0))
  return parts.slice(0, limit)
}

// Prune all three audit tables to AUDIT_LOG_RETENTION_DAYS. Called from the
// daily decay sweep so old entries do not accumulate indefinitely.
export function pruneAuditLogs(): void {
  const retentionDays = Number(getEffectiveSettingValue('AUDIT_LOG_RETENTION_DAYS'))
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  db.prepare('DELETE FROM config_change_log WHERE created_at < ?').run(cutoff)
  db.prepare('DELETE FROM idea_status_log WHERE created_at < ?').run(cutoff)
  db.prepare('DELETE FROM store_file_audit WHERE created_at < ?').run(cutoff)
}

// Prune token_usage rows older than TOKEN_USAGE_RETENTION_DAYS. The table is the
// main DB-growth driver (one row per inbound token-log event); without this it
// grows unbounded. Called from the daily decay sweep. `timestamp` is unix
// SECONDS. Returns the number of rows removed (for logging).
export function pruneTokenUsage(): number {
  const retentionDays = Number(getEffectiveSettingValue('TOKEN_USAGE_RETENTION_DAYS'))
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  const info = db.prepare('DELETE FROM token_usage WHERE timestamp < ?').run(cutoff)
  return info.changes
}

// #419 (rebuilt from upstream e45e4d87 / HBDBKUSZOB823): is the daily
// token_usage prune keeping up? Rows below `now - retention` are deleted, so
// the oldest surviving row's overshoot past that cutoff IS the time since the
// last successful sweep -- no separate bookkeeping to go stale. The tolerance
// is two sweep cycles (one late sweep is jitter, two is a stopped sweep).
// 'empty' = no rows yet (fresh install): neither healthy nor broken.
export const DECAY_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000
export const TOKEN_PRUNE_OLDEST_SQL = 'SELECT MIN(timestamp) AS oldest FROM token_usage'
export const TOKEN_PRUNE_TOLERANCE_CYCLES = 2

export interface TokenPruneLag {
  state: 'ok' | 'stale' | 'empty'
  retention_days: number
  tolerance_hours: number
  /** Hours the oldest row overshoots the cutoff = time since the last sweep. */
  lag_hours: number | null
  oldest_age_days: number | null
}

export function classifyTokenPruneLag(
  oldestTimestamp: number | null,
  retentionDays: number,
  nowSeconds: number,
  toleranceHours: number,
): TokenPruneLag {
  if (oldestTimestamp == null) {
    return { state: 'empty', retention_days: retentionDays, tolerance_hours: toleranceHours, lag_hours: null, oldest_age_days: null }
  }
  const ageSeconds = nowSeconds - oldestTimestamp
  const lagHours = (ageSeconds - retentionDays * 86400) / 3600
  return {
    // A negative lag (nothing aged past the cutoff yet) is healthy.
    state: lagHours > toleranceHours ? 'stale' : 'ok',
    retention_days: retentionDays,
    tolerance_hours: toleranceHours,
    lag_hours: Math.round(lagHours * 100) / 100,
    oldest_age_days: Math.round((ageSeconds / 86400) * 100) / 100,
  }
}

export function getTokenPruneLag(): TokenPruneLag {
  const row = db.prepare(TOKEN_PRUNE_OLDEST_SQL).get() as { oldest: number | null } | undefined
  return classifyTokenPruneLag(
    row?.oldest ?? null,
    Number(getEffectiveSettingValue('TOKEN_USAGE_RETENTION_DAYS')),
    Math.floor(Date.now() / 1000),
    (TOKEN_PRUNE_TOLERANCE_CYCLES * DECAY_SWEEP_INTERVAL_MS) / 3_600_000,
  )
}

// Retention window for one of the opt-in prunes below, or null when the owner
// has not switched it on. These four tables (conversation_log, otel_spans,
// agent_messages, tool_call_log) keep everything by default: 0 means "keep
// forever", and so does a value that does not parse to a positive integer
// (an empty .env entry, a hand-edited override). Deleting history on an
// install whose owner never asked for it is the one failure mode here that
// cannot be undone, so anything other than a positive day count is a no-op.
function optInRetentionDays(key: string): number | null {
  const days = Number(getEffectiveSettingValue(key))
  return Number.isFinite(days) && days > 0 ? days : null
}

// Prune conversation_log rows older than CONVERSATION_LOG_RETENTION_DAYS.
// Opt-in: 0 / unset keeps everything (see optInRetentionDays).
// `created_at` is unix SECONDS. Served by idx_convlog_created.
export function pruneConversationLog(): number {
  const retentionDays = optInRetentionDays('CONVERSATION_LOG_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  return db.prepare('DELETE FROM conversation_log WHERE created_at < ?').run(cutoff).changes
}

// Prune otel_spans older than OTEL_SPAN_RETENTION_DAYS (opt-in, 0 = keep
// forever). `start_ms` is unix
// MILLISECONDS (unlike every other table here, which uses seconds). Spans still
// marked 'running' are pruned too: a span that never got an end_ms within the
// retention window is not in flight, it is a leaked row from a crashed process.
export function pruneOtelSpans(): number {
  const retentionDays = optInRetentionDays('OTEL_SPAN_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoffMs = Date.now() - retentionDays * 86400 * 1000
  return db.prepare('DELETE FROM otel_spans WHERE start_ms < ?').run(cutoffMs).changes
}

// Prune settled agent_messages older than AGENT_MESSAGE_RETENTION_DAYS
// (opt-in, 0 = keep forever).
// Deliberately limited to 'done' and 'failed': a 'pending' or 'delivered' row
// that is still around after weeks means delivery or processing got stuck, and
// silently deleting it would erase the only evidence of that. Stuck rows are a
// signal, not garbage -- they stay until someone looks at them.
export function pruneAgentMessages(): number {
  const retentionDays = optInRetentionDays('AGENT_MESSAGE_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  // #1057 / #1070: a message that a parallel hand-out part points at is kept (the guard trigger would abort the
  // whole DELETE otherwise). Without the hand-out table the statement is the original one.
  const hasSplit = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'split_parts'").get() !== undefined
  return db
    .prepare(
      hasSplit
        ? "DELETE FROM agent_messages WHERE created_at < ? AND status IN ('done','failed') AND NOT EXISTS (SELECT 1 FROM split_parts p WHERE p.message_id = agent_messages.id)"
        : "DELETE FROM agent_messages WHERE created_at < ? AND status IN ('done','failed')",
    )
    .run(cutoff)
    .changes
}

// Prune tool_call_log to TOOL_CALL_LOG_RETENTION_DAYS (opt-in, 0 = keep
// forever). Thin wrapper over
// pruneToolCallLog() so the daily sweep reads the configured retention instead
// of that function's 24-hour call-site default (which the dashboard endpoint
// still uses for an explicit manual purge).
export function pruneToolCallLogRetention(): number {
  const retentionDays = optInRetentionDays('TOOL_CALL_LOG_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  return db.prepare('DELETE FROM tool_call_log WHERE created_at < ?').run(cutoff).changes
}

/** Fraction of the DB that must be free pages before a VACUUM is worth it. */
const VACUUM_FREE_RATIO = 0.2
/** Below this many free pages a VACUUM cannot reclaim anything meaningful. */
const VACUUM_MIN_FREE_PAGES = 1000

export interface CompactResult {
  /** WAL frames still in the log after the checkpoint (0 means fully drained). */
  walFramesLeft: number
  /** True when the checkpoint could not run because a reader/writer held the DB. */
  checkpointBusy: boolean
  vacuumed: boolean
  freePagesBefore: number
}

// Drain the WAL and, when the file has enough dead space to be worth it, VACUUM.
//
// Without an explicit checkpoint the WAL only auto-truncates on the last
// connection closing, which for a long-running daemon is "never" -- the sidecar
// then grows past the DB itself. TRUNCATE both applies the frames and shrinks
// the file back to zero.
//
// VACUUM is gated on free-page ratio because it rewrites the whole DB under an
// exclusive lock; running it daily on a healthy file is pure I/O for no gain.
// Both steps tolerate SQLITE_BUSY: another connection is mid-write, and the
// next daily sweep will get it.
export function checkpointAndCompact(): CompactResult {
  const result: CompactResult = { walFramesLeft: -1, checkpointBusy: false, vacuumed: false, freePagesBefore: 0 }

  try {
    // better-sqlite3 returns [{ busy, log, checkpointed }] for wal_checkpoint.
    const rows = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number; log: number; checkpointed: number }>
    const row = rows?.[0]
    if (row) {
      result.checkpointBusy = row.busy === 1
      result.walFramesLeft = row.log
    }
  } catch (err) {
    result.checkpointBusy = true
    logger.warn({ err }, 'WAL checkpoint sikertelen, a kovetkezo sweep ujraprobalja')
  }

  try {
    const freePages = Number((db.pragma('freelist_count', { simple: true }) as number) ?? 0)
    const totalPages = Number((db.pragma('page_count', { simple: true }) as number) ?? 0)
    result.freePagesBefore = freePages
    if (freePages >= VACUUM_MIN_FREE_PAGES && totalPages > 0 && freePages / totalPages >= VACUUM_FREE_RATIO) {
      db.exec('VACUUM')
      result.vacuumed = true
    }
  } catch (err) {
    logger.warn({ err }, 'VACUUM sikertelen, a kovetkezo sweep ujraprobalja')
  }

  return result
}

// --- Vault SSH Keys (shared key pool) ---
// Each key is independent of any server -- one key may be assigned to many
// servers. The private key blob lives in the AES-256-GCM vault (vault.ts);
// only its id (vault_key_id) is stored here. public_key and fingerprint are
// safe to surface in the API; the private key never leaves the backend.

export interface VaultSshKey {
  id: string
  label: string
  username: string
  vault_key_id: string
  public_key: string
  fingerprint: string
  key_type: string
  created_at: number
}

export function listVaultSshKeys(): VaultSshKey[] {
  return db.prepare('SELECT * FROM vault_ssh_keys ORDER BY label ASC').all() as VaultSshKey[]
}

export function getVaultSshKey(id: string): VaultSshKey | undefined {
  return db.prepare('SELECT * FROM vault_ssh_keys WHERE id = ?').get(id) as VaultSshKey | undefined
}

export function createVaultSshKey(key: Pick<VaultSshKey, 'id' | 'label' | 'username' | 'vault_key_id' | 'public_key' | 'fingerprint' | 'key_type'>): VaultSshKey {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT INTO vault_ssh_keys (id, label, username, vault_key_id, public_key, fingerprint, key_type, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(key.id, key.label, key.username, key.vault_key_id, key.public_key, key.fingerprint, key.key_type, now)
  return { ...key, created_at: now }
}

// Unassign the key from all servers, then delete it. Returns the count of
// servers that were unassigned so callers can surface that in the response.
export function deleteVaultSshKey(id: string): { deleted: boolean; unassigned: number } {
  return db.transaction(() => {
    const unassigned = db.prepare(
      'UPDATE vault_ssh_servers SET ssh_key_id = NULL, updated_at = ? WHERE ssh_key_id = ?'
    ).run(Math.floor(Date.now() / 1000), id).changes
    const deleted = db.prepare('DELETE FROM vault_ssh_keys WHERE id = ?').run(id).changes > 0
    return { deleted, unassigned }
  })()
}

// --- Vault SSH Servers ---
// Stores server metadata. The ssh_key_id FK points to vault_ssh_keys (nullable;
// null = no key assigned = keyStatus "missing"). Legacy per-server key columns
// (vault_key_id, key_type, fingerprint, key_expires_at) have been removed via
// DROP COLUMN migration above.

export interface VaultSshServer {
  id: string
  name: string
  host: string
  port: number
  username: string
  ssh_key_id: string | null
  description: string | null
  created_at: number
  updated_at: number
}

export type SshKeyStatus = 'ok' | 'missing'

export function computeSshKeyStatus(server: VaultSshServer): SshKeyStatus {
  return server.ssh_key_id ? 'ok' : 'missing'
}

export function listVaultSshServers(): VaultSshServer[] {
  return db.prepare('SELECT * FROM vault_ssh_servers ORDER BY name ASC').all() as VaultSshServer[]
}

export function getVaultSshServer(id: string): VaultSshServer | undefined {
  return db.prepare('SELECT * FROM vault_ssh_servers WHERE id = ?').get(id) as VaultSshServer | undefined
}

export function createVaultSshServer(server: Pick<VaultSshServer, 'id' | 'name' | 'host' | 'port' | 'username' | 'description'>): VaultSshServer {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT INTO vault_ssh_servers (id, name, host, port, username, description, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(server.id, server.name, server.host, server.port, server.username, server.description ?? null, now, now)
  return { ...server, ssh_key_id: null, created_at: now, updated_at: now }
}

export function updateVaultSshServer(id: string, patch: Partial<Pick<VaultSshServer, 'name' | 'host' | 'port' | 'username' | 'ssh_key_id' | 'description'>>): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sets: string[] = ['updated_at = ?']
  const params: unknown[] = [now]
  if (patch.name !== undefined)        { sets.push('name = ?');        params.push(patch.name) }
  if (patch.host !== undefined)        { sets.push('host = ?');        params.push(patch.host) }
  if (patch.port !== undefined)        { sets.push('port = ?');        params.push(patch.port) }
  if (patch.username !== undefined)    { sets.push('username = ?');    params.push(patch.username) }
  if (patch.ssh_key_id !== undefined)  { sets.push('ssh_key_id = ?'); params.push(patch.ssh_key_id) }
  if (patch.description !== undefined) { sets.push('description = ?'); params.push(patch.description) }
  params.push(id)
  return db.prepare(`UPDATE vault_ssh_servers SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0
}

export function deleteVaultSshServer(id: string): boolean {
  return db.prepare('DELETE FROM vault_ssh_servers WHERE id = ?').run(id).changes > 0
}

// --- Approvals (HITL) ---

export interface Approval {
  id: string
  agent_id: string
  category: string
  action_description: string
  action_payload: string | null
  status: 'pending' | 'approved' | 'rejected' | 'timeout' | 'withdrawn'
  timeout_at: number | null
  telegram_message_id: number | null
  requested_at: number
  resolved_at: number | null
  resolved_by: string | null
  resolution_reason: string | null
}

export function createApproval(params: {
  id: string
  agent_id: string
  category: string
  action_description: string
  action_payload?: string | null
  timeout_at?: number | null
}): Approval {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(`
    INSERT INTO approvals (id, agent_id, category, action_description, action_payload, timeout_at, requested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.id,
    params.agent_id,
    params.category,
    params.action_description,
    params.action_payload ?? null,
    params.timeout_at ?? null,
    now,
  )
  return {
    id: params.id,
    agent_id: params.agent_id,
    category: params.category,
    action_description: params.action_description,
    action_payload: params.action_payload ?? null,
    status: 'pending',
    timeout_at: params.timeout_at ?? null,
    telegram_message_id: null,
    requested_at: now,
    resolved_at: null,
    resolved_by: null,
    resolution_reason: null,
  }
}

export function getApproval(id: string): Approval | undefined {
  return db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Approval | undefined
}

/**
 * Pending approvals, newest first -- the set a "does this card already have one
 * open?" check has to look through. Kept as a plain listing rather than a
 * card-id query because the card reference lives in two shapes (the
 * action_payload JSON and a bare id in the text); matching them is
 * approvalCardId's job in kanban-related.ts, and it should stay in one place.
 */
export function listPendingApprovals(): Approval[] {
  return db
    .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY requested_at DESC")
    .all() as Approval[]
}

/**
 * Replace the text of an approval that is still pending.
 *
 * Used when a card is moved to waiting (which raises an approval by itself, so
 * one always exists) and the agent then files its own properly written request
 * for the same card: the better description wins, instead of Boss getting two
 * rows to decide about the same work.
 */
export function updateApprovalDescription(id: string, actionDescription: string, actionPayload?: string | null): boolean {
  return db.prepare(`
    UPDATE approvals
       SET action_description = ?,
           action_payload = COALESCE(?, action_payload)
     WHERE id = ? AND status = 'pending'
  `).run(actionDescription, actionPayload ?? null, id).changes > 0
}

export function resolveApproval(id: string, status: 'approved' | 'rejected' | 'timeout' | 'withdrawn', resolvedBy: string, telegramMessageId?: number | null, resolutionReason?: string | null): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(`
    UPDATE approvals
    SET status = ?, resolved_at = ?, resolved_by = ?,
        telegram_message_id = COALESCE(?, telegram_message_id),
        resolution_reason = ?
    WHERE id = ? AND status = 'pending'
  `).run(status, now, resolvedBy, telegramMessageId ?? null, resolutionReason ?? null, id).changes > 0
}

// #430: an approved decision that the owner takes back ("Visszavonás" on the
// Approvals page). The row keeps its history in resolution_reason and becomes
// 'withdrawn'; only an 'approved' row can be taken back, so a double click or a
// race with another tab changes nothing the second time.
export function markApprovalDecisionUndone(id: string, undoneBy: string, reason: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(`
    UPDATE approvals SET status = 'withdrawn', resolved_at = ?, resolved_by = ?, resolution_reason = ?
    WHERE id = ? AND status = 'approved'
  `).run(now, undoneBy, reason, id).changes > 0
}

export function listApprovals(opts: {
  agent_id?: string
  category?: string
  status?: string
  limit?: number
}): Approval[] {
  const conditions: string[] = []
  const params: unknown[] = []
  if (opts.agent_id) { conditions.push('agent_id = ?'); params.push(opts.agent_id) }
  if (opts.category) { conditions.push('category = ?'); params.push(opts.category) }
  if (opts.status) { conditions.push('status = ?'); params.push(opts.status) }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const limit = Math.min(opts.limit ?? 100, 500)
  params.push(limit)
  // A DONTOTT sorokat a DONTES ideje szerint rendezzuk (legfrissebb dontes
  // felul), hogy a tulajdonos epp meghozott dontese a lista tetejere kerul.
  // A pending soroknak nincs resolved_at-juk -> a COALESCE az erkezes idejere
  // esik vissza, tehat a varakozo lista sorrendje valtozatlan marad.
  // (Boss, 2026-09-27: "amit en a jovahagyasok alatt kattintok az mindig
  // legfelulre kerul".)
  return db.prepare(`SELECT * FROM approvals ${where} ORDER BY COALESCE(resolved_at, requested_at) DESC, rowid DESC LIMIT ?`).all(...params) as Approval[]
}

// #943: cheap change marker of the approved kanban_done rows (one indexed-size aggregate over < 1000 rows),
// so a caller can reuse an expensive derived pool until a row is added, undone or re-decided.
export function approvedKanbanDoneFingerprint(): string {
  const r = db.prepare("SELECT COUNT(*) AS c, MAX(resolved_at) AS m, MAX(rowid) AS r FROM approvals WHERE category = 'kanban_done' AND status = 'approved'").get() as { c: number; m: number | null; r: number | null }
  return `${r.c}:${r.m}:${r.r}`
}

// Stamp trace context onto an agent_messages row that was created without one.
// Called by the message-router tick BEFORE delivery so the span is stamped
// exactly once (pending rows only -- delivered/done rows are already closed).
export function stampMessageTrace(
  id: number,
  traceId: string,
  spanId: string,
  parentSpanId: string | null,
): boolean {
  return db.prepare(`
    UPDATE agent_messages
       SET trace_id = ?, span_id = ?, parent_span_id = ?
     WHERE id = ? AND status = 'pending' AND trace_id IS NULL
  `).run(traceId, spanId, parentSpanId, id).changes > 0
}

export interface ApprovalVerification {
  id: string
  approval_id: string
  agent: string
  /** 'noresponse' = the task was delivered and the agent never reported back
   *  (provider error, dead model, or it just answered in chat without calling
   *  the endpoint). It is NOT a verdict on the change under review. */
  status: 'pending' | 'pass' | 'fail' | 'noresponse'
  /** What was asked of the agent: a read-only review, or a repair.
   *  Old rows read back as 'verify' (column default), which is what they were. */
  mode: 'verify' | 'fix'
  report: string | null
  requested_at: number
  resolved_at: number | null
  reminded_at: number | null
  /** Nudges already sent for this row. The sweep escalates on it and then
   *  stops, so a silent-but-idle agent is not messaged for four hours. */
  reminder_count: number
}

// One row per (approval, agent). Dispatching a second verification to an
// agent that already has a row for this approval REPLACES it (fresh
// 'pending' state) rather than duplicating -- re-running a check should not
// leave a stale pass/fail sitting next to the new pending one.
export function createOrResetApprovalVerification(
  approvalId: string,
  agent: string,
  mode: 'verify' | 'fix' = 'verify',
): ApprovalVerification {
  const id = `${approvalId}:${agent}`
  const now = Math.floor(Date.now() / 1000)
  // The mode is part of the RESET too: re-dispatching the same agent as a
  // fixer must not leave the row claiming it was a read-only review. So is
  // reminder_count: a re-dispatch is a NEW task, and it must not inherit an
  // exhausted nudge budget from the previous round -- that would hand it a
  // task and then never remind it.
  db.prepare(`
    INSERT INTO approval_verifications (id, approval_id, agent, status, mode, report, requested_at, resolved_at, reminded_at, reminder_count)
    VALUES (?, ?, ?, 'pending', ?, NULL, ?, NULL, NULL, 0)
    ON CONFLICT(approval_id, agent) DO UPDATE SET
      status = 'pending', mode = excluded.mode, report = NULL, requested_at = excluded.requested_at, resolved_at = NULL,
      reminded_at = NULL, reminder_count = 0
  `).run(id, approvalId, agent, mode, now)
  return {
    id, approval_id: approvalId, agent, status: 'pending', mode, report: null,
    requested_at: now, resolved_at: null, reminded_at: null, reminder_count: 0,
  }
}

export function listApprovalVerifications(approvalId: string): ApprovalVerification[] {
  return db.prepare('SELECT * FROM approval_verifications WHERE approval_id = ? ORDER BY requested_at ASC')
    .all(approvalId) as ApprovalVerification[]
}

/**
 * Boss (TG 10319, #774; TG 3389, #802): take back the reviews that are still running on an approval. Removes the
 * PENDING, NO-RESPONSE (amber: the answer never came, but the VS Code task behind them may still hold the executor)
 * and FAILED (red) rows; only PASS results stay (Boss TG 3389: the X is on every row that has something to take back) and returns
 * them, so the caller can also call off the queued VS Code tasks behind them.
 */
export function deletePendingApprovalVerifications(approvalId: string): ApprovalVerification[] {
  const rows = db.prepare("SELECT * FROM approval_verifications WHERE approval_id = ? AND status IN ('pending', 'noresponse', 'fail')")
    .all(approvalId) as ApprovalVerification[]
  if (rows.length) db.prepare("DELETE FROM approval_verifications WHERE approval_id = ? AND status IN ('pending', 'noresponse', 'fail')").run(approvalId)
  return rows
}

// Resolves the (approval, agent) row regardless of which approval_verifications
// id format was used -- looked up by the natural key, not the synthetic id,
// so a caller only needs to know which approval/agent it is reporting for.
export function resolveApprovalVerification(approvalId: string, agent: string, status: 'pass' | 'fail', report: string | null): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(`
    UPDATE approval_verifications SET status = ?, report = ?, resolved_at = ?
    WHERE approval_id = ? AND agent = ?
  `).run(status, report ?? null, now, approvalId, agent).changes > 0
}

// Kanban 502005f0: raw material for the per-agent reliability badge on the
// Csapat/Ügynökök grid. Pure data fetch -- the pending/pass/fail -> score
// math lives in agent-reliability.ts so it stays unit-testable without a DB.
export function getRecentVerificationsForAgent(agent: string, sinceEpochSec: number): ApprovalVerification[] {
  return db.prepare('SELECT * FROM approval_verifications WHERE agent = ? AND requested_at >= ? ORDER BY requested_at DESC')
    .all(agent, sinceEpochSec) as ApprovalVerification[]
}

// --- Stale-verification sweep (Boss 2026-08-23) --------------------------
// Every row below is one dispatched review that never came back. The sweep
// itself (which agent to nudge, when to give up) lives in
// approval-verification-sweep.ts; these are the plain data operations.

/** Pending rows requested at or before the cutoff, oldest first. */
export function listPendingVerificationsOlderThan(cutoffEpochSec: number): ApprovalVerification[] {
  return db.prepare(`
    SELECT * FROM approval_verifications
     WHERE status = 'pending' AND requested_at <= ?
     ORDER BY requested_at ASC
  `).all(cutoffEpochSec) as ApprovalVerification[]
}

/**
 * Records that a nudge is going out, and refuses if one already went out
 * AFTER `notRemindedSinceEpochSec`.
 *
 * The cutoff is passed IN, by the sweep, which is the only place that knows
 * the repeat window. This used to be a hardcoded `reminded_at IS NULL`, and
 * that one predicate quietly cancelled the repeat feature above it (kanban
 * 2a32b51e): the sweep decided a second nudge was due, called this, got 0
 * rows changed -- and the guard `if (markReminded(...))` meant the reminder
 * was never even attempted. Exactly one nudge ever went out per task, while
 * both the code comments and the owner's request said they repeat. The unit
 * test could not see it because its harness stubs this function as always
 * true; a real-database test now covers it.
 *
 * This stays a WRITE-then-send guard rather than the decision itself: two
 * sweep ticks overlapping must not both send, and whichever loses the UPDATE
 * race gets `false` and stays quiet.
 */
export function markVerificationReminded(
  id: string,
  atEpochSec: number,
  notRemindedSinceEpochSec: number,
): boolean {
  return db.prepare(`
    UPDATE approval_verifications
       SET reminded_at = ?, reminder_count = reminder_count + 1
     WHERE id = ? AND status = 'pending'
       AND (reminded_at IS NULL OR reminded_at <= ?)
  `).run(atEpochSec, id, notRemindedSinceEpochSec).changes > 0
}

/** Gives up on a row: terminal 'noresponse' state so the counter can resolve.
 *  Only ever touches a row that is STILL pending -- an answer that lands in
 *  the same second as the sweep wins over the timeout. */
export function markVerificationNoResponse(id: string, reason: string, atEpochSec: number): boolean {
  return db.prepare(`
    UPDATE approval_verifications SET status = 'noresponse', report = ?, resolved_at = ?
     WHERE id = ? AND status = 'pending'
  `).run(reason, atEpochSec, id).changes > 0
}

/**
 * Lezar MINDEN meg futo ellenorzest egy jovahagyason, egy lepesben.
 *
 * Boss, 2026-09-07: "ha mar kikerult onnan attol a pillanattol ne kezdjen bele
 * semmibe sem." A sopres 30 masodpercenkent ut; az "attol a pillanattol" ennel
 * pontosabb, ezert a kartya-mozgatas es a jovahagyas lezarasa maga is hivja.
 *
 * `status = 'pending'` a felteteles resz: egy mar bejelentett pass/fail
 * eredmenyt SOHA nem irunk felul -- az elvegzett munka eredmenye akkor is
 * ervenyes marad, ha kozben lezarult a jovahagyas.
 */
export function cancelPendingVerifications(approvalId: string, reason: string, atEpochSec: number): number {
  return db.prepare(`
    UPDATE approval_verifications SET status = 'noresponse', report = ?, resolved_at = ?
     WHERE approval_id = ? AND status = 'pending'
  `).run(reason, atEpochSec, approvalId).changes
}

export function expireTimedOutApprovals(): number {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(`
    UPDATE approvals SET status = 'timeout', resolved_at = ?
    WHERE status = 'pending' AND timeout_at IS NOT NULL AND timeout_at <= ?
  `).run(now, now).changes
}

// --- OTel Distributed Tracing (card def5a189) ---

export interface OtelSpan {
  trace_id: string
  span_id: string
  parent_span_id: string | null
  agent_id: string
  operation: string
  start_ms: number
  end_ms: number | null
  status: 'ok' | 'error' | 'timeout' | 'running'
  attributes: string | null
}

export function upsertOtelSpan(span: Omit<OtelSpan, 'end_ms' | 'status'> & { end_ms?: number | null; status?: OtelSpan['status'] }): void {
  db.prepare(`
    INSERT INTO otel_spans (trace_id, span_id, parent_span_id, agent_id, operation, start_ms, end_ms, status, attributes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (trace_id, span_id) DO UPDATE SET
      end_ms = excluded.end_ms,
      status = excluded.status,
      attributes = COALESCE(excluded.attributes, otel_spans.attributes)
  `).run(
    span.trace_id, span.span_id, span.parent_span_id ?? null,
    span.agent_id, span.operation, span.start_ms,
    span.end_ms ?? null, span.status ?? 'running', span.attributes ?? null,
  )
}

export function closeOtelSpan(traceId: string, spanId: string, endMs: number, status: OtelSpan['status']): boolean {
  return db.prepare(`
    UPDATE otel_spans SET end_ms = ?, status = ? WHERE trace_id = ? AND span_id = ?
  `).run(endMs, status, traceId, spanId).changes > 0
}

export function getOtelTrace(traceId: string): OtelSpan[] {
  return db.prepare('SELECT * FROM otel_spans WHERE trace_id = ? ORDER BY start_ms ASC')
    .all(traceId) as OtelSpan[]
}

export interface OtelTraceSummary {
  trace_id: string
  root_operation: string
  root_agent: string
  start_ms: number
  end_ms: number | null
  span_count: number
  status: string
}

export function listOtelTraces(limit = 50): OtelTraceSummary[] {
  return db.prepare(`
    SELECT
      s.trace_id,
      s.operation  AS root_operation,
      s.agent_id   AS root_agent,
      s.start_ms,
      (SELECT MAX(end_ms) FROM otel_spans WHERE trace_id = s.trace_id) AS end_ms,
      (SELECT COUNT(*)    FROM otel_spans WHERE trace_id = s.trace_id) AS span_count,
      CASE
        WHEN EXISTS (SELECT 1 FROM otel_spans WHERE trace_id = s.trace_id AND status = 'error')   THEN 'error'
        WHEN EXISTS (SELECT 1 FROM otel_spans WHERE trace_id = s.trace_id AND status = 'timeout') THEN 'timeout'
        WHEN EXISTS (SELECT 1 FROM otel_spans WHERE trace_id = s.trace_id AND status = 'running') THEN 'running'
        ELSE 'ok'
      END AS status
    FROM otel_spans s
    WHERE s.parent_span_id IS NULL
    ORDER BY s.start_ms DESC
    LIMIT ?
  `).all(limit) as OtelTraceSummary[]
}

// --- PR-throughput ledger (#418) ---------------------------------------------

export interface PrLedgerRow {
  repo: string
  number: number
  closed_date: string
  base_branch: string
  author: string | null
  additions: number | null
  deletions: number | null
  files: number | null
  state: 'merged' | 'closed'
  title: string | null
  is_live: number
  live_since: string | null
  measured_at: number
}

const PR_LEDGER_UPSERT_FULL = `
  INSERT INTO pr_ledger (repo, number, closed_date, base_branch, author, additions, deletions, files, state, title, is_live, live_since, measured_at)
  VALUES (@repo, @number, @closed_date, @base_branch, @author, @additions, @deletions, @files, @state, @title, @is_live, @live_since, @measured_at)
  ON CONFLICT(repo, number) DO UPDATE SET
    closed_date=excluded.closed_date, base_branch=excluded.base_branch,
    author=excluded.author, additions=excluded.additions, deletions=excluded.deletions,
    files=excluded.files, state=excluded.state, title=excluded.title,
    is_live=excluded.is_live, live_since=excluded.live_since, measured_at=excluded.measured_at
`

// When the unreleased set of a repo could NOT be measured, its develop rows
// must not be re-derived from an empty set (that would flip every waiting
// develop merge to live). The stored is_live/live_since stay; a brand-new row
// enters as not-live and the next healthy run corrects it.
const PR_LEDGER_UPSERT_PRESERVE_LIVE = `
  INSERT INTO pr_ledger (repo, number, closed_date, base_branch, author, additions, deletions, files, state, title, is_live, live_since, measured_at)
  VALUES (@repo, @number, @closed_date, @base_branch, @author, @additions, @deletions, @files, @state, @title, 0, NULL, @measured_at)
  ON CONFLICT(repo, number) DO UPDATE SET
    closed_date=excluded.closed_date, base_branch=excluded.base_branch,
    author=excluded.author, additions=excluded.additions, deletions=excluded.deletions,
    files=excluded.files, state=excluded.state, title=excluded.title,
    measured_at=excluded.measured_at
`

/** Upsert one repo's rows in one transaction. `preserveLive` rows keep their stored is_live. */
export function upsertPrLedgerRows(rows: Array<{ row: PrLedgerRow; preserveLive: boolean }>): number {
  const full = db.prepare(PR_LEDGER_UPSERT_FULL)
  const keep = db.prepare(PR_LEDGER_UPSERT_PRESERVE_LIVE)
  const tx = db.transaction((items: Array<{ row: PrLedgerRow; preserveLive: boolean }>) => {
    for (const it of items) (it.preserveLive ? keep : full).run(it.row)
  })
  tx(rows)
  return rows.length
}

/**
 * Window query: inclusive [from, to] on closed_date (YYYY-MM-DD), optional
 * repo filter. The summary comes from the SAME rows, so the numbers and the
 * list cannot disagree. `totalRows` is the whole table, so the caller can
 * tell "nothing collected yet" from "nothing closed in this window".
 */
export function listPrLedger(from: string, to: string, repo?: string): { rows: PrLedgerRow[]; totalRows: number; repos: string[] } {
  const rows = (repo
    ? db.prepare('SELECT * FROM pr_ledger WHERE closed_date BETWEEN ? AND ? AND repo = ? ORDER BY closed_date DESC, repo, number DESC').all(from, to, repo)
    : db.prepare('SELECT * FROM pr_ledger WHERE closed_date BETWEEN ? AND ? ORDER BY closed_date DESC, repo, number DESC').all(from, to)
  ) as PrLedgerRow[]
  const totalRows = (db.prepare('SELECT COUNT(*) AS c FROM pr_ledger').get() as { c: number }).c
  const repos = (db.prepare('SELECT DISTINCT repo FROM pr_ledger ORDER BY repo').all() as Array<{ repo: string }>).map(r => r.repo)
  return { rows, totalRows, repos }
}
