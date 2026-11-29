/**
 * Things that can quietly rot, checked on every Áttekintés load.
 *
 * Boss, 2026-08-19: "nezz korul az egesz marveenban. barmi ami elromolhat arra
 * tegyunk ellenorzest. ami itt jelenik meg." The self-check card already
 * watches credential expiry; this is the rest of the same idea -- the failures
 * that produce NO error message at the time they happen, and are therefore only
 * discovered when it is too late to act on them.
 *
 * Each check earns its place by a failure that was MEASURED on this machine,
 * not by being cheap to write:
 *
 *  - BACKUP CONTENT. The 6-hourly archive carried the database and the
 *    dashboard token and nothing else from store/ (verified inside
 *    claudeclaw-20260819-125659.tar.gz). Ten connected Google accounts, both
 *    GitHub tokens, the OAuth client and the vault key were all outside it, so
 *    a restore would have looked like it worked and then failed at every
 *    integration. A backup is only a backup once its CONTENT is checked; the
 *    exit code says nothing about what went in.
 *  - BACKUP FRESHNESS. A timer that stops firing leaves the newest archive
 *    ageing in place, which looks identical to a healthy system from the
 *    outside.
 *  - SECRETS IN LOGS. The dashboard printed its own bearer token to stderr,
 *    which systemd redirects into a 0664 log file: 365 lines' worth. Fixed at
 *    the source (web.ts checks isTTY now), watched here so it cannot creep back
 *    in through some other writer.
 *  - UPSTREAM MEASUREMENT. The card's "63 new / 4 conflicting / 110 clean"
 *    was hand-typed on 2026-08-10 and NOTHING ever wrote it again; two of the
 *    three numbers were not reproducible from git. A number the interface
 *    states as fact needs a writer that is still running -- so this checks
 *    that the writer exists, that the file exists, and that its age is inside
 *    the weekly cadence. This is the check that would have caught the bug
 *    itself, nine days earlier and without the Boss noticing it first.
 *  - DISK. Everything above degrades silently when the disk fills; this is the
 *    cheap early word.
 *  - CLAUDE LOGIN. On 2026-08-20 at 10:54:06 the shared credentials file was
 *    rewritten with an EMPTY access token. The whole fleet went mute -- no
 *    Telegram, no scheduled task, no agent -- and the only thing that said so
 *    was a red badge on the Settings page, while the self-check card directly
 *    below it stayed green and promised "if anything breaks, it will show up
 *    here". Boss saw both at once and asked the obvious question. The login is
 *    the one credential without which NOTHING works, so it belongs in the card
 *    that claims to watch everything -- green when it is fine, so its silence
 *    is never mistaken for absence of a check.
 *
 * Design constraints, same as credential-expiry.ts: file-only, no network, no
 * shelling out, bounded work (a tar listing is read as a stream, logs are
 * sampled from the tail), so the overview endpoint stays fast.
 */
import { activeYearKeyFile } from './claude-year-key.js'
import { existsSync, readdirSync, readFileSync, statSync, openSync, readSync, closeSync, accessSync, constants } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { statfsSync } from 'node:fs'
import { execFile, execFileSync } from 'node:child_process'
import { makeLazyBinResolver } from '../platform.js'
import { join, dirname } from 'node:path'
import { PROJECT_ROOT, STORE_DIR } from '../config.js'
import { lastWakeAt } from '../wake-detect.js'
import { readUpstreamSyncStatus, STALE_AFTER_DAYS } from './upstream-sync-status-io.js'
import { claudeAuthState } from './claude-auth-presence.js'
import { defaultLoginDependents, unaffectedByDefaultLogin } from './default-login-dependents.js'
import { resolveClaudePlans, CLAUDE_PLANS_PATH } from './claude-plans.js'
import type { ClaudePlan } from './claude-plans.js'
import { readMainExpectedEmail, mainAccountVerdict } from './main-account-identity.js'
import { syncFailureRuns, loadSyncFailures, primeSyncFailures } from '../drive-sync-failures.js'
import { yieldToLoop } from '../yield-loop.js'
import { driveApiEnableUrl, driveErrorKind, driveHibaUzenet, DRIVE_ELUTASITAS_RE, type DriveErrorKind } from '../drive-error-kind.js'
import { loadDriveQuotas } from '../drive-quota.js'
import { MAX_FOLDERS, MAX_FILES } from '../drive-sync-limits.js'
import { resolveMainAgentConfigDir } from './agent-config.js'
// EGY forras dontse el, mi az "ezt az agens inditja, es ez nem hiba": a Fiokok
// oldal es az Attekintes onellenorzese kulonben ugyanarrol a kapcsolatrol
// mondott ellentetes mondatot.
import { isAgentManagedChannel } from './mcp-connectors.js'
import { googleOauthClientPresent, listGoogleAccounts } from './google-auth-runner.js'
import { GOOGLE_API_LABEL, type GoogleApiName } from './google-accounts.js'
import { listSecrets, getSecret } from './vault.js'
import { allAgentModels, requiredKeyForModel } from './key-service-dependents.js'
import { keyServiceView } from './key-service-slots.js'
import { readActiveMap } from './key-service-active.js'
import type { AgentRoster } from './key-service-dependents.js'
import type { UpstreamSyncStatus } from './upstream-sync-status-io.js'
import { homedir } from 'node:os'
import { GIT_PULL_TASK } from '../git-sync.js'
import { SCHEDULED_TASKS_DIR } from './scheduled-tasks-io.js'
import { COMMAND_HEALTH_FILE, scheduleProblems, existingScheduleNames } from './command-task-problems.js'
import { integrationStates } from './setup-wizard-values.js'
import type { SetupItemState } from './setup-wizard-registry.js'
import { depotRoot, DEPOT_BACKUPS } from '../depot.js'
import { getDb, countDashboardUsers } from '../db.js'
import { ownerChannelReady, ownerChannelInfo } from '../notify.js'
import { computeBackupHealth } from '../backup/health.js'
import { stateExists } from '../backup/state.js'
import { readConfig as readBackupConfig, resolveDestinations } from '../backup/destinations.js'
import { codeBridgeHealth, listCodeSessions, WORKER_STALE_MS } from './code-bridge-store.js'
import { listCodeProjectSettings } from './code-bridge-project-settings.js'
import { peekOpenRouterCredits } from './routes/openrouter-overview.js'
import { deriveOpenRouterCreditsView } from '../openrouter-credits.js'
import { openRouterCreditRows } from '../openrouter-credit-note.js'
import { dashboardTokenGuardRows } from './dashboard-token-guard.js'
import { expectedWorkerVersion } from './code-worker-version.js'
import { codeBridgeEnabled } from './code-bridge-switch.js'
import { readMegaAccounts, readMegaQuota, rcloneBin, type MegaAccount, type MegaQuota } from '../mega.js'
import { systemDepsSnapshot, systemDepsMonitorStartedAt, type DepsSnapshot } from '../system-deps.js'
import { readSkillScope } from './skill-scope.js'

export type HealthStatus = 'ok' | 'warn' | 'bad'

export interface HealthRow {
  /** Stable key the client maps to a translated label + advice. */
  id: string
  status: HealthStatus
  /** Numbers the translated text interpolates ({n}, {d}...). Never free text
   *  from disk: the client renders these into HTML without escaping. */
  params?: Record<string, string | number>
}

/** Files a restore cannot regenerate. Kept next to the check that enforces it
 *  so the two cannot drift apart -- the drift is exactly what went wrong. */
export const MUST_BACKUP = [
  'google-tokens.json',
  'google-oauth-client.json',
  '.github-tokens.json',
  '.vault-key',
  'vault.json',
] as const

const DAY_MS = 24 * 60 * 60 * 1000
/** The timer runs every ~6h; a day of silence is a real stall, not a hiccup. */
const BACKUP_STALE_MS = DAY_MS
const BACKUP_DEAD_MS = 3 * DAY_MS

function backupsDir(): string { return join(PROJECT_ROOT, 'backups') }

/** Newest claudeclaw-*.tar.gz, or null. */
function newestArchive(dir: string): { path: string; mtime: number } | null {
  if (!existsSync(dir)) return null
  let best: { path: string; mtime: number } | null = null
  for (const name of readdirSync(dir)) {
    if (!name.startsWith('claudeclaw-') || !name.endsWith('.tar.gz')) continue
    const p = join(dir, name)
    try {
      const m = statSync(p).mtimeMs
      if (!best || m > best.mtime) best = { path: p, mtime: m }
    } catch { /* raced away mid-prune; the next one will do */ }
  }
  return best
}

/**
 * Which of MUST_BACKUP are inside the archive.
 *
 * `tar -tzf` is the only outside command here, and it is worth it: reading the
 * member names is the only way to check the archive as it actually IS rather
 * than as the script's file list claims it should be -- and the file list being
 * right while the archive was wrong is the failure mode that hid for weeks. It
 * lists names only (no extraction), with a timeout, and a failure degrades to
 * "cannot tell" rather than to a false all-clear.
 */
/**
 * Memo for the tar listing, keyed by the archive's identity (path + mtime +
 * size), which is exactly what changes when a new backup lands.
 *
 * Measured 2026-08-19 after wiring this in: /api/connections/summary went to
 * 235 ms, of which `tar -tzf` on the 7 MB archive was 200 ms -- paid on every
 * single Overview load. An archive is immutable once written, so re-listing it
 * is pure waste; a new backup gets a new name and re-checks itself.
 */
let archiveMemo: { key: string; value: string[] | null } | null = null

function archiveKey(path: string): string {
  try {
    const s = statSync(path)
    return `${path}:${s.mtimeMs}:${s.size}`
  } catch {
    return `${path}:?`
  }
}

export function archiveMissing(archivePath: string): string[] | null {
  const key = archiveKey(archivePath)
  if (archiveMemo && archiveMemo.key === key) return archiveMemo.value
  const value = archiveMissingUncached(archivePath)
  archiveMemo = { key, value }
  return value
}

/** For tests: forget the memo so a rewritten fixture is re-read. */
export function _resetHealthCache(): void { archiveMemo = null; logMemo = null }

