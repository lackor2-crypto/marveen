// I/O half of the dashboard-driven Claude account login (kanban #52, 61e9ed2b).
// The parsing -- and the measurements that justify this shape -- live in
// ../claude-auth.ts.
//
// The login runs inside a tmux window rather than as a plain child process for
// one measured reason: `claude auth login` needs a TTY. Spawned with pipes it
// prints nothing at all, so there would be no URL to show. tmux is also how the
// rest of this fork talks to Claude processes, so the same capture/send-keys
// vocabulary applies.
//
// PARALLEL, NOT SWAPPED. Each account owns a CLAUDE_CONFIG_DIR and is listed in
// store/claude-plans.json; a new login goes into a NEW directory, so the ones
// already signed in are never touched. That is the whole reason ten accounts can
// be logged in at once (Boss, 2026-08-12).
//
// ONE login flow at a time, though: they all drive the same tmux window, and two
// people pasting codes into one pane helps nobody.
import { mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { MAIN_SLOT, readYearKey, recordYearKeyTest, saveYearKey, setYearKeyEnabled } from './claude-year-key.js'
import { liveProbeAuth } from './claude-credentials-guard.js'
import { execFile } from 'node:child_process'
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '../logger.js'
import { mapLimit } from '../map-limit.js'
import { makeLazyBinResolver } from '../platform.js'
import { STORE_DIR } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { readClaudePlans, CLAUDE_PLANS_PATH, pinExpectedEmail } from './claude-plans.js'
import { readMainExpectedEmail, pinMainExpectedEmail } from './main-account-identity.js'
import { resolveMainAgentConfigDir, provisionMainAgentConfigDir } from './agent-config.js'
import {
  auditIdentities,
  decidePostLogin,
  decideNewAccountEmail,
  type IdentityAudit,
  type SlotVerdict,
} from './account-identity-guard.js'
import { exactTmuxTarget } from './tmux-target.js'
import { channelProbeStateEnv } from './mcp-probe-env.js'
import { retireReauthFailuresAfterLogin } from './reauth-retire.js'
import {
  parseAuthStatus,
  readLoginPane, readSetupToken,
  isLoginComplete,
  pickBrowserAuthUrl,
  planIdFromLabel,
  idsBlockingReuse,
  buildPlanEntry,
  UNKNOWN_IDENTITY,
  type AuthIdentity,
  type LoginPaneState,
} from '../claude-auth.js'

const TMUX = makeLazyBinResolver('tmux')
const CLAUDE = makeLazyBinResolver('claude')

// Not derived from an agent id: this is the INSTALL's own login flow, not any
// one agent's. Prefixed so it is obvious in `tmux ls` what it belongs to.
const LOGIN_SESSION = 'marveen-claude-login'

// The authorize URL is ~500 characters. A default-width pane wraps it, and even
// with capture-pane -J a wrap that lands mid-escape-sequence can corrupt the
// hyperlink. A very wide window sidesteps the whole class.
const PANE_WIDTH = 400
const PANE_HEIGHT = 40

/** Scratch space for ONE login flow: the browser stand-in and what it caught.
 *  Under STORE_DIR like everything else this install owns, so no path is
 *  assumed and a second install on the same machine keeps its own. */
function loginTmpDir(): string {
  return join(STORE_DIR, 'claude-login')
}

/**
 * Put a stand-in for a browser on the flow's PATH and hand back where it
 * writes.
 *
 * This is the whole automatic path. `claude auth login` opens the browser with
 * a DIFFERENT url than the one it prints (see claude-auth.ts): the printed one
 * goes to a hosted page that shows a code, the opened one comes back to a
 * loopback port the CLI itself is listening on. A detached tmux window has no
 * browser to open anything with, so that better url used to be built, handed to
 * a program that was not there, and lost. The shim catches it, and the page can
 * offer the ending that needs nothing typed.
 *
 * Failure here is not fatal: without a shim the flow behaves exactly as it did
 * before -- printed url, pasted code -- so the login still works.
 */
function prepareBrowserShim(): { shim: string; log: string } | null {
  try {
    const dir = loginTmpDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const shim = join(dir, 'open-url.sh')
    const log = join(dir, 'browser-url.txt')
    // "$@": a browser is normally invoked with the address alone, but a wrapper
    // may put flags in front of it, and dropping those would drop the address.
    // Exit 0 always -- a non-zero here would look to the CLI like "no browser".
    writeFileSync(shim, '#!/bin/sh\nprintf \'%s\\n\' "$@" >> "$MARVEEN_LOGIN_URL_LOG"\nexit 0\n', { mode: 0o700 })
    // Truncated per flow, not appended to: a url left over from a cancelled
    // attempt is a live-looking link to a challenge that no longer exists.
    writeFileSync(log, '', { mode: 0o600 })
    return { shim, log }
  } catch (err) {
    logger.warn({ err }, 'claude-auth: no browser shim -- the pasted-code path still works')
    return null
  }
}

/** The automatic url this flow caught, if it caught one. Never logged: it
 *  carries the PKCE challenge and the state parameter. */
function readBrowserUrl(log: string | null): string | null {
  if (!log) return null
  try {
    return pickBrowserAuthUrl(readFileSync(log, 'utf-8'))
  } catch {
    // Not written yet is the normal case for the first second of a flow.
    return null
  }
}

/** Where a new account's credentials go. Same convention the existing plans
 *  already use (store/accounts/<id>), so nothing here invents a second layout. */
function accountsRoot(): string {
  return join(STORE_DIR, 'accounts')
}

interface LoginSession {
  startedAt: number
  /** Config dir this flow is logging INTO. `null` means the install's OWN
   *  login (~/.claude) -- the one the main agent uses -- rather than a new,
   *  parallel account. */
  configDir: string | null
  planId: string | null
  label: string
  /** Melyik cimhez kotottuk ezt az UJ slotot a felvetelkor. */
  expectedEmail?: string | null
  /** #1004: the flow makes a one-year key in this throwaway dir. */
  yearKey?: { slot: string; setupDir: string }
  codeSubmitted: boolean
  registered: boolean
  /** True when this flow REPAIRS an account that already existed, rather than
   *  adding one. The page says two different sentences: "added, you can pick it
   *  for an agent" is false after a repair. */
  reused: boolean
  /** Where the browser shim writes; `null` when the shim could not be put in
   *  place, which downgrades this flow to the pasted-code path. */
  urlLog: string | null
}
let current: LoginSession | null = null

/** Abandon a flow the user walked away from: the pane holds a live OAuth
 *  challenge, and leaving it open forever is neither tidy nor safe. */
const LOGIN_MAX_AGE_MS = 15 * 60_000

/**
 * Ask the CLI who is logged in. `configDir` selects WHICH account -- omitted, it
 * reports the install's default (~/.claude).
 *
 * `probeOk` keeps "could not ask" apart from "signed out": mixing the two up
 * would print false green rows. (A signed-out account exits 1 but still prints
 * the JSON, so the output is read from the error object too.)
 *
 * Never synchronous (#390, #997): one `claude auth status` costs about half a
 * second and seconds on a loaded machine, and the whole dashboard waited for it.
 *
 * MERVE 2026-09-25: egy `claude auth status` 0,45 s, es a szinkron valtozat
 * ezalatt az EGESZ dashboardot megallitja -- a Fiokok lap 1,6 s-ig, a vele
 * egyutt indulo /api/claude-plans 3,1 s-ig varakozott, pedig az maga egy
 * fajlolvasas. Az aszinkron proba alatt a tobbi keres tovabb fut, es tobb
 * fiok probaja PARHUZAMOSAN mehet.
 */
export function readIdentityDetailedAsync(configDir?: string | null): Promise<{ identity: AuthIdentity; probeOk: boolean }> {
  return new Promise((resolve) => {
    try {
      execFile(CLAUDE(), ['auth', 'status', '--json'], {
        timeout: 20_000, encoding: 'utf-8', env: identityProbeEnv(configDir),
      }, (err, stdout) => {
        resolve(err
          ? interpretIdentityProbe(null, Object.assign(err, { stdout }), configDir)
          : interpretIdentityProbe(stdout, null, configDir))
      })
    } catch (err) {
      resolve(interpretIdentityProbe(null, err, configDir))
    }
  })
}

function identityProbeEnv(configDir?: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' }
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir
  return env
}

function interpretIdentityProbe(stdout: string | null, err: unknown, configDir?: string | null): { identity: AuthIdentity; probeOk: boolean } {
  let out = stdout ?? ''
  if (stdout === null) {
    const st = (err as { stdout?: string | Buffer })?.stdout
    const text = st === undefined || st === null ? '' : (typeof st === 'string' ? st : st.toString('utf-8'))
    if (!text.trim()) {
      // A missing CLI, a timeout, a directory never logged into: the page still
      // renders, it just cannot claim anyone is signed in there.
      logger.debug({ err, configDir }, 'claude-auth: status probe failed')
      return { identity: UNKNOWN_IDENTITY, probeOk: false }
    }
    out = text
  }
  try {
    const o = JSON.parse(out) as unknown
    if (!o || typeof o !== 'object') return { identity: UNKNOWN_IDENTITY, probeOk: false }
  } catch {
    return { identity: UNKNOWN_IDENTITY, probeOk: false }
  }
  return { identity: parseAuthStatus(out), probeOk: true }
}

export interface AccountRow {
  /** Plan id, or null for the install default. */
  id: string | null
  label: string
  configDir: string | null
  isDefault: boolean
  planType: string | null
  channelsAllowed: boolean | null
  identity: AuthIdentity
  /** Sikerult-e megkerdezni a CLI-t. `false` = nem latok oda (nem "kijelentkezve"). */
  probeOk: boolean
  /** Kinek KELLENE ebben a slotban lennie (claude-plans.json). */
  expectedEmail: string | null
  /** Az azonossag-ellenorzes iteletе errol a slotrol. */
  identityVerdict: SlotVerdict
}

/**
 * Every Claude login this install has, the default plus each registered plan.
 *
 * One `claude auth status` per account. That is a handful of ~100ms probes on a
 * page the operator opens by hand, not a polling loop, so the simplicity is
 * worth more than a cache that could show a stale account after a fresh login.
 */
// Cached because loginStatus() is polled every two seconds while a login runs,
// and listing means one `claude auth status` PROCESS per account. Without this a
// two-minute login spawned the CLI roughly two hundred times for a list that
// changes once. Ten seconds is short enough that a freshly added account appears
// on the next tick, and registering one invalidates the cache outright.
let accountCache: { at: number; rows: AccountRow[] } | null = null
const ACCOUNT_CACHE_MS = 10_000
// #390: egy ennel nem regebbi lista AZONNAL kimegy, es a hatterben frissul.
// A bejelentkezes/kijelentkezes/rogzites a gyorsitotarat eldobja
// (invalidateAccountCache), tehat a sajat modositas SOSE latszik regi
// allapotban; ez az ablak csak a kivulrol (terminalbol) tortent valtozasra
// vonatkozik, es az is a kovetkezo megnyitasra mar friss.
const ACCOUNT_STALE_OK_MS = 5 * 60_000
// Minden eldobas/kenyszeritett ujraepites noveli: egy KOZBEN elinditott
// hatter-frissites eredmenye igy nem irhatja felul az ujabbat.
let accountGen = 0
let accountRefresh: Promise<AccountRow[]> | null = null

export function invalidateAccountCache(): void {
  accountCache = null
  machineIdentity = null
  // A probe that started before the change must not answer the callers after it.
  accountRefresh = null
  machineIdentityRefresh = null
  accountGen++
}

/** A list probed NOW: for the decisions that must not rest on a cached row. */
// A failure is thrown, not swallowed: an empty list here would wave a second
// registration of the same e-mail address through the duplicate check.
async function freshAccounts(): Promise<AccountRow[]> {
  invalidateAccountCache()
  const gen = accountGen
  const rows = await buildAccountRowsAsync()
  if (gen === accountGen) accountCache = { at: Date.now(), rows }
  return rows
}

// #390: a gep SAJAT bejelentkezese (~/.claude, a folyamat kornyezete szerint).
// Ha a foagens kulon mappan fut (MAIN_AGENT_CONFIG_DIR), a Fiokok oldal ezt
// kulon kerdezi meg -- gyorsitotar nelkul minden megnyitas egy ~0,5 s-os CLI-
// futas volt. Ugyanaz a szabaly, mint a fiok-listanal: friss vagy
// elfogadhatoan regi valasz azonnal, a regi a hatterben frissul; egy sikertelen
// proba soha nem marad meg valasznak; bejelentkezes/kijelentkezes eldobja.
type IdentityProbe = { identity: AuthIdentity; probeOk: boolean }
let machineIdentity: { at: number; value: IdentityProbe } | null = null
let machineIdentityRefresh: Promise<IdentityProbe> | null = null

function refreshMachineIdentity(): Promise<IdentityProbe> {
  if (machineIdentityRefresh) return machineIdentityRefresh
  const gen = accountGen
  const probe: Promise<IdentityProbe> = readIdentityDetailedAsync()
    .then((value) => {
      if (gen === accountGen) machineIdentity = value.probeOk ? { at: Date.now(), value } : null
      return value
    })
    .finally(() => { if (machineIdentityRefresh === probe) machineIdentityRefresh = null })
  machineIdentityRefresh = probe
  return probe
}

export async function machineIdentityAsync(): Promise<IdentityProbe> {
  const now = Date.now()
  if (machineIdentity && now - machineIdentity.at < ACCOUNT_CACHE_MS) return machineIdentity.value
  if (machineIdentity && now - machineIdentity.at < ACCOUNT_STALE_OK_MS) {
    void refreshMachineIdentity().catch(() => {})
    return machineIdentity.value
  }
  return refreshMachineIdentity()
}

/**
 * A lap-kiszolgalok ezt hivjak: soha nem allitja meg a szervert. Friss vagy
 * elfogadhatoan regi listat azonnal ad (es a regit hatterben frissiti);
 * gyorsitotar nelkul megvarja a PARHUZAMOS, aszinkron probat.
 */
export async function listAccountsAsync(): Promise<AccountRow[]> {
  const now = Date.now()
  if (accountCache && now - accountCache.at < ACCOUNT_CACHE_MS) return accountCache.rows
  if (accountCache && now - accountCache.at < ACCOUNT_STALE_OK_MS) {
    void refreshAccountsInBackground()
    return accountCache.rows
  }
  return refreshAccountsInBackground()
}

export function identityAuditAsync(): Promise<IdentityAudit> {
  return listAccountsAsync().then(auditRows)
}

/** Egyszerre csak egy frissites fut; a tobbi hivo ugyanarra var. */
export function refreshAccountsInBackground(): Promise<AccountRow[]> {
  if (accountRefresh) return accountRefresh
  const gen = accountGen
  const refresh: Promise<AccountRow[]> = buildAccountRowsAsync()
    .then((rows) => {
      if (gen === accountGen) accountCache = { at: Date.now(), rows }
      return gen === accountGen || !accountCache ? rows : accountCache.rows
    })
    .catch((err) => {
      logger.warn({ err }, 'claude-auth: background account refresh failed')
      return accountCache?.rows ?? []
    })
    .finally(() => { if (accountRefresh === refresh) accountRefresh = null })
  accountRefresh = refresh
  return refresh
}

async function buildAccountRowsAsync(): Promise<AccountRow[]> {
  // The default row represents the MAIN AGENT's login. When the operator has
  // pinned an explicit MAIN_AGENT_CONFIG_DIR, that dir -- not the shared
  // ~/.claude -- is where the agent runs, so its identity, drift-audit and the
  // relogin button must all target it. Unset -> null -> ~/.claude, unchanged.
  // The frontend identifies this row by `isDefault`, not by configDir, so
  // carrying a non-null dir here is safe (see app.js liveAccountRowFor).
  const mainDir = resolveMainAgentConfigDir()
  const plans = readClaudePlans()
  // #943: at most 2 `claude auth status` children at once (see prewarmLoginProbes).
  const probes = await mapLimit([mainDir, ...plans.map(p => p.configDir)], 2, d => readIdentityDetailedAsync(d))
  return assembleAccountRows(mainDir, plans, probes)
}

function assembleAccountRows(
  mainDir: string | null,
  plans: ReturnType<typeof readClaudePlans>,
  probes: Array<{ identity: AuthIdentity; probeOk: boolean }>,
): AccountRow[] {
  const def = probes[0]
  const rows: AccountRow[] = [{
    id: null,
    // No label from here: the row is marked isDefault and the PAGE names it, so
    // an English dashboard never gets a Hungarian word out of the backend.
    label: '',
    configDir: mainDir,
    isDefault: true,
    planType: null,
    channelsAllowed: null,
    identity: def.identity,
    probeOk: def.probeOk,
    // A fo agens (~/.claude) fiokjahoz rogzitett cim -- ha van, az azonossag-
    // audit ebbol lat driftet, ugyanugy mint a nevesitett elofizeteseknel.
    expectedEmail: readMainExpectedEmail(),
    identityVerdict: { kind: 'signed_out' },
  }]
  plans.forEach((plan, i) => {
    const got = probes[i + 1]
    rows.push({
      id: plan.id,
      label: plan.label,
      configDir: plan.configDir,
      isDefault: false,
      planType: plan.planType,
      channelsAllowed: plan.channelsAllowed,
      identity: got.identity,
      probeOk: got.probeOk,
      expectedEmail: plan.expectedEmail ?? null,
      identityVerdict: { kind: 'signed_out' },
    })
  })
  // KI VAN EBBEN A SLOTBAN. Egy menetben, hogy az utkozes-kereses (ket slot
  // ugyanazon a fiokon) mindenkit lasson -- a gep sajat bejelentkezeset is.
  const audit = auditIdentities(rows.map(r => ({
    id: r.id,
    label: r.isDefault ? '' : (r.label || r.id || ''),
    email: r.identity.email,
    loggedIn: r.identity.loggedIn,
    probeOk: r.probeOk,
    expectedEmail: r.expectedEmail,
  })))
  for (const row of rows) {
    row.identityVerdict = audit.bySlot[row.id ?? ''] ?? { kind: 'signed_out' }
  }
  return rows
}

function auditRows(rows: AccountRow[]): IdentityAudit {
  return auditIdentities(rows.map(r => ({
    id: r.id,
    label: r.isDefault ? '' : (r.label || r.id || ''),
    email: r.identity.email,
    loggedIn: r.identity.loggedIn,
    probeOk: r.probeOk,
    expectedEmail: r.expectedEmail,
  })))
}

/** Every tmux and CLI call of the login flow: off the main thread (#997). */
function run(bin: string, args: string[], timeout: number, env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      execFile(bin, args, { timeout, ...(env ? { env } : {}) }, (err) => (err ? reject(err) : resolve()))
    } catch (err) {
      reject(err)
    }
  })
}

