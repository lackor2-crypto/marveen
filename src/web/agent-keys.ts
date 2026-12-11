// Per-agent keys for the parallel hand-out (#1057 / #1070, plan v15, H1).
//
// The shared dashboard token is nameless, so "who is calling split-dispatch" could only be taken from the request
// body. An agent key names the caller: the gate resolves it to { kind: 'agent', agent } and ONLY on the split-dispatch
// endpoint (auth-gate.ts), so a leaked key can never be replayed anywhere else. Only sha256(key) is stored.
//
// Honest limit (owner decision TG 10130): every agent runs as the same OS user, so one agent CAN read another's key
// file. The key is mistake protection plus an audit trail, NOT a defence against a malicious agent. Owner-driven manual
// rotation is phase 2, a separate card.
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { getDb } from '../db.js'
import { STORE_DIR } from '../config.js'

export const AGENT_KEY_PREFIX = 'mvak_'
const LAST_USED_DEBOUNCE_SEC = 60

/** Agent ids are folder-like names: letters, digits, dot, underscore, dash. Keeps the key file name safe. */
export function isValidAgentId(agent: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(agent)
}

export function agentKeysDir(): string {
  return path.join(STORE_DIR, 'agent-keys')
}

export function agentKeyFile(agent: string): string {
  return path.join(agentKeysDir(), agent)
}

function sha256hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

export function ensureAgentKeyTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_keys (
      agent TEXT PRIMARY KEY,
      key_sha256 TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    )
  `)
}

export interface MintedAgentKey {
  agent: string
  /** The raw credential. Returned once; the key file is the agent's copy. */
  key: string
  file: string
}

function activeKeyRow(agent: string): { key_sha256: string } | undefined {
  const db = getDb()
  ensureAgentKeyTable(db)
  return db.prepare('SELECT key_sha256 FROM agent_keys WHERE agent = ? AND revoked_at IS NULL').get(agent) as { key_sha256: string } | undefined
}

function readKeyFile(agent: string): string | null {
  try {
    return fs.readFileSync(agentKeyFile(agent), 'utf8').trim() || null
  } catch {
    return null
  }
}

function writeKeyFile(agent: string, raw: string): string {
  fs.mkdirSync(agentKeysDir(), { recursive: true, mode: 0o700 })
  const file = agentKeyFile(agent)
  fs.writeFileSync(file, raw + '\n', { mode: 0o600 })
  fs.chmodSync(file, 0o600)
  return file
}

/**
 * Issue the key of one agent. Plan v15 / owner decision (TG 10130, option A):
 *  - it NEVER rotates: if the agent already has an active key, this throws 'key_exists' (revoke first = a separate act);
 *  - the raw key goes only to store/agent-keys/<agent> (mode 0600); the database keeps sha256 only.
 */
export function issueAgentKey(agent: string): MintedAgentKey {
  if (!isValidAgentId(agent)) throw new Error('invalid agent id')
  if (activeKeyRow(agent)) throw new Error('key_exists')
  const raw = AGENT_KEY_PREFIX + randomBytes(32).toString('base64url')
  const file = writeKeyFile(agent, raw)
  getDb().prepare(
    `INSERT INTO agent_keys (agent, key_sha256, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, NULL, NULL)
     ON CONFLICT(agent) DO UPDATE SET key_sha256 = excluded.key_sha256, created_at = excluded.created_at, last_used_at = NULL, revoked_at = NULL`,
  ).run(agent, sha256hex(raw), nowSec())
  return { agent, key: raw, file }
}

export type EnsureKeyResult = { agent: string; action: 'kept' | 'created' | 'reissued-lost-file'; file: string }

/**
 * The agent launcher's call (startAgentProcess): an agent may ask only for its OWN id, so there is no parameter that
 * could name another agent. A healthy key is kept untouched (no rotation on restart). A missing key is created.
 * An active key whose file is gone or differs cannot be recovered (only the hash is stored): that is the one case
 * where a new key is issued, after the dead one is revoked, and the result says so.
 */
export function ensureAgentKey(ownAgentId: string): EnsureKeyResult {
  if (!isValidAgentId(ownAgentId)) throw new Error('invalid agent id')
  const row = activeKeyRow(ownAgentId)
  if (!row) {
    return { agent: ownAgentId, action: 'created', file: issueAgentKey(ownAgentId).file }
  }
  const raw = readKeyFile(ownAgentId)
  if (raw && sha256hex(raw) === row.key_sha256) {
    try { fs.chmodSync(agentKeyFile(ownAgentId), 0o600) } catch { /* best effort */ }
    return { agent: ownAgentId, action: 'kept', file: agentKeyFile(ownAgentId) }
  }
  revokeAgentKey(ownAgentId)
  return { agent: ownAgentId, action: 'reissued-lost-file', file: issueAgentKey(ownAgentId).file }
}

/** Revoking is its own act: it does not issue a new key. */
export function revokeAgentKey(agent: string): boolean {
  const db = getDb()
  ensureAgentKeyTable(db)
  return db.prepare('UPDATE agent_keys SET revoked_at = ? WHERE agent = ? AND revoked_at IS NULL').run(nowSec(), agent).changes > 0
}

/** Resolve a presented raw key to the agent it belongs to, or null. A revoked or unknown key resolves to nothing. */
export function resolveAgentKey(raw: string): { agent: string } | null {
  if (!raw || !raw.startsWith(AGENT_KEY_PREFIX)) return null
  const db = getDb()
  ensureAgentKeyTable(db)
  const row = db
    .prepare('SELECT agent, last_used_at FROM agent_keys WHERE key_sha256 = ? AND revoked_at IS NULL')
    .get(sha256hex(raw)) as { agent: string; last_used_at: number | null } | undefined
  if (!row) return null
  const now = nowSec()
  if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_DEBOUNCE_SEC) {
    db.prepare('UPDATE agent_keys SET last_used_at = ? WHERE agent = ?').run(now, row.agent)
  }
  return { agent: row.agent }
}