function archiveMissingUncached(archivePath: string): string[] | null {
  let listing: string
  try {
    listing = execFileSync('tar', ['-tzf', archivePath], {
      encoding: 'utf8', timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
      // tar's own complaint about a corrupt archive is not the dashboard's
      // output; we report that case ourselves, in the operator's language.
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
  const names = new Set(listing.split('\n').map(l => l.trim()).filter(Boolean))
  const has = (f: string) => {
    for (const n of names) if (n.endsWith('/' + f) || n === f) return true
    return false
  }
  return MUST_BACKUP.filter(f => !has(f))
}

/** Newest encrypted full backup (#396, store/backups/*.mbk), or null. Its
 *  content is checked by the engine itself (manifest + hashes), so only its
 *  age matters here. */
function newestFullBackup(dir: string): { path: string; mtime: number } | null {
  let best: { path: string; mtime: number } | null = null
  let names: string[] = []
  try { names = readdirSync(dir) } catch { return null }
  for (const name of names) {
    if (!name.startsWith('marveen-backup-') || !name.endsWith('.mbk')) continue
    try {
      const m = statSync(join(dir, name)).mtimeMs
      if (!best || m > best.mtime) best = { path: join(dir, name), mtime: m }
    } catch { /* raced away */ }
  }
  return best
}

/** DB has no cards and no memories: a fresh install with nothing to protect yet. */
export function dbLooksFresh(): boolean {
  try {
    const db = getDb()
    const n = (t: string) => (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n
    return n('kanban_cards') === 0 && n('memories') === 0
  } catch { return false }
}

function backupRows(now: number): HealthRow[] {
  const full = newestFullBackup(join(STORE_DIR, 'backups'))
  const legacy = newestArchive(backupsDir())
  // #396: the encrypted full backup and its state file decide, as soon as
  // either exists -- or on an install that never had the old archive at all.
  // The legacy tar check only stays until the first new-format backup (plan §10.17).
  if (full || stateExists(STORE_DIR) || !legacy) {
    const root = depotRoot()
    return [computeBackupHealth({
      storeDir: STORE_DIR,
      destinations: resolveDestinations(readBackupConfig(STORE_DIR), {
        storeDir: STORE_DIR,
        depotRoot: () => root,
        depotBackupDir: () => (root ? join(root, DEPOT_BACKUPS) : null),
      }),
      newestLocalMs: full?.mtime ?? null,
      freshInstall: dbLooksFresh(),
      now,
    })]
  }
  const newest = legacy
  if (!newest) {
    return [{ id: 'backup_missing', status: 'bad' }]
  }
  const age = now - newest.mtime
  const rows: HealthRow[] = []
  const hours = Math.floor(age / (60 * 60 * 1000))
  if (age >= BACKUP_DEAD_MS) rows.push({ id: 'backup_stale', status: 'bad', params: { h: hours } })
  else if (age >= BACKUP_STALE_MS) rows.push({ id: 'backup_stale', status: 'warn', params: { h: hours } })

  const missing = archiveMissing(newest.path)
  if (missing === null) {
    rows.push({ id: 'backup_unreadable', status: 'warn' })
  } else if (missing.length > 0) {
    // Names of well-known files, not paths from disk -- safe to render.
    rows.push({ id: 'backup_incomplete', status: 'bad', params: { n: missing.length, files: missing.join(', ') } })
  } else if (rows.length === 0) {
    rows.push({ id: 'backup_ok', status: 'ok', params: { h: hours } })
  }
  return rows
}

/**
 * Credentials sitting in a log file.
 *
 * Only the tail of each log is sampled: the leak that matters is a CURRENT one,
 * a hit deep in a rotated-away past does not change what to do today, and
 * scanning multi-megabyte logs on every page load would.
 */
const SECRET_IN_LOG = /token=[a-f0-9]{24}|refresh_token"\s*:\s*"[^"]{10}|client_secret"\s*:\s*"[^"]{10}|Bearer\s+[A-Za-z0-9_-]{24}/
const TAIL_BYTES = 256 * 1024

function tail(path: string, bytes: number): string {
  let fd: number | null = null
  try {
    const size = statSync(path).size
    const start = Math.max(0, size - bytes)
    const len = Math.min(bytes, size)
    if (len === 0) return ''
    fd = openSync(path, 'r')
    const buf = Buffer.allocUnsafe(len)
    readSync(fd, buf, 0, len, start)
    return buf.toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== null) try { closeSync(fd) } catch { /* already gone */ }
  }
}

/** Log scanning is cheap per file but not free across a growing store/, and the
 *  answer cannot change meaningfully between two page loads. */
let logMemo: { at: number; dir: string; value: string[] } | null = null
const LOG_SCAN_TTL_MS = 60_000

export function secretsInLogs(storeDir = STORE_DIR, now = Date.now()): string[] {
  if (logMemo && logMemo.dir === storeDir && now - logMemo.at < LOG_SCAN_TTL_MS) return logMemo.value
  const hits: string[] = []
  let names: string[]
  try { names = readdirSync(storeDir) } catch { return hits }
  for (const name of names) {
    if (!name.endsWith('.log')) continue
    if (SECRET_IN_LOG.test(tail(join(storeDir, name), TAIL_BYTES))) hits.push(name)
  }
  logMemo = { at: now, dir: storeDir, value: hits }
  return hits
}

/** The same scan without holding the main thread (#988: it was 4 of the 8 stack samples of a 3 s freeze). */
export async function secretsInLogsAsync(storeDir = STORE_DIR, now = Date.now()): Promise<string[]> {
  if (logMemo && logMemo.dir === storeDir && now - logMemo.at < LOG_SCAN_TTL_MS) return logMemo.value
  const hits: string[] = []
  let names: string[]
  try { names = await readdir(storeDir) } catch { return hits }
  for (const name of names) {
    if (!name.endsWith('.log')) continue
    if (SECRET_IN_LOG.test(await tailAsync(join(storeDir, name), TAIL_BYTES))) hits.push(name)
    await yieldToLoop()
  }
  logMemo = { at: now, dir: storeDir, value: hits }
  return hits
}

async function tailAsync(path: string, bytes: number): Promise<string> {
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    fh = await open(path, 'r')
    const { size } = await fh.stat()
    const len = Math.min(bytes, size)
    if (len === 0) return ''
    const buf = Buffer.allocUnsafe(len)
    const { bytesRead } = await fh.read(buf, 0, len, size - len)
    return buf.toString('utf8', 0, bytesRead)
  } catch {
    return ''
  } finally {
    if (fh) await fh.close().catch(() => { /* already closed */ })
  }
}

function diskRow(): HealthRow | null {
  try {
    const s = statfsSync(PROJECT_ROOT)
    const freeGb = (s.bavail * s.bsize) / 1024 ** 3
    const totalGb = (s.blocks * s.bsize) / 1024 ** 3
    const pct = totalGb > 0 ? (freeGb / totalGb) * 100 : 100
    if (freeGb < 2 || pct < 3) return { id: 'disk_low', status: 'bad', params: { gb: freeGb.toFixed(1) } }
    if (freeGb < 10 || pct < 8) return { id: 'disk_low', status: 'warn', params: { gb: freeGb.toFixed(1) } }
    return null
  } catch {
    return null
  }
}

/** Everything at once, worst first. `ok` rows are included on purpose: the card
 *  has to be able to state the healthy case, not just fall silent. */
/** The script that measures the upstream numbers. Named here so a rename
 *  breaks a test instead of silently turning the check into a no-op. */
export const UPSTREAM_WRITER = 'scripts/upstream-divergence-check.sh'

/** A tetelas valtozas-lista. Ugyanabban a heti futasban keszul, mint a szamok,
 *  tehat kulon is el tud romlani: a szamok frissek maradnak, a lista megfagy.
 *  Az mtime eleg hozza -- egy 300 kB-os JSON-t nem parszolunk vegig minden
 *  Attekintes-betoltesnel csak azert, hogy a datumat megnezzuk. */
export const UPSTREAM_CHANGES_FILE = 'store/upstream-changes.json'

function mtimeOf(path: string): number | null {
  try { return statSync(path).mtimeMs } catch { return null }
}

/** Is the upstream number still a MEASUREMENT, or has it become a memory?
 *
 *  Three ways it stops being a measurement, in the order they bite:
 *  the writer is gone (rename, bad merge, lost file) -> nothing will ever
 *  update it again; the file is missing or undated -> there is nothing to
 *  trust; the file is old -> the weekly timer stopped firing. Only the last
 *  one is visible on the card itself, which is why the other two are `bad`. */
export function upstreamRows(
  now: number = Date.now(),
  // Injectable so the tests can drive every branch (missing / stale / dead
  // timer / offline) without a store/ file next to them -- the test worktree
  // has no store/, and a check that only runs where its data happens to sit
  // is not a check.
  status: UpstreamSyncStatus | null = readUpstreamSyncStatus(now),
  writerExists: boolean = existsSync(join(PROJECT_ROOT, UPSTREAM_WRITER)),
  changesMtime: number | null = mtimeOf(join(PROJECT_ROOT, UPSTREAM_CHANGES_FILE)),
): HealthRow[] {
  const rows: HealthRow[] = []
  if (!writerExists) {
    rows.push({ id: 'upstream_no_writer', status: 'bad', params: { f: UPSTREAM_WRITER } })
  }
  const st = status
  if (!st || st.ageDays === null) {
    rows.push({ id: 'upstream_unmeasured', status: 'warn' })
    return rows
  }
  if (st.ageDays > STALE_AFTER_DAYS) {
    // Two missed weekly runs is a stall; a month of silence is a dead timer.
    rows.push({
      id: 'upstream_stale',
      status: st.ageDays > 30 ? 'bad' : 'warn',
      params: { d: st.ageDays },
    })
  } else if (!st.fetchOk) {
    rows.push({ id: 'upstream_no_fetch', status: 'warn' })
  } else {
    rows.push({ id: 'upstream_ok', status: 'ok', params: { d: st.ageDays } })
  }
  // A lista kulon kerdes: a szam lehet mai, mikozben a "mi valtozott?" lista
  // hetek ota all -- olyankor a Boss regi tetelekbol dontene.
  if (changesMtime === null) {
    rows.push({ id: 'upstream_changes_missing', status: 'warn' })
  } else {
    const napja = Math.max(0, Math.floor((now - changesMtime) / 86_400_000))
    if (napja > STALE_AFTER_DAYS) {
      rows.push({ id: 'upstream_changes_stale', status: 'warn', params: { d: napja } })
    }
  }
  return rows
}

/**
 * A NEVESITETT (agens-sajat) Claude-bejelentkezesek.
 *
 * MIERT KELL KULON SOR. A claudeAuthRow() csak a telepites sajat ~/.claude
 * bejelentkezeset nezi, es a zold szovege KIFEJEZETTEN megnyugtat a tobbi
 * agens felol: "tovabbi N agens sajat fiokkal dolgozik, azokat ez nem erinti."
 * Ez igaz arra, hogy az alapertelmezett bejelentkezes nem erinti oket -- de
 * arrol egyetlen sor sem szolt, ha egy ilyen sajat fiok maga jelentkezett ki.
 * Pontosan igy tudott az usalackor napokig halottan ulni ugy, hogy az
 * Attekintes vegig zold volt (Boss, 2026-08-29).
 *
 * A NULLA ITT KET DOLGOT JELENT. Ha nincs regiszter-fajl, ez friss telepites:
 * nincs nevesitett fiok, a csend a helyes valasz. Ha VAN fajl, de nem tudom
 * elolvasni vagy ertelmezni, az nem "nulla fiok", hanem "nem latok oda" -- es
 * az a leghangosabb sor, mert ilyenkor errol a keprol semmit nem tudok.
 *
 * Csak fajl, halozat nelkul: a modul tobbi soraval egyutt minden lekeresnel
 * lefut.
 */
const CLAUDE_BIN = makeLazyBinResolver('claude')

export type NamedCred = 'be' | 'ki' | 'vak'

/**
 * MIERT A CLI ES NEM A FAJL. Az elso valtozat a fiok-mappa
 * .credentials.json-jat olvasta -- es MERVE mindket elo fiokrol azt allitotta
 * volna, hogy ki van jelentkezve, holott mindketto dolgozott: ezeknel a
 * bejelentkezes egyaltalan nem abban a fajlban lakik. Egy hamis piros sor
 * rosszabb a hianyzo sornal, mert leszoktatja az embert arrol, hogy odanezzen.
 * A hiteles forras a CLI sajat valasza -- ugyanaz, amit a Fiokok oldal is
 * kerdez.
 *
 * A HARMADIK ALLAPOT NEM LUXUS. A kesz readIdentity() a sikertelen probat is
 * loggedIn:false-kent adja vissza, vagyis nala a "nem tudtam megkerdezni"
 * megkulonboztethetetlen a "ki van jelentkezve"-tol. Az onellenorzesben pont
 * ez a kulonbseg a lenyeg, ezert kerdezzuk kulon.
 */
/** A legutobbi proba altal LATOTT cim, config-konyvtaranként. A cim ugyanabbol
 *  a valaszbol jon, amibol a be/ki/vak allapot -- igy az azonossag-ellenorzes
 *  nem inditja ujra a CLI-t fiokonkent masodszor is. */
const utolsoCim = new Map<string, string | null>()

function authStatusEnv(configDir: string): NodeJS.ProcessEnv {
  return { ...process.env, NO_COLOR: '1', CLAUDE_CONFIG_DIR: configDir }
}

/** A `claude auth status --json` kimenetenek ertelmezese (a cimet is megjegyzi). */
function parseAuthStatus(configDir: string, out: string): NamedCred {
  if (!out.trim()) return 'vak'
  try {
    const o = JSON.parse(out) as Record<string, unknown>
    if (!o || typeof o !== 'object') return 'vak'
    utolsoCim.set(configDir, typeof o.email === 'string' && o.email.trim() ? o.email.trim() : null)
    // #1004: signed out of the login file but running on a one-year key is
    // still a working account.
    return o.loggedIn === true || activeYearKeyFile(configDir) ? 'be' : 'ki'
  } catch { return 'vak' }
}

export function namedLoginProbe(configDir: string): NamedCred {
  let out: string
  try {
    out = execFileSync(CLAUDE_BIN(), ['auth', 'status', '--json'], {
      timeout: 20_000, encoding: 'utf-8',
      env: authStatusEnv(configDir),
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch (e) {
    // MERVE: kijelentkezett fiokra a CLI exit 1-gyel lep ki, de a valaszt
    // AKKOR IS kiirja. Ha itt csak elkapnank a hibat, minden kijelentkezes
    // "nem latok oda"-kent jelenne meg -- pontosan a megkulonboztetes veszne
    // el, amiert ez a sor keszul. Ezert a kimenetet a hibaobjektumbol is
    // elovesszuk; csak az az igazi vaksag, amikor nincs mit elolvasni.
    const st = (e as { stdout?: string | Buffer })?.stdout
    if (st === undefined || st === null) return 'vak'
    out = typeof st === 'string' ? st : st.toString('utf-8')
  }
  return parseAuthStatus(configDir, out)
}

/** Ugyanaz a proba, de a szervert nem allitja meg (aszinkron gyerekfolyamat). */
export function namedLoginProbeAsync(configDir: string): Promise<NamedCred> {
  return new Promise(resolve => {
    try {
      execFile(CLAUDE_BIN(), ['auth', 'status', '--json'], {
        timeout: 20_000, encoding: 'utf-8', env: authStatusEnv(configDir),
      }, (_err, stdout) => {
        // Kijelentkezett fioknal exit 1, de a valasz a stdout-on van (lasd fent).
        resolve(parseAuthStatus(configDir, typeof stdout === 'string' ? stdout : ''))
      })
    } catch { resolve('vak') }
  })
}

// #390: az Attekintes minden betoltesekor lefuto onellenorzes fiokonkent
// SZINKRON inditotta a `claude auth status`-t -- 2026-09-25-en merve 1,3-2,5
// mp, amig a teljes dashboard allt (minden mas keres is erre vart). A proba
// eredmenye ezert egy percig ervenyes; utana a regi valasz megy ki, a friss
// pedig ASZINKRON a hatterben jon. Csak a legelso, meg semmit nem latott
// konyvtar kerdez szinkron -- ezt az inditaskori elomelegites (prewarm) elore
// kitolti, igy a gyakorlatban nem fordul elo.
const LOGIN_PROBE_TTL_MS = 60_000
const loginProbeCache = new Map<string, { st: NamedCred; at: number }>()
const loginProbeInFlight = new Map<string, Promise<NamedCred>>()

// #943/#988: every expired row asked for a refresh in the same turn, and the
// spawns (5-155 ms of main thread each) added up into one freeze.
const PROBE_SLOTS = 2
let probeSlotsBusy = 0
const probeQueue: Array<() => void> = []

async function inProbeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (probeSlotsBusy < PROBE_SLOTS) probeSlotsBusy++
  else await new Promise<void>(resolve => probeQueue.push(resolve))
  try {
    await yieldToLoop()
    return await fn()
  } finally {
    const next = probeQueue.shift()
    if (next) next(); else probeSlotsBusy--
  }
}

function refreshLoginProbe(configDir: string): Promise<NamedCred> {
  const running = loginProbeInFlight.get(configDir)
  if (running) return running
  const p = inProbeSlot(() => namedLoginProbeAsync(configDir))
    .then(st => { loginProbeCache.set(configDir, { st, at: Date.now() }); return st })
    .finally(() => { loginProbeInFlight.delete(configDir) })
  loginProbeInFlight.set(configDir, p)
  return p
}

/** Gyorsitott proba: friss talalat -> azonnal; regi -> azonnal + hatterfrissites. */
export function namedLoginProbeCached(configDir: string, now: number = Date.now()): NamedCred {
  const hit = loginProbeCache.get(configDir)
  if (hit) {
    // setImmediate: a frissites gyerekfolyamatanak inditasa (spawn) SZINKRON resz -- 2026-10-09-en terhelt gepen
    // merve 5-155 ms, mig a tiszta cache-talalat 0,0 ms. A hivo azonnali valaszt kapott igeretkent, ezert a
    // spawn a valasz UTAN fut, nem benne. Tobb hivas egy korben sem indit tobbet: a loginProbeInFlight osszevonja.
    if (now - hit.at >= LOGIN_PROBE_TTL_MS) {
      setImmediate(() => { void refreshLoginProbe(configDir).catch(() => { /* a regi marad */ }) })
    }
    return hit.st
  }
  const st = namedLoginProbe(configDir)
  loginProbeCache.set(configDir, { st, at: Date.now() })
  return st
}

/** Every config dir the self-check asks about. */
function knownLoginDirs(): string[] {
  const dirs = new Set<string>([join(homedir(), '.claude')])
  const main = resolveMainAgentConfigDir()
  if (main) dirs.add(main)
  try {
    if (existsSync(CLAUDE_PLANS_PATH)) {
      for (const p of resolveClaudePlans(readFileSync(CLAUDE_PLANS_PATH, 'utf-8'), homedir())) {
        try { if (statSync(p.configDir).isDirectory()) dirs.add(p.configDir) } catch { /* nincs mappa */ }
      }
    }
  } catch { /* olvashatatlan lista: a sor maga majd jelzi */ }
  return [...dirs]
}

function probeAll(dirs: string[]): Promise<unknown> {
  return Promise.all(dirs.map(d => refreshLoginProbe(d).catch((): NamedCred => 'vak')))
}

/** Inditaskor: minden ismert config-konyvtar probaja a hatterben. */
export function prewarmLoginProbes(): Promise<unknown> {
  // #943: at most 2 `claude auth status` children at once (inProbeSlot) -- all of them together (6+ on a
  // many-account fleet) right after a dashboard restart pushed the load to 15 on 8 cores and froze it for 3 s.
  return probeAll(knownLoginDirs())
}

/** Only the dirs never probed yet: without this their first row would run the CLI synchronously. */
export function primeLoginProbes(): Promise<unknown> {
  return probeAll(knownLoginDirs().filter(d => !loginProbeCache.has(d)))
}

/** Csak teszthez. */
export function _resetLoginProbeCacheForTest(): void { loginProbeCache.clear(); loginProbeInFlight.clear() }

/** Kit latott a legutobbi proba ebben a konyvtarban. `undefined` = nem tudom
 *  (nem futott proba, vagy nem lehetett elolvasni) -- ez NEM "nincs cim". */
export function namedLoginEmail(configDir: string): string | null | undefined {
  return utolsoCim.get(configDir)
}

export function namedLoginRows(
  plansPath: string = CLAUDE_PLANS_PATH,
  ertelmez: (raw: string) => ClaudePlan[] = raw => resolveClaudePlans(raw, homedir()),
  proba: (configDir: string) => NamedCred = namedLoginProbeCached,
  // A cim ugyanabbol a valaszbol jon, amibol a be/ki/vak allapot: nincs masodik
  // CLI-hivas fiokonkent. Tesztbol injektalhato.
  cimOlvaso: (configDir: string) => string | null | undefined = namedLoginEmail,
  // Az upstream (gep sajat ~/.claude) bejelentkezest szurni kell az utkozes-
  // ellenorzesbol: ha egy nevesitett elofizetes ugyanazon a fiokon ul, mint a
  // gep sajat fiokja, az szandekos es nem hiba (Boss, 2026-09-13). Ezt az adatot
  // az upstream configDir-bol lehet lekerni (szerkeszteshez injektalhato tesztbol).
  upstreamConfigDir: string = join(homedir(), '.claude'),
): HealthRow[] {
  if (!existsSync(plansPath)) return []
  let raw: string
  try { raw = readFileSync(plansPath, 'utf-8') } catch {
    return [{ id: 'named_login_unreadable', status: 'warn', params: { f: plansPath } }]
  }
  try {
    if (!Array.isArray(JSON.parse(raw))) throw new Error('nem lista')
  } catch {
    return [{ id: 'named_login_broken', status: 'bad', params: { f: plansPath } }]
  }
  const plans = ertelmez(raw)
  if (plans.length === 0) {
    // A fajl ott van es ertelmes JSON, megis egy tetel sem allta ki az
    // ellenorzest: a Fiokok oldal ures lesz, minden ok nelkul.
    return [{ id: 'named_login_none_valid', status: 'warn', params: { f: plansPath } }]
  }
  // Az upstream (gep sajat) fiokjanak e-mail-cimet elore lekerjuk, hogy szurni
  // tudjuk az utkozes-ellenorzesbol.
  const upstreamCim = (() => {
    const raw = cimOlvaso(upstreamConfigDir)
    if (!raw) return null
    const trimmed = raw.trim().toLowerCase()
    return trimmed.length > 0 ? trimmed : null
  })()

  const kint: string[] = []
  const vak: string[] = []
  // KI VAN A SLOTBAN. Cimenkent gyujtve: ha ket kulon nevu elofizetes ugyanarra
  // az Anthropic-fiokra mutat, ketten eszik ugyanannak az egy fioknak a
  // kereteit, es a masik hasznalatlanul all -- Boss, 2026-08-29. A rogzitett
  // cimtol valo eltereshez ugyanez a menet adja az adatot.
  const cimenkent = new Map<string, string[]>()
  const elcsuszott: string[] = []
  let rendben = 0
  for (const p of plans) {
    const nev = p.label || p.id
    // A hianyzo mappa nem "kijelentkezve": arrol a fiokrol egyszeruen nem
    // tudok semmit. A kettot sose keverjuk ossze.
    let mappa = false
    try { mappa = statSync(p.configDir).isDirectory() } catch { mappa = false }
    if (!mappa) { vak.push(nev); continue }
    const st = proba(p.configDir)
    if (st === 'be') {
      rendben++
      const cim = cimOlvaso(p.configDir)
      if (cim) {
        const kulcs = cim.trim().toLowerCase()
        // Ha ez az e-mail az upstream-del egyezik, nem adjuk hozzá az ütközés-
        // partnerek közé (szándékos és állandó kapcsolódás).
        if (upstreamCim !== null && kulcs === upstreamCim) {
          // nem adunk hozzá az ütközés-listához
        } else {
          cimenkent.set(kulcs, [...(cimenkent.get(kulcs) || []), nev])
        }
        const vart = (p.expectedEmail || '').trim().toLowerCase()
        if (vart && vart !== kulcs) elcsuszott.push(`${nev} (${cim})`)
      }
    } else if (st === 'ki') kint.push(nev)
    else vak.push(nev)
  }
  // Ha egy nevesitett elofizetes ugyanazon a fiokon ul, mint a gep sajat
  // (~/.claude) bejelentkezese, az NEM hiba: szandekosan igy van (pl. egy agens
  // a gep sajat Anthropic-fiokjaval/keretevel dolgozik). Boss, 2026-09-13. Ezt
  // korabban a `named_login_same_as_host` sor pirosnak jelezte -- levettuk. Ami
  // hiba MARAD: ha KET KULON NEVU elofizetes ul ugyanazon a fiokon (az egyik
  // hasznalatlanul all, ketten eszik ugyanazt a keretet -- Boss, 2026-08-29).
  const rows: HealthRow[] = []
  for (const [cim, nevek] of cimenkent) {
    if (nevek.length >= 2) {
      rows.push({
        id: 'named_login_same_account',
        status: 'bad',
        params: { n: nevek.length, names: nevek.join(', '), email: cim },
      })
    }
  }
  if (elcsuszott.length > 0) {
    rows.push({
      id: 'named_login_drift',
      status: 'bad',
      params: { n: elcsuszott.length, names: elcsuszott.join(', ') },
    })
  }
  if (kint.length > 0) {
    rows.push({ id: 'named_login_out', status: 'bad', params: { n: kint.length, names: kint.join(', ') } })
  }
  if (vak.length > 0) {
    rows.push({ id: 'named_login_blind', status: 'warn', params: { n: vak.length, names: vak.join(', ') } })
  }
  // A zold sor csak akkor jarhat, ha TENYLEG nincs semmi baj. Elesben eppen ez
  // allt egy piros sor mellett: "2 nevesitett bejelentkezes rendben", kozben a
  // kettobol ketto ugyanabban a fiokban ult. Egy felrevezeto zold sor rosszabb,
  // mint a hallgatas.
  if (kint.length === 0 && vak.length === 0 && rows.length === 0) {
    rows.push({ id: 'named_login_ok', status: 'ok', params: { n: rendben } })
  }
  return rows
}

/**
 * A FO AGENS (~/.claude) fiokjanak azonossag-ellenorzese.
 *
 * Boss, 2026-09-13: a fo agens loginja magatol atcsuszott egy masik fiokra, es
 * SEMMI nem szolt -- a nevesitett elofizetesekre volt drift-ellenorzes, a fo
 * agensre NEM. Ez a fuggveny potolja: az elso megfigyelt cim rogzul, es ha
 * kesobb mas fiok van a fo agensben, az piros drift-sor lesz. Fuggetlen a
 * plan-nyilvantartastol (namedLoginRows), ezert friss telepitesen -- ahol meg
 * egyetlen plan sincs -- is fut.
 *
 * A NULLA/CSEND itt is ket dolog: ha nem tudtuk megkerdezni a fo agens fiokjat,
 * az 'blind' (warn), NEM "rendben". Elso megfigyeleskor csendben rogzitjuk a
 * cimet (nincs sor), a kesobbi driftet hangosan jelezzuk.
 */
export function mainAccountRows(
  mainConfigDir: string = join(homedir(), '.claude'),
  proba: (configDir: string) => NamedCred = namedLoginProbeCached,
  cimOlvaso: (configDir: string) => string | null | undefined = namedLoginEmail,
  olvasRogzitett: () => string | null = readMainExpectedEmail,
): HealthRow[] {
  const st = proba(mainConfigDir)
  const probeOk = st !== 'vak'
  const loggedIn = st === 'be'
  const actual = cimOlvaso(mainConfigDir)
  const verdict = mainAccountVerdict(probeOk, loggedIn, actual, olvasRogzitett())
  switch (verdict.kind) {
    case 'blind':
      return [{ id: 'main_login_blind', status: 'warn', params: {} }]
    case 'signed_out':
      // A kijelentkezes maga mashol (claudeAuthRow) mar piros -- itt nem
      // duplazzuk.
      return []
    case 'unpinned':
      // NEM rogzitunk automatikusan (Boss, 2026-09-14): a felhasznalo a kartya
      // fiok-gombjabol valasztja ki es fixalja a helyes fiokot. Igy egy friss
      // telepitesen, ahol valaki eloszor egy fiokkal lep be aztan masikkal,
      // SOHA nem villan fel egy "hiba" -- csak azt latja, melyik fiok van
      // eppen bent, es a kartyarol allitja be, melyiket akarja.
      return []
    case 'drift':
      // A felhasznalo MAGA rogzitett egy fiokot, es most tenyleg mas van bent.
      // Ez valos, de NEM program-hiba: 'warn' (nem 'bad'/piros ❌), es a szoveg
      // a kartya fiok-gombjahoz iranyit, ahol egy kattintassal javithato.
      return [{
        id: 'main_login_drift',
        status: 'warn',
        params: { expected: verdict.expected, actual: verdict.actual },
      }]
    case 'ok':
      return []
  }
}

/**
 * A Google OAuth-kliens. Enelkul a Fiokok oldal "Google-fiok bekotese" gombja
 * elindul, aztan elhal -- es a mar bekotott cimek egyike sem tud tokent
 * frissiteni: se level, se naptar, se Drive, se fotok.
 *
 * A NULLA itt is ket dolog: friss telepitesen sem kliens, sem fiok nincs, az
 * a normalis allapot -- csend. Ha viszont MAR van bekotott cim es kozben a
 * kliens-fajl eltunt, az nema uzemszunet, es azt ki kell mondani.
 */
export function googleClientRows(
  vanKulcs: boolean = googleOauthClientPresent(),
  hanyCim: () => number = () => listGoogleAccounts().length,
): HealthRow[] {
  if (vanKulcs) return []
  let db = 0
  try { db = hanyCim() } catch {
    return [{ id: 'google_client_blind', status: 'warn', params: {} }]
  }
  if (db === 0) return []
  return [{ id: 'google_client_missing', status: 'bad', params: { n: db } }]
}

/**
 * ARVA VAULT-KOTESEK. Egy kotes azt mondja: "ez az MCP-szerver ezt a
 * kulcsot kapja". Ha a kulcs kozben eltunt a Vaultbol, a kotes ottmarad, es a
 * szerver egy URES kornyezeti valtozot kap -- se hibauzenet, se piros pont,
 * csak annyi, hogy az az egy eszkoz nem mukodik.
 *
 * A NULLA itt is ket dolog: nincs kotes-fajl = friss telepites, csend. Van
 * fajl, de nem tudom elolvasni = nem latok oda, nem "nulla kotes".
 */
export function vaultBindingRows(
  kotesPath: string = join(PROJECT_ROOT, 'store', 'vault-bindings.json'),
  kulcsIdk: () => string[] = () => listSecrets().map(k => k.id),
): HealthRow[] {
  if (!existsSync(kotesPath)) return []
  let lista: Array<{ vaultSecretId?: unknown; envVar?: unknown }>
  try {
    const o = JSON.parse(readFileSync(kotesPath, 'utf-8')) as { bindings?: unknown }
    if (!Array.isArray(o?.bindings)) throw new Error('nincs bindings lista')
    lista = o.bindings as Array<{ vaultSecretId?: unknown; envVar?: unknown }>
  } catch {
    return [{ id: 'vault_binding_blind', status: 'warn', params: { f: kotesPath } }]
  }
  if (lista.length === 0) return []
  let megvan: Set<string>
  try { megvan = new Set(kulcsIdk()) } catch {
    // A koteseket latom, a kulcsokat nem -- ilyenkor NEM allitom, hogy arvak.
    return [{ id: 'vault_binding_blind', status: 'warn', params: { f: kotesPath } }]
  }
  const arvak: string[] = []
  for (const b of lista) {
    if (typeof b?.vaultSecretId !== 'string') continue
    if (!megvan.has(b.vaultSecretId)) {
      arvak.push(typeof b.envVar === 'string' && b.envVar ? b.envVar : b.vaultSecretId)
    }
  }
  if (arvak.length > 0) {
    return [{ id: 'vault_binding_orphan', status: 'bad', params: { n: arvak.length, names: arvak.join(', ') } }]
  }
  return [{ id: 'vault_binding_ok', status: 'ok', params: { n: lista.length } }]
}

/**
 * SAJÁT KULCSOS ÁGENS KULCS NÉLKÜL. Egy GLM-re, DeepSeekre vagy OpenRouterre
 * állított ágens akkor is ELINDUL, ha a kulcsa nincs a Vaultban: üres
 * `ANTHROPIC_AUTH_TOKEN`-nel indul, és a 401 a saját tmux-paneljében jelenik
 * meg, ahova senki nem néz. Kívülről ez egy futó ágens, ami nem válaszol --
 * pontosan az a néma hiba, amiért ez a kártya létezik.
 *
 * A kijelentkeztető gomb (2026-09-02) óta ezt az állapotot két kattintással
 * elő lehet állítani, tehát a hurok itt záródik be: a kulcs kivétele után az
 * Áttekintés kimondja, kit hagyott kulcs nélkül.
 *
 * A besorolás ugyanaz az egy függvény, amit az indító és a törlés-előnézet
 * használ (`requiredKeyForModel`), így a sor nem tud elcsúszni attól, ami
 * valójában történik.
 *
 * A NULLA itt is két dolog: friss telepítésen nincs saját kulcsos ágens, az a
 * normális állapot -- csend. Ha viszont az ágensek mappáját vagy a Vaultot nem
 * tudom elolvasni, azt nem nevezem rendben lévőnek.
 */
export function providerKeyRows(
  roster: () => AgentRoster = allAgentModels,
  vanKulcs: (id: string) => boolean = id => {
    const v = getSecret(id)
    return typeof v === 'string' && v.trim() !== ''
  },
): HealthRow[] {
  let r: AgentRoster
  try { r = roster() } catch { return [{ id: 'provider_key_blind', status: 'warn', params: {} }] }
  if (!r.rosterOk) return [{ id: 'provider_key_blind', status: 'warn', params: {} }]
  const kell = new Map<string, string[]>()
  for (const a of r.models) {
    const id = requiredKeyForModel(a.model)
    if (!id) continue
    const lista = kell.get(id)
    if (lista) lista.push(a.name)
    else kell.set(id, [a.name])
  }
  if (kell.size === 0) return r.blind > 0 ? [{ id: 'provider_key_blind', status: 'warn', params: {} }] : []
  const hianyzo: string[] = []
  const hianyzoKulcsok: string[] = []
  let osszes = 0
  for (const [id, nevek] of kell) {
    osszes += nevek.length
    let megvan: boolean
    try { megvan = vanKulcs(id) } catch {
      return [{ id: 'provider_key_blind', status: 'warn', params: {} }]
    }
    if (!megvan) {
      hianyzo.push(...nevek)
      hianyzoKulcsok.push(id)
    }
  }
  if (hianyzo.length > 0) {
    return [{
      id: 'provider_key_missing',
      status: 'bad',
      params: { n: hianyzo.length, names: hianyzo.join(', '), keys: hianyzoKulcsok.join(', ') },
    }]
  }
  if (r.blind > 0) return [{ id: 'provider_key_blind', status: 'warn', params: {} }]
  return [{ id: 'provider_key_ok', status: 'ok', params: { n: osszes } }]
}

/**
 * A Claude-bejelentkezes. Ez az egyetlen hozzaferes, ami nelkul SEMMI nem
 * mukodik -- se agens, se utemezett feladat, se Telegram -- ezert kap sort a
 * zold allapotban is (Boss, 2026-08-20: "ha az alatta levo zoldek egyike sem
 * vonatkozik erre a hibara, akkor ez a hiba miert nincs megjelenitve zolden
 * hogy minden rendben ezzel is?").
 *
 * `bad`, nem `warn`: kijelentkezve a rendszer nem "kevesbe jo", hanem all.
 */
function claudeAuthRow(): HealthRow {
  const st = claudeAuthState()
  const dependents = defaultLoginDependents().length
  const others = unaffectedByDefaultLogin().length
  const params = { n: dependents, others }
  if (st.present) return { id: 'claude_auth_ok', status: 'ok', params }
  // Ket kulon szoveg, mert ket kulon teendo: az "emptied" agon a bejelentkezes
  // MEGVOLT es elveszett (ilyenkor a /login ujra megoldja), a "none" agon meg
  // sose volt (ilyenkor a vegigvezeto valo).
  //
  // A SULY a MERT hatasbol jon, nem feltetelezesbol. Boss, 2026-08-21, a
  // korabbi szovegrol ("emiatt egyik ugynok sem tud dolgozni"): "ez hamis
  // allitas. mert most is tudok veled dolgozni!" -- igaza volt: sajat fiokos
  // es nem-Claude agensek ettol fuggetlenul mennek. Ha EGY agens sem fugg az
  // alapertelmezett bejelentkezestol, ez nem uzemszunet, csak hianyzo
  // beallitas -- pirosat arra kolteni ugyanaz a hiba, forditva.
  return {
    id: st.source === 'emptied' ? 'claude_auth_lost' : 'claude_auth_missing',
    status: dependents > 0 ? 'bad' : 'warn',
    params,
  }
}


// === Ami magatol elromlik, es addig NEM szol ==============================

/** A napi git-lehuzas allapota, ahogy a `syncAllRepos` hagyja maga utan. */
export const GIT_SYNC_FILE = 'git-sync.json'
/** A gepi (parancs-tipusu) kartyak eredmenye. */
export { COMMAND_HEALTH_FILE }
/** Ennyi nap utan a napi lehuzas mar nem "kesik", hanem all. */
export const GIT_PULL_STALE_DAYS = 3

/**
 * Meddig CSENDES a halozat-hiany, es mikortol hangos?
 *
 * Boss, 2026-08-26 dontese: ``csendben ujraprobal, 6 ora utan szol``. A ket
 * hatar ket kulonbozo allitast valaszt szet:
 *
 *  - 6 ora alatt: a gep valoszinuleg most ebredt, vagy a halozat percekre
 *    elment. A rendszer magatol ujraprobal, es a felulet ZOLD marad -- de a
 *    sor akkor is ott van, tehat nem hallgatunk, csak nem riasztunk.
 *  - 6 ora felett: ennyi ido alatt egy atmeneti zavar helyreallt volna. Ha
 *    meg mindig nincs halozat, a tarolok tenylegesen elavulnak.
 *  - 24 ora felett: egy egesz nap kimaradt. Ez mar piros.
 */
export const GIT_PULL_OFFLINE_LOUD_H = 6
export const GIT_PULL_OFFLINE_DEAD_H = 24

function olvasJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, 'utf-8')) as T } catch { return null }
}

