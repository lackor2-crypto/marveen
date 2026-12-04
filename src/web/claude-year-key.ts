// Per-account one-year Claude key (#1004).
//
// `claude setup-token` hands out a token that works for about a year, while the
// normal login of an account runs out roughly monthly. The owner asked for one
// such key PER ACCOUNT, created from the Accounts page, shown with its expiry,
// testable and removable. #1007 (owner: every agent uses the yearly key by
// default): a new key is stored ENABLED, tried out at once, and switched off
// again only if Claude rejects it (or by the owner). The account's normal login
// is never touched, so switching the key off brings the previous behaviour back.
//
// MEASURED (claude 2.1.332, a real key, empty config dir): a channel message
// arrives and is answered, and the statusline still carries rate_limits. The
// key is inference-only, so claude.ai connectors and Remote Control do not work
// with it -- the page says so.
//
// MEASURED (claude 2.1.332, fake credentials against a local fake API): with
// both a .credentials.json in the config dir and CLAUDE_CODE_OAUTH_TOKEN in the
// environment, the CLI sends the environment token. So handing the key over in
// the environment is enough, and the login file can stay where it is.
//
// THE SECRET. One 0600 file per account under store/claude-year-keys/. Shell
// launchers read it with $(cat ...) inside the launched shell, so it never
// appears in a command string, in `ps` or in a log. Nothing here logs or returns
// it to the web page.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { STORE_DIR } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { readClaudePlans } from './claude-plans.js'
import { resolveMainAgentConfigDir } from './agent-config.js'

/** The slot of the install's own (default) account. Agents without an account of
 *  their own belong to it. */
export const MAIN_SLOT = '__main__'

export const YEAR_KEY_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000
export const YEAR_KEY_SOON_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

export type YearKeyTestResult = 'ok' | 'auth-rejected' | 'inconclusive'

interface YearKeyRecord {
  createdAt: number
  expiresAt: number
  enabled: boolean
  /** Which address approved the key, when the CLI told us. null = not known. */
  approvedEmail: string | null
  test: { at: number; result: YearKeyTestResult } | null
}

/** What the page may see. No secret in here. */
export interface YearKeyInfo extends YearKeyRecord {
  slot: string
  daysLeft: number
  state: 'ok' | 'soon' | 'expired'
}

export function yearKeyDir(): string {
  return join(STORE_DIR, 'claude-year-keys')
}

function indexPath(): string {
  return join(yearKeyDir(), 'index.json')
}

/** A slot becomes a file name, so nothing that could leave the directory. */
export function isValidSlot(slot: string): boolean {
  return slot === MAIN_SLOT || (/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(slot) && !slot.includes('..') && slot !== 'index.json')
}

export function yearKeyTokenPath(slot: string): string {
  if (!isValidSlot(slot)) throw new Error('invalid year-key slot')
  return join(yearKeyDir(), `${slot}.token`)
}

// Asked once per agent in listing loops, so the small index is cached briefly
// instead of being read again for every agent.
const CACHE_MS = 3000
let cache: { at: number; path: string; keys: Record<string, YearKeyRecord> } | null = null

function readIndex(): Record<string, YearKeyRecord> {
  const path = indexPath()
  if (cache && cache.path === path && Date.now() - cache.at < CACHE_MS) return cache.keys
  const keys: Record<string, YearKeyRecord> = {}
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as { keys?: Record<string, Partial<YearKeyRecord>> }
    for (const [slot, r] of Object.entries(raw?.keys ?? {})) {
      if (!isValidSlot(slot) || typeof r?.createdAt !== 'number' || typeof r?.expiresAt !== 'number') continue
      keys[slot] = {
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
        enabled: r.enabled === true,
        approvedEmail: typeof r.approvedEmail === 'string' ? r.approvedEmail : null,
        test: r.test && typeof r.test.at === 'number' ? r.test : null,
      }
    }
  } catch {
    // No index yet (fresh install) or an unreadable one: no key is in use, and
    // the agents keep their normal login.
  }
  cache = { at: Date.now(), path, keys }
  return keys
}

function writeIndex(keys: Record<string, YearKeyRecord>): void {
  mkdirSync(yearKeyDir(), { recursive: true, mode: 0o700 })
  atomicWriteFileSync(indexPath(), JSON.stringify({ keys }, null, 2) + '\n', { mode: 0o600 })
  cache = null
}

function toInfo(slot: string, r: YearKeyRecord, now: number): YearKeyInfo {
  const daysLeft = Math.max(0, Math.floor((r.expiresAt - now) / DAY_MS))
  const state = r.expiresAt <= now ? 'expired' : daysLeft <= YEAR_KEY_SOON_DAYS ? 'soon' : 'ok'
  return { ...r, slot, daysLeft, state }
}

