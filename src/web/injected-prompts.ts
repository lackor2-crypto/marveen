// Fingerprints of every prompt the dashboard types into an agent's terminal.
//
// In the transcript such a prompt is indistinguishable from the owner typing
// (origin "human"), so the PreCompact checkpoint pinned restart nudges, wake-ups
// and scheduled patrols as the owner's own requirements and next action
// (#1055). scripts/hooks/precompact-checkpoint.py reads this file and keeps
// those out. Only a hash is stored, never the text.
import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { logger } from '../logger.js'

export const INJECTED_PROMPTS_FILE = 'injected-prompts.jsonl'
/** Past this size the older half is dropped; a checkpoint only looks at recent turns. */
const ROTATE_BYTES = 256 * 1024

/** Whitespace-free, because the terminal may re-wrap what was typed. */
export function promptFingerprint(text: string): string {
  return createHash('sha1').update(text.replace(/\s+/g, ''), 'utf8').digest('hex')
}

export async function recordInjectedPrompt(text: string, dir: string = STORE_DIR): Promise<void> {
  // A slash command is never carried by the checkpoint anyway.
  if (!text.trim() || text.startsWith('/')) return
  const path = join(dir, INJECTED_PROMPTS_FILE)
  try {
    await mkdir(dir, { recursive: true })
    await appendFile(path, JSON.stringify({ ts: Date.now(), fp: promptFingerprint(text) }) + '\n', { mode: 0o600 })
    if ((await stat(path)).size > ROTATE_BYTES) {
      const lines = (await readFile(path, 'utf-8')).split('\n').filter(Boolean)
      await writeFile(path, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n')
    }
  } catch (err) {
    // Never block a delivery over bookkeeping.
    logger.warn({ err }, 'injected-prompts: could not record a typed prompt')
  }
}