/** A kartyak es a szerverek nevei a LEMEZROL jonnek, a kliens pedig escape
 *  nelkul rendereli a params-t. Ezert csak ez a szukitett keszlet mehet at.
 *
 *  A `:` `@` `/` 2026-09-02 ota bent van, mert nelkuluk a nev OLVASHATATLANNA
 *  valt: a `plugin:telegram:telegram` ugy jelent meg az Attekintesben, hogy
 *  `plugintelegramtelegram` (Boss: "nem tiszta nekem hogy mit es hol kell
 *  csinalni"). Mindharom karakter HTML-semleges -- `<`, `>`, `&`, `"`, `'`
 *  tovabbra sem mehet at, tehat a szures oka valtozatlanul all. */
function tisztaNev(s: string): string {
  return String(s).replace(/[^A-Za-z0-9._:@/ -]/g, '').trim().slice(0, 40)
}

interface GitSyncEredmeny {
  rel?: string
  state?: string
  message?: string
}

interface GitSyncAllapot {
  finishedAt?: string
  results?: unknown[]
  errors?: number
  /** Halozat hianyaban el nem ert tarolok szama -- NEM hiba. Regi
   *  allapotfajlban hianyzik, ezert opcionalis: ilyenkor 0-nak szamit. */
  offline?: number
  /** Mikor kezdodott a mostani halozat-hianyos idoszak (ISO). */
  offlineSince?: string | null
  rootError?: string
}

/**
 * Miert nem sikerult a lehuzas?
 *
 * Boss, 2026-08-23: az onellenorzes azt allitotta, "altalaban hianyzo vagy
 * rossz kulcs az ok" -- kozben mind az ot hiba `Could not resolve host` volt,
 * vagyis halozat. A tippelt ok rosszabb a semminel: kulcsot mentem volna
 * javitani egy DNS-kieses miatt. Ezert az okot a TENYLEGES hibauzenetekbol
 * olvassuk ki, es ha nem ismerjuk fel, nem talalunk ki semmit.
 */
export function hibaOka(uzenetek: string[]): 'net' | 'auth' | '' {
  const sz = uzenetek.join(' | ').toLowerCase()
  const halozat = /could not resolve host|connection timed out|connection refused|network is unreachable|operation timed out|temporary failure in name resolution/.test(sz)
  const kulcs = /authentication failed|could not read username|could not read password|permission denied|terminal prompts disabled|invalid username or (token|password)|http 40[13]/.test(sz)
  // Vegyes okoknal egyik cimke sem igaz az egesz halmazra -- inkabb ne
  // allitsunk okot, mint rosszat.
  if (halozat && !kulcs) return 'net'
  if (kulcs && !halozat) return 'auth'
  return ''
}

/** A fiokonkenti git-tokenek. Csak a KULCSAIT nezzuk -- az erteket soha. */
export const GIT_TOKENS_FILE = '.git-tokens.json'

/** A napi lehuzas kartyaja: letezik-e, es be van-e kapcsolva. */
function gitPullKartya(): { letezik: boolean; bekapcsolva: boolean } {
  const d = olvasJson<{ enabled?: boolean }>(join(SCHEDULED_TASKS_DIR, GIT_PULL_TASK, 'task-config.json'))
  if (!d) return { letezik: false, bekapcsolva: false }
  return { letezik: true, bekapcsolva: d.enabled !== false }
}

