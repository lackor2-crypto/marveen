import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { open, readdir, stat as statAsync } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { PROJECT_ROOT, MAIN_AGENT_ID, currentBotName, APP_TZ } from '../../config.js'
import { getDb, countTaskRunsBetween } from '../../db.js'
import {
  agentDir, listAgentNames, readAgentDisplayName,
} from '../agent-config.js'
import { readAgentTeam } from '../agent-team.js'
import { isAgentRunning, resolveMainAgentConfigDir } from '../agent-process.js'
import {
  liveUsageForAccount, readAccountAccessToken, readFleetToken,
  type LiveUsageResult,
} from '../claude-usage-api.js'
import { logger } from '../../logger.js'
import { getSecret, listSecrets, vaultFileState } from '../vault.js'
import { json, jsonMaybeGzip } from '../http-helpers.js'
import { readQuotaSnapshot, DEFAULT_MAX_AGE_SEC } from '../quota.js'
import type { RouteContext } from './types.js'
import { readRateLimitSnapshot, readScrapedUsage, writeScrapedUsage } from '../rate-limit-status-io.js'
import { tierForSnapshot, isStale } from '../../rate-limit-status.js'
import { fetchOpenRouterCredits } from './openrouter-overview.js'
import { deriveOpenRouterCreditsView } from '../../openrouter-credits.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// #888: the usage readout and the logged-out check run on every /api/overview request. They used a synchronous exec call (a blocking
// fork per tmux call, per account); the forks now run off the event loop.
const execFileAsync = promisify(execFile)
const tmuxOut = async (args: string[]): Promise<string> => (await execFileAsync('/usr/bin/tmux', args, { timeout: 3000, encoding: 'utf-8' })).stdout
import { readClaudePlans } from '../claude-plans.js'
import { readAgentModel } from '../agent-config.js'
import { atomicWriteFileSync } from '../atomic-write.js'
import { readUpstreamSyncStatus, readUpstreamSplitFiles } from '../upstream-sync-status-io.js'
import { readUpstreamChanges } from '../upstream-changes-io.js'
import { measureState, startMeasure, remeasureStaleSnapshotOnce } from '../upstream-measure-runner.js'
import { exactTmuxTarget } from '../tmux-target.js'
import { detectReauthNeeded } from '../reauth-detect.js'
import { MAIN_CHANNELS_SESSION } from '../main-agent.js'
import { listCodeSessions, codeProjectWorkerOnline, codeSessionRunning } from '../code-bridge-store.js'
import { KEY_SERVICE_CATALOG } from '../key-service-dependents.js'
import { keyServiceView } from '../key-service-slots.js'
import { gitAccountsWithToken } from '../../git-accounts.js'
import {
  buildOpportunities, countClaudePlans, countGithubAccounts, countGoogleAccounts,
  type KeyServiceCount,
} from '../opportunities.js'
import { connectorCatalogCounts } from './connectors.js'
import { parseUsageLimitResetAt } from '../../usage-limit-reset.js'
import { currentAvailability } from '../agent-availability-watch.js'
import { mainAccountUsageToken } from '../live-usage-sampler.js'
import { fillFiveHourFromAvailability } from '../quota-reset-fill.js'

// Multiple named Claude accounts (Boss 2026-08-09, the usalackor/lackor3
// multi-account project): these run as full interactive Claude Code TUI
// sessions but were never wired to the statusline.py JSON-snapshot hook (that
// hook lives in the SHARED ~/.claude/hooks, not per-plan config dirs), so
// there is no store/rate-limit-status/<id>.json to read for them the way
// readRateLimitSnapshot() does for the main agent. Cheaper fallback: scrape
// Claude Code's own native "You've used X% of your session limit" line and
// the welcome-box model line straight out of the live tmux pane -- same
// technique already used for auth/init's URL scrape. Best-effort: any parse
// miss just omits that field rather than failing the whole overview call.
// A banner "resets ..." reszenek ertelmezese EGY helyen el (kanban 13fc793f):
// ugyanezt a szoveget olvassa a kod-hid kvota-blokkjanak lejarata is, es ket
// masolat ket kulonbozo idopontot adna ugyanarra a bannerre. Itt a horgony a
// MOSTANI ido, mert a panelbol most kapartuk ki a sort. A zona elsosorban a
// banner sajat zarojeles jelolesebol jon; ha az hianyzik, a telepites zonaja
// (`APP_TZ`) dont -- nem a szolgaltatas-folyamat veletlen zonaja.
function parseResetsAt(pane: string, nowMs: number = Date.now()): number | null {
  return parseUsageLimitResetAt(pane, nowMs, APP_TZ)
}

// Last successful scrape per plan, persisted to disk (store/rate-limit-status/
// scraped-<planId>.json) so it survives a dashboard restart, not just kept
// in memory. Boss 2026-08-10, TWO live incidents the same night: (1) while
// Usalackor was actively mid-turn, the "used X%" banner had scrolled out of
// even a widened scrollback window, scrapeClaudeAccountUsage returned
// all-null, and accountRow() in web/app.js drops a row entirely when
// fiveHourPct is null -- so the whole account seemed to vanish from the
// widget ("eltunt az usalackor. mi lett vele?") right when it was busiest,
// not idle; (2) an in-memory-only version of this same cache was tried
// first and didn't survive the dashboard restarts this session kept doing
// (build+restart is routine while iterating), so it never actually had a
// chance to seed before the next restart wiped it. A stale reading (clearly
// marked, see `stale` below) beats no reading.
//
// The read/write pair itself moved to ../rate-limit-status-io.ts (2026-08-11):
// the limit-wake watcher needs the same cache to tell whether an account has
// worked since its window reset, and two copies of the path would be one copy
// too many.

// A five-hour window cannot reset more than five hours from now. Anything
// further out came from a banner about a DIFFERENT window (the weekly one) or
// from a stale line deep in the scrollback, and pairing it with a five-hour
// label produces the contradiction Boss spotted: 100% used, resetting in 23
// hours. Nor can it have reset in the past and still be the window we are
// looking at -- that reading belongs to a window that is over. Slack allows for
// clock skew and the minute-granularity of the banner text.
// Exported for tests: this is a pure guard over an already-parsed row.
export const FIVE_HOUR_WINDOW_MS = 5 * 60 * 60 * 1000
const FIVE_HOUR_RESET_SLACK_MS = 20 * 60 * 1000