export function listYearKeys(now = Date.now()): YearKeyInfo[] {
  return Object.entries(readIndex()).map(([slot, r]) => toInfo(slot, r, now))
}

export function yearKeyInfo(slot: string, now = Date.now()): YearKeyInfo | null {
  const r = readIndex()[slot]
  return r ? toInfo(slot, r, now) : null
}

/** Store a freshly created key. #1007: it arrives switched ON (the owner's
 *  default for every agent); the caller tries it out and switches it off again
 *  only when Claude clearly rejects it. */
export function saveYearKey(slot: string, token: string, opts: { approvedEmail?: string | null; now?: number } = {}): YearKeyInfo {
  const now = opts.now ?? Date.now()
  const path = yearKeyTokenPath(slot)
  mkdirSync(yearKeyDir(), { recursive: true, mode: 0o700 })
  atomicWriteFileSync(path, token, { mode: 0o600 })
  const record: YearKeyRecord = {
    createdAt: now,
    expiresAt: now + YEAR_KEY_LIFETIME_MS,
    enabled: true,
    approvedEmail: opts.approvedEmail ?? null,
    test: null,
  }
  writeIndex({ ...readIndex(), [slot]: record })
  return toInfo(slot, record, now)
}

export function setYearKeyEnabled(slot: string, enabled: boolean): boolean {
  const keys = readIndex()
  const r = keys[slot]
  if (!r) return false
  writeIndex({ ...keys, [slot]: { ...r, enabled } })
  return true
}

export function recordYearKeyTest(slot: string, result: YearKeyTestResult, now = Date.now()): boolean {
  const keys = readIndex()
  const r = keys[slot]
  if (!r) return false
  writeIndex({ ...keys, [slot]: { ...r, test: { at: now, result } } })
  return true
}

/** Forget a key on this machine. Revoking it at Anthropic is a separate step the
 *  page links to: deleting the file does not revoke anything there. */
export function removeYearKey(slot: string): boolean {
  const keys = { ...readIndex() }
  const had = slot in keys
  rmSync(yearKeyTokenPath(slot), { force: true })
  delete keys[slot]
  if (had) writeIndex(keys)
  return had
}

/** The secret itself, for a test call or a child process environment. */
export function readYearKey(slot: string): string | null {
  try {
    return readFileSync(yearKeyTokenPath(slot), 'utf-8').trim() || null
  } catch {
    return null
  }
}

/**
 * Which account a launch belongs to, from the config dir the account itself
 * dictates. `null` / empty means "no account of its own", i.e. the default one
 * (fleet-isolated dirs are launched with null here for the same reason). A
 * directory that is neither the default nor a registered account has its own
 * login that no key was made for: no slot.
 */
export function slotForConfigDir(configDir: string | null | undefined): string | null {
  if (!configDir) return MAIN_SLOT
  const want = resolve(configDir)
  // A registered account first: the main agent may be pointed at one.
  const plan = readClaudePlans().find(p => resolve(p.configDir) === want)
  if (plan) return plan.id
  const main = resolveMainAgentConfigDir()
  return (main && resolve(main) === want) || want === resolve(join(homedir(), '.claude')) ? MAIN_SLOT : null
}

/** The key file to use for a slot right now: switched on, not expired, present. */
function usableTokenPath(slot: string, now: number): string | null {
  const r = readIndex()[slot]
  if (!r || !r.enabled || r.expiresAt <= now) return null
  const path = yearKeyTokenPath(slot)
  try {
    return existsSync(path) && statSync(path).size > 0 ? path : null
  } catch {
    return null
  }
}

/** The key file a launch on this config dir must use, or null (normal login). */
export function activeYearKeyFile(configDir: string | null | undefined, now = Date.now()): string | null {
  // Nothing switched on anywhere is the normal case: answer without looking at
  // the account registry at all.
  if (!Object.values(readIndex()).some(r => r.enabled)) return null
  const slot = slotForConfigDir(configDir)
  return slot ? usableTokenPath(slot, now) : null
}

/** Shell prefix for a tmux launch. Comes AFTER any other token export, so the
 *  account's own key wins. Empty when no key applies. */
export function yearKeyShellExport(configDir: string | null | undefined): string {
  const path = activeYearKeyFile(configDir)
  if (!path) return ''
  return `export CLAUDE_CODE_OAUTH_TOKEN="$(cat '${path.replace(/'/g, `'\\''`)}')" && `
}

/** Environment addition for a child process started without a shell. */
export function yearKeyProcessEnv(configDir: string | null | undefined): { CLAUDE_CODE_OAUTH_TOKEN?: string } {
  const path = activeYearKeyFile(configDir)
  if (!path) return {}
  try {
    const token = readFileSync(path, 'utf-8').trim()
    return token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}
  } catch {
    return {}
  }
}

/** Test seam. */
export function _resetYearKeyCacheForTest(): void {
  cache = null
}