/**
 * Van-e egyaltalan git bekotve? Ket olcso, fajl-alapu jel:
 * talalt-e repot a legutobbi menet, illetve van-e beallitott fiok-token.
 * Nem jarjuk be a fat: a depo a `/mnt/f`-en ul, ott egy bejaras masodpercekig
 * tart -- ez a modul viszont MINDEN attekintes-betoltesnel lefut.
 */
function gitBekotve(run: GitSyncAllapot | null): boolean {
  if (run && Array.isArray(run.results) && run.results.length > 0) return true
  const t = olvasJson<Record<string, unknown>>(join(STORE_DIR, GIT_TOKENS_FILE))
  return !!t && Object.keys(t).length > 0
}

/**
 * A napi git-lehuzas.
 *
 * Ez a check a 2026-08-22-i hibabol szuletett: hat ceges tarolobol OT nem
 * frissult, mert rossz kulcsot kerestunk hozza. A `fetch` hibaval tert vissza,
 * a szam ott allt az allapotfajlban -- es soha senki nem nezte meg. A felulet
 * vegig azt mutatta, hogy minden rendben.
 *
 * Boss, 2026-08-22: "szoljon a rendszer ha van git bekotve es ez az utemezes
 * megsem tortenik meg!" Ezert a check nem a kartyat kerdezi, hanem az
 * EREDMENYT: mikor futott le utoljara, es hozott-e mindent.
 *
 * A legveszelyesebb eset a KIKAPCSOLT kartya. A `startGitSync()` csak azt
 * nezi, LETEZIK-e a kartya fajlja -- azt nem, hogy be van-e kapcsolva. Egy
 * kikapcsolt kartya tehat a rejtett hat-oras tartalek-idozitot is elnemitja,
 * es onnantol SEMMI nem huz le, teljesen csendben.
 */
export function gitPullRows(
  now: number = Date.now(),
  run: GitSyncAllapot | null = olvasJson<GitSyncAllapot>(join(STORE_DIR, GIT_SYNC_FILE)),
  kartya: { letezik: boolean; bekapcsolva: boolean } = gitPullKartya(),
  vanGit: boolean = gitBekotve(run),
): HealthRow[] {
  if (kartya.letezik && !kartya.bekapcsolva) {
    // Bekotott git mellett ez adatvesztes-kozeli allapot: a tavoli valtozasok
    // gyulnek, nalunk meg all az ido -- ezert `bad`, nem `warn`.
    return [{ id: 'git_pull_disabled', status: vanGit ? 'bad' : 'warn' }]
  }
  // A depo gyokeret nem lehetett bejarni. Ez a `!vanGit` ag ELE kell, mert
  // pont ugy latszik, mintha nem volna bekotve git: nulla repot talalt a
  // bejaras. Csak eppen nem azert, mert nincs -- hanem mert nem latott oda.
  if (run && run.rootError) return [{ id: 'git_pull_root_unreachable', status: 'bad' }]
  // Nincs bekotve git: nincs mit lehuzni, es nincs mirol szolni.
  if (!vanGit) return []

  const veg = run && run.finishedAt ? Date.parse(run.finishedAt) : NaN
  if (!Number.isFinite(veg)) return [{ id: 'git_pull_never', status: 'warn' }]

  const rows: HealthRow[] = []
  const napja = Math.max(0, Math.floor((now - veg) / 86_400_000))
  const hiba = Number(run && run.errors) || 0
  const db = run && Array.isArray(run.results) ? run.results.length : 0

  if (hiba > 0) {
    // A szam onmagaban nem teendo. Boss, 2026-08-23: "miert keres plusz 5 git
    // tarolot? hiszen nincsennek!" -- dehogynem voltak, csak a sor nem mondta
    // meg, MELYIK otrol beszel. Ezert a sor megnevezi oket, es a VALODI okot
    // mondja, nem egy tippet.
    const eredmenyek = run && Array.isArray(run.results) ? (run.results as GitSyncEredmeny[]) : []
    const rosszak = eredmenyek.filter((r) => r && typeof r === 'object' && r.state === 'error')
    const nevek = rosszak
      .map((r) => tisztaNev(String(r.rel || '').split('/').filter(Boolean).pop() || ''))
      .filter(Boolean)
    const ok = hibaOka(rosszak.map((r) => String(r.message || '')))
    const id = nevek.length === 0 ? 'git_pull_errors' : ok ? 'git_pull_errors_' + ok : 'git_pull_errors_named'
    // Hosszu listat nem irunk ki: a kartya ket sorra van meretezve.
    const lista = nevek.length > 4 ? nevek.slice(0, 4).join(', ') + ', +' + (nevek.length - 4) : nevek.join(', ')
    rows.push({ id, status: 'bad', params: { n: hiba, all: db, names: lista } })
  }
  // HALOZAT-HIANY. Kulon sor, kulon hangero -- nem a hibak kozott.
  //
  // Ez a sor a 2026-08-26-i reggel miatt letezik: het tarolo elhasalt
  // `Could not resolve host: github.com`-mal, mert a lehuzas ebredes utan
  // azonnal futott. Egy oraval kesobb minden mukodott, de a piros sor ott
  // maradt egesz napra, es azt sugallta, hogy a tarolok elromlottak.
  // Nem romlottak el: nem lattunk oda.
  const offline = Number(run && run.offline) || 0
  if (offline > 0) {
    const ota = run && run.offlineSince ? Date.parse(run.offlineSince) : NaN
    const oraja = Number.isFinite(ota) ? Math.max(0, Math.floor((now - ota) / 3_600_000)) : 0
    const status: HealthRow['status'] =
      oraja >= GIT_PULL_OFFLINE_DEAD_H ? 'bad' : oraja >= GIT_PULL_OFFLINE_LOUD_H ? 'warn' : 'ok'
    rows.push({ id: 'git_pull_offline', status, params: { n: offline, all: db, h: oraja } })
  }
  if (napja > GIT_PULL_STALE_DAYS) {
    // Nehany kihagyott nap keses; ket het mar allo utemezes.
    rows.push({ id: 'git_pull_stale', status: napja > 14 ? 'bad' : 'warn', params: { d: napja } })
  } else if (hiba === 0 && offline === 0) {
    rows.push({ id: 'git_pull_ok', status: 'ok', params: { n: db, d: napja } })
  }
  return rows
}

/**
 * A gepi kartyak (parancs-tipusu utemezesek).
 *
 * Ezek nem agenst inditanak, hanem egy parancsot -- tehat nincs beszelgetes,
 * amiben a hiba latszana. Az egyetlen nyoma egy szam a store-ban.
 */
export function commandTaskRows(
  health: Record<string, { lastStatus?: string; fails?: number; lastRun?: number }> | null =
    olvasJson<Record<string, { lastStatus?: string; fails?: number; lastRun?: number }>>(join(STORE_DIR, COMMAND_HEALTH_FILE)),
  existing: ReadonlySet<string> | null = null,
): HealthRow[] {
  // #546: the same source the Schedules list marks its rows from -- a deleted schedule's leftover entry is no problem.
  const bukott = [...scheduleProblems(health, existing).keys()]
  const nevek = bukott.map(tisztaNev).filter(Boolean)
  if (nevek.length === 0) return []
  // `first` is the RAW task name of the first faulty schedule: the row's click jumps to it (the display name is sanitised).
  return [{ id: 'command_task_fail', status: 'warn', params: { n: nevek.length, names: nevek.join(', '), first: bukott[0] } }]
}

/**
 * MCP-kapcsolatok, amik hitelesitesre varnak.
 *
 * Boss, 2026-08-22: "ha ker az mcp hitelesitest, akkor az miert nem jelenik
 * meg az attekintes onellenorzesben?" -- jogos: egy hitelesitesre varo
 * kapcsolat ugy tunik el az agens keze alol, hogy az agens ettol meg
 * vidaman valaszol, csak eppen az adott eszkoze nincs meg.
 *
 * A Claude Code minden config-konyvtarban vezet egy `mcp-needs-auth-cache.json`-t:
 * `{ "<szerver>": { timestamp, id?, ttlMs? } }`. A bejegyzest TORLI, amint a
 * hitelesites sikerult -- tehat ami bent van, az tenyleg var valakire. A
 * `ttlMs`-es bejegyzes lejar; a lejartat nem szamoljuk.
 */
export const MCP_AUTH_CACHE = 'mcp-needs-auth-cache.json'

/**
 * Hol laknak a config-konyvtarak: a kozos, minden agens sajatja, ES a
 * megnevezett elofizetesek (`claude-plans.json` -> `configDir`).
 *
 * A tervek 2026-09-02 ota vannak benne. A NULLA KET DOLGOT JELENTHET: a ket
 * terv-konyvtarban ugyanugy ott ult egy bejegyzes, csak eppen egyetlen kereso
 * sem nezett oda -- ha ott egy VALODI hitelesites-keres all, az Attekintes
 * nemasagat a felhasznalo "nincs teendo"-nek olvassa, holott a helyes olvasat
 * "nem latok oda" lett volna.
 */
export function mcpCacheHelyek(
  home: string = homedir(),
  tervKonyvtarak: () => string[] = () => {
    if (!existsSync(CLAUDE_PLANS_PATH)) return []
    try {
      return resolveClaudePlans(readFileSync(CLAUDE_PLANS_PATH, 'utf-8'), home).map(p => p.configDir)
    } catch { return [] }
  },
): string[] {
  const utak = [join(home, '.claude', MCP_AUTH_CACHE)]
  let nevek: string[] = []
  try { nevek = readdirSync(home) } catch { nevek = [] }
  for (const n of nevek) {
    // A munkas-konyvtarak neve a bot nevet koveti (`.marveen-worker`,
    // `.lackor2-bot-worker-fast`, ...), ezert nem listat tartunk, hanem
    // megnezzuk, van-e benne `.claude-config`.
    if (!n.startsWith('.')) continue
    const p = join(home, n, '.claude-config', MCP_AUTH_CACHE)
    if (existsSync(p)) utak.push(p)
  }
  for (const dir of tervKonyvtarak()) {
    const p = join(dir, MCP_AUTH_CACHE)
    if (existsSync(p) && !utak.includes(p)) utak.push(p)
  }
  return utak
}

export function mcpAuthRows(
  now: number = Date.now(),
  helyek: string[] = mcpCacheHelyek(),
): HealthRow[] {
  const varo = new Set<string>()
  for (const p of helyek) {
    const d = olvasJson<Record<string, { timestamp?: number; ttlMs?: number }>>(p)
    if (!d) continue
    for (const nev of Object.keys(d)) {
      const e = d[nev] || {}
      if (e.ttlMs && e.timestamp && e.timestamp + e.ttlMs < now) continue
      // A csatorna-pluginokat (Telegram, Slack, ...) AZ AGENS inditja, es
      // nincs is hitelesitesi folyamatuk: az egyetlen hitelesito adatuk a
      // `TELEGRAM_BOT_TOKEN` a sajat `.env`-jukben. Amikor a Claude Code
      // "hitelesitest kero"-nek konyveli oket, az egy FELREOSZTALYOZOTT
      // kapcsolodasi hiba (a plugin a sajat allapot-konyvtara nelkul indult,
      // `-32000: Connection closed`) -- ugyanaz a jelenseg, amit a
      // mcp-connectors.ts a Fiokok oldalon mar nyugodtan "az ugynok
      // inditja"-nak nevez.
      //
      // Enelkul az Attekintes olyan hitelesitest kert szamon, amit ember NEM
      // tud elvegezni (Boss, 2026-09-02: "ezt a telegrammot kellene
      // ujrainditani? nem tudom"), mikozben a hid vegig elt.
      if (isAgentManagedChannel(nev)) continue
      const t = tisztaNev(nev)
      if (t) varo.add(t)
    }
  }
  if (varo.size === 0) return []
  const nevek = [...varo].sort()
  return [{ id: 'mcp_needs_auth', status: 'warn', params: { n: nevek.length, names: nevek.join(', ') } }]
}

/**
 * A Google-hozzaferes, ahogy a GOOGLE latja MOST -- nem ahogy az ora szerint
 * lennie kellene.
 *
 * A 2026-08-22-i kiesesbol: mind a 10 fiok `invalid_grant`-ot adott, es egyik
 * figyelo sem szolt. A lejarat-figyelo (credential-expiry.ts) idoalapu, es
 * ezert szerkezetileg VAK a visszavonasra: egy visszavont token az ora szerint
 * meg boven el. Az elo probe latta volna, de csak akkor fut, ha valaki
 * megnyitja a Fiokok oldalt. A ketto kozott volt a lyuk, amin at egy teljes
 * kieses hangtalanul elfert.
 *
 * Ez a sor a lyuk. A merest a `google-live-check.ts` vegzi oranként a hatterben
 * es lemezre irja; itt CSAK a fajlt olvassuk -- tehat halozat nelkul, gyorsan,
 * ugyanugy, ahogy a tobbi check.
 *
 * Harom kulon hibamod, harom kulon sor. Ha osszevonnank oket, a legrosszabb
 * eset (az ELLENORZO all) pont ugy nezne ki, mint a legjobb (nincs mit
 * jelenteni) -- ez a fajta osszemosas okozta az egesz mai hibat.
 */
export const GOOGLE_LIVE_FILE = '.google-live-check.json'
/** Oranként fut; harom kihagyott kor mar allo ellenorzo, nem zaj. */
export const GOOGLE_LIVE_STALE_MS = 3 * 60 * 60 * 1000

/**
 * Ebredes utan ennyi ideig nem panaszkodunk az elavult meresre.
 *
 * Tiz perc: a potlo kor ket perccel az ebredes utan indul, tiz fiok
 * vegigkerdezese percekig tarthat, es a halozat is most all a labara. Ha
 * tiz perc alatt sem lett friss meres, akkor mar tenyleg van valami baj --
 * es akkor a sor megjelenik.
 */
export const WAKE_GRACE_MS = 10 * 60 * 1000
const GOOGLE_LIVE_DEAD_MS = 24 * 60 * 60 * 1000

interface GoogleLiveAllapot {
  checkedAt?: number
  accounts?: { id?: string; ok?: boolean; kind?: string | null; disabledApis?: string[]; apiEnableUrl?: string | null }[]
}

/** Hany Google-fiok van bekotve. Fajlbol, mint a credential-expiry.ts:
 *  fiok nelkuli telepitesen NINCS mit ellenorizni, es nincs mirol szolni. */
export function googleAccountCount(storeDir: string = STORE_DIR): number {
  const d = olvasJson<Record<string, unknown>>(join(storeDir, 'google-tokens.json'))
  if (!d || typeof d !== 'object') return 0
  return Object.keys(d).filter(k => !k.startsWith('_')).length
}

/**
 * Ket fiok UGYANARRA a cimre -- a nema hiba, ami 2026-08-22-en 10 fiokbol 17-et
 * csinalt.
 *
 * Miert nem eleg megjavitani az okat: a duplikatum utolag is keletkezhet (regi
 * telepites, kezi szerkesztes, egy jovobeli ut, amire nem gondoltunk), es
 * ONMAGATOL sosem tunik el. Kozben valodi kart okoz: a beallitasok (Drive-
 * szinkron, naptar, levelkuldes) a REGI kulcsra hivatkoznak, es az a slot
 * halott tokent tart -- a felulet viszont ket zold fiokot mutat.
 *
 * Boss: "hogy amikor uj marveen t telepitenek akkor ne jojjon elo ez a hiba."
 * A megelozes a szkriptben van (login_hint + cim szerinti slot-valasztas); ez
 * itt az or, ami szol, ha megis eloall.
 */
export function googleDuplicateRows(storeDir: string = STORE_DIR): HealthRow[] {
  const d = olvasJson<Record<string, unknown>>(join(storeDir, 'google-tokens.json'))
  if (!d || typeof d !== 'object') return []
  const cimek = new Map<string, string[]>()
  for (const [kulcs, ertek] of Object.entries(d)) {
    if (kulcs.startsWith('_') || !ertek || typeof ertek !== 'object') continue
    const cim = String((ertek as Record<string, unknown>).email ?? '').trim().toLowerCase()
    // Cim nelkuli rekordrol nem allithatjuk, hogy duplikatum: az vagy meg nem
    // volt sikeres bejelentkezesen, vagy a cim-lekerdezes bukott el halozati
    // hiban. Talalgatasbol nem szolalunk meg.
    if (!cim) continue
    const lista = cimek.get(cim)
    if (lista) lista.push(kulcs)
    else cimek.set(cim, [kulcs])
  }
  // A KULCSOKAT nevezzuk meg, nem a cimet: azokat kell osszevonni, es a
  // `tisztaNev` a @-ot ugyis levagna. A nev lemezrol jon -> tisztitva megy a
  // felulet fele (a params escape nelkul rendereodik).
  const parok = [...cimek.values()]
    .filter(k => k.length > 1)
    .map(k => k.map(tisztaNev).filter(Boolean).join(' + '))
    .filter(Boolean)
  if (parok.length === 0) return []
  // A cimke a kartya egyik dobozaba kerul, es a doboz NEM nyulhat lefele (a
  // negy dobozos racs merev). Het par tizennegy nevvel felrugna a magassagot,
  // ezert harom utan levagjuk -- a darabszam (`n`) akkor is teljes, es a
  // Fiokok oldalon ugyis mind ott van egymas mellett.
  const MUTATOTT = 3
  const names = parok.slice(0, MUTATOTT).join(' · ') + (parok.length > MUTATOTT ? ' …' : '')
  return [{ id: 'google_dup', status: 'warn', params: { n: parok.length, names } }]
}