export function sanityCheckFiveHour<T extends { usedPct: number | null; resetsAt: number | null }>(
  row: T,
  nowMs: number = Date.now(),
): T {
  if (row.usedPct === null || row.resetsAt === null) return row
  const ahead = row.resetsAt - nowMs
  if (ahead > FIVE_HOUR_WINDOW_MS + FIVE_HOUR_RESET_SLACK_MS) {
    logger.warn({ resetsAt: row.resetsAt, aheadMs: ahead },
      'overview: discarding scraped usage -- reset is too far out to be the five-hour window')
    return { ...row, usedPct: null, resetsAt: null }
  }
  // ... and a reset already in the PAST describes a window that has since
  // rolled over, so whatever percentage came with it is spent. This is the half
  // that was missing: an entry could not be too far ahead, but could be
  // arbitrarily far behind, and the cache is only ever rewritten by a
  // SUCCESSFUL fresh scrape. So a single "100%, resets at 09:00" reading
  // survived the reset and every restart after it, and the account showed as
  // full while its window had been empty for hours (usalackor, 2026-08-14:
  // resetsAt was eleven hours old and the number had stopped moving).
  //
  // Same slack, for the same reason: right at the boundary the banner's
  // minute-granularity and clock skew can put the reset a moment behind.
  if (ahead < -FIVE_HOUR_RESET_SLACK_MS) {
    logger.warn({ resetsAt: row.resetsAt, behindMs: -ahead },
      'overview: discarding scraped usage -- the window it describes has already reset')
    return { ...row, usedPct: null, resetsAt: null }
  }
  return row
}

// Melyik tmux-panelekben allhat egy fiok elo hasznalat-sava?
//
// A terv-fiokok sajat `agent-<id>` sessionben futnak. A FO fiok viszont nem:
// az a `<MAIN_AGENT_ID>-channels` sessionben el, es mellette ott futnak a
// munkas-sessionok is (`-worker`, `-worker-fast`) -- ugyanazon a Claude-
// fiokon. Ezert nem talalgatunk neveket, hanem megkerdezzuk magat a tmuxot,
// mi fut most (Boss 2026-08-30: bongeszo-frissiteskor a fo fiokot is ujra
// kell merni, ne csak a terveket). Ha a tmux nem valaszol -- friss telepites,
// meg nem indult semmi --, a channels-session nevevel probalkozunk, es a
// capture ugyanugy nullakkal ter vissza; ez a "nem latok oda", nem a "nincs".
/**
 * Melyik config-konyvtar hordozza egy fiok bejelentkezeset -- es ezzel azt a
 * tokent, amivel a fiok keret-allapota LEKERDEZHETO (claude-usage-api.ts).
 *
 * A terv-fiokoknal ez a regiszterben all. A fo agens harom modban futhat
 * (lasd scripts/channels.sh): sajat `MAIN_AGENT_CONFIG_DIR`-ben, izolalt
 * dirben a flotta setup-tokenjevel, vagy a kozos `~/.claude`-ban. Az elso es a
 * harmadik hordoz `.credentials.json`-t; a masodik nem, ott a flotta-token a
 * hitelesites -- ezert ket helyre nezunk, ebben a sorrendben.
 */
function usageTokenForAccount(accountId: string, plans: ReturnType<typeof readClaudePlans>): string | null {
  if (accountId !== MAIN_AGENT_ID) {
    const plan = plans.find(p => p.id === accountId)
    return plan ? readAccountAccessToken(plan.configDir) : null
  }
  return mainAccountUsageToken()
}

async function usageScrapeSessions(accountId: string): Promise<string[]> {
  if (accountId !== MAIN_AGENT_ID) return [`agent-${accountId}`]
  try {
    const out = await tmuxOut(['list-sessions', '-F', '#{session_name}'])
    const live = out.split('\n').map(s => s.trim())
      .filter(s => s === MAIN_CHANNELS_SESSION || s.startsWith(`${MAIN_AGENT_ID}-`))
    if (live.length) return live
  } catch { /* nincs tmux vagy nincs session -- lasd lent */ }
  return [MAIN_CHANNELS_SESSION]
}

/**
 * Is the account's own session signed out right now ("Not logged in")? A signed-out session has no rate-limit
 * data: its status line keeps drawing the last numbers it saw (Boss 2026-10-16: the card said 5h 0% / 7d 100%
 * while the pane said "Not logged in", and the agent itself reported ~90%). Those numbers must not be shown as a
 * measurement. Best effort: any tmux failure -> false (absence of evidence is not evidence of a logout).
 */
export async function accountSessionLoggedOut(accountId: string): Promise<boolean> {
  for (const session of await usageScrapeSessions(accountId)) {
    try {
      const pane = await tmuxOut(['capture-pane', '-t', exactTmuxTarget(session), '-p'])
      const st = detectReauthNeeded(pane)
      if (st.needsReauth && st.source === 'status-line') return true
    } catch { /* pane unavailable, try the next one */ }
  }
  return false
}

async function scrapeClaudeAccountUsage(accountId: string): Promise<{ usedPct: number | null; model: string | null; resetsAt: number | null; stale: boolean; capturedAt?: number | null }> {
  const panes: string[] = []
  for (const session of await usageScrapeSessions(accountId)) {
    try {
      // -S -2000: the "used X%" banner is transient (only shown right after it
      // renders, then scrolls out of the default single-screen capture once the
      // agent replies to anything) -- read back deep into scrollback so a long
      // busy stretch (lots of tool-call output) doesn't push it out of range.
      // Best-effort: any tmux failure (session not found, etc) -> nulls.
      panes.push(await tmuxOut(['capture-pane', '-t', exactTmuxTarget(session), '-p', '-S', '-2000']))
    } catch { /* pane unavailable, try the next one */ }
  }

  let fresh: { usedPct: number | null; model: string | null; resetsAt: number | null } = { usedPct: null, model: null, resetsAt: null }
  for (const pane of panes) {
    const candidate = sanityCheckFiveHour(scrapeFreshUsage(pane))
    if (candidate.usedPct !== null) { fresh = candidate; break }
    // Meg ha a szazalek nincs is meg, a modell-sor mar hasznos.
    if (fresh.model === null && candidate.model !== null) fresh = { ...fresh, model: candidate.model }
  }
  if (fresh.usedPct !== null) {
    const v = { usedPct: fresh.usedPct, model: fresh.model, resetsAt: fresh.resetsAt }
    writeScrapedUsage(accountId, v)
    return { ...fresh, stale: false }
  }
  // The cache can hold a row written before the guard above existed (or by an
  // older build), so it gets the same check on the way out -- otherwise a
  // poisoned entry keeps serving the impossible "100% / resets in 23h" pairing
  // forever, since nothing overwrites it while the fresh scrape finds nothing.
  const cached = readScrapedUsage(accountId)
  if (cached) {
    const checked = sanityCheckFiveHour(cached)
    // A kora a gyorsitotar sajat idobelyege -- nem a statusline-pillanatkepe,
    // es nem a mostani ido: mind a ketto mast allitana, mint amikor a szam
    // tenylegesen keletkezett.
    if (checked.usedPct !== null) return { usedPct: checked.usedPct, model: cached.model, resetsAt: checked.resetsAt, stale: true, capturedAt: cached.capturedAt }
  }
  return { usedPct: null, model: null, resetsAt: null, stale: false }
}

