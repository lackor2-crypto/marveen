#!/usr/bin/env node
// split-schema-revert.mjs -- manual revert helper for the parallel hand-out (#1057 / #1070, plan v15, T3.74).
// A Git revert runs no SQL, so the guard triggers stay in an existing database. This drops them BY NAME (idempotent);
// tables and rows are not touched. Stop the app first, or run it while the app is down.
// Usage: node scripts/split-schema-revert.mjs [path-to-claudeclaw.db]   (default: <repo>/store/claudeclaw.db)
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const NAMES = [
  'split_guard_claims_delete', 'split_guard_claims_update', 'split_guard_messages_delete',
  'split_guard_messages_update', 'split_guard_parts_delete', 'split_guard_parts_insert', 'split_guard_parts_update',
]
const base = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const file = process.argv[2] || path.join(base, 'store', 'claudeclaw.db')
const db = new Database(file, { fileMustExist: true })
for (const n of NAMES) db.exec(`DROP TRIGGER IF EXISTS ${n}`)
const left = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'split_guard_%'").all()
console.log(left.length === 0 ? 'OK: no split_guard trigger left' : `FAIL: ${left.map((r) => r.name).join(', ')}`)
db.close()
process.exit(left.length === 0 ? 0 : 1)