export function googleLiveRows(
  now: number = Date.now(),
  data: GoogleLiveAllapot | null = olvasJson<GoogleLiveAllapot>(join(STORE_DIR, GOOGLE_LIVE_FILE)),
  bekotott: number = googleAccountCount(),
  /**
   * Mikor ebredt utoljara a gep (vagy indult a folyamat).
   *
   * Azert PARAMETER es nem globalis olvasas, mert enelkul a turelmi ido
   * nem tesztelheto: minden teszt a sajat folyamat-inditasat latna
   * ebredesnek, es a turelem MINDIG aktiv lenne. Egy nem tesztelheto
   * elnemitas ugyanolyan nema hiba, mint amit ez a modul kiszur.
   */
  ebredt: number = lastWakeAt(),
): HealthRow[] {
  if (bekotott === 0) return []
  if (!data || typeof data.checkedAt !== 'number' || !Array.isArray(data.accounts)) {
    // Van fiok, de meresi eredmeny nincs. Ez NEM "minden rendben" -- eppen ez
    // az allapot allt fenn egesz nap, amig a hozzaferes halott volt.
    return [{ id: 'google_live_never', status: 'warn' }]
  }
  const rows: HealthRow[] = []
  const kora = Math.max(0, now - data.checkedAt)
  const oraja = Math.floor(kora / (60 * 60 * 1000))
  // EBREDES-TURES.
  //
  // Ha a gep az imént ebredt, az ``N oraja nem futott`` NEM hiba: az ora allt,
  // mert a folyamat nem futott. A potlo kor mar uton van (lasd
  // `google-live-check.ts` onWake-bekotese), es ket percen belul lefut.
  // Amig ez tart, nem riasztunk -- kulonben minden reggel sargat kapnank
  // egy ejszakai alvasert. Ha a potlas megsem sikerul, a turelmi ido
  // lejarta utan a sor ugyanugy megjelenik: nem nemitunk el semmit.
  const ebredesOta = Math.max(0, now - ebredt)
  const eppenPotol = ebredesOta < WAKE_GRACE_MS
  if (kora > GOOGLE_LIVE_STALE_MS && !eppenPotol) {
    // Az allo ellenorzo a legalattomosabb eset: a lenti sorok ilyenkor egy REGI
    // pillanatrol szolnanak, magabiztosan.
    rows.push({ id: 'google_live_stale', status: kora > GOOGLE_LIVE_DEAD_MS ? 'bad' : 'warn', params: { h: oraja } })
  }
  // A kikapcsolt API (kanban #358) NEM "a Google elutasitja a fiokot": a
  // fiok el, csak a Google-projektben egy kapcsolo all. Ha a
  // google_live_bad sorba kerulne, az ujracsatlakoztatasra vinne -- ami
  // semmit nem old meg, es a sor orokre piros maradna. Sajat sort kap, a
  // bekapcsolo oldal linkjevel.
  const kikapcsolt = data.accounts.filter(a => a && a.ok === false && a.kind === 'api-disabled')
  if (kikapcsolt.length > 0) {
    const apik = [...new Set(kikapcsolt.flatMap(a => Array.isArray(a.disabledApis) ? a.disabledApis : []))]
      .map(x => GOOGLE_API_LABEL[x as GoogleApiName])
      .filter(Boolean)
    const url = kikapcsolt.map(a => a.apiEnableUrl).find(u => typeof u === 'string' && u.startsWith('https://console.cloud.google.com/'))
    rows.push({
      id: 'google_api_disabled',
      status: 'bad',
      params: {
        apis: apik.join(', ') || '?',
        names: kikapcsolt.map(a => tisztaNev(String(a.id ?? ''))).filter(Boolean).join(', '),
        url: url || 'https://console.cloud.google.com/apis/library',
      },
    })
  }
  const rossz = data.accounts
    .filter(a => a && a.ok === false && a.kind !== 'api-disabled')
    .map(a => tisztaNev(String(a.id ?? '')))
    .filter(Boolean)
  if (rossz.length > 0) {
    rows.push({
      id: 'google_live_bad',
      status: 'bad',
      params: { n: rossz.length, all: data.accounts.length, names: rossz.join(', ') },
    })
  } else if (kikapcsolt.length === 0 && (kora <= GOOGLE_LIVE_STALE_MS || eppenPotol)) {
    // Zold sor is kell: a Boss szabalya szerint a "minden rendben"-t is ki kell
    // mondani, kulonben a hallgatas nem megkulonboztetheto a nem-futo
    // ellenorzestol -- pontosan ez volt a mai hiba alakja.
    rows.push({ id: 'google_live_ok', status: 'ok', params: { n: data.accounts.length, h: oraja } })
  }
  return rows
}

/** Az elso vegrehajto-valtozat, amelyik magatol frissul (Invoke-SelfUpdate,
 *  commit 84d8c6e5). A verzio `EEEE-HH-NN.S` alaku; a sorszamot szamkent
 *  hasonlitjuk, hogy a `.10` ne keruljon a `.3` ele. */
export const WORKER_SELF_UPDATE_SINCE = '2026-08-26.3'

export function workerCanSelfUpdate(version: string): boolean {
  const parse = (v: string): [string, number] | null => {
    const m = /^(\d{4}-\d{2}-\d{2})\.(\d+)$/.exec(v.trim())
    return m && m[1] && m[2] ? [m[1], Number(m[2])] : null
  }
  const a = parse(version)
  const b = parse(WORKER_SELF_UPDATE_SINCE)
  if (!a || !b) return false
  return a[0] > b[0] || (a[0] === b[0] && a[1] >= b[1])
}

/** A kod-hid EGYETLEN nema hibamodja: a Windows-vegrehajto megall. A feladatok
 *  ilyenkor szepen sorba allnak, a hid "be van kapcsolva", minden lap zolden
 *  mutat -- es egyetlen sor sincs sehol arrol, hogy semmi nem fut le. (Merve
 *  2026-08-22: a vegrehajto 08-20 19:47 ota allt, es az egyetlen nyoma egy ures
 *  projekt-lista volt, amit senki nem nezett.)
 *
 *  Amirol HALLGAT: ha a hid ki van kapcsolva, es ha soha senki nem allitotta be
 *  (nincs vegrehajto, nincs projekt, nincs feladat). Egy be nem uzemelt funkcio
 *  nem hiba, es egy friss telepitesen nem szabad, hogy pirosan alljon valami,
 *  amit a tulajdonos el sem inditott. */
export function codeBridgeRows(
  now: number = Date.now(),
  h: ReturnType<typeof codeBridgeHealth> | null = null,
): HealthRow[] {
  if (!codeBridgeEnabled()) return []
  let d
  try {
    d = h ?? codeBridgeHealth(now)
  } catch {
    // A tabla meg nem letezik (regi adatbazis, elso indulas). Nem hiba.
    return []
  }
  const soha = d.lastSeenAt === null
  if (soha && d.sessions === 0 && d.queued === 0 && d.running === 0) return []
  if (soha) {
    // Van mit csinalnia, de nincs mivel: ez a legrosszabb allapot, mert a
    // feladat elmegy es semmi nem szol.
    return [{ id: 'code_bridge_never', status: 'bad', params: { n: d.queued + d.running } }]
  }
  // #1005: a programmer may have its own executor. Each is judged by the one that serves it, and a worker row
  // left behind after "own executor" was switched off says nothing any more.
  const ownProjects = new Set(listCodeProjectSettings().filter((s) => s.ownWorker).map((s) => s.project))
  const connected = listCodeSessions().map((s) => s.project)
  const own = connected.filter((p) => ownProjects.has(p))
  const ownDown: HealthRow[] = []
  for (const name of own) {
    const newest = d.workers.find((w) => w.project === name)
    if (newest && now - newest.lastSeenAt <= WORKER_STALE_MS) continue
    ownDown.push(newest
      ? { id: 'code_bridge_own_dead', status: 'bad', params: { name, p: Math.floor((now - newest.lastSeenAt) / 60000) } }
      : { id: 'code_bridge_own_never', status: 'bad', params: { name } })
  }
  const shared = d.workers.filter((w) => !w.project)
  const sharedNeeded = own.length === 0 || own.length < connected.length
  // No per-worker rows at all: the bridge-wide time is all there is.
  const sharedSeen = shared[0]?.lastSeenAt ?? (d.workers.length === 0 ? d.lastSeenAt : null)
  if (sharedNeeded) {
    const silent = sharedSeen === null ? null : Math.max(0, now - sharedSeen)
    if (silent === null) return [{ id: 'code_bridge_never', status: 'bad', params: { n: d.queued + d.running } }, ...ownDown]
    if (silent > WORKER_STALE_MS) {
      return [{
        id: 'code_bridge_dead',
        status: 'bad',
        params: { p: Math.floor(silent / 60000), n: d.queued + d.running },
      }, ...ownDown]
    }
  }
  if (ownDown.length > 0) return ownDown
  const live = d.workers.filter((w) => (w.project ? own.includes(w.project) : sharedNeeded) && now - w.lastSeenAt <= WORKER_STALE_MS)
  const kora = Math.max(0, now - (live[0]?.lastSeenAt ?? d.lastSeenAt ?? 0))
  // A TELEPITETT Windows-peldany elavulhat anelkul, hogy barmi szolna: a
  // szkript a sajat gepen egy masolatban fut, es egy regi masolat nem hibazik,
  // csak nemaan regi adatot kuld. (2026-08-23: a rossz beszelgetes-cimek.)
  const varhato = expectedWorkerVersion()
  // The first copy that is not the expected one; the newest when every copy is current.
  const judged = live.find((w) => w.version !== varhato) ?? live[0]
  const jelentett = judged?.version ?? null
  if (varhato === null) {
    // NEM LATUNK ODA: nincs meg a szkript ebben a telepitesben, vagy nincs
    // benne verziojeloles. Ez nem ugyanaz, mint hogy elavult.
    return [{ id: 'code_bridge_worker_unknown', status: 'warn', params: { n: d.sessions } }]
  }
  if (jelentett === null && (judged?.sessionsReported ?? null) === null) {
    // A verziot a FELDERITESI kor hozza (merve 2026-08-23: a claim 3
    // masodpercenkent fut, a felderites percenkent). Amig az elso felderites
    // le nem futott, nem tudjuk, hanyadik peldany fut -- ez "nem latok oda",
    // nem "elavult". Enelkul minden friss telepites egy percig hamis
    // figyelmeztetessel indulna.
    return [{ id: 'code_bridge_worker_unknown', status: 'warn', params: { n: d.sessions } }]
  }
  if (jelentett === null) {
    // A FELDERITES megjott, csak verzio nelkul -> a telepitett peldany regebbi
    // annal, mint amikor a verziojeloles bekerult.
    return [{ id: 'code_bridge_worker_unversioned', status: 'warn', params: { e: varhato } }]
  }
  if (jelentett !== varhato) {
    // A 2026-08-26.3 ota minden peldany MAGATOL frissul, amint epp nincs
    // feladata (Invoke-SelfUpdate a claim-korben). Ilyenkor a kezi letoltesre
    // felszolito sor hamis volt: a tulajdonos ujrainditotta a regi peldanyt,
    // a sor maradt, es nem tudta, mit nyomjon meg (Boss, 2026-09-19). Kezi
    // teendo csak annal a regi peldanynal van, amelyik meg nem tud frissulni.
    const id = workerCanSelfUpdate(jelentett) ? 'code_bridge_worker_updating' : 'code_bridge_worker_stale'
    return [{ id, status: 'warn', params: { r: jelentett, e: varhato } }]
  }
  // Zold sor is kell: a hallgatas nem megkulonboztetheto a nem-futo
  // ellenorzestol -- pontosan ez a csapda vitte el az elozo ket hetet.
  return [{ id: 'code_bridge_ok', status: 'ok', params: { n: d.sessions, p: Math.floor(kora / 60000) } }]
}

/**
 * Elerheto-e a depo? Olcso valasz: letezik-e a mappa.
 *
 * SZANDEKOSAN nem a `depotHealth()`-et hivjuk: az ir egy probafajlt a lemezre,
 * ez a modul pedig minden Attekintes-betoltesnel lefut. A kulonbseg, ami itt
 * szamit -- "van depo, de nem latok oda" -- ebbol is kiderul.
 *
 * `null`, ha nincs beallitva depo: ilyenkor nem a depo a kerdes.
 */
function depotIrhato(): boolean | null {
  const root = depotRoot()
  if (!root) return null
  try { return statSync(root).isDirectory() } catch { return false }
}


// --- RAKTAR (a depo gyokere) ----------------------------------------------
//
// MIERT VAN EZ A SOR. 2026-08-27-en meresbol derult ki, hogy a raktar
// elerhetoseget CSAK a Drive-mentesen keresztul neztuk. A `driveSyncRows`
// viszont ures listaval kilep, ha nincs bekotott Drive-mappa -- vagyis akinek
// raktara van, de Drive-ja nincs (vagy epp most kotott be egyet), annal a lemez
// leszakadasa NEMA maradt. Pedig a raktar alatt van a Fotok, az Eletfa es az
// Intezo is, es a leszakadas ezen a gepen MERT esemeny: 2026-08-26-an a WSL 9p
// csatornaja szakadt el, es a `/mnt/f` egesz nap elerhetetlen volt.
//
// A NULLA KET DOLGOT JELENTHET -- itt nem kettot, hanem otot, mert MIND MAS
// kovetkezo lepest kivan:
//   * nincs beallitva raktar             -> CSEND. Ez a friss telepites, nem hiba.
//   * odalatunk es irhato                -> ZOLD sor. Enelkul a hallgatas nem
//                                           lenne megkulonboztetheto attol, hogy
//                                           az ellenorzes el sem indult.
//   * a gyoker hianyzik, a SZULO ott van -> csak a mappa nincs meg: letrehozhato
//   * a szulot sem latjuk                -> a lemez vagy a csatolas a kerdes
//   * ott van, de nem irhato             -> jogosultsag vagy elhalt csatolas
//
// A kulonbseget nem a talalatok szamabol talaljuk ki, hanem magatol a
// forrastol kerdezzuk meg: KULON a gyokeret, KULON a szulojet, KULON az
// irasjogot. Es egyik szoveg sem talalgatja a hiba OKAT -- azt a Raktar oldal
// meri meg (`depotHealth`, `depotRemountPlan`), a sor csak odakuld.
//
// MIERT NEM `depotHealth()`: az egy probafajlt IR a lemezre, ez a modul pedig
// minden Attekintes-betoltesnel lefut. Itt csak olvasunk (`statSync`,
// `accessSync`).
//
// A `drive_sync_depot_unreachable` sorral valo atfedes SZANDEKOS: az a
// kovetkezmenyt mondja ki szammal ("{n} mappat nem tud hova menteni"), ez az
// alapot. Ket hangos sor egy okrol olcsobb, mint a csend -- a csend volt a hiba.

/** Amit a raktar gyokererol MERUNK -- irasproba nelkul. */
export interface RaktarMeres {
  /** Be van-e egyaltalan allitva raktar. Ha nincs, nem a raktar a kerdes. */
  configured: boolean
  root: string | null
  /** Latszik-e barmi az utvonalon. */
  letezik: boolean
  /** ... es mappa-e. Egy fajl ugyanott egeszen mas teendo. */
  mappa: boolean
  /** Latszik-e a folotte levo mappa. EZ valasztja szet a "hianyzik a mappa"-t
   *  a "nem latok a lemezre"-tol. */
  szuloLatszik: boolean
  irhato: boolean
}

/**
 * Egy MEGHAJTO-GYOKER (`/mnt/f`) hianyzo mappaja SOSEM "csak letrehozhato".
 *
 * A `dirname('/mnt/f')` a `/mnt`, ami mindig ott van -- a naiv szulo-vizsgalat
 * tehat azt mondana, hogy a mappa nyugodtan letrehozhato. Egy `mkdir` viszont
 * ilyenkor egy kozonseges linux-mappat csinalna a WSL gyokeren, es a Marveen
 * boldogan irna oda: nem a lemezre, hanem a semmibe. (Ugyanez a csapda all a
 * `depot.ts` `ensureDepotSkeleton`-jenel is.)
 */
const MEGHAJTO_GYOKER = /^\/mnt\/[a-z]\/?$/i

export function raktarMeres(root: string | null = depotRoot()): RaktarMeres {
  if (!root) {
    return { configured: false, root: null, letezik: false, mappa: false, szuloLatszik: false, irhato: false }
  }
  let letezik = false
  let mappa = false
  try {
    mappa = statSync(root).isDirectory()
    letezik = true
  } catch {
    letezik = false
  }
  let szuloLatszik = false
  if (MEGHAJTO_GYOKER.test(root)) {
    // A csatolasi pont maga hianyzik: a `/mnt` letezese itt nem bizonyit semmit.
    szuloLatszik = false
  } else {
    try { szuloLatszik = statSync(dirname(root)).isDirectory() } catch { szuloLatszik = false }
  }
  let irhato = false
  if (mappa) {
    try {
      accessSync(root, constants.W_OK)
      irhato = true
    } catch {
      irhato = false
    }
  }
  return { configured: true, root, letezik, mappa, szuloLatszik, irhato }
}