/**
 * The five-hour figure a pane shows NOW (#423). The scrollback holds history:
 * a "hit your session limit" banner from before a reset, an old "used X%"
 * line, and at the bottom our own statusline (scripts/hooks/statusline.py,
 * "... | 5h 8% | 7d 1%"). Only the LAST signal in the pane speaks for the
 * present. Measured 2026-09-27 11:23: after an early reset the old banner in
 * the scrollback kept the row at 100% while the statusline below it said 8%.
 */
export function scrapeFreshUsage(pane: string): { usedPct: number | null; model: string | null; resetsAt: number | null } {
  const modelMatch = pane.match(/([A-Za-z][A-Za-z0-9. ]*?)\s*[·•]\s*Claude (?:Pro|Team|Max)/)
  const model = modelMatch ? modelMatch[1].trim() : null
  // Either the "stop and wait for limit to reset" dialog or the plain
  // "You've hit your session limit" banner means the window is exhausted.
  // Only a SESSION-limit banner speaks for the five-hour window: a weekly
  // banner once pinned this row to 100% with the weekly reset time (Boss
  // 2026-08-10, "~100% · 23 óra 19 perc múlva").
  let best: { at: number; pct: number; banner: boolean } | null = null
  const consider = (re: RegExp, pctOf: (m: RegExpMatchArray) => number, banner: boolean) => {
    for (const m of pane.matchAll(re)) {
      const at = m.index ?? -1
      if (!best || at >= best.at) best = { at, pct: pctOf(m), banner }
    }
  }
  consider(/Stop and wait for limit to reset|hit your session limit/gi, () => 100, true)
  consider(/used (\d+)% of your session limit/g, (m) => Number(m[1]), false)
  consider(/\|\s*5h (\d+)%/g, (m) => Number(m[1]), false)
  const pick = best as { at: number; pct: number; banner: boolean } | null
  if (!pick) return { usedPct: null, model, resetsAt: parseResetsAt(pane) }
  // The reset time is read only from the winning signal on, whatever kind it
  // is. An older banner's "resets 12pm" above a fresh statusline belongs to a
  // window that is over: paired with the new figure it rolled to tomorrow once
  // noon had passed, and sanityCheckFiveHour then threw the fresh figure away
  // (the row vanished). No reset text after the winner -> null, which the
  // sanity check lets through with the figure intact.
  return { usedPct: pick.pct, model, resetsAt: parseResetsAt(pane.slice(pick.at)) }
}

/**
 * Hány kulcs van szolgáltatásonként, és nem tűnt-e el a választott hely.
 *
 * A trezorba EGYSZER nézünk bele (a listázás fájlolvasás), és onnan minden
 * szolgáltatás a saját férőhelyeit kapja meg -- nem szolgáltatásonként
 * újraolvasva.
 */
export function keyServiceCounts(): KeyServiceCount[] {
  // Itt all meg minden trezor-hiba: a lehetoseg-lista tobbi sora (Claude,
  // Google, GitHub, connectorok) akkor is kimegy, ha a trezor olvashatatlan.
  try { return keyServiceCountsInner() } catch {
    return KEY_SERVICE_CATALOG.map(c => ({ id: c.id, count: null }))
  }
}

function keyServiceCountsInner(): KeyServiceCount[] {
  const state = vaultFileState()
  if (state === 'unreadable') {
    // Nem nulla: nem látok oda. Minden sor ezt mondja ki, nem a "0 kulcs"-ot.
    return KEY_SERVICE_CATALOG.map(c => ({ id: c.id, count: null }))
  }
  const secrets = state === 'missing' ? [] : listSecrets()
  return KEY_SERVICE_CATALOG.map(c => {
    const view = keyServiceView(c.vaultId, secrets)
    return { id: c.id, count: view.count, activeMissing: view.activeMissing }
  })
}

// A munkamenet-naplok (JSONL) atolvasasa ennek a vegpontnak a legdragabb
// resze: 2026-08-19-en az /api/overview EGYEDUL 1056 ms volt, es mivel a Node
// egy szalon fut, ezalatt minden mas keres is allt -- a merhetoen ~1,2 mp-es
// varakozas a level-oldal elso ket oszlopa elott innen jott (Boss: "az elso
// oszlop es masodik oszlop sem toltodik be hamar. sokat kell varni ra").
// Ket valtoztatas: a beolvasas aszinkron lett (kozben mas keresek sorra
// kerulnek), es az eredmeny egy percig ervenyes -- lejarat utan is AZONNAL a
// korabbi szam megy ki, a friss ertek a hatterben szamolodik ki.
const TURN_COUNT_TTL_MS = 60_000
const turnCountCache = new Map<string, { value: number; at: number }>()
const turnCountInFlight = new Set<string>()

export async function countUserTurnsCached(fromMs: number, toMs: number = Number.POSITIVE_INFINITY): Promise<number> {
  const key = `${fromMs}::${toMs}`
  const hit = turnCountCache.get(key)
  const stale = !hit || Date.now() - hit.at >= TURN_COUNT_TTL_MS
  if (hit && stale && !turnCountInFlight.has(key)) {
    turnCountInFlight.add(key)
    void countUserTurns(fromMs, toMs)
      .then(value => { turnCountCache.set(key, { value, at: Date.now() }) })
      .catch(() => { /* a regi ertek marad */ })
      .finally(() => { turnCountInFlight.delete(key) })
  }
  if (hit) return hit.value
  const value = await countUserTurns(fromMs, toMs)
  turnCountCache.set(key, { value, at: Date.now() })
  // A kulcs napszakfuggo (mai/tegnapi hatarok), ezert napvaltaskor uj kulcsok
  // jonnek -- a regieket ne gyujtsuk vegtelenul.
  if (turnCountCache.size > 8) {
    for (const [k, v] of [...turnCountCache].sort((a, b) => a[1].at - b[1].at).slice(0, turnCountCache.size - 8)) {
      if (v) turnCountCache.delete(k)
    }
  }
  return value
}