// ONE flow, one step at a time. While the calls were synchronous nothing could
// interleave; now they yield, so a start, a status poll, a pasted code, a cancel
// and a logout take turns here instead of acting on each other's half-done state.
let flowTail: Promise<unknown> = Promise.resolve()
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const turn = flowTail.then(job)
  flowTail = turn.catch(() => {})
  return turn
}

function sessionExists(): Promise<boolean> {
  return run(TMUX(), ['has-session', '-t', exactTmuxTarget(LOGIN_SESSION)], 5_000).then(() => true, () => false)
}

function killSession(): Promise<void> {
  // A failure means it is not running: nothing to kill.
  return run(TMUX(), ['kill-session', '-t', exactTmuxTarget(LOGIN_SESSION)], 5_000).catch(() => {})
}

function capturePane(): Promise<string> {
  // -e keeps the escape sequences, which is where the OSC-8 hyperlink (and
  // therefore the clean URL) lives; -J joins the wrapped lines. Off the main
  // thread: the login page polls this every two seconds (#991).
  return new Promise((resolve) => {
    execFile(TMUX(), ['capture-pane', '-p', '-e', '-J', '-t', exactTmuxTarget(LOGIN_SESSION)], {
      timeout: 5_000, encoding: 'utf-8', maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout) => resolve(err ? '' : String(stdout)))
  })
}