export function raktarRows(m: RaktarMeres = raktarMeres()): HealthRow[] {
  if (!m.configured || !m.root) return []
  const params = { p: m.root }
  if (!m.letezik) {
    return m.szuloLatszik
      ? [{ id: 'depot_missing_dir', status: 'warn', params }]
      : [{ id: 'depot_unreachable', status: 'bad', params }]
  }
  if (!m.mappa) return [{ id: 'depot_not_dir', status: 'bad', params }]
  if (!m.irhato) return [{ id: 'depot_readonly', status: 'bad', params }]
  return [{ id: 'depot_ok', status: 'ok', params }]
}


// --- DRIVE-MENTES ---------------------------------------------------------
//
// Miert van ez a sor: 2026-08-27-en a #47 kartya vizsgalatakor derult ki, hogy
// a Drive-mentes UTOLJARA 11 NAPPAL KORABBAN futott, es a fo fiok masolata
// "reszleges" volt (elertuk a bejarasi korlatot, a tobbi kimaradt). Egyik sem
// latszott sehol: a Depo oldalon egy szurke sorban allt, az Attekintesen semmi.
// Egy biztonsagi mentes, amirol senki nem szol, hogy all -- nem mentes.
//
// A NULLA KET DOLGOT JELENTHET. Nulla bekotott mappa lehet friss telepites
// (ilyenkor CSEND a helyes valasz), es lehet olvashatatlan beallitas-fajl
// (ilyenkor a leghangosabb sor kell). A kettot NEM a szambol dontjuk el, hanem
// magatol a forrastol kerdezzuk meg: letezik-e a fajl, es ertelmezheto-e.

/** A mentes beallitas-fajlja a store-ban. */
export const DRIVE_SYNC_FILE = 'drive-sync.json'
/** Az utemezett kartya neve -- enelkul a mentes csak kezi gombnyomasra fut. */
export const DRIVE_SYNC_TASK = 'drive-mentes'
/** Ennyi nap utan a napi mentes mar nem "kesik", hanem all. */
export const DRIVE_SYNC_STALE_DAYS = 3

interface DriveSyncParos {
  account?: string
  /** A paros ember-neve a feluleten (pl. "A teljes raktár"). */
  name?: string
  /** Igaz, ha ez egy tukor-mentes (backup) paros. A vészfék NEM csak ezt fekezi. */
  backup?: boolean
  lastRunAt?: string
  lastResult?: string
  /** Hany fajl varakozott meg feltoltesre a legutobbi futas vegen. */
  lastPending?: number
}

/**
 * A beallitas-fajl allapota -- HAROM eset, nem ketto.
 *
 * `hianyzik`: meg soha nem kotott be senki Drive-mappat. Friss telepites: csend.
 * `olvashatatlan`: ott a fajl, de nem ertelmezheto. Ilyenkor a mentes NEM fut,
 *   es errol hangosan szolni kell -- kulonben pont ugy nezne ki, mint a csend.
 * `rendben`: van ertelmezheto lista (akar ures is).
 */
function driveSyncAllapot(path: string): { fajta: 'hianyzik' | 'olvashatatlan' | 'rendben'; parok: DriveSyncParos[] } {
  let nyers: string
  try {
    nyers = readFileSync(path, 'utf-8')
  } catch {
    return { fajta: 'hianyzik', parok: [] }
  }
  try {
    const d = JSON.parse(nyers) as { pairs?: DriveSyncParos[] }
    return { fajta: 'rendben', parok: Array.isArray(d.pairs) ? d.pairs : [] }
  } catch {
    return { fajta: 'olvashatatlan', parok: [] }
  }
}

/** Utemezve van-e egyaltalan a mentes? (Ugyanaz a minta, mint a git-lehuzasnal.) */
function driveSyncKartya(): { letezik: boolean; bekapcsolva: boolean } {
  const d = olvasJson<{ enabled?: boolean }>(join(SCHEDULED_TASKS_DIR, DRIVE_SYNC_TASK, 'task-config.json'))
  if (!d) return { letezik: false, bekapcsolva: false }
  return { letezik: true, bekapcsolva: d.enabled !== false }
}

/**
 * "Reszleges" -e egy futas eredmenye?
 *
 * A szoveget a szinkron irja (`csonkoltSzoveg`), es mindig ezzel a szoval
 * kezdodik. Nem a hiba OKAT talalgatjuk belole -- azt a sor a fajl sajat
 * szovegebol sem mondja meg; itt csak azt allapitjuk meg, hogy CSONKA-e.
 */
export function reszlegesEredmeny(s: string | undefined): boolean {
  return typeof s === 'string' && s.toLowerCase().startsWith('részleges')
}

/** A csonka masolat MERT oka -- nem talalgatva, a paros sajat eredmeny-sorabol. */
export type CsonkaOsztaly = 'plafon' | 'olvashatatlan' | 'ismeretlen'

/**
 * MIERT lett csonka a masolat?
 *
 * Boss, 2026-09-23: "nezd at ezeket a hibakat. jelzeseket. ezek nem veletlenul
 * vanak." A kepernyo eddig EGYETLEN okot allitott minden csonka mentesre: hogy
 * a bejaras belefutott a felso hatarba, es azt tanacsolta, szukitsd a bekotest.
 * MERVE 2026-09-23 (nyalomapuncidma): a paros sajat eredmeny-sora
 * "egy vagy több mappát nem tudtam kiolvasni a Drive-ról" volt -- 7 mappanal
 * `fetch failed` a naplóban --, vagyis atmeneti olvasasi hiba, nem plafon. A
 * felajanlott teendo ezen nem segitett volna semmit.
 *
 * A szoveget MI irjuk (`csonkoltSzoveg` a drive-sync.ts-ben), harom darabbol
 * rakjuk ossze, tehat itt nem a felhasznalo szabad szoveget elemezzuk. Amit
 * nem ismerunk fel, az `ismeretlen` -- a sor ilyenkor KIIRJA a mert indokot,
 * es NEM talal ki helyette okot.
 */
export function csonkaOsztaly(s: string | undefined): CsonkaOsztaly {
  const t = String(s ?? '')
  const plafon = /felső határt/i.test(t)
  const olvashatatlan = /nem tudtam kiolvasni/i.test(t)
  // A vegyes eset (mindketto egyszerre) is `ismeretlen`: ket kulonbozo teendo
  // tartozna hozza, es egyiket sem szabad a masik helyett allitani.
  if (plafon && !olvashatatlan) return 'plafon'
  if (olvashatatlan && !plafon) return 'olvashatatlan'
  return 'ismeretlen'
}

/**
 * A mert indok a "részleges: " prefix nelkul, a kepernyore idezheto alakban.
 * Ures sztring, ha nincs mit idezni -- a hianyzo idezet nem hazugsag.
 */
export function csonkaIndok(s: string | undefined): string {
  const t = String(s ?? '').trim()
  if (!reszlegesEredmeny(t)) return ''
  return t.replace(/^részleges:\s*/i, '').trim()
}

/**
 * BERAGADT-e a mentes a torles-vészféken?
 *
 * A vészfék BARMELY parosnal belephet, amelyiknel a torles-atvitel (deleteUp)
 * be van kapcsolva (drive-sync.ts syncPair -> shouldBrakeDeletions), nem csak a
 * backup (tukor) parosnal. Akkor lep be, ha a gepen sok fajl eltunt,
 * ami fent van a Drive-on: ilyenkor a szinkron BIZTONSAGBOL semmit nem torol,
 * es a mentes NEM megy magatol tovabb (Boss, 2026-09-17: a 518-as sor a
 * `vészfék: 1531 fájl hiányzik` allapotot HAZUG "magatol folytatja" szoveggel
 * mutatta). A jelet a paros SAJAT eredmeny-sorabol vesszuk -- ezt a szoveget
 * MI irjuk (drive-sync.ts syncAll, "vészfék: N fájl hiányzik..."), nem a
 * felhasznalo, es nem forditott felulet-szoveg. A sor LETEZESE CSAK a prefixen
 * mulik (allapot), a szam csak rada -- ha a szoveg valaha
 * atfogalmazodik, a sor akkor is megjelenik, csak a darabszam marad el.
 */
export function veszfekMiatt(s: string | undefined): boolean {
  return typeof s === 'string' && s.toLowerCase().startsWith('vészfék')
}

