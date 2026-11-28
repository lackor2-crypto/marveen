#!/usr/bin/env node
// Print the path of the one-year Claude key a launch must use (#1004), or
// nothing. Consumed by scripts/lib/year-key-env.sh, so the shell launchers decide
// exactly like the dashboard does (single source: the compiled dist).
//
// Usage: node scripts/claude-year-key-path.mjs --config-dir <dir | ''>
//        node scripts/claude-year-key-path.mjs --agent <name>
//
// An empty config dir means the default account. Only a PATH is ever printed,
// never the key. The contract rides fd 3, because the imported modules may log
// to stdout (see scripts/main-agent-isolated-config.mjs); without fd 3 (run by
// hand) it falls back to stdout.
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeSync, fstatSync } from 'node:fs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let CONTRACT_FD = 3
try { fstatSync(CONTRACT_FD) } catch { CONTRACT_FD = 1 }

const [flag, value = ''] = process.argv.slice(2)
let path = null
if (flag === '--agent' && value) {
  const { agentYearKeyFile } = await import(join(root, 'dist', 'web', 'default-login-dependents.js'))
  path = agentYearKeyFile(value)
} else if (flag === '--config-dir') {
  const { activeYearKeyFile } = await import(join(root, 'dist', 'web', 'claude-year-key.js'))
  path = activeYearKeyFile(value || null)
} else {
  process.stderr.write('usage: claude-year-key-path.mjs --config-dir <dir> | --agent <name>\n')
  process.exit(2)
}
if (path) writeSync(CONTRACT_FD, `${path}\n`)
// An imported logger may keep the event loop alive.
process.exit(0)