/** Append the finished login to the registry, so an agent can be pointed at it.
 *  Read-modify-write of a small operator-owned file; the reader validates, so a
 *  malformed row would simply be ignored rather than breaking the fleet. */
function registerPlan(id: string, label: string, configDir: string, expectedEmail?: string | null): boolean {
  try {
    let raw: unknown = []
    if (existsSync(CLAUDE_PLANS_PATH)) raw = JSON.parse(readFileSync(CLAUDE_PLANS_PATH, 'utf-8'))
    const list = Array.isArray(raw) ? raw : []
    if (list.some(p => p && typeof p === 'object' && (p as { id?: unknown }).id === id)) return true
    // A slot cime MAR a felvetelkor ide kerul: ha a bongeszo mas fiokot hagy
    // jova, az azonnal elteres lesz, nem uj igazsag.
    const entry = buildPlanEntry(id, label, configDir)
    list.push(expectedEmail ? { ...entry, expectedEmail } : entry)
    atomicWriteFileSync(CLAUDE_PLANS_PATH, JSON.stringify(list, null, 2))
    invalidateAccountCache()
    logger.info({ planId: id }, 'claude-auth: new account registered')
    return true
  } catch (err) {
    logger.warn({ err, planId: id }, 'claude-auth: could not register the new account')
    return false
  }
}

export interface StartLoginResult {
  ok: boolean
  error?: string
  /** A hiba i18n-kulcsa, ha van: igy a felulet a SAJAT nyelven irja ki. A
   *  magyar `error` marad tartaleknak (regi hivasi utak). */
  errorKey?: string
  errorParams?: Record<string, string>
  planId?: string
  /** True when the flow targets the install's own ~/.claude login. */
  isDefault?: boolean
}

/**
 * Begin a login for a NEW account.
 *
 * `label` is what the operator will see in the agent dropdown; the id is derived
 * from it. `email` only pre-fills the address on Anthropic's page -- a
 * convenience, never a credential.
 */
/** tmux args for the login pane. A `null` configDir deliberately passes NO
 *  CLAUDE_CONFIG_DIR, so the CLI writes to ~/.claude -- the install's own
 *  login. Setting it to the literal home path instead would work today and
 *  break the moment the CLI changes where the default lives. */
function spawnArgs(
  configDir: string | null,
  command: string,
  shim: { shim: string; log: string } | null,
): string[] {
  return [
    'new-session', '-d', '-s', LOGIN_SESSION,
    '-x', String(PANE_WIDTH), '-y', String(PANE_HEIGHT),
    ...(configDir ? ['-e', `CLAUDE_CONFIG_DIR=${configDir}`] : []),
    ...(shim ? ['-e', `BROWSER=${shim.shim}`, '-e', `MARVEEN_LOGIN_URL_LOG=${shim.log}`] : []),
    '-e', 'NO_COLOR=1',
    // The login pane must never be able to resolve a LIVE channel state dir.
    // Any claude process that boots the telegram plugin SIGTERMs whatever
    // bot.pid names before it starts polling, and this pane runs on the install
    // default (~/.claude) whenever the login is for the default account. Five
    // env vars are cheaper than proving whether `claude auth login` loads plugin
    // MCP servers, and they cost a sign-in nothing: a login has no use for a
    // channel state dir. See mcp-probe-env.ts (#193).
    ...Object.entries(channelProbeStateEnv()).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    'sh', '-c', command,
  ]
}

/**
 * Log in to the install's OWN account (~/.claude) -- what `/login` in a
 * terminal does, driven from the page instead.
 *
 * This is the repair path, not the add-an-account path: no directory is
 * created, nothing is written to store/claude-plans.json, and the existing
 * parallel accounts are untouched.
 */
