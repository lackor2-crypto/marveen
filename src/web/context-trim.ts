// #1055: the switch for what is shortened before it goes to the model. The hook
// (scripts/hooks/fresh-install-rule.py) reads the same file.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'

export interface ContextTrim { ruleReminder: boolean }

const path = () => join(STORE_DIR, 'context-trim.json')

/** On unless it was switched off. */
export function readContextTrim(): ContextTrim {
  try {
    return { ruleReminder: JSON.parse(readFileSync(path(), 'utf-8')).ruleReminder !== false }
  } catch {
    return { ruleReminder: true }
  }
}

export function writeContextTrim(next: ContextTrim): ContextTrim {
  atomicWriteFileSync(path(), JSON.stringify(next, null, 2))
  return next
}