/** Hany fajl hianyzik a gepről a vészfék-sor szerint (0, ha nem olvashato ki). */
export function veszfekHianyzo(s: string | undefined): number {
  if (!veszfekMiatt(s)) return 0
  const m = /(\d[\d\s. ]*)\s*fájl/i.exec(String(s))
  if (!m) return 0
  const n = Number(m[1].replace(/[\s. ]/g, ''))
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/**
 * A fiokok/parosok neveinek rovid felsorolasa a sorban -- kulonben tiz paros
 * kozott nem talalhato meg, MELYIKROL van szo (Boss, 2026-09-17: "melyik
 * drive? hiszen van 10!"). Ötödiktol "+N" osszevonas, hogy egy sorba ferjen.
 */
function fiokNevek(parok: DriveSyncParos[]): string {
  const nevek = parok.map((p) => String(p.account || '')).filter(Boolean)
  return nevek.length > 4 ? nevek.slice(0, 4).join(', ') + ', +' + (nevek.length - 4) : nevek.join(', ')
}

/**
 * Hany fajl var meg feltoltesre ennel a parosnal?
 *
 * A raktar-mentes elso feltoltese TOBB EJSZAKA: futasonkent 2000 fajl megy fel
 * (MERVE 2026-08-28: a mentendo ag 9356 fajl), a tobbi a kovetkezo futasra
 * marad. Ez nem hiba -- de "rendben" sem: amig var fajl, a mentes NINCS kesz,
 * es aki ilyenkor zold sort lat, az azt hiszi, biztonsagban van.
 *
 * A szamot a paros sajat mezojebol vesszuk, NEM a kepernyore szant mondatbol:
 * egy szoveg-mintabol visszafejtett szam az elso atfogalmazasnal elnemulna.
 */
export function varakozoFajlok(p: DriveSyncParos): number {
  const n = Number(p.lastPending)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/**
 * Beragadt-e a mentes HITELESITESI hibán (401/403)?
 *
 * A `drive_sync_incomplete` sor eddig azt allitotta, "ez nem hiba, magatol
 * folytatja" -- de ez HAZUGSAG, ha a Google-fiok nem tud belepni: ilyenkor a
 * fajlok nem "meg feltoltes alatt" allnak, hanem VEGLEG fentragadnak, amig
 * valaki ujra be nem jelentkezteti a fiokot (Boss, 2026-09-16).
 *
 * A jelet a FORRASBOL vesszuk (hibanaplo), nem a varakozo-szambol kovetkeztetve
 * (a NULLA-elv): ha a LEGUTOBBI futas hibai kozott van auth-hiba, akkor beragadt.
 * Ha nincs hibanaplo (friss telepites), null -- nincs sor, es ez helyes csend.
 */
// A Google 403-at TOBB, gyokeresen kulonbozo ok valthatja ki, es a teendo
// mindegyiknel MAS. Az osztalyozas egy helyen el (`drive-error-kind.ts`),
// hogy a szinkron es a kepernyo ugyanazt a szabalyt hasznalja.
//
// Valos kar (Boss, 2026-09-22): a csupasz `\b403\b` minta auth-hibanak vett
// hat `cannotDownloadAbusiveFile` hibat, es a felulet azt tanacsolta, hogy
// jelentkeztessuk be ujra a fiokot -- miközben a fiok belep (4,82 GB / 15 GB,
// merve), es az ujralogin semmit nem old meg. Elotte ugyanez tortent a
// megtelt Drive-val (#2a268b42). A tanulsag mindketto utan ugyanaz: a
// szamkodbol nem lehet teendot vezetni, csak a Google SAJAT mondatabol.

/** Egy akadas a legutobbi futasbol, okonkent es fiokonkent osszevonva. */
export interface DriveAkadas {
  kind: DriveErrorKind
  account: string
  /** Hany fajl akadt el EBBOL az okbol, EBBEN a fiokban, a legutobbi futasban. */
  files: number
  /** Nehany erintett fajlnev -- enelkul egy "6 fajl" sorral nem lehet mit kezdeni. */
  names: string
  /** A Google sajat mondata (ha megvan). Ures: nem talaljuk ki helyette. */
  message: string
  at?: string
  /** Csak `api_disabled`-nel: a bekapcsolo oldal (szamjegyekbol epitve). */
  url?: string
}

/**
 * A LEGUTOBBI futas akadasai, okonkent/fiokonkent.
 *
 * A jelet a FORRASBOL vesszuk (hibanaplo), nem a varakozo-szambol
 * kovetkeztetve (a NULLA-elv). Ha nincs hibanaplo (friss telepites), ures
 * tomb -- nincs sor, es ez helyes csend.
 *
 * A SZANDEKOS kihagyasok (`kihagyva`: tul nagy fajl, nevutkozes) nem akadasok:
 * azoknak sajat helyuk van a Raktar "Mi maradt ki?" listajaban, es egy
 * ijeszto piros sort nem erdemelnek.
 */
export function utolsoFutasAkadasai(
  runs: Array<{ runId: string; at: string; count: number }> = syncFailureRuns(),
  hibakBetoltese: (runId: string) => Array<{ account: string; phase: string; reason: string; driveName: string }>
    = (runId) => loadSyncFailures({ runId }) as any,
): DriveAkadas[] {
  const utolso = runs[0]
  if (!utolso || !utolso.runId) return []
  const hibak = hibakBetoltese(utolso.runId).filter((f) => f.phase !== 'kihagyva')
  const csoportok = new Map<string, DriveAkadas>()
  for (const f of hibak) {
    const kind = driveErrorKind(f.reason)
    // A besorolatlan hibak kozul CSAK azt mutatjuk, amit a Google tenylegesen
    // elutasitott (van benne HTTP hibakod). Egy halozati kimaradas vagy egy
    // helyi olvasasi gond nem tartozik ide -- arrol mas sor szol.
    if (kind === 'other' && !DRIVE_ELUTASITAS_RE.test(f.reason)) continue
    const account = String(f.account || '')
    const kulcs = `${kind}|${account}`
    const e = csoportok.get(kulcs)
    const nev = String(f.driveName || '').trim()
    if (e) {
      e.files++
      if (nev && e.names.split(', ').length < 3 && !e.names.includes(nev)) {
        e.names = e.names ? `${e.names}, ${nev}` : nev
      }
      if (!e.message) e.message = driveHibaUzenet(f.reason)
    } else {
      csoportok.set(kulcs, {
        kind, account, files: 1, names: nev,
        message: driveHibaUzenet(f.reason), at: utolso.at,
        ...(kind === 'api_disabled' ? { url: driveApiEnableUrl(f.reason) } : {}),
      })
    }
  }
  return [...csoportok.values()]
}

/**
 * VISSZAFELE KOMPATIBILIS kapu: van-e valodi hitelesitesi akadas?
 *
 * Megmaradt, mert mas hivok (es a tesztek) ezt a format varjak. A tartalmat
 * mar az uj osztalyozas adja: egy `cannotDownloadAbusiveFile` NEM auth.
 */
export function utolsoFutasAuthHibas(
  runs: Array<{ runId: string; at: string; count: number }> = syncFailureRuns(),
): { account: string; at?: string } | null {
  const a = utolsoFutasAkadasai(runs).find((x) => x.kind === 'auth')
  return a ? { account: a.account, at: a.at } : null
}

/** Ugyanaz a kapu a megtelt Drive-ra. */
export function utolsoFutasKvotaHibas(
  runs: Array<{ runId: string; at: string; count: number }> = syncFailureRuns(),
): { account: string; at?: string } | null {
  const a = utolsoFutasAkadasai(runs).find((x) => x.kind === 'quota')
  return a ? { account: a.account, at: a.at } : null
}

/**
 * A megtelt Drive szamai -- MERVE, nem allitva.
 *
 * Boss, 2026-09-22: "mellesleg van hely rajtuk. mi az hogy nincs hely?" Egy
 * szam nelkuli "megtelt" allitast joggal nem hisz el senki. Ha van meresunk
 * (a szinkron irja a kvota-hiba pillanataban), a sor kiirja a foglalt/teljes
 * parost ES a Kukaban allo reszt -- utobbi a leggyorsabban felszabadithato
 * hely. Ha NINCS meresunk, a sor szam nelkul, de oszinten beszel: nem talal
 * ki adatot.
 */
export function kvotaParamok(account: string, quotas = loadDriveQuotas()): Record<string, any> {
  const q = quotas[account]
  if (!q || !q.limit) return {}
  // A meres IDOPONTJA is kimegy. Enelkul a sor ket szamot allit egymas mellett
  // (a Google elutasitasat es a szabad helyet), es nem derul ki, hogy a ketto
  // KULONBOZO pillanatbol valo -- pont ez tette a sort ellentmondasossa
  // (merve 2026-09-23: meres 01:30, elutasitas 01:44; kanban 284044a2).
  return {
    usedB: q.usage,
    limitB: q.limit,
    trashB: q.trash,
    freeB: Math.max(0, q.limit - q.usage),
    meresAt: q.at || '',
  }
}

/**
 * A Drive-mentes allapota az Attekintesen.
 *
 * @param depoIrhato a depo elerheto-e. Elerhetetlen depoval a mentes nem tud
 *   futni, es ez FONTOSABB, mint a "hany napja" -- ezert all elol.
 */
export function driveSyncRows(
  now: number = Date.now(),
  allapot = driveSyncAllapot(join(STORE_DIR, DRIVE_SYNC_FILE)),
  kartya: { letezik: boolean; bekapcsolva: boolean } = driveSyncKartya(),
  depoIrhato: boolean | null = null,
  akadasok: DriveAkadas[] = utolsoFutasAkadasai(),
  quotas: Record<string, { limit: number; usage: number; trash: number; at?: string }> = loadDriveQuotas(),
): HealthRow[] {
  // Olvashatatlan beallitas: a mentes ilyenkor NEM fut. A leghangosabb sor.
  if (allapot.fajta === 'olvashatatlan') return [{ id: 'drive_sync_unreadable', status: 'bad' }]
  // Nincs bekotve egyetlen Drive-mappa sem: nincs mit menteni, nincs mirol
  // szolni. Ez a friss telepites csendje.
  if (allapot.fajta === 'hianyzik' || allapot.parok.length === 0) return []

  const db = allapot.parok.length

  // A depo elerhetetlen: a mentesnek nincs hova irnia. Ez elozi a tobbit.
  if (depoIrhato === false) return [{ id: 'drive_sync_depot_unreachable', status: 'bad', params: { n: db } }]

  const rows: HealthRow[] = []

  // Utemezes: bekotott mappak mellett a kikapcsolt kartya adatvesztes-kozeli.
  // A hianyzo kartya ugyanaz, mas okbol -- egy regi telepitesen egyszeruen
  // nincs meg. Mindketto ugyanazt jelenti: csak kezzel fut.
  if (!kartya.letezik) rows.push({ id: 'drive_sync_no_task', status: 'warn', params: { n: db } })
  else if (!kartya.bekapcsolva) rows.push({ id: 'drive_sync_task_disabled', status: 'bad', params: { n: db } })

  // CSONKA MASOLAT. Ez a legalattomosabb allapot: a lista "lefutott"-at mutat,
  // a masolat viszont hianyos. Ezert `bad`, nem `warn` -- es megnevezi, melyik
  // fiokrol van szo, kulonben tiz paros kozott nem talalhato meg.
  //
  // A sor az OKA szerint valik szet (`csonkaOsztaly`), mert KET kulonbozo
  // teendo tartozik hozzajuk, es eddig mindketto helyett a plafon-teendo
  // (`szukitsd a bekotest`) ment ki -- olyan parosnal is, ahol a mert indok
  // olvasasi hiba volt. Amit nem ismerunk fel, azt IDEZZUK, es nem talalunk ki
  // helyette okot (Boss, 2026-09-23; kanban 284044a2).
  const csonkak = allapot.parok.filter((p) => reszlegesEredmeny(p.lastResult))
  const csonkaId: Record<CsonkaOsztaly, string> = {
    plafon: 'drive_sync_partial',
    olvashatatlan: 'drive_sync_partial_unread',
    ismeretlen: 'drive_sync_partial_unknown',
  }
  for (const osztaly of ['plafon', 'olvashatatlan', 'ismeretlen'] as CsonkaOsztaly[]) {
    const ide = csonkak.filter((p) => csonkaOsztaly(p.lastResult) === osztaly)
    if (!ide.length) continue
    // Az indokot az ELSO parosbol idezzuk, de csak akkor, ha mindegyik ugyanazt
    // mondja -- kulonben egy fiok indoka latszana mindegyike helyett.
    const indokok = [...new Set(ide.map((p) => csonkaIndok(p.lastResult)).filter(Boolean))]
    rows.push({
      id: csonkaId[osztaly],
      status: 'bad',
      params: {
        n: ide.length,
        all: db,
        names: fiokNevek(ide),
        indok: indokok.length === 1 ? indokok[0] : indokok.join(' | '),
        maxF: MAX_FOLDERS,
        maxFiles: MAX_FILES,
      },
    })
  }

  // TORLES-VESZFEK (barmely parosnal). A vészfék akkor lep be, ha
  // sok fajl eltunt a gepről, ami fent van a Drive-on -- ilyenkor a szinkron
  // BIZTONSAGBOL semmit nem torol, es a mentes NEM megy magatol tovabb. Ez NEM
  // "meg feltoltes alatt" (incomplete): az azt hazudna, hogy magatol folytatja.
  // Sajat, oszinte sort kap, es MEGNEVEZI, MELYIK a paros (Boss, 2026-09-17:
  // "nincs benne a drive neve. melyik drive? hiszen van 10!"). A teendo NEM a
  // bejelentkezes (a fiok belep, csak a torles all), ezert a felulet ezt a sort
  // a Raktar oldalra vezeti, nem a Fiokokra.
  // A fek NEM csak a backup parosnal lep be: a drive-sync.ts a deleteUp alapjan
  // MINDEN parosnal fekez, ezert itt sem szurunk a backup-flagre -- kulonben egy
  // sima paros vészféke a hazug "magatol folytatja" (incomplete) sorba esne.
  const veszfekesek = allapot.parok.filter((p) => veszfekMiatt(p.lastResult))
  for (const p of veszfekesek) {
    const nev = String(p.name || '').trim() || String(p.account || '?')
    rows.push({
      id: 'drive_sync_backup_brake',
      status: 'warn',
      params: { account: String(p.account || '?'), name: nev, missing: veszfekHianyzo(p.lastResult) },
    })
  }

  // MEG NEM ERT A VEGERE. Nem csonka masolat (a kep teljes volt), csak a
  // feltoltes fer bele reszletekben -- de ettol meg nem szabad zold sort
  // mutatni. `warn`: magatol halad, teendo csak akkor van, ha nem fogy. A
  // vészfékes backup parost ITT KIVESSZUK: annak sajat (fentebbi) sora van, es
  // a varakozo szama nala nem "magatol halad", hanem all -- ket ellentetes
  // uzenetet adna egy parosra.
  const varakozok = allapot.parok.filter((p) => varakozoFajlok(p) > 0 && !veszfekesek.includes(p))

  // A legutobbi futas AKADASAI -- a Google sajat indoklasa szerint szetvalasztva.
  // A hibanaplo a HIBAS futasokat tartalmazza; ha azota egy hibatlan futas
  // lement, a "legutobbi" bejegyzes elavult. Egy futas naponta egyszer megy,
  // ezert a bejegyzes akkor friss, ha legfeljebb egy nappal regebbi a
  // legutobbi futasnal.
  const legutobbiFutas = Math.max(-Infinity, ...allapot.parok
    .map((p) => (p.lastRunAt ? Date.parse(p.lastRunAt) : NaN))
    .filter((t) => Number.isFinite(t)))
  const friss = (at?: string): boolean => {
    const t = at ? Date.parse(at) : NaN
    return !Number.isFinite(legutobbiFutas) || !Number.isFinite(t) || t >= legutobbiFutas - 86_400_000
  }
  const frissek = (akadasok || []).filter((a) => friss(a.at) && a.files > 0)
  const elso = (kind: DriveErrorKind): DriveAkadas | undefined => frissek.find((a) => a.kind === kind)

  // A megtelt-Drive fiok elveszi magat az auth-tol is: ha ugyanaz a fiok
  // egyszerre adna kvota- es auth-jelet, a KONKRETABB (megtelt) a helyes teendo.
  const kvota = elso('quota')
  const kvotaAcct = kvota ? kvota.account : ''
  const auth = frissek.find((a) => a.kind === 'auth' && a.account !== kvotaAcct)
  const authAcct = auth ? auth.account : ''

  // MEGTELT A DRIVE. A fiok belep, csak nincs tobb hely -- a szamokat MERJUK
  // (a szinkron irta ki a hiba pillanataban), nem allitjuk.
  //
  // ONKORREKCIO (Boss, 2026-09-23, kepernyofotoval): ha az ELUTASITAS ota
  // MERTUNK, es a meres szabad helyet mutat, akkor a felszabaditas megtortent,
  // es a sornak NINCS TOBB DOLGA. A regi valtozat ezt nem tudta: a hibanaplo
  // bejegyzese orokre ott maradt, a meres pedig csak a hiba pillanataban
  // frissult -- vagyis hiba nelkul sosem. Igy allt a kepernyon 14,65 GB
  // foglalt, mikozben a Google sajat felulete 13,1 GB-ot mutatott.
  // A meres mostantol minden futas elejen megy (drive-sync.ts), es kezzel is
  // kerheto a Raktar oldalrol -- tehat ez az ag valoban be tud kovetkezni.
  const kvotaMeres = kvota ? (quotas[kvotaAcct] || null) : null
  const meresIdeje = kvotaMeres?.at ? Date.parse(kvotaMeres.at) : NaN
  const hibaIdeje = kvota?.at ? Date.parse(kvota.at) : NaN
  const szabadMost = kvotaMeres && kvotaMeres.limit
    ? Math.max(0, kvotaMeres.limit - kvotaMeres.usage)
    : NaN
  // Csak akkor vonjuk vissza a sort, ha MINDHAROM megvan: friss meres, regebbi
  // elutasitas, es tenylegesen szabad hely. Barmelyik hianyzik -> a sor marad,
  // mert a "nem latok oda" nem ugyanaz, mint a "rendben van".
  const kvotaFelszabadult = Number.isFinite(meresIdeje) && Number.isFinite(hibaIdeje)
    && meresIdeje > hibaIdeje && Number.isFinite(szabadMost) && szabadMost > 0
  if (kvota && !kvotaFelszabadult) {
    rows.push({
      id: 'drive_sync_quota_full',
      status: 'bad',
      // A `hibaAt` az ELUTASITAS ideje, a `meresAt` a szabad hely meresenek
      // ideje. A kettot a kepernyo egymas melle teszi, mert ha elternek, az
      // maga a valasz Boss kerdesere ("van hely rajtuk. mi az hogy nincs
      // hely?"): nem hazudik egyik szam sem, csak mas pillanatbol valok.
      params: { f: kvota.files, account: kvotaAcct, hibaAt: kvota.at || '', ...kvotaParamok(kvotaAcct, quotas as any) },
    })
  }
  // VALODI HITELESITESI HIBA. Csak ide vezet az "jelentkezz be ujra" teendo.
  if (auth) {
    rows.push({ id: 'drive_sync_auth_stuck', status: 'bad', params: { f: auth.files, account: authAcct } })
  }
  // KIKAPCSOLT DRIVE API (kanban f97acc32). Friss telepitesen ez a jellemzo:
  // a varazslo "kapcsold be a szolgaltatasokat" lepese kimaradt, es a Google
  // minden Drive-kerest elutasit. NEM mehet a "Google nem adja ki" listaba --
  // ott csendben azt mutatna, hogy csak nehany fajl maradt ki, holott SEMMI
  // nem szinkronizal. A projekt kozos, ezert egy sor eleg, az elso fiokkal.
  const apiOff = elso('api_disabled')
  const apiOffAccts = new Set(frissek.filter((a) => a.kind === 'api_disabled').map((a) => a.account))
  if (apiOff) {
    rows.push({ id: 'drive_sync_api_disabled', status: 'bad', params: { account: apiOff.account, url: apiOff.url || driveApiEnableUrl('') } })
  }
  // KARTEKONYNAK JELOLT FAJL: EZ NEM PROBLEMA, ezert NINCS SORA itt.
  //
  // Boss, 2026-09-23: "ha valami olyasmi tortenik, amit nem tud letolteni ...
  // csak azert, mert a Google nem engedi ... akkor is ezeket tegye be egy
  // listaba, es viszont ne irja ki azt az osszeonellenorzesnel, hogy ez egy
  // problema. Nincs itt semmi problema, azt nem engedi a Google letolteni,
  // oke, az nem problema, akkor ne jelentsen hibat, meg ezt a sarga feliratot."
  //
  // Ez NEM elrejtes: a Raktar oldal "Amit a Google nem ad ki" doboza NEVEN
  // NEVEZI mindet (teljes helyi ut + Drive-link), es onnan egy gombbal ujra is
  // probalhato. A kulonbseg az, hogy nem TEENDOKENT all egy sarga sorban, amin
  // a felhasznalonak amugy sincs mit tennie: se az ujralogin, se a
  // helyfelszabaditas nem segit rajta, a Google egyetlen programnak sem adja oda.
  // A szinkron tobbi resze ettol rendben lemegy -- pont ez az, amit a sarga sor
  // az ellenkezojere forditott.
  // BESOROLATLAN ELUTASITAS: EZ SEM PROBLEMA, ezert NINCS SORA itt.
  //
  // Boss, 2026-09-23: "Ez is keruljon ki az onellenorzesbol, a Raktar-listaba
  // -- mint a kartekony fajlok. Minden Google-elutasitas egyforman, kevesebb
  // sarga." Ugyanaz az ervelés all ra, mint a kartekony fajlra: a felhasznalo
  // nem tud vele mit kezdeni, es a szinkron tobbi resze rendben lemegy.
  //
  // A fajl NEM tunik el: a Raktar "Amit a Google nem ad ki" doboza neven nevezi
  // (teljes helyi ut + a Google sajat mondata), es egy gombbal ujra probalhato.
  // Az atmeneti (5xx) hibak nem kerulnek a listara -- azok magatol elmulnak, es
  // a kovetkezo futas ujra megprobalja oket.

  // MEG NEM ERT A VEGERE. Nem csonka masolat (a kep teljes volt), csak a
  // feltoltes fer bele reszletekben -- de ettol meg nem szabad zold sort
  // mutatni. `warn`: magatol halad, teendo csak akkor van, ha nem fogy.
  // A KVOTA/AUTH miatt beragadt fiokokat ITT KIVESSZUK: azoknal a varakozo
  // szam nem "magatol halad", hanem all -- ket ellentetes uzenetet adna egy
  // fiokra. Az abuziv/besorolatlan eset viszont EGY-EGY fajlrol szol, nem
  // allitja meg a fiok tobbi feltolteset, ezert az nem zarja ki.
  const acctOf = (p: DriveSyncParos): string => String(p.account || '')
  const osszeg = (ps: DriveSyncParos[]): number => ps.reduce((sum, p) => sum + varakozoFajlok(p), 0)
  const tobbiek = varakozok.filter((p) => acctOf(p) !== kvotaAcct && acctOf(p) !== authAcct && !apiOffAccts.has(acctOf(p)))
  if (tobbiek.length) {
    rows.push({ id: 'drive_sync_incomplete', status: 'warn', params: { n: tobbiek.length, f: osszeg(tobbiek), names: fiokNevek(tobbiek) } })
  }

  // Mikor futott utoljara BARMELYIK paros?
  const idok = allapot.parok
    .map((p) => (p.lastRunAt ? Date.parse(p.lastRunAt) : NaN))
    .filter((t) => Number.isFinite(t))
  if (idok.length === 0) {
    rows.push({ id: 'drive_sync_never', status: 'warn', params: { n: db } })
    return rows
  }
  const napja = Math.max(0, Math.floor((now - Math.max(...idok)) / 86_400_000))
  if (napja > DRIVE_SYNC_STALE_DAYS) {
    rows.push({ id: 'drive_sync_stale', status: napja > 14 ? 'bad' : 'warn', params: { d: napja, n: db } })
  } else if (rows.length === 0) {
    // Zold sor is kell: a hallgatas nem megkulonboztetheto a nem-futo
    // ellenorzestol.
    rows.push({ id: 'drive_sync_ok', status: 'ok', params: { n: db, d: napja } })
  }
  return rows
}

/**
 * Helyben maradt, NEM szemelyes skillek.
 *
 * A `~/.claude/skills/` ala irt skill csak ezen az egy gepen letezik: a
 * telepito KIZAROLAG a repo `seed-skills/` mappajat masolja ki. 2026-08-29-en
 * az auditon 15 altalanos skill (kanban, service-restart, teszt-triage,
 * delegalas, WSL-GUI...) volt csak helyben -- egy uj user egyiket sem kapta
 * meg, es semmi nem szolt erte. Ez a sor szol erte.
 *
 * A NULLA KET DOLGOT JELENTHET: friss telepitesen nincs meg a skills-mappa
 * (helyes a csend), de ha a mappa megvan es nem olvashato, VAGY a seed-skills
 * hianyzik, akkor nem "tiszta" -- akkor nem latok oda, es azt kell mondani.
 */
export function skillSeedRows(
  home: string = homedir(),
  projectRoot: string = PROJECT_ROOT,
): HealthRow[] {
  const helyi = join(home, '.claude', 'skills')
  if (!existsSync(helyi)) return []           // friss telepites: nincs mit osszevetni
  const seed = join(projectRoot, 'seed-skills')
  if (!existsSync(seed)) {
    return [{ id: 'skills_seed_missing', status: 'warn', params: {} }]
  }
  let helyiNevek: string[]
  let seedNevek: Set<string>
  try {
    helyiNevek = readdirSync(helyi)
    seedNevek = new Set(readdirSync(seed))
  } catch {
    return [{ id: 'skills_unreadable', status: 'warn', params: {} }]
  }
  const hianyzik: string[] = []
  for (const n of helyiNevek) {
    if (n.startsWith('.')) continue
    if (seedNevek.has(n)) continue
    const md = join(helyi, n, 'SKILL.md')
    if (!existsSync(md)) continue
    let tartalom = ''
    try { tartalom = readFileSync(md, 'utf-8') } catch { continue }
    // Szemelyes skill (konkret emberre/fiokra szol) szandekosan marad helyben.
    // Ugyanaz az olvaso, mint a sopres es a skill-scope-gate.py tukre (#438):
    // amit a kapu atenged, arrol az onellenorzes nem mondhat mast.
    if (readSkillScope(tartalom) === 'personal') continue
    const t = tisztaNev(n)
    if (t) hianyzik.push(t)
  }
  if (hianyzik.length === 0) return []
  hianyzik.sort()
  return [{
    id: 'skills_not_seeded',
    status: 'warn',
    params: { n: hianyzik.length, names: hianyzik.slice(0, 8).join(', ') },
  }]
}

/**
 * Skillek, amiket GEP hozott letre, es meg senki nem dontotte el, kire szolnak.
 *
 * Boss, 2026-08-30: "a skill letrehozasanak a lepesere, hogy ez most personal
 * vagy nem personal. Hogy ez mindig legyen kitoltve."
 *
 * A `scope: review` szandekosan NEM csendes alapertek. A gepi ut (a tomorites-
 * reflexio, az import) nem tud donteni, ezert bevallja, hogy nem dontott -- es
 * ez a sor keri szamon. E nelkul a "meg nem dontottuk el" pontosan ugy nezne
 * ki, mintha eldontottuk volna, hogy szemelyes: ez a nulla ket jelentese.
 */
export function skillScopeReviewRows(
  home: string = homedir(),
  projectRoot: string = PROJECT_ROOT,
): HealthRow[] {
  const helyi = join(home, '.claude', 'skills')
  if (!existsSync(helyi)) return []            // friss telepites: helyes a csend
  let nevek: string[]
  try { nevek = readdirSync(helyi) } catch { return [] }  // a skills_unreadable sor mar szol rola
  const var_: string[] = []
  for (const n of nevek) {
    if (n.startsWith('.')) continue
    const md = join(helyi, n, 'SKILL.md')
    if (!existsSync(md)) continue
    let tartalom = ''
    try { tartalom = readFileSync(md, 'utf-8') } catch { continue }
    // KETFELE "nem tudom" van, es MINDKETTO besorolasra var:
    //  - `scope: review`  -> gep irta, senki nem dontott,
    //  - nincs scope sor   -> regi fajl, sosem kerdezte meg senki.
    // A ketto kozott a felhasznalonak nincs teendo-kulonbsege, ezert egy sor.
    // Egyetlen olvaso (#438): a skill-scope-gate.py ennek a tukre, igy amit a
    // kapu atenged, azt itt sem kerdezzuk meg ujra.
    const ertek = readSkillScope(tartalom)
    if (ertek === 'personal' || ertek === 'global') continue
    // A HARMADIK dontott allapot: nincs scope sora, de a seed-skills/ alatt MAR
    // ott van -- tehat egy friss telepites megkapja. Ez eldolt, nincs mit
    // kerdezni rajta. (Merve 2026-08-30: 59 helyi skillbol 55 ilyen volt; enelkul
    // a sor 55 hamis figyelmeztetest adott volna, es elnyelte volna a valodit.)
    if (existsSync(join(projectRoot, 'seed-skills', n, 'SKILL.md'))) continue
    const t = tisztaNev(n)
    if (t) var_.push(t)
  }
  if (var_.length === 0) return []
  var_.sort()
  return [{
    id: 'skills_scope_review',
    status: 'warn',
    params: { n: var_.length, names: var_.slice(0, 8).join(', ') },
  }]
}


/**
 * A password with no way back (#412, owner TG 6617). New logins can only be
 * created once the owner's chat channel delivers, but an install that set its
 * password before that rule exists: nobody is locked out, the row just says
 * that a forgotten password now has no code path (only the access token).
 * Yellow, never red -- everything works, it is a missing safety net.
 *
 * No login at all is the quiet, correct fresh-install case. An unreadable
 * user table is "could not look", not "fine": then no row, because the DB
 * rows elsewhere already speak for a broken database.
 */
export function passwordChannelRows(
  users: () => number = () => countDashboardUsers(false),
  channel: () => boolean = ownerChannelReady,
  info: () => { provider: string; name: string } = () => ownerChannelInfo(),
): HealthRow[] {
  let n: number
  try { n = users() } catch { return [] }
  if (n === 0) return []
  let ready: boolean
  try { ready = channel() } catch { ready = false }
  if (ready) return []
  // The row names the install's real channel (Telegram, Slack, ...), and the
  // provider decides where the click leads (TG 6620).
  let ch: { provider: string; name: string }
  try { ch = info() } catch { ch = { provider: 'telegram', name: 'Telegram' } }
  return [{ id: 'password_no_channel', status: 'warn', params: { channel: ch.name, provider: ch.provider } }]
}

/**
 * A VÁLASZTOTT KULCS-HELY ELTŰNT -- a legnémább hiba ezen a területen.
 *
 * Egy szolgáltatáshoz több kulcs is tartozhat (`zai-coding-key`,
 * `zai-coding-key.2`, ...), és a `store/key-service-active.json` mondja meg,
 * melyiket költse a flotta. Ha a kijelölt kártyát kívülről törlik (a Trezor
 * oldalon, vagy egy import után), a `getSecret()` az ALAP-helyre esik vissza
 * és tovább dolgozik -- vagyis minden fut, csak épp egy MÁSIK előfizetés
 * pénzét égeti. Kifelé semmi nem látszik belőle: se hiba, se leállás.
 *
 * Ezért kap sort. A törlés saját útján (DELETE /api/vault/:id) a mutató
 * magától törlődik, tehát ez a sor csak akkor szólal meg, ha tényleg
 * kívülről tűnt el a kártya.
 *
 * A NULLA KÉT DOLGOT JELENTHET. Friss telepítésen senki nem választott
 * semmit -- az a helyes, CSENDES eset, nem "rendben van" zöld sor. Ha viszont
 * a trezort magát nem tudom elolvasni, akkor nem tudhatom, megvan-e a
 * kijelölt hely: az `unknown`, nem a "rendben".
 */
export function keySlotRows(
  active: () => Record<string, string> = readActiveMap,
  nezet: (id: string) => { slots: Array<{ slotId: string }>; count: number | null } = id => keyServiceView(id),
): HealthRow[] {
  let map: Record<string, string>
  try { map = active() } catch { return [{ id: 'key_slot_blind', status: 'warn', params: {} }] }
  const parok = Object.entries(map).filter(([, slotId]) => typeof slotId === 'string' && slotId !== '')
  // Senki nem választott: friss telepítés. Csend.
  if (parok.length === 0) return []
  const arvak: string[] = []
  for (const [serviceId, slotId] of parok) {
    let view: { slots: Array<{ slotId: string }>; count: number | null }
    try { view = nezet(serviceId) } catch { return [{ id: 'key_slot_blind', status: 'warn', params: {} }] }
    // `count === null` = nem láttam a trezorba. Az üres `slots` ilyenkor NEM
    // azt jelenti, hogy eltűnt a hely -- nem tudom, mit jelent.
    if (view.count === null) return [{ id: 'key_slot_blind', status: 'warn', params: {} }]
    if (!view.slots.some(s => s.slotId === slotId)) arvak.push(`${serviceId} -> ${slotId}`)
  }
  if (arvak.length > 0) {
    return [{
      id: 'key_slot_orphan',
      status: 'bad',
      params: { n: arvak.length, names: arvak.join(', ') },
    }]
  }
  return [{ id: 'key_slot_ok', status: 'ok', params: { n: parok.length } }]
}

// A beszed-szoveg atiro (STT) foldi igazsaga. Ugyanaz a ket fajl, amit a valodi
// atiro-pipeline nez (src/web/routes/voice.ts isVoiceInstalled): a venv Python-ja
// es a _vtools.py. A self-check EZT olvassa, nem egy kezi szkript kimenetet --
// pontosan azert, mert egy rosszul futtatott kezi proba egyszer mar hamisan
// "nincs telepitve"-t jelentett (Boss, 2026-09-21, uzenet 1125: "az is hiba, hogy
// te tevesztettel ... kuszoboljuk ki"). Igy a statusz a FELULETROL, a rendszer
// sajat utjarol latszik. Host-fuggetlen (homedir), nincs beegetett ut.
const VOICE_VENV_PY = join(homedir(), '.local', 'share', 'marveen-voice', 'venv', 'bin', 'python')
const VOICE_VTOOLS_PY = join(homedir(), '.local', 'share', 'marveen-voice', '_vtools.py')

export function voiceRows(
  venvPy: string = VOICE_VENV_PY,
  vtoolsPy: string = VOICE_VTOOLS_PY,
): HealthRow[] {
  const installed = existsSync(venvPy) && existsSync(vtoolsPy)
  // Ajanlott komponens, nem alap: nelkule minden mas mukodik, csak a
  // hanguzeneteket nem irja le. Ezert hianyzas eseten 'warn' (narancs), SOHA nem
  // 'bad' (piros) -- egy kenyelmi/ajanlott funkcio hianya nem veszjelzes.
  return [installed
    ? { id: 'voice_stt_ok', status: 'ok' }
    : { id: 'voice_stt_missing', status: 'warn' }]
}

// Az opcionalis kulso szolgaltatasok (a varazslo 'integrations' csoportja:
// webkereses, es ide kerul minden kesobbi kulcsos szolgaltatas -- kep-, video-,
// hanggeneralas). #404, Boss 2026-09-26: "az onellenorzes ezt mind figyelje".
// Egy sor szolgaltatasonkent, a varazslo SAJAT allapotabol (ugyanaz a
// wizardValues, amit a varazslo mutat), tehat a ketto nem mondhat mast.
// Extra szint: hianyzaskor 'warn', ami a kartyan SEMLEGES szin -- SOHA 'bad'.
// Ha az allapotot nem tudom kiolvasni, azt mondom ki, nem a "nincs beallitva"-t.
export function integrationRows(
  states: () => SetupItemState[] = () => integrationStates(),
): HealthRow[] {
  let list: SetupItemState[]
  try { list = states() } catch { return [{ id: 'integration_blind', status: 'warn', params: {} }] }
  return list.map(i => ({
    id: i.configured ? 'integration_ok' : 'integration_missing',
    status: i.configured ? 'ok' as const : 'warn' as const,
    params: { item: i.id, labelKey: i.labelKey, ...(!i.configured && i.selfcheckKey ? { actionKey: i.selfcheckKey } : {}) },
  }))
}

// A gepre telepitendo kulso programok (kanban d7acdd75). A lista es a meres a
// src/system-deps.ts-ben van; ez csak kiolvassa a hatterben mert pillanatkepet
// (a meres folyamat-inditas, az onellenorzes pedig szinkron).
//
// A NULLA KET DOLGOT JELENTHET: ha meg nincs pillanatkep, az NEM "minden
// rendben". Az elso par percben a meres meg fut -- akkor csendben varunk; ha
// utana sincs, azt kimondjuk ("nem tudtam megmerni"), nem hallgatunk rola.
// Az EXTRA programok hianya SOHA nem kerul ide: azok a Varazsloban latszanak,
// sargat nem erdemelnek (CLAUDE.md, 2026-08-11).
export const SYSTEM_DEPS_GRACE_MS = 3 * 60 * 1000

export function systemDepRows(
  snap: DepsSnapshot | null = systemDepsSnapshot(),
  startedAt: number | null = systemDepsMonitorStartedAt(),
  now: number = Date.now(),
): HealthRow[] {
  if (!snap) {
    if (startedAt !== null && now - startedAt < SYSTEM_DEPS_GRACE_MS) return []
    return [{ id: 'system_deps_unmeasured', status: 'warn' }]
  }
  const names = (tier: string, state: string): string[] =>
    snap.items.filter(i => i.tier === tier && i.state === state).map(i => i.name)
  const rows: HealthRow[] = []
  const coreMissing = names('core', 'not_installed')
  const recMissing = names('recommended', 'not_installed')
  const failed = snap.items.filter(i => i.tier !== 'extra' && i.state === 'check_failed').map(i => i.name)
  if (coreMissing.length) rows.push({ id: 'system_deps_core_missing', status: 'bad', params: { n: coreMissing.length, names: coreMissing.join(', ') } })
  if (recMissing.length) rows.push({ id: 'system_deps_missing', status: 'warn', params: { n: recMissing.length, names: recMissing.join(', ') } })
  if (failed.length) rows.push({ id: 'system_deps_check_failed', status: 'warn', params: { n: failed.length, names: failed.join(', ') } })
  if (rows.length === 0) {
    rows.push({ id: 'system_deps_ok', status: 'ok', params: { n: snap.items.filter(i => i.tier !== 'extra').length } })
  }
  return rows
}

/**
 * MEGA fiokok (kanban e67bf278). EXTRA funkcio: amig nincs bekotott fiok, CSEND
 * (friss telepites), es sosem piros. A NULLA ket dolog itt is: "nincs fiok" =
 * csend, de "van fiok, es nem tudom megmerni" = sarga sor, nem "minden rendben".
 * A MEGA hibaszovege a Fiokok oldalon latszik, ide csak a darabszam kerul.
 */
export function megaRows(
  accounts: MegaAccount[] = readMegaAccounts(),
  quota: Record<string, MegaQuota> = readMegaQuota(),
  hasRclone: boolean = rcloneBin() !== null,
): HealthRow[] {
  if (accounts.length === 0) return []
  if (!hasRclone) return [{ id: 'mega_rclone_missing', status: 'warn', params: { n: accounts.length } }]
  const rows: HealthRow[] = []
  const failed = accounts.filter((a) => quota[a.name]?.error).length
  if (failed) rows.push({ id: 'mega_quota_failed', status: 'warn', params: { n: failed } })
  const full = accounts.filter((a) => {
    const q = quota[a.name]
    return q && !q.error && q.total && q.free !== null && q.free / q.total < 0.05
  }).length
  if (full) rows.push({ id: 'mega_quota_full', status: 'warn', params: { n: full } })
  return rows
}

// #772: low OpenRouter credit -- the measured balance (management key, as cached by the Overview) or the last 402.
function creditRows(now: number): HealthRow[] {
  let balance = null
  try {
    const k = getSecret('openrouter-management-key')
    const raw = k ? peekOpenRouterCredits(k) : null
    balance = raw ? deriveOpenRouterCreditsView(raw) : null
  } catch { /* no Vault: the 402 note still speaks */ }
  return openRouterCreditRows(balance, undefined, now)
}

/** Every row builder, one per entry, in the order they run. */
function healthSteps(now: number): Array<() => HealthRow[]> {
  return [
    () => [claudeAuthRow()],
    // The main agent's drift check must read the SAME dir the agent actually
    // runs on: its explicit MAIN_AGENT_CONFIG_DIR when set, else the shared
    // ~/.claude (unchanged default). Otherwise the drift row watches ~/.claude
    // while the agent runs on an isolated dir -- a false alarm, or worse, silence
    // about a real drift on the dir that matters.
    () => mainAccountRows(resolveMainAgentConfigDir() ?? join(homedir(), '.claude')),
    () => namedLoginRows(),
    () => googleClientRows(),
    () => vaultBindingRows(),
    () => providerKeyRows(),
    // Before the optional 'not set up' integrations: this one stops a feature already in use.
    () => creditRows(now),
    () => keySlotRows(),
    () => backupRows(now),
    () => upstreamRows(now),
    () => gitPullRows(now),
    () => raktarRows(),
    () => driveSyncRows(now, undefined, undefined, depotIrhato()),
    () => commandTaskRows(undefined, existingScheduleNames()),
    () => mcpAuthRows(now),
    () => googleLiveRows(now),
    () => googleDuplicateRows(),
    () => codeBridgeRows(now),
    () => dashboardTokenGuardRows(now),
    () => skillSeedRows(),
    () => skillScopeReviewRows(),
    () => passwordChannelRows(),
    () => voiceRows(),
    () => integrationRows(),
    () => systemDepRows(),
    () => megaRows(),
  ]
}

function finishHealth(rows: HealthRow[], now: number): HealthRow[] {
  const leaks = secretsInLogs(STORE_DIR, now)
  if (leaks.length > 0) {
    rows.push({ id: 'secret_in_log', status: 'warn', params: { n: leaks.length, files: leaks.join(', ') } })
  }
  const disk = diskRow()
  if (disk) rows.push(disk)
  const order: Record<HealthStatus, number> = { bad: 0, warn: 1, ok: 2 }
  return rows.sort((a, b) => order[a.status] - order[b.status])
}

export function systemHealth(now: number = Date.now()): HealthRow[] {
  return finishHealth(healthSteps(now).flatMap(step => step()), now)
}

let healthRunning: Promise<HealthRow[]> | null = null

/**
 * The same rows for a request handler (#988). In one synchronous run the check
 * held the main thread for 3 s: here the slow inputs (log tails, the Drive
 * failure list, first login probes) are read beforehand without blocking, and
 * the event loop gets a turn between two row builders. Concurrent callers share
 * one run.
 */
export function systemHealthAsync(now: number = Date.now()): Promise<HealthRow[]> {
  if (healthRunning) return healthRunning
  healthRunning = (async () => {
    await primeLoginProbes()
    await secretsInLogsAsync(STORE_DIR, now)
    const rows: HealthRow[] = []
    for (const step of healthSteps(now)) {
      await yieldToLoop()
      // Right before every step: a running Drive sync keeps appending to the list.
      await primeSyncFailures()
      rows.push(...step())
    }
    await yieldToLoop()
    return finishHealth(rows, now)
  })().finally(() => { healthRunning = null })
  return healthRunning
}

export function worstHealthStatus(rows: HealthRow[]): HealthStatus {
  if (rows.some(r => r.status === 'bad')) return 'bad'
  if (rows.some(r => r.status === 'warn')) return 'warn'
  return 'ok'
}