async function startDefaultLogin(opts: { email?: string; useConsole?: boolean; force?: boolean }): Promise<StartLoginResult> {
  // Never silently overwrite a WORKING login: that is the one way this button
  // could make things worse than it found them. `force` is the deliberate
  // "yes, switch accounts" path, and the page has to ask for it.
  // The main agent's login lives in MAIN_AGENT_CONFIG_DIR when the operator has
  // pinned one (isolating the bot from the shared ~/.claude that VS Code / the
  // operator's own Claude Code also write to); unset -> null -> ~/.claude. All
  // three touch points below (the already-logged-in guard, the tmux env, the
  // stored session dir) must aim at the SAME dir, or the login lands somewhere
  // the readers never look.
  //
  // PROVISION here, not the read-only resolveMainAgentConfigDir(): this login is
  // what ACTIVATES the isolation, so the target dir usually does NOT exist yet
  // (operator set MAIN_AGENT_CONFIG_DIR to a brand-new path and clicked re-login).
  // The reader returns null for a missing dir -> the login would fall back to
  // ~/.claude and never populate the new dir, so activation could never complete
  // from the UI. provisionMainAgentConfigDir() mkdir's it so the credentials land
  // inside; once populated the reader + launcher pick it up.
  const mainDir = provisionMainAgentConfigDir()
  if (!opts.force) {
    const who = (await readIdentityDetailedAsync(mainDir)).identity
    if (who.loggedIn) {
      return {
        ok: false,
        error: who.email
          ? `Ez a gép már be van jelentkezve (${who.email}). Ha másik fiókra váltanál, erősítsd meg.`
          : 'Ez a gép már be van jelentkezve. Ha másik fiókra váltanál, erősítsd meg.',
      }
    }
  }

  // Egy MAR FUTO default-bejelentkezest nem oljuk meg ujra, ugyanabbol az
  // okbol, mint a nevesitett-fiok folyamatnal lejjebb: turelmetlen
  // ujraklikkeles ne nullazza az elozo probalkozast, mielott barmit
  // mutathatott volna.
  if (current && current.planId === null && (await sessionExists()) && Date.now() - current.startedAt <= LOGIN_MAX_AGE_MS) {
    logger.info('claude-auth: default login session already running, ignoring duplicate start click')
    return { ok: true, isDefault: true }
  }

  await discardSetupDir()
  await killSession()
  const args = ['auth', 'login', opts.useConsole ? '--console' : '--claudeai']
  if (opts.email && /^[^\s@]+@[^\s@]+$/.test(opts.email)) args.push('--email', opts.email)
  const quoted = [CLAUDE(), ...args].map(a => `'${a.replace(/'/g, `'\\''`)}'`).join(' ')
  const command = `${quoted}; printf '\\nMARVEEN_LOGIN_EXIT=%s\\n' "$?"; sleep 900`
  const shim = prepareBrowserShim()
  try {
    await run(TMUX(), spawnArgs(mainDir, command, shim), 10_000)
  } catch (err) {
    logger.warn({ err }, 'claude-auth: could not start the default login session')
    return { ok: false, error: 'A bejelentkezési folyamatot nem sikerült elindítani.' }
  }
  current = {
    startedAt: Date.now(), configDir: mainDir, planId: null, label: '',
    codeSubmitted: false, registered: true, reused: true, urlLog: shim?.log ?? null,
  }
  logger.info({ configDir: mainDir }, mainDir
    ? 'claude-auth: login session started for the main agent isolated dir (MAIN_AGENT_CONFIG_DIR)'
    : 'claude-auth: login session started for the install default (~/.claude)')
  return { ok: true, isDefault: true }
}

export function startLogin(opts: Parameters<typeof startLoginNow>[0] = {}): Promise<StartLoginResult> {
  return inTurn(() => startLoginNow(opts))
}

async function startLoginNow(
  opts: {
    label?: string
    email?: string
    useConsole?: boolean
    target?: 'default' | 'new'
    force?: boolean
    /** Log back INTO this existing account instead of adding one. The page
     *  sends the id, so a repair never depends on the operator re-typing the
     *  name the same way. */
    planId?: string
  },
): Promise<StartLoginResult> {
  // target 'default' logs into ~/.claude -- the login the MAIN AGENT uses.
  //
  // Boss, 2026-08-21: the wizard's "Claude bejelentkezés" step only linked to
  // claude.ai, which for an already-signed-in browser just opens the chat.
  // "nem jo a bejelentkezes folyamata. [...] semmi folyamat hogy a gepemen be
  // tudjam jelentkeztetni. [...] itt a bongeszoben nem ennek kelene
  // megjelennie hanem az autorizacios panelnak."
  //
  // The parallel-account flow below already does exactly the right thing --
  // authorize URL out, one-time code back -- it just always aimed at a NEW
  // config dir, so it could never repair the account that was actually broken.
  if (opts.target === 'default') return startDefaultLogin(opts)

  // Boss, 2026-08-29: he wanted to sign an account out and bring it back
  // through the page. Both halves of that live here -- the id path (the page
  // knows WHICH account, nothing is typed) and, below, a `taken` list that no
  // longer counts a signed-out account as an occupied name.
  const rows = (await freshAccounts()).filter(r => !r.isDefault && r.id)
  const reId = (opts.planId ?? '').trim()
  let planId: string
  let label: string
  let configDir: string
  // Melyik cimhez kotjuk az UJ slotot. Javitasnal (reId) null: ott a slot cime
  // mar rogzitve van, es nem ez a hely irja at.
  let ujCim: string | null = null
  // "Added" and "signed back in" are two different sentences on the page.
  let reused = false

  if (reId) {
    const row = rows.find(r => r.id === reId)
    if (!row || !row.configDir) {
      return { ok: false, error: 'Ezt a fiókot nem találom a listában. Frissítsd az oldalt, és próbáld újra.' }
    }
    if (row.identity.loggedIn) {
      return { ok: false, error: 'Ez a fiók be van jelentkezve. Előbb jelentkeztesd ki, és utána jelentkezz be újra.' }
    }
    planId = reId
    label = row.label || reId
    configDir = row.configDir
    reused = true
    // Ehhez a slothoz mar tudjuk, KINEK kell bejelentkeznie: adjuk oda a
    // CLI-nek tippnek, hogy ne a bongeszoben eppen bent levo fiokot kinalja.
    if (!opts.email && row.expectedEmail) opts = { ...opts, email: row.expectedEmail }
  } else {
    label = (opts.label ?? '').trim()
    if (!label) return { ok: false, error: 'Adj nevet a fióknak (pl. "Munkahelyi" vagy az e-mail címed).' }

    // UJ FIOK = SAJAT CIM. Boss, 2026-08-30: "ha valaki szeretne felvenni egy uj
    // fiokot, akkor azt mindenfelekeppen ahhoz az emailhez kell kotni, amivel
    // regisztralni akar. nem egy meglevohoz!!!"
    //
    // A bongeszo azt a fiokot hagyja jova, amelyik EPPEN be van benne
    // jelentkezve -- cim nelkul igy csuszott ket kulon nevu elofizetes egyetlen
    // fiokba. A cimet a slothoz rogzitjuk, meg a bejelentkezes ELOTT.
    const mind = await freshAccounts()
    const dontes = decideNewAccountEmail(opts.email, mind.map(r => ({
      id: r.id, label: r.label, email: r.identity.email ?? null,
      loggedIn: r.identity.loggedIn, probeOk: r.probeOk, expectedEmail: r.expectedEmail,
    })))
    if (dontes.kind === 'missing') {
      return {
        ok: false,
        errorKey: 'claudeauth.err_email_required',
        error: 'Add meg annak a fióknak az e-mail címét, amelyikkel be akarsz jelentkezni. Új előfizetést csak saját címhez lehet kötni.',
      }
    }
    if (dontes.kind === 'invalid') {
      return {
        ok: false,
        errorKey: 'claudeauth.err_email_invalid',
        error: 'Ez nem néz ki e-mail címnek. Írd be teljesen (pl. valaki@pelda.hu).',
      }
    }
    if (dontes.kind === 'taken') {
      return {
        ok: false,
        errorKey: 'claudeauth.err_email_taken',
        errorParams: { email: dontes.email, account: dontes.by },
        error: `Ez a cím (${dontes.email}) már ehhez a fiókhoz tartozik: ${dontes.by}. Egy új előfizetést a SAJÁT címéhez kell kötni, különben ketten fogyasztanák ugyanannak a fióknak a keretét.`,
      }
    }
    ujCim = dontes.email

    const taken = idsBlockingReuse(rows.map(r => ({ id: r.id as string, loggedIn: r.identity.loggedIn })))
    planId = planIdFromLabel(label, taken)
    // A registered plan may point somewhere other than store/accounts/<id>; when
    // the name resolves to one of them, repair THAT directory, not a lookalike.
    configDir = rows.find(r => r.id === planId)?.configDir ?? join(accountsRoot(), planId)
    reused = rows.some(r => r.id === planId)
    if (existsSync(configDir) && (await readIdentityDetailedAsync(configDir)).identity.loggedIn) {
      // Never log INTO an account that is actually signed in: that would overwrite
      // a working login, the exact opposite of adding one.
      //
      // An EMPTY directory is a different thing entirely. A cancelled attempt
      // leaves one behind (removing directories on a cancel is the worse failure
      // mode), and refusing that name forever afterwards -- with "that account
      // already exists", which was not even true -- is a trap the operator can
      // neither see nor clear from the page.
      return { ok: false, error: 'Ilyen nevű fiók már be van jelentkezve. Válassz másik nevet.' }
    }
  }

  // Egy MAR FUTO, ugyanehhez a fiokhoz tartozo folyamatot nem oljuk meg ujra:
  // a turelmetlen ujraklikkeles eddig minden kattintasnal nullazta az elozo
  // probalkozast, meg mielott az egyaltalan URL-t mutathatott volna. Boss,
  // 2026-09-01: usalackort ujra be akarta jelentkeztetni, a gombra tobbszor
  // kattintott, es a naplo 7 kulon "login session started" bejegyzest mutatott
  // 90 masodperc alatt, 3 masodperces kozokkel -- minden kattintas torolte az
  // elozot, mielott barmi lathato tortenhetett volna. A gomb maga (a
  // Beallitasok fulon) nem is tiltotta le magat a folyamat alatt, ezert semmi
  // nem allitotta meg az ujrakattintast a felhasznalo oldalan.
  if (current && current.planId === planId && (await sessionExists()) && Date.now() - current.startedAt <= LOGIN_MAX_AGE_MS) {
    logger.info({ planId }, 'claude-auth: login session already running, ignoring duplicate start click')
    return { ok: true, planId }
  }

  await discardSetupDir()
  await killSession()
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
  } catch (err) {
    logger.warn({ err, configDir }, 'claude-auth: could not create the account directory')
    return { ok: false, error: 'A fiók mappáját nem sikerült létrehozni.' }
  }

  const args = ['auth', 'login', opts.useConsole ? '--console' : '--claudeai']
  if (opts.email && /^[^\s@]+@[^\s@]+$/.test(opts.email)) args.push('--email', opts.email)
  const quoted = [CLAUDE(), ...args].map(a => `'${a.replace(/'/g, `'\\''`)}'`).join(' ')
  // Wrapped in a shell that outlives the command, so a failure leaves its
  // message ON the pane instead of taking the window down with it.
  const command = `${quoted}; printf '\\nMARVEEN_LOGIN_EXIT=%s\\n' "$?"; sleep 900`
  const shim = prepareBrowserShim()
  try {
    await run(TMUX(), spawnArgs(configDir, command, shim), 10_000)
  } catch (err) {
    logger.warn({ err }, 'claude-auth: could not start the login session')
    return { ok: false, error: 'A bejelentkezési folyamatot nem sikerült elindítani.' }
  }
  current = {
    startedAt: Date.now(), configDir, planId, label, expectedEmail: ujCim,
    codeSubmitted: false, registered: false, reused, urlLog: shim?.log ?? null,
  }
  // Deliberately no URL, no email, no code in this line.
  logger.info({ planId }, 'claude-auth: login session started for a new account')
  return { ok: true, planId }
}