/** A mai nap kezdete es a tegnapi nap kezdete (helyi ido), ms. */
function overviewDayBounds(): { startTs: number; yesterday: number } {
  const startOfDay = new Date()
  startOfDay.setHours(0, 0, 0, 0)
  const startTs = startOfDay.getTime()
  return { startTs, yesterday: startTs - 24 * 60 * 60 * 1000 }
}

/**
 * #390: inditaskor a hatterben kiszamolja az Attekintes ket kor-szamat, hogy
 * az elso megnyitas ne a naplok vegigolvasasara varjon.
 */
export function prewarmOverviewCounts(): Promise<unknown> {
  const { startTs, yesterday } = overviewDayBounds()
  return Promise.all([countUserTurnsCached(startTs), countUserTurnsCached(yesterday, startTs)])
}

/** Csak teszthez: a szamlalo-cache uritese. */
export function resetTurnCountCacheForTest(): void {
  turnCountCache.clear()
  turnCountInFlight.clear()
}

// #390: a naplok append-only JSONL-ek, 2026-09-25-en ~34 MB csak a
// ket napra. Ha percenkent ketszer mind at kellett olvasni es JSON-ne
// bontani, a hatterben futo frissites ~0,4 mp-re megfogta az egyszalu
// szervert, es az eppen erkezo keres (az Attekintes is) arra vart. Ezert
// fajlonkent megjegyezzuk a mar felbontott "valodi" user-fordulok
// idobelyeget, es a kovetkezo korben CSAK a hozzairt veget olvassuk el.
type TurnFileScan = { size: number; mtimeMs: number; ino: number; stamps: number[]; tail: string }
const turnFileScans = new Map<string, TurnFileScan>()

/** Csak teszthez: a fajlonkenti forduloszam-memo uritese. */
export function resetTurnFileScansForTest(): void { turnFileScans.clear() }

function userTurnStamp(line: string): number | null {
  if (!line) return null
  // #966: most lines of a transcript are assistant/tool output; only a user line carries the structural pair
  // "type":"user" (inside text it is escaped), so this cheap test skips the JSON.parse of everything else. The bare
  // string "user" is not enough: an api-request-blob line holds "role":"user" and is the biggest line of a real log
  // (739 lines, 495 MB in the 1.7 GB transcript that caused the 21 s stall). The spaced form is kept as a fallback.
  if (!line.includes('"type":"user"') && !line.includes('"type": "user"')) return null
  let e: any
  try { e = JSON.parse(line) } catch { return null }
  if (e.type !== 'user' || e.isMeta) return null
  const ts = e.timestamp ? Date.parse(e.timestamp) : 0
  if (!ts) return null
  const content = e.message?.content
  if (typeof content === 'string') {
    if (content.startsWith('<local-command') || content.startsWith('<command-name>')) return null
    return ts
  }
  if (Array.isArray(content)) {
    if (content.some((b: any) => b && b.type === 'tool_result')) return null
    return ts
  }
  return null
}

/**
 * #963: the whole new tail of a session log used to be read into ONE Buffer, turned into ONE string and split into
 * lines. One 321 MB transcript (found on this machine) made the Overview's first count blow the 2.5 GB heap and kill the
 * dashboard process (fuzz of GET /api/overview, 2026-11-22). Now the file is read in bounded pieces, each cut at its
 * last line break (the unfinished line is carried as bytes, so a multi-byte character is never split), with a yield
 * between pieces so the main thread stays free.
 */
// Captured at load: a test's fake timers must not swallow the yield between chunks.
const realSetImmediate = setImmediate
export let TURN_READ_CHUNK = 4 * 1024 * 1024
export function setTurnReadChunkForTest(n: number): void { TURN_READ_CHUNK = n }
export const turnScanStats = { maxRead: 0 }

async function readBytes(absFile: string, from: number, to: number): Promise<Buffer> {
  const fh = await open(absFile, 'r')
  try {
    const buf = Buffer.alloc(to - from)
    if (buf.length > turnScanStats.maxRead) turnScanStats.maxRead = buf.length
    let off = 0
    while (off < buf.length) {
      const { bytesRead } = await fh.read(buf, off, buf.length - off, from + off)
      if (bytesRead === 0) break
      off += bytesRead
    }
    return buf.subarray(0, off)
  } finally { await fh.close() }
}

/** A fajl valodi user-fordulainak idobelyegei, a mar latott reszt ujra nem bontva. */
async function userTurnStampsOf(absFile: string, fstat: { size: number; mtimeMs: number; ino: number }): Promise<number[]> {
  const prev = turnFileScans.get(absFile)
  if (prev && prev.ino === fstat.ino && prev.size === fstat.size && prev.mtimeMs === fstat.mtimeMs) return prev.stamps
  const append = prev && prev.ino === fstat.ino && fstat.size > prev.size
  const base = append ? prev!.size : 0
  const stamps = append ? prev!.stamps.slice() : []
  let carry: Buffer = append ? Buffer.from(prev!.tail, 'utf-8') : Buffer.alloc(0)
  for (let pos = base; pos < fstat.size; pos += TURN_READ_CHUNK) {
    const buf = Buffer.concat([carry, await readBytes(absFile, pos, Math.min(pos + TURN_READ_CHUNK, fstat.size))])
    const nl = buf.lastIndexOf(10)
    if (nl < 0) { carry = buf; continue }
    const text = buf.subarray(0, nl).toString('utf-8')
    carry = buf.subarray(nl + 1)
    for (const line of text.split('\n')) {
      const ts = userTurnStamp(line)
      if (ts !== null) stamps.push(ts)
    }
    await new Promise<void>((r) => realSetImmediate(r))
  }
  // Az utolso, sortores nelkuli sor meg irodhat: kovetkezo korben ujra.
  turnFileScans.set(absFile, { size: fstat.size, mtimeMs: fstat.mtimeMs, ino: fstat.ino, stamps, tail: carry.toString('utf-8') })
  return stamps
}