export interface LoginStatus {
  active: boolean
  phase: LoginPaneState['phase']
  url: string | null
  /** The url that finishes BY ITSELF: it redirects to the CLI's own loopback
   *  port, so nothing has to be copied back. `null` means this flow only has
   *  the printed url, and the code must be pasted. The page must not promise
   *  "automatic" without this. */
  browserUrl: string | null
  error: string | null
  /** The account being added, while a flow is running. */
  label: string | null
  planId: string | null
  /** True once the new directory reports a signed-in account. */
  done: boolean
  /** True when the finished (or running) flow targeted ~/.claude itself. */
  isDefault?: boolean
  /** True when the flow signed an EXISTING account back in. */
  reused?: boolean
  /** LETREJOTT-E a helyre az a bejelentkezes, amit kertunk. `false`, ha mas
   *  fiok jelentkezett be (akar visszavontuk, akar nem sikerult visszavonni),
   *  vagy ha a nyilvantartasba felvetel bukott.
   *
   *  A `done` ettol KULON all: az csak annyit mond, hogy a folyamat veget ert.
   *  A felulet EBBOL dontse el, mondhat-e "Bejelentkezve"-t -- a `done`-bol
   *  levont kovetkeztetes szulte a 2026-08-30-i hamis sikeruzenetet. */
  loginOk?: boolean
  /** Every login this install has, refreshed on each poll. */
  accounts: AccountRow[]
  /** Kitolt a bejelentkezes MAS fiokba, mint amit ehhez a slothoz rogzitettunk.
   *  A bongeszo azt a fiokot hagyja jova, amelyik eppen be van benne
   *  jelentkezve -- ha az nem a jo, ezt a felhasznalonak latnia KELL. */
  identityDrift?: {
    planId: string
    expected: string
    actual: string
    /** Sikerult-e visszavonni a rossz bejelentkezest (kijelentkeztetes).
     *  A `false` NEM azt jelenti, hogy nem is probaltuk -- azt a `revertError`
     *  mondja meg. Ha nem sikerult, a hely a ROSSZ fiok keretet fogyasztja,
     *  es ezt hangosan meg kell mondani. */
    reverted: boolean
    revertError?: string | null
  } | null
  /** Melyik cim tartozik ehhez a helyhez, MIKOZBEN fut a bejelentkezes. A
   *  bongeszo azt a fiokot hagyja jova, amelyik eppen be van benne
   *  jelentkezve, ezert ezt MEG A KATTINTAS ELOTT ki kell irni. */
  expectedEmail?: string | null
  /** State, not event: is ~/.claude signed in at this very moment? */
  defaultLoggedIn: boolean
  /** #1004: set while the running flow makes a one-year key, not a login. */
  yearKeySlot?: string | null
  /** #1004: how the last key-making flow ended. Kept on every poll, because the
   *  server may notice the end before the page asks. Holds no secret. */
  yearKeyResult?: YearKeyFlowResult | null
}

export interface YearKeyFlowResult {
  slot: string
  at: number
  ok: boolean
  reason?: 'other_account' | 'timeout' | 'closed' | 'failed' | 'not_saved'
  expected?: string | null
  actual?: string | null
  detail?: string | null
}

// The default phase here is 'idle', not 'starting'. It used to be 'starting',
// and that one word cost Boss an afternoon (2026-08-21): once the flow ended --
// finished, timed out, or its `done` picked up by a SECOND dashboard window --
// every later poll answered "starting", and the wizard dutifully printed "indul
// a bejelentkeztetes, egy pillanat..." forever. "mennyi legyen az a pillanat? 5
// ora hossza?" Nothing was running; the status just had no word for that.
function idle(accounts: AccountRow[], phase: LoginPaneState['phase'] = 'idle', error: string | null = null): LoginStatus {
  return {
    active: false, phase, url: null, browserUrl: null, error, label: null, planId: null, done: false,
    accounts, defaultLoggedIn: isDefaultLoggedIn(accounts), identityDrift: null,
  }
}

/** Is the install's OWN account (~/.claude) signed in right now?
 *
 *  Reported on EVERY poll, deliberately. `done` is a one-shot edge: whichever
 *  poller observes the completion consumes it, and with two dashboard windows
 *  open that is not necessarily the window the operator is looking at. A page
 *  that reads this flag instead can tell the truth on every tick, no matter who
 *  saw the edge -- or whether the login happened in a terminal entirely. */
function isDefaultLoggedIn(accounts: AccountRow[]): boolean {
  return accounts.some(a => a.isDefault && a.identity.loggedIn)
}

/** Where the flow stands. Cheap enough to poll: two tmux calls plus one status
 *  probe per known account, and it must never throw. */
// Polls that arrive while one is still being answered share that answer, so a slow
// machine cannot pile them up in the queue.
let statusInFlight: Promise<LoginStatus> | null = null
export function loginStatus(): Promise<LoginStatus> {
  if (statusInFlight) return statusInFlight
  const turn: Promise<LoginStatus> = inTurn(loginStatusNow).finally(() => { statusInFlight = null })
  statusInFlight = turn
  return turn
}

async function loginStatusNow(): Promise<LoginStatus> {
  if (current?.yearKey) return withYearKeyResult(await yearKeyStatusNow(current, current.yearKey))
  return withYearKeyResult(await signInStatusNow())
}

function withYearKeyResult(status: LoginStatus): LoginStatus {
  return { ...status, yearKeyResult }
}

async function signInStatusNow(): Promise<LoginStatus> {
  if (!current) {
    await sweepSetupDirs()
    return idle(await listAccountsAsync())
  }

  // Completion is tested BEFORE the age limit, deliberately: a login that
  // finished at 14:59 must not be reported as a timeout because the poll landed
  // at 15:01. The credentials are on disk either way, and calling that a failure
  // would leave a working account unregistered.
  //
  // The CLI's own status in the NEW directory is the authority here, not the
  // pane text: the account is in once `claude auth status` says so there.
  const { identity } = await readIdentityDetailedAsync(current.configDir)
  if (isLoginComplete(identity)) {
    const { planId, label, configDir, reused } = current
    // The default login has no plan row to write: it IS the install's account.
    const registered = configDir === null || planId === null
      ? true
      : current.registered || registerPlan(planId, label, configDir, current.expectedEmail ?? null)
    // KI JELENTKEZETT BE VALOJABAN. A bongeszo azt a fiokot hagyja jova,
    // amelyik EPPEN be van benne jelentkezve -- nem azt, amelyiket ide
    // szantuk. Az elso bejelentkezes rogziti a slot cimet, minden kesobbi
    // ehhez merodik; eltereskor NEM irjuk felul csendben, hanem szolunk.
    let drift: LoginStatus['identityDrift'] = null
    if (planId && configDir !== null) {
      const eddigi = readClaudePlans().find(p => p.id === planId)?.expectedEmail ?? null
      const dontes = decidePostLogin(eddigi, identity.email)
      if (dontes.kind === 'pin') {
        const w = pinExpectedEmail(planId, dontes.email)
        if (w.ok && w.changed) {
          logger.info({ planId }, 'claude-auth: slot cime rogzitve az elso bejelentkezesnel')
        } else if (!w.ok) {
          logger.warn({ planId, err: w.error }, 'claude-auth: a slot cimet nem sikerult rogziteni')
        }
      } else if (dontes.kind === 'drift') {
        drift = { planId, expected: dontes.expected, actual: dontes.actual, reverted: false, revertError: null }
        logger.warn({ planId }, 'claude-auth: MAS fiok jelentkezett be, mint amit ehhez a slothoz rogzitettunk')
      }
    } else if (configDir === null || planId === null) {
      // A FO AGENS (~/.claude) bejelentkezese. Ugyanaz az elv, mint a plan-
      // fiokoknal: az elso login rogziti a cimet, a kesobbi elteres drift.
      // Boss, 2026-09-13: eddig a fo agensre EZ hianyzott, ezert csuszott at
      // nemán, hogy masik fiok kerult bele.
      const eddigi = readMainExpectedEmail()
      const dontes = decidePostLogin(eddigi, identity.email)
      if (dontes.kind === 'pin') {
        // NEM rogzitunk automatikusan (Boss, 2026-09-14): a fo agens elvart
        // fiokjat a felhasznalo valasztja ki a kartya fiok-gombjabol. Igy egy
        // friss telepitesen barmelyik fiokkal be lehet lepni, majd masikra
        // valtani, anelkul hogy a rendszer "hibat" jelezne vagy visszavonna a
        // bejelentkezest. A drift-orzes (es a lenti visszavonas) csak akkor lep
        // be, ha a felhasznalo MAGA rogzitett egy cimet, es tenyleg mas kerult
        // a helyere -- ilyenkor a kartyarol a "valtas" gomb elobb atrogziti a
        // cimet, tehat a szandekos valtast a rendszer nem vonja vissza.
        logger.info('claude-auth: a fo agens bejelentkezett; nem rogzitunk automatikusan, a fiokot a felhasznalo valasztja a kartyan')
      } else if (dontes.kind === 'drift') {
        drift = { planId: '__main__', expected: dontes.expected, actual: dontes.actual, reverted: false, revertError: null }
        logger.warn('claude-auth: a fo agensbe MAS fiok jelentkezett be, mint amit oda rogzitettunk')
      }
    }
    await killSession(); current = null

    // NEM ELEG SZOLNI: VISSZA IS KELL VONNI.
    //
    // Boss, 2026-08-30: "most ha direkt az usalackorral vagyok a bongeszoben
    // bejelentkezve es igy probalok bejelentkezni a lackor3-al, akkor mi
    // tortenik? szol a rendszer hogy ezt nem lehet? mert meg kellene tiltani!"
    //
    // Eddig a figyelmeztetes utan a ROSSZ fiok bent maradt a helyen -- vagyis
    // pontosan az az allapot allt elo, ami miatt az egesz or szuletett: ket
    // hely egy fiokon. A tiltas itt csak egyfele nezhet ki: a most letrejott
    // hitelesitest azonnal elvesszuk, es a hely ures marad, a rogzitett cimre
    // varva. Ez nem "adat torlese": annak a bejelentkezesnek a visszavonasa,
    // amelyik meg sem lett volna szabad.
    //
    // Es ha a visszavonas maga nem sikerul, azt NEM szepitjuk: akkor a hely
    // tenylegesen a rossz fiok keretet fogyasztja, es ezt kell a legkiabalobb
    // sorban kimondani.
    if (drift) {
      const vissza = await logoutNow(drift.planId)
      drift = { ...drift, reverted: vissza.ok, revertError: vissza.ok ? null : (vissza.error ?? null) }
      if (vissza.ok) {
        logger.warn({ planId: drift.planId, expected: drift.expected },
          'claude-auth: a rossz fiokkal letrejott bejelentkezes visszavonva')
      } else {
        logger.error({ planId: drift.planId, err: vissza.error },
          'claude-auth: a rossz fiokot NEM sikerult kijelentkeztetni -- a hely a rossz fiok keretet fogyasztja')
      }
    }

    // A CSEND KET DOLGOT JELENTHETETT -- ES PONT EZEN BUKOTT EL A BOSS.
    //
    // 2026-08-30-ig egy SIKERES bejelentkezes egyetlen naplosort sem irt: az
    // elteres ket WARN-t hagyott maga utan, a siker es a felbeszakadas viszont
    // egyformán semmit. A store/dashboard.log 01:01:17-es kiserletenek (a jo
    // email cimmel) ezert nincs kimenetel-sora -- se igy, se ugy --, es a Boss
    // ebbol azt latta, hogy "nem sikerult a bejelentkezes". Mostantol MINDEN
    // kimenetel nyomot hagy, a jo is: a naplobol utolag eldontheto legyen,
    // melyik tortent.
    const rendben = !drift && registered
    if (rendben) {
      await retireReauthFailuresAfterLogin(configDir)
      logger.info({ planId, label, reused: reused === true }, 'claude-auth: bejelentkezes SIKERULT')
    } else if (!registered) {
      logger.error({ planId }, 'claude-auth: a bejelentkezes letrejott, de a nyilvantartasba felvetel BUKOTT')
    }
    const accounts = await freshAccounts()
    const status = idle(accounts, 'done')
    return {
      // The default/main login is marked by planId === null, NOT by a null
      // configDir: with MAIN_AGENT_CONFIG_DIR set, the main login carries an
      // explicit dir but is still the default row.
      ...status, done: true, planId, label, isDefault: planId === null, reused,
      defaultLoggedIn: isDefaultLoggedIn(accounts), identityDrift: drift,
      // Elteresnel a hely URES marad (visszavontuk), vagy a ROSSZ fiok ul
      // benne (a visszavonas bukott) -- egyik sem az, amit kertunk.
      loginOk: rendben,
      error: registered ? null : 'A fiók bejelentkezett, de a nyilvántartásba nem sikerült felvenni.',
    }
  }

  if (Date.now() - current.startedAt > LOGIN_MAX_AGE_MS) {
    await killSession(); current = null
    return idle(await listAccountsAsync(), 'failed', 'A bejelentkezés túl sokáig tartott, megszakítottam.')
  }

  if (!(await sessionExists())) {
    current = null
    return idle(await listAccountsAsync(), 'failed', 'A bejelentkezési ablak bezárult, mielőtt befejeződött volna.')
  }

  const screen = await capturePane()
  const pane = readLoginPane(screen, current.codeSubmitted)
  const accounts = await listAccountsAsync()
  return {
    active: true, phase: pane.phase, url: pane.url,
    browserUrl: readBrowserUrl(current.urlLog),
    error: pane.error,
    label: current.label, planId: current.planId, done: false,
    isDefault: current.planId === null, accounts,
    defaultLoggedIn: isDefaultLoggedIn(accounts),
    expectedEmail: current.expectedEmail ?? null,
  }
}