// Count "real" user turns (operator prompts, Telegram messages) in every
// Claude Code session JSONL under ~/.claude/projects/. Filters out
// tool_result, local-command, and synthetic system events so a task-heavy
// hour doesn't inflate the counter.
async function countUserTurns(fromMs: number, toMs: number = Number.POSITIVE_INFINITY): Promise<number> {
  const root = join(homedir(), '.claude', 'projects')
  if (!existsSync(root)) return 0
  let total = 0
  const seen = new Set<string>()
  try {
    for (const projectDir of await readdir(root)) {
      const absDir = join(root, projectDir)
      let dirStat: Awaited<ReturnType<typeof statAsync>>
      try { dirStat = await statAsync(absDir) } catch { continue }
      if (!dirStat.isDirectory()) continue
      for (const fname of await readdir(absDir)) {
        if (!fname.endsWith('.jsonl')) continue
        const absFile = join(absDir, fname)
        let fstat: Awaited<ReturnType<typeof statAsync>>
        try { fstat = await statAsync(absFile) } catch { continue }
        if (fstat.mtimeMs < fromMs) continue
        seen.add(absFile)
        try {
          for (const ts of await userTurnStampsOf(absFile, fstat)) {
            if (ts >= fromMs && ts < toMs) total++
          }
        } catch { /* skip unreadable file */ }
      }
    }
  } catch { /* ignore */ }
  // Csak a mar nem vizsgalt (torolt / tul regi) fajlok memojat dobjuk el,
  // es csak a teljes, mindent latott kor utan (a legkorabbi fromMs a tegnapi).
  if (turnFileScans.size > seen.size * 2 + 64) {
    for (const k of turnFileScans.keys()) if (!seen.has(k)) turnFileScans.delete(k)
  }
  return total
}

export async function tryHandleOverview(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  // TOVÁBBI LEHETŐSÉGEID -- amit a Marveen tud, de ez a telepítés még nem
  // használ. Külön végpont, mert a csukott gomb alatt lakik: az Áttekintés
  // betöltésének nem kell cipelnie, és a lista sose fest riasztószínt.
  // A miértje (és a "nulla kontra nem látok oda" szabály) az
  // src/web/opportunities.ts fejlécében áll.
  if (path === '/api/opportunities' && method === 'GET') {
    const items = buildOpportunities({
      keyServices: () => keyServiceCounts(),
      claudePlans: () => countClaudePlans(),
      googleAccounts: () => countGoogleAccounts(),
      githubAccounts: () => countGithubAccounts(gitAccountsWithToken),
      connectors: () => connectorCatalogCounts(),
    })
    json(res, { items })
    return true
  }

  // Tetelesen: mi valtozott az upstreamben, emberi nyelven.
  //
  // Boss: "azt kellene kiirnia hogy mit javitottak rajta!? [...] emberi
  // nyelven. es hogy ezek kellenek e nekunk." Kulon vegpont, mert ez egy hosszu
  // lista (jelenleg 112 tetel), es az Attekintes betoltesenek nem kell cipelnie
  // -- csak akkor toltjuk le, amikor a Boss tenyleg megnyitja.
  if (path === '/api/upstream/changes' && method === 'GET') {
    const view = readUpstreamChanges()
    // #379: the 'already pulled' / 'left out on purpose' lists come from the
    // divergence snapshot, not from the change list -- so they go out even
    // when the change list itself is missing.
    // A snapshot from before #379 has counts but no lists: re-measure it once
    // instead of leaving both tabs on "not measured" until someone clicks.
    const read = readUpstreamSplitFiles()
    const split = { ...read, remeasuring: read.stale ? remeasureStaleSnapshotOnce() : measureState().running }
    if (!view) {
      jsonMaybeGzip(req, res, { available: false, split })
      return true
    }
    jsonMaybeGzip(req, res, { available: true, ...view, split })
    return true
  }

  // Kezi upstream-meres a feluletrol: LETOLT (git fetch upstream) es UJRAMER.
  //
  // Eddig a meres csak a heti idozitobol futott: aki latta a dobozban, hogy
  // van behuzando valtozas, terminal nelkul nem tudott frisset kerni. A
  // munkakonyvtarhoz ez sem nyul (a szkript merge-tree-vel dolgozik), tehat
  // akkor is biztonsagos, ha epp egy ugynok dolgozik a repoban.
  //
  // GET: fut-e epp, es mi a legfrissebb allapot -- a felulet ezt kerdezgeti,
  // amig a meres tart. A `status` MINDIG a lemezrol frissen olvasva megy ki,
  // nem a kereses inditasakor keszult masolat.
  if (path === '/api/upstream/measure' && method === 'GET') {
    const state = measureState()
    json(res, { running: state.running, startedAt: state.startedAt, status: readUpstreamSyncStatus() })
    return true
  }

  // POST: inditas. Egy dupla kattintasbol nem lesz ket parhuzamos fetch --
  // a masodik 409-cel es egy emberi mondattal ter vissza.
  if (path === '/api/upstream/measure' && method === 'POST') {
    const started = startMeasure()
    if (!started.ok) {
      // `reason` a gepi kod (ebbol forditja a felulet a mondatot), `error` az
      // angol tartalek, `detail` a nyers technikai reszlet. Az okot nem a
      // statuszkodbol kell kitalalni.
      json(
        res,
        { error: started.message, reason: started.reason, detail: started.detail ?? null },
        started.reason === 'already-running' ? 409 : 500,
      )
      return true
    }
    json(res, { ok: true, running: true })
    return true
  }

  if (path === '/api/overview' && method === 'GET') {
    // `?measure=1`: a felhasznalo MOST kerte az adatot (bongeszo-frissites vagy
    // az Attekintes megnyitasa), tehat minden elo forrast ujra megkerdezunk --
    // nem elegszunk meg a lemezen allo pillanatkeppel akkor sem, ha az meg nem
    // szamit elavultnak. A hattérben ketyego 3 perces ujratoltes ezt NEM kapja
    // meg: ott a lemezrol olvasas eleg, es nem akarunk percenkent tmuxot
    // kapargatni (Boss 2026-08-30: "amikor frissiti a user a bongeszot, akkor
    // az is frissuljon").
    const measureNow = ctx.url.searchParams.get('measure') === '1'
    const subAgents = listAgentNames()
    const running = subAgents.filter(n => isAgentRunning(n)).length + 1
    const total = subAgents.length + 1
    // Boss, 2026-08-23: "8 ugynok 8 fut. de 9 van a vscoddal egyutt!", majd
    // "kezeld ugy mint egy ujjonnnan felvitt ugynokot". Tehat a VS Code hid
    // BELESZAMOL a szamlalokba -- nem kulon rovatban all. A `external` szam
    // amellett megy ki, hogy a felulet el tudja mondani, ebbol mennyi a kulso;
    // a FOSZAM viszont a teljes letszam, mert a kartyakat is annyian latni.
    const external = listCodeSessions().length
    // "Fut": a vegrehajto valaszol-e. Nem talalgatas -- ugyanaz a meres, ami a
    // kartyan is all; ha a worker halott, a hid all, akkor is, ha a projekt be
    // van kotve.
    // #987: a paused project does not count as running.
    // #1005: each programmer is judged by its own executor.
    const externalRunning = listCodeSessions().filter(s => codeSessionRunning(s, codeProjectWorkerOnline(s.project))).length

    const db0 = getDb()
    const memStats = db0.prepare("SELECT COUNT(*) as c FROM memories").get() as { c: number }
    const memCats = db0.prepare("SELECT COUNT(DISTINCT category) as c FROM memories").get() as { c: number }

    const { startTs, yesterday } = overviewDayBounds()
    const schedToday = countTaskRunsBetween(startTs)
    const schedYesterday = countTaskRunsBetween(yesterday, startTs)
    // #390: a ket szamlalas egymastol fuggetlen -- hideg gyorsitotarnal
    // egyutt fussanak, ne egymas utan.
    const [userTurns, userTurnsPrev] = await Promise.all([
      countUserTurnsCached(startTs),
      countUserTurnsCached(yesterday, startTs),
    ])
    const tasksToday = schedToday + userTurns
    const tasksYesterday = schedYesterday + userTurnsPrev

    let skillCount = 0
    let skillsToday = 0
    const skillsDir = join(homedir(), '.claude', 'skills')
    if (existsSync(skillsDir)) {
      for (const entry of readdirSync(skillsDir)) {
        const skillFile = join(skillsDir, entry, 'SKILL.md')
        if (existsSync(skillFile)) {
          skillCount++
          try {
            const mtime = statSync(skillFile).mtimeMs
            if (mtime >= startTs) skillsToday++
          } catch { /* ignore */ }
        }
      }
    }

    // Raw agent ids (e.g. "lackor2-bot") used to get baked straight into this
    // feed's text server-side, with nothing on the frontend able to resolve
    // them afterward (Boss, 2026-08-05: saw the raw id instead of "Marvin"
    // on the Overview page).
    const displayNameFor = (id: string): string => id === MAIN_AGENT_ID ? currentBotName() : (readAgentDisplayName(id) || id)
    const activity: Array<{ icon: string; text: string; at: number }> = []
    try {
      const memRows = db0.prepare("SELECT content, created_at, agent_id FROM memories ORDER BY created_at DESC LIMIT 6").all() as { content: string; created_at: number; agent_id: string }[]
      for (const r of memRows) {
        activity.push({
          icon: 'memory',
          text: `${displayNameFor(r.agent_id)}: ${r.content.slice(0, 80)}${r.content.length > 80 ? '…' : ''}`,
          at: r.created_at * 1000,
        })
      }
    } catch { /* ignore */ }
    try {
      const msgRows = db0.prepare("SELECT from_agent, to_agent, content, created_at FROM agent_messages ORDER BY created_at DESC LIMIT 4").all() as { from_agent: string; to_agent: string; content: string; created_at: number }[]
      for (const r of msgRows) {
        activity.push({
          icon: 'delegate',
          text: `${displayNameFor(r.from_agent)} → ${displayNameFor(r.to_agent)}: ${r.content.slice(0, 60)}${r.content.length > 60 ? '…' : ''}`,
          at: r.created_at * 1000,
        })
      }
    } catch { /* ignore */ }
    activity.sort((a, b) => b.at - a.at)

    const agentsForTeam: Array<{ id: string; label: string; role: string; running: boolean; hasAvatar: boolean; avatarUrl: string }> = []
    const mainHasAvatar = [
      join(PROJECT_ROOT, 'store', 'marveen-avatar.png'),
      join(PROJECT_ROOT, 'store', 'marveen-avatar.jpg'),
    ].some(existsSync)
    agentsForTeam.push({
      id: MAIN_AGENT_ID,
      label: currentBotName(),
      role: 'main',
      running: true,
      hasAvatar: mainHasAvatar,
      avatarUrl: `/api/marveen/avatar`,
    })
    for (const a of subAgents) {
      const team = readAgentTeam(a)
      agentsForTeam.push({
        id: a,
        label: readAgentDisplayName(a),
        role: team.role,
        running: isAgentRunning(a),
        hasAvatar: existsSync(join(agentDir(a), 'avatar.png')),
        avatarUrl: `/api/agents/${encodeURIComponent(a)}/avatar`,
      })
    }
    // A VS Code hid vegrehajtoi a csapat-listaba is bekerulnek: ugyanaz a
    // `vscode:<projekt>` azonosito, mint az org charton es a szerep-kiosztasnal.
    for (const s of listCodeSessions()) {
      agentsForTeam.push({
        id: `vscode:${s.project}`,
        label: s.project,
        role: 'member',
        running: codeSessionRunning(s, codeProjectWorkerOnline(s.project)),
        hasAvatar: false,
        avatarUrl: '',
      })
    }

    const rlSnapshot = readRateLimitSnapshot(MAIN_AGENT_ID)
    const rateLimit = rlSnapshot ? {
      model: rlSnapshot.model,
      contextPct: rlSnapshot.contextPct,
      fiveHour: rlSnapshot.fiveHour,
      sevenDay: rlSnapshot.sevenDay,
      tier: tierForSnapshot(rlSnapshot),
      updatedAt: rlSnapshot.updatedAt,
      stale: isStale(rlSnapshot.updatedAt, Date.now()),
    } : null

    // OpenRouter remaining balance (Boss, 2026-08-08: "ugyanaz mint a keret-%,
    // meddig dolgozhatok"). Needs a management/provisioning key, separate
    // from the regular fleet key -- omitted entirely until one is configured.
    const openrouterManagementKey = getSecret('openrouter-management-key')
    const openrouterCreditsRaw = openrouterManagementKey ? await fetchOpenRouterCredits(openrouterManagementKey) : null
    const openrouterCredits = openrouterCreditsRaw ? deriveOpenRouterCreditsView(openrouterCreditsRaw) : null

    // Boss 2026-08-09: show every named Claude account (lackor2 + any plan
    // registered in store/claude-plans.json) side by side, each labelled and
    // with its own usage% + active model -- not just the main agent.
    // A configured label may carry a hardcoded model in parentheses
    // ("Usalackor (Opus 4.8)" in store/claude-plans.json). The row shows the
    // LIVE model next to the name, so that parenthetical is duplicated at best
    // and wrong at worst -- that config still said Opus 4.8 while the account
    // was actually running Opus 5. Drop it whenever a live model is known.
    // ELO meres: magat a FIOKOT kerdezzuk meg (claude-usage-api.ts), nem azt,
    // mit latott utoljara az agense.
    //
    // Boss 2026-08-30: "ha a vscode dolgozik, es a marveen nem, ugyanazzal a
    // claude fiokkal, akkor a marveen nal lehet hogy 6% van, es sohasem
    // frissul es kozben a vscode nal meg 98% van! (...) brutalis kulonbseg."
    // Pontosan igy volt: a statusline-pillanatkep egy AGENS utolso jelentese,
    // nem a fiok allapota. Ugyanaz a vegpont, amit a VS Code bovitmeny hasznal.
    const plans = readClaudePlans()
    const liveUsage = new Map<string, LiveUsageResult>(
      await Promise.all([MAIN_AGENT_ID, ...plans.map(p => p.id)].map(async id =>
        [id, await liveUsageForAccount(id, usageTokenForAccount(id, plans), { force: measureNow })] as const)),
    )
    for (const [id, r] of liveUsage) {
      // A csend nem valasz: ha az elo meres elesik, az legalabb a naplobol
      // kiderul -- a felulet ilyenkor a regi (jelolt koru) pillanatkepre esik
      // vissza, nem talal ki szamot.
      if (!r.ok) logger.warn({ account: id, reason: r.reason, detail: r.detail }, 'overview: nincs elo keret-meres erre a fiokra')
    }
    /** Az elo meres soraiva alakitva, vagy null, ha nem sikerult. */
    const liveRow = (id: string) => {
      const r = liveUsage.get(id)
      return r && r.ok ? r.usage : null
    }

    const accountLabel = (label: string, model: string | null) =>
      model ? label.replace(/\s*\([^)]*\)\s*$/, '').trim() || label : label
    // A FO fiok eddig KIZAROLAG a statusline-pillanatkepbol kapta a szamait --
    // a panel-leolvasas csak a terv-fiokoknak jart. Igy ha a fo agens epp nem
    // rajzolt, a "X perce merve" attol sem mozdult, hogy a Boss ujratoltotte az
    // oldalt, holott a panelen ott allt a friss savja. Mostantol ugyanaz a ket
    // forras all mogotte, mint a tobbi fiok mogott.
    const mainLive = liveRow(MAIN_AGENT_ID)
    // A signed-out session has no measurement: the numbers its status line still draws are history (see accountSessionLoggedOut).
    const mainLoggedOut = !mainLive && await accountSessionLoggedOut(MAIN_AGENT_ID)
    const mainSnapFresh = rlSnapshot ? !isStale(rlSnapshot.measuredAt, Date.now()) : false
    const mainScrape = (!mainLive && (measureNow || !mainSnapFresh || rlSnapshot?.fiveHour?.usedPct == null))
      ? await scrapeClaudeAccountUsage(MAIN_AGENT_ID) : null
    // A pillanatkep a gazdagabb forras (5 oras ES heti ablak), a panel-
    // leolvasas viszont MOSTANI. Csak akkor lep a helyebe, ha tenyleg elo
    // (`!stale`) es tenyleg van benne szam -- kulonben marad a pillanatkep, es
    // vele egyutt marad a HONEST kora is. "0 perce merve" csak akkor kerul ki,
    // ha a nulla valodi meresbol jott.
    const mainLiveScrape = mainScrape && !mainScrape.stale && mainScrape.usedPct !== null ? mainScrape : null
    const claudeAccounts = [
      {
        id: MAIN_AGENT_ID,
        // Boss 2026-08-09: this row is about WHICH LOGIN is running low, not
        // the assistant's persona -- so it deliberately says "Lackor2", not
        // currentBotName() ("Marvin"), matching the account-style labels
        // used for the other two rows ("Usalackor (Opus 4.8)", "Lackor3
        // (Haiku)"). The org-chart's own main-node label (a few lines above,
        // `agentsForTeam`) is a SEPARATE field and correctly stays "Marvin".
        label: 'Lackor2',
        // A modell nevet az elo vegpont nem mondja meg -- az marad a
        // pillanatkepbol/panelbol; a SZAZALEKOK viszont az elo merestol jonnek,
        // ha van.
        model: mainLiveScrape?.model ?? rlSnapshot?.model ?? null,
        fiveHourPct: mainLoggedOut ? null : (mainLive?.fiveHour?.usedPct ?? (mainLiveScrape ? mainLiveScrape.usedPct : (rlSnapshot?.fiveHour?.usedPct ?? null))),
        sevenDayPct: mainLoggedOut ? null : (mainLive?.sevenDay?.usedPct ?? (rlSnapshot?.sevenDay?.usedPct ?? null)),
        fiveHourResetsAt: mainLoggedOut ? null : (mainLive?.fiveHour?.resetsAt ?? (mainLiveScrape ? mainLiveScrape.resetsAt : (rlSnapshot?.fiveHour?.resetsAt ?? null))),
        sevenDayResetsAt: mainLoggedOut ? null : (mainLive?.sevenDay?.resetsAt ?? (rlSnapshot?.sevenDay?.resetsAt ?? null)),
        // The other rows mark a stale reading with a "~"; this one used to
        // present an hours-old snapshot as a fresh number.
        //
        // Boss 2026-08-15: `measuredAt`, nem `updatedAt`. A statusline minden
        // kepernyo-frissiteskor ujrairja a fajlt, de a SZAZALEKOKAT csak akkor,
        // amikor a Claude jelentette oket -- egy sokat rajzolo, de keveset
        // dolgozo agens igy a vegtelensegig frissnek mutatott egy regi merest.
        stale: mainLoggedOut ? false : mainLive ? false : (mainLiveScrape ? false : (rlSnapshot ? !mainSnapFresh : false)),
        measuredAt: mainLoggedOut ? null : mainLive ? mainLive.measuredAt : (mainLiveScrape ? Date.now() : (rlSnapshot?.measuredAt ?? null)),
        loggedOut: mainLoggedOut,
      },
      ...(await Promise.all(readClaudePlans().map(async plan => {
        // Boss 2026-08-10 ("nem igaz, hogy nem lehet lekerni, ha a fiok
        // csatlakozva van"): he was right -- the pane-scrape below was
        // always a workaround for these two plans never having had
        // statusline.py wired into their (isolated) CLAUDE_CONFIG_DIR, so
        // Claude Code's own real usage numbers just weren't being captured
        // anywhere, the same way they already are for the main agent (and
        // this is the SAME script/snapshot format, readRateLimitSnapshot is
        // agent-id-generic). Wired it in tonight (store/accounts/<plan>/
        // settings.json statusLine key) -- prefer that real snapshot now,
        // scraping the pane is only the fallback for the window before a
        // plan's session has taken its first turn (fresh restart, no
        // rate_limits in Claude Code's statusline payload yet).
        const snap = readRateLimitSnapshot(plan.id)
        // measuredAt, nem updatedAt -- lasd a Lackor2-sor melletti indoklast.
        const snapFresh = snap && !isStale(snap.measuredAt, Date.now())
        // Boss 2026-08-30: bongeszo-frissiteskor (`measure=1`) akkor is
        // megnezzuk a panelt, ha a pillanatkep meg friss -- kulonben a kor
        // csak azert nem mozdul, mert senki nem nezett ra a panelre. Elo
        // leolvasas (nem gyorsitotarbol) MEGELOZI a pillanatkepet: az a szam
        // most keletkezett.
        // Elso helyen az ELO fiok-lekerdezes (lasd claude-usage-api.ts): ez az
        // egyetlen forras, ami akkor is a mostani szamot adja, ha ennek a
        // fioknak a Marveen-agense eppen tetlen, de mas kliens (VS Code) egeti.
        const planLive = liveRow(plan.id)
        if (planLive) {
          return {
            id: plan.id,
            label: accountLabel(plan.label, snap?.model ?? readAgentModel(plan.id)),
            model: snap?.model ?? readAgentModel(plan.id),
            fiveHourPct: planLive.fiveHour?.usedPct ?? snap?.fiveHour?.usedPct ?? null,
            sevenDayPct: planLive.sevenDay?.usedPct ?? snap?.sevenDay?.usedPct ?? null,
            fiveHourResetsAt: planLive.fiveHour?.resetsAt ?? snap?.fiveHour?.resetsAt ?? null,
            sevenDayResetsAt: planLive.sevenDay?.resetsAt ?? snap?.sevenDay?.resetsAt ?? null,
            stale: false,
            measuredAt: planLive.measuredAt,
          }
        }
        const eagerScrape = measureNow ? await scrapeClaudeAccountUsage(plan.id) : null
        if (eagerScrape && !eagerScrape.stale && eagerScrape.usedPct !== null) {
          return {
            id: plan.id,
            label: accountLabel(plan.label, eagerScrape.model ?? snap?.model ?? readAgentModel(plan.id)),
            model: eagerScrape.model ?? snap?.model ?? readAgentModel(plan.id),
            fiveHourPct: eagerScrape.usedPct,
            // A panel-sav csak az 5 oras ablakrol beszel; a heti tovabbra is
            // csak a pillanatkepbol johet.
            sevenDayPct: snap?.sevenDay?.usedPct ?? null,
            fiveHourResetsAt: eagerScrape.resetsAt,
            sevenDayResetsAt: snap?.sevenDay?.resetsAt ?? null,
            stale: false,
            measuredAt: Date.now(),
          }
        }
        if (snapFresh && snap.fiveHour?.usedPct != null) {
          return {
            id: plan.id,
            label: accountLabel(plan.label, snap.model ?? readAgentModel(plan.id)),
            model: snap.model ?? readAgentModel(plan.id),
            fiveHourPct: snap.fiveHour.usedPct,
            sevenDayPct: snap.sevenDay?.usedPct ?? null,
            fiveHourResetsAt: snap.fiveHour.resetsAt ?? null,
            sevenDayResetsAt: snap.sevenDay?.resetsAt ?? null,
            stale: false,
            measuredAt: snap.measuredAt,
          }
        }
        const scraped = eagerScrape ?? await scrapeClaudeAccountUsage(plan.id)
        if (scraped.usedPct !== null) {
          return {
            id: plan.id,
            label: accountLabel(plan.label, scraped.model ?? snap?.model ?? readAgentModel(plan.id)),
            model: scraped.model ?? snap?.model ?? readAgentModel(plan.id),
            fiveHourPct: scraped.usedPct,
            // The pane banner only ever states the session (5h) window, so the
            // weekly number can only come from the snapshot -- worth showing
            // even when it is old, marked stale like everything else here.
            sevenDayPct: snap?.sevenDay?.usedPct ?? null,
            fiveHourResetsAt: scraped.resetsAt,
            sevenDayResetsAt: snap?.sevenDay?.resetsAt ?? null,
            stale: scraped.stale || !snapFresh,
            // A panel-leolvasas MOST tortent; ha az elavult (`scraped.stale`),
            // akkor a gyorsitotarazott ertek kora a pillanatkepe.
            // ... es a gyorsitotar sajat idobelyege pontosabban valaszol arra,
            // hogy MIKOR mertuk ezt a szamot, mint a pillanatkep kora.
            measuredAt: scraped.stale ? (scraped.capturedAt ?? snap?.measuredAt ?? null) : Date.now(),
          }
        }
        // Nothing scrapeable either (idle pane, banner scrolled away). An old
        // snapshot marked "~" beats dropping the account: a row that vanishes
        // whenever its session goes quiet is what Boss kept seeing
        // ("az usalackor bejon, neha eltunik", 2026-08-10).
        return {
          id: plan.id,
          label: accountLabel(plan.label, snap?.model ?? readAgentModel(plan.id)),
          model: snap?.model ?? readAgentModel(plan.id),
          fiveHourPct: snap?.fiveHour?.usedPct ?? null,
          sevenDayPct: snap?.sevenDay?.usedPct ?? null,
          fiveHourResetsAt: snap?.fiveHour?.resetsAt ?? null,
          sevenDayResetsAt: snap?.sevenDay?.resetsAt ?? null,
          stale: true,
          measuredAt: snap?.measuredAt ?? null,
        }
      }))),
    ]

    // #545: a spent 5-hour window keeps its reset time on the row (the watcher knows it even when the usage reading
    // came back without one).
    const availabilityById = new Map((await currentAvailability()).map((a) => [a.agent, a]))
    const claudeAccountsOut = claudeAccounts.map((acc) => fillFiveHourFromAvailability(acc, availabilityById.get(acc.id)).account)

    // Same file and the same staleness threshold the quota monitor uses, so the
    // strip and the alert can never disagree about what the fleet has left.
    const maxAgeSec = Number(process.env.QUOTA_MAX_AGE_SEC) || DEFAULT_MAX_AGE_SEC
    const quota = readQuotaSnapshot(
      join(PROJECT_ROOT, 'store', '.claude-rate-limits.json'),
      Math.floor(Date.now() / 1000),
      maxAgeSec,
    )

    jsonMaybeGzip(req, res, {
      agents: { total: total + external, running: running + externalRunning, external },
      tasksToday,
      tasksYesterday,
      memories: { count: memStats.c, categories: memCats.c },
      skills: { count: skillCount, today: skillsToday },
      team: agentsForTeam,
      activity: activity.slice(0, 8),
      rateLimit,
      claudeAccounts: claudeAccountsOut,
      openrouterCredits,
      upstreamSync: readUpstreamSyncStatus(),
      quota,
    })
    return true
  }

  return false
}