// --- one-year key (#1004) --------------------------------------------------
//
// `claude setup-token` runs in the same login pane, with the same browser shim
// and the same paste-the-code fallback. Two differences: it runs in a throwaway
// config dir, so the account's own login is never touched, and its result is a
// secret printed on the pane, which is read once, stored, and the pane closed.
//
// The server watches the pane itself: the browser usually finishes the approval
// on its own, and a key printed while nobody has the page open must not be lost.

let yearKeyResult: YearKeyFlowResult | null = null
const YEAR_KEY_WATCH_MS = 2_000

/** Remove the throwaway config dir of a running key flow: the CLI may have put
 *  credentials in it. */
async function discardSetupDir(): Promise<void> {
  const dir = current?.yearKey?.setupDir
  if (dir) await rm(dir, { recursive: true, force: true }).catch((err) => logger.warn({ err, dir }, 'claude-auth: could not remove the key setup directory'))
}

/** The address the approval belonged to, if the CLI wrote it down. */
async function approvedEmailIn(setupDir: string): Promise<string | null> {
  try {
    const raw = JSON.parse(await readFile(join(setupDir, '.claude.json'), 'utf-8')) as { oauthAccount?: { emailAddress?: unknown } }
    const email = raw?.oauthAccount?.emailAddress
    if (typeof email === 'string' && email.trim()) return email.trim()
  } catch { /* nothing written there */ }
  return null
}

let setupSwept = false

/** A restart in the middle of a key flow leaves its throwaway dir behind. */
async function sweepSetupDirs(): Promise<void> {
  if (setupSwept) return
  setupSwept = true
  const names = await readdir(loginTmpDir()).catch(() => [] as string[])
  for (const name of names.filter(n => n.startsWith('setup-'))) {
    await rm(join(loginTmpDir(), name), { recursive: true, force: true }).catch(() => {})
  }
}

const testingNewKeys = new Set<string>()

/** Slots whose brand new key is being tried out right now. */
export function yearKeyTestingSlots(): string[] {
  return [...testingNewKeys]
}

/** #1007: a new key is already in use, so it is tried at once. Only a clear
 *  rejection switches it off; an unclear answer leaves it on and says so. */
async function tryNewYearKey(slot: string, token: string): Promise<void> {
  testingNewKeys.add(slot)
  try {
    const result = await liveProbeAuth({ CLAUDE_CODE_OAUTH_TOKEN: token }, CLAUDE())
    // Removed or replaced while we were asking: this answer is about nothing.
    if (readYearKey(slot) !== token) return
    recordYearKeyTest(slot, result)
    if (result === 'auth-rejected') {
      setYearKeyEnabled(slot, false)
      invalidateAccountCache()
      logger.warn({ slot }, 'claude-auth: Claude rejected the new one-year key, switched it off')
    }
  } catch (err) {
    logger.warn({ err: (err as Error).message, slot }, 'claude-auth: the new key could not be tried')
  } finally {
    testingNewKeys.delete(slot)
  }
}

/** Make a one-year key for one account. `planId` null = the default account. */
export function startYearKey(planId: string | null): Promise<StartLoginResult> {
  return inTurn(() => startYearKeyNow(planId))
}

async function startYearKeyNow(planId: string | null): Promise<StartLoginResult> {
  const row = (await freshAccounts()).find(r => (planId === null ? r.isDefault : r.id === planId))
  if (!row) {
    return { ok: false, errorKey: 'claudeauth.yk_err_no_account', error: 'Ezt a fiókot nem találom a listában. Frissítsd az oldalt, és próbáld újra.' }
  }
  const slot = planId ?? MAIN_SLOT
  if (current?.yearKey?.slot === slot && (await sessionExists()) && Date.now() - current.startedAt <= LOGIN_MAX_AGE_MS) {
    logger.info({ slot }, 'claude-auth: key flow already running, ignoring duplicate start click')
    return { ok: true }
  }
  await discardSetupDir()
  await killSession()
  current = null
  const setupDir = join(loginTmpDir(), `setup-${slot}`)
  try {
    await rm(setupDir, { recursive: true, force: true })
    await mkdir(setupDir, { recursive: true, mode: 0o700 })
  } catch (err) {
    logger.warn({ err, setupDir }, 'claude-auth: could not create the key setup directory')
    return { ok: false, errorKey: 'claudeauth.yk_err_start', error: 'A kulcskészítést nem sikerült elindítani.' }
  }
  const quoted = [CLAUDE(), 'setup-token'].map(a => `'${a.replace(/'/g, `'\\''`)}'`).join(' ')
  const command = `${quoted}; printf '\\nMARVEEN_LOGIN_EXIT=%s\\n' "$?"; sleep 900`
  const shim = prepareBrowserShim()
  try {
    await run(TMUX(), spawnArgs(setupDir, command, shim), 10_000)
  } catch (err) {
    logger.warn({ err }, 'claude-auth: could not start the key setup session')
    await rm(setupDir, { recursive: true, force: true }).catch(() => {})
    return { ok: false, errorKey: 'claudeauth.yk_err_start', error: 'A kulcskészítést nem sikerült elindítani.' }
  }
  const expectedEmail = row.expectedEmail ?? row.identity.email ?? null
  const flow = {
    startedAt: Date.now(), configDir: setupDir, planId, label: row.label,
    codeSubmitted: false, registered: true, reused: true, urlLog: shim?.log ?? null,
    expectedEmail, yearKey: { slot, setupDir },
  }
  current = flow
  yearKeyResult = null
  const watch = setInterval(() => {
    if (current !== flow) { clearInterval(watch); return }
    void loginStatus().catch((err) => logger.warn({ err }, 'claude-auth: key flow check failed'))
  }, YEAR_KEY_WATCH_MS)
  watch.unref?.()
  logger.info({ slot }, 'claude-auth: one-year key flow started')
  return { ok: true }
}

async function yearKeyStatusNow(
  flow: NonNullable<typeof current>,
  yk: { slot: string; setupDir: string },
): Promise<LoginStatus> {
  const finish = async (result: Omit<YearKeyFlowResult, 'slot' | 'at'>): Promise<LoginStatus> => {
    await killSession()
    await discardSetupDir()
    current = null
    yearKeyResult = { slot: yk.slot, at: Date.now(), ...result }
    return idle(await listAccountsAsync(), result.ok ? 'done' : 'failed')
  }
  const screen = await capturePane()
  // Read before every other check: a key that arrived late is still a key.
  const token = readSetupToken(screen)
  if (token) {
    const actual = await approvedEmailIn(yk.setupDir)
    const expected = flow.expectedEmail ?? null
    // The browser approves with whichever account is signed in there. A key of
    // another account must never be filed under this one.
    if (actual && expected && actual.toLowerCase() !== expected.toLowerCase()) {
      logger.warn({ slot: yk.slot }, 'claude-auth: the key was approved by a DIFFERENT account, discarded')
      return finish({ ok: false, reason: 'other_account', expected, actual })
    }
    try {
      saveYearKey(yk.slot, token, { approvedEmail: actual })
    } catch (err) {
      logger.error({ err: (err as Error).message, slot: yk.slot }, 'claude-auth: the new key could not be saved')
      return finish({ ok: false, reason: 'not_saved', detail: (err as NodeJS.ErrnoException).code ?? null })
    }
    logger.info({ slot: yk.slot }, 'claude-auth: one-year key saved and switched on')
    invalidateAccountCache()
    void tryNewYearKey(yk.slot, token)
    return finish({ ok: true })
  }
  if (Date.now() - flow.startedAt > LOGIN_MAX_AGE_MS) return finish({ ok: false, reason: 'timeout' })
  if (!(await sessionExists())) return finish({ ok: false, reason: 'closed' })
  const pane = readLoginPane(screen, flow.codeSubmitted)
  // The CLI said it failed, or it exited without printing a key.
  if (pane.phase === 'failed' || /MARVEEN_LOGIN_EXIT=[1-9]/.test(screen)) {
    return finish({ ok: false, reason: 'failed', detail: pane.error })
  }
  const accounts = await listAccountsAsync()
  return {
    active: true, phase: pane.phase === 'done' ? 'working' : pane.phase, url: pane.url,
    browserUrl: readBrowserUrl(flow.urlLog), error: null,
    label: flow.label, planId: flow.planId, done: false,
    isDefault: flow.planId === null, accounts,
    defaultLoggedIn: isDefaultLoggedIn(accounts),
    expectedEmail: flow.expectedEmail ?? null,
    yearKeySlot: yk.slot,
  }
}

/** Hand the pasted code to the waiting CLI. */
export function submitCode(code: string): Promise<{ ok: boolean; error?: string }> {
  return inTurn(() => submitCodeNow(code))
}

async function submitCodeNow(code: string): Promise<{ ok: boolean; error?: string }> {
  if (!current || !(await sessionExists())) return { ok: false, error: 'Nincs futó bejelentkezés.' }
  const clean = code.trim()
  // Whitespace and control characters only: the value goes into send-keys, and
  // a newline of its own would submit half a code.
  if (!clean || /[\r\n\t]/.test(clean) || clean.length > 512) {
    return { ok: false, error: 'A beillesztett kód formátuma nem megfelelő.' }
  }
  try {
    // '--' so a code that happens to begin with a hyphen is read as the literal
    // text it is, not as an option.
    await run(TMUX(), ['send-keys', '-t', exactTmuxTarget(LOGIN_SESSION), '-l', '--', clean], 5_000)
    await run(TMUX(), ['send-keys', '-t', exactTmuxTarget(LOGIN_SESSION), 'Enter'], 5_000)
  } catch (err) {
    logger.warn({ err }, 'claude-auth: could not deliver the pasted code')
    return { ok: false, error: 'A kódot nem sikerült átadni.' }
  }
  current.codeSubmitted = true
  return { ok: true }
}

/** Give up on the flow and clean the pane away. The half-created directory is
 *  left alone: it holds no credentials, and removing directories on a cancel is
 *  a worse failure mode than an empty folder. */
export function cancelLogin(): Promise<void> {
  return inTurn(async () => {
    await killSession()
    await discardSetupDir()
    current = null
  })
}

/** The `claude` program, for the key test (#1004). */
export function claudeBinPath(): string {
  return CLAUDE()
}

/** Test seam. */
export interface LogoutResult {
  ok: boolean
  error?: string
  /** Who was signed out -- so the page can say it back instead of "done". */
  email?: string | null
}

/**
 * Sign an account OUT from the page.
 *
 * Boss, 2026-08-29: he wanted to test the login wizard the honest way -- sign
 * an account out, then bring it back through the page. There was no way to do
 * the first half: `claude auth logout` in a terminal was the only route, which
 * is precisely the terminal trip this whole card exists to remove.
 *
 * `planId` null means the install's OWN login (~/.claude), the one the main
 * agent uses. That is deliberately allowed -- refusing it would leave the most
 * important account as the one thing the page cannot repair -- but it is also
 * why the route hands the page a list of the agents this stops FIRST, and the
 * page asks before calling this.
 */
export function logoutAccount(planId: string | null): Promise<LogoutResult> {
  return inTurn(() => logoutNow(planId))
}

async function logoutNow(planId: string | null): Promise<LogoutResult> {
  // A live flow owns the tmux window and a half-finished OAuth challenge;
  // pulling the credentials out from under it would leave both in a state
  // neither side could explain.
  if (current) return { ok: false, error: 'Épp fut egy bejelentkezés. Előbb fejezd be vagy szakítsd meg.' }

  // The default/main login has no plan row. It is addressed either by a falsy
  // planId (the card's logout button sends '' for the default row) or by the
  // '__main__' drift-revert sentinel; both must target the main agent's dir --
  // its explicit MAIN_AGENT_CONFIG_DIR when set, else ~/.claude (unchanged). A
  // real plan id keeps looking up its own configDir.
  let configDir: string | null = null
  if (planId && planId !== '__main__') {
    const row = (await freshAccounts()).find(r => r.id === planId)
    if (!row || !row.configDir) {
      return { ok: false, error: 'Ezt a fiókot nem találom a listában. Frissítsd az oldalt, és próbáld újra.' }
    }
    configDir = row.configDir
  } else {
    configDir = resolveMainAgentConfigDir()
  }

  const before = (await readIdentityDetailedAsync(configDir)).identity
  if (!before.loggedIn) return { ok: false, error: 'Ez a fiók már nincs bejelentkezve.' }

  try {
    // The default account must NOT inherit a CLAUDE_CONFIG_DIR from whatever
    // started the dashboard: this is the one call here that destroys something,
    // so which directory it hits is stated outright rather than left to the
    // environment.
    const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' }
    if (configDir) env.CLAUDE_CONFIG_DIR = configDir
    else delete env.CLAUDE_CONFIG_DIR
    await run(CLAUDE(), ['auth', 'logout'], 30_000, env)
  } catch (err) {
    logger.warn({ err, planId }, 'claude-auth: logout failed')
    return { ok: false, error: 'A kijelentkeztetés nem sikerült. A részletek a dashboard naplójában vannak.' }
  }

  invalidateAccountCache()
  // Ask the CLI, do not assume: an exit code of 0 is not the same sentence as
  // "this account is signed out now".
  if ((await readIdentityDetailedAsync(configDir)).identity.loggedIn) {
    return { ok: false, error: 'A parancs lefutott, de a fiók továbbra is be van jelentkezve.' }
  }
  logger.info({ planId }, 'claude-auth: account signed out')
  return { ok: true, email: before.email ?? null }
}

export function _resetClaudeAuthForTest(): void {
  current = null
  yearKeyResult = null
  invalidateAccountCache()
}
