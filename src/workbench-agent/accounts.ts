/**
 * MELYIK FIOKKAL MENJEN A MUNKAPAD-HIVAS (kanban #402, 2. resz).
 *
 * A tulajdonos (2026-09-26): "Mindig azt hasznalja, ahol van." Ezert a
 * Munkapad nem a fo agens fiokjahoz kotott: a bejelentkezett Claude-fiokok
 * kozul a legtobb 5 oras kerettel rendelkezovel indul, es ha az a
 * szolgaltato szavaval ("limit") elutasitja, a kovetkezovel probalja.
 *
 * A sorrend ugyanaz, mint a `life-inbox-ai.ts` fiokvalasztasae
 * (`orderClaudeAccounts`), EGY elteressel: CSAK AZ 5 ORAS KERET SZAMIT, a heti
 * szam itt nem szur ki fiokot (telepitesi szabaly). Ha egy fiok heti kerete
 * tenyleg elfogyott, a hivasa "limit"-tel ter vissza, es a kovetkezo jon.
 *
 * Semmi beegetve: a fiokok az install agenseibol jonnek (MAIN_AGENT_ID +
 * listAgentNames), a fiok-azonosito az agens neve -- sosem token, sosem email.
 */
import { listClaudeAccountCandidates, orderClaudeAccounts, type ClaudeAccount } from '../life-inbox-ai.js'
import { STALE_AFTER_MS, CRITICAL_THRESHOLD_PCT } from '../rate-limit-status.js'

/** #878 (Boss, TG 5512/5517): the Workbench chat turns RED only when the 5-hour frame is used up (100%).
 *  From the fleet's critical mark (95%) it is YELLOW: still answers, with a warning. */
export const WORKBENCH_LIMIT_PCT = 100
export const WORKBENCH_WARN_PCT = CRITICAL_THRESHOLD_PCT
import { rankModelTier } from '../web/smartest-worker.js'
import { liveUsageForAccount, readAccountAccessToken } from '../web/claude-usage-api.js'

type Lister = () => ClaudeAccount[]
let lister: Lister = listClaudeAccountCandidates

// ---------------------------------------------------------------------------
// OBSERVED LIMITS (kanban #434, Boss 2026-09-29: "zoldet mutat az usalackor
// mikozben 100% on van!")
//
// The percentages come from the agent's own statusline, which only refreshes
// while that agent works in its terminal. The same login also answers the
// Workbench (live session, VS Code bridge) -- and when THAT hits the limit,
// the snapshot never learns it: measured 2026-09-29, the bridge said "You've
// hit your session limit · resets 3:10am" at 02:11 while the snapshot still
// said 83% from 01:45. The CLI's own limit sentence is a measurement, so it
// is remembered until the reset it names, and the account shows as limited.
// ---------------------------------------------------------------------------

type LimitWindow = 'five' | 'seven'
interface LimitMark { window: LimitWindow; until: number; at: number }
const marks = new Map<string, LimitMark>()
/** A limit sentence for a KNOWN account whose reset time we cannot tie to its
 *  measured window: hold it this long, then trust the numbers again. */
const UNMATCHED_LIMIT_HOLD_MS = 30 * 60_000

/** Csak teszthez: a megfigyelt limitek torlese. */
export function resetObservedLimitsForTest(): void { marks.clear() }

function windowOf(text: string): LimitWindow | null {
  if (/weekly limit|7-day limit/i.test(text)) return 'seven'
  if (/session limit|5-hour limit|five-hour limit/i.test(text)) return 'five'
  return null
}

/**
 * Does the "resets 3:10am (Europe/Budapest)" / "resets Oct 2, 9am" part of a
 * limit sentence name exactly this instant? Compared in the zone the sentence
 * names (else the install's), to the minute -- the CLI prints no seconds.
 */
export function limitResetMatches(text: string, resetsAt: number): boolean {
  const m = /resets\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s*(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i.exec(text)
  if (!m || !Number.isFinite(resetsAt)) return false
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: m[6] || undefined, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).formatToParts(new Date(resetsAt))
  } catch { return false }
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? ''
  if (Number(get('hour')) !== Number(m[3])) return false
  if (Number(get('minute')) !== Number(m[4] ?? '0')) return false
  if (get('dayPeriod').toLowerCase() !== m[5].toLowerCase()) return false
  if (m[1] && (get('month').toLowerCase() !== m[1].toLowerCase() || Number(get('day')) !== Number(m[2]))) return false
  return true
}

/** The longest window the provider has is a week: a "reset" further away than this is a misread. */
const MAX_RESET_AHEAD_MS = 8 * 24 * 3_600_000

/**
 * #1033: the moment the sentence itself names ("resets Dec 3, 7pm (Europe/Budapest)", "resets 3:10am"), as the next
 * such instant after `now`. null = the sentence names no time we can read.
 */
export function parseLimitReset(text: string, now: number = Date.now()): number | null {
  const m = /resets\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s*(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i.exec(text)
  if (!m) return null
  const hour = (Number(m[3]) % 12) + (m[5].toLowerCase() === 'pm' ? 12 : 0)
  const minute = Number(m[4] ?? '0')
  let fmt: Intl.DateTimeFormat
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: m[6] || undefined, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
    })
  } catch { return null }
  const wall = (ts: number): { y: number; mo: number; d: number; asUtc: number } => {
    const p = fmt.formatToParts(new Date(ts))
    const n = (t: string): number => Number(p.find((x) => x.type === t)?.value ?? 0)
    return { y: n('year'), mo: n('month'), d: n('day'), asUtc: Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute')) }
  }
  /** The instant that reads as this wall-clock time in the named zone. */
  const instant = (y: number, mo: number, d: number): number => {
    const want = Date.UTC(y, mo - 1, d, hour, minute)
    let ts = want
    for (let i = 0; i < 2; i++) ts += want - wall(ts).asUtc
    return ts
  }
  const today = wall(now)
  let at: number
  if (m[1]) {
    const mo = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[1].toLowerCase()) + 1
    if (!mo) return null
    at = instant(today.y, mo, Number(m[2]))
    if (at <= now) at = instant(today.y + 1, mo, Number(m[2]))
  } else {
    at = instant(today.y, today.mo, today.d)
    if (at <= now) at = instant(today.y, today.mo, today.d + 1)
  }
  return at > now && at - now <= MAX_RESET_AHEAD_MS ? at : null
}

/**
 * The CLI answered with its limit sentence: remember which account ran out.
 * `configDir` given = the caller knows the account (live session); otherwise
 * (VS Code bridge, whose login we cannot see) the account is the ONE whose
 * measured window resets exactly when the sentence says. No unique match =
 * nothing is marked -- a guess would paint a working account red.
 * Returns the marked agent, or null.
 */
export function noteLimitAnswer(text: string, opts: { configDir?: string; now?: number } = {}): string | null {
  const now = opts.now ?? Date.now()
  const win = windowOf(text)
  let cands: ClaudeAccount[] = []
  try { cands = lister() } catch { cands = [] }
  if (opts.configDir) cands = cands.filter((c) => c.configDir === opts.configDir)
  const hits: Array<{ agent: string; window: LimitWindow; until: number }> = []
  for (const c of cands) {
    for (const w of (win ? [win] : ['five', 'seven'] as LimitWindow[])) {
      const r = w === 'five' ? c.fiveHourResetsAt : c.sevenDayResetsAt
      if (r != null && r > now && limitResetMatches(text, r)) hits.push({ agent: c.agent, window: w, until: r })
    }
  }
  let hit = hits.length === 1 ? hits[0] : null
  if (!hit && opts.configDir && cands.length === 1) {
    // #1033: the sentence's own reset time is the best end we have; 30 minutes only when it names none.
    hit = { agent: cands[0].agent, window: win ?? 'five', until: parseLimitReset(text, now) ?? now + UNMATCHED_LIMIT_HOLD_MS }
  }
  if (!hit) return null
  marks.set(hit.agent, { window: hit.window, until: hit.until, at: now })
  return hit.agent
}

/** The accounts as measured, with the observed limits laid over them. A mark
 *  ends at its reset, or when a reading taken AFTER it shows the window clearly
 *  open again. #1033: a 99% is not that -- the provider refuses at a shown 99%
 *  too ("weekly limit ... out of usage credits"), so the refusal stays. */
function withObservedLimits(cands: ClaudeAccount[], now: number): ClaudeAccount[] {
  return cands.map((c) => {
    const mk = marks.get(c.agent)
    if (!mk) return c
    const measuredPct = mk.window === 'five' ? c.fiveHourPct : c.sevenDayPct
    if (mk.until <= now || (c.usageAt != null && c.usageAt > mk.at && measuredPct != null && measuredPct < WORKBENCH_WARN_PCT)) {
      marks.delete(c.agent)
      return c
    }
    // The mark carries its own end (`until`): the laid-over 100% lives until then,
    // whatever the stale measured reset time of the window says.
    return mk.window === 'five'
      ? { ...c, fiveHourPct: 100, fiveHourResetsAt: mk.until, usageAt: now }
      : { ...c, sevenDayPct: 100, sevenDayResetsAt: mk.until, usageAt: now }
  })
}

// ---------------------------------------------------------------------------
// LIVE USAGE (kanban #434, Boss 2026-09-29, two screenshots: the quota monitor
// said usalackor 100% (red) while this picker said green). The monitor asks
// the ACCOUNT (claude-usage-api.ts, 20 s cache shared with it); the picker
// read only the agent's own statusline file (50%, written while that agent
// works). Same account, two sources. The live answer now wins whenever it is
// fresh; the statusline file stays the fallback when the live call fails.
// ---------------------------------------------------------------------------
interface LiveOverlay {
  fiveHourPct: number | null; sevenDayPct: number | null
  fiveHourResetsAt: number | null; sevenDayResetsAt: number | null
  measuredAt: number
}
const liveOverlay = new Map<string, LiveOverlay>()

/** Csak teszthez. */
export function resetLiveOverlayForTest(): void { liveOverlay.clear() }
export function setLiveOverlayForTest(agent: string, o: LiveOverlay): void { liveOverlay.set(agent, o) }

/** Ask every candidate account for its live usage (cached inside
 *  liveUsageForAccount, so calling this per request does not hammer the API).
 *  A failed call keeps the previous overlay until it goes stale. */
export async function refreshLiveAccountUsage(opts: { force?: boolean } = {}): Promise<void> {
  let cands: ClaudeAccount[] = []
  try { cands = lister() } catch { return }
  await Promise.all(cands.map(async (c) => {
    try {
      const r = await liveUsageForAccount(c.agent, readAccountAccessToken(c.configDir), { force: opts.force })
      if (!r.ok) return
      liveOverlay.set(c.agent, {
        fiveHourPct: r.usage.fiveHour?.usedPct ?? null, sevenDayPct: r.usage.sevenDay?.usedPct ?? null,
        fiveHourResetsAt: r.usage.fiveHour?.resetsAt ?? null, sevenDayResetsAt: r.usage.sevenDay?.resetsAt ?? null,
        measuredAt: r.usage.measuredAt,
      })
    } catch { /* the statusline reading stays as the fallback */ }
  }))
}

function withLiveUsage(cands: ClaudeAccount[], now: number): ClaudeAccount[] {
  return cands.map((c) => {
    const o = liveOverlay.get(c.agent)
    if (!o || now - o.measuredAt > STALE_AFTER_MS) return c
    return {
      ...c,
      fiveHourPct: o.fiveHourPct ?? c.fiveHourPct,
      sevenDayPct: o.sevenDayPct ?? c.sevenDayPct,
      fiveHourResetsAt: o.fiveHourResetsAt ?? c.fiveHourResetsAt,
      sevenDayResetsAt: o.sevenDayResetsAt ?? c.sevenDayResetsAt,
      usageAt: o.measuredAt,
    }
  })
}

function listAccounts(now: number): ClaudeAccount[] {
  let cands: ClaudeAccount[] = []
  try { cands = lister() } catch { cands = [] }
  return withObservedLimits(withLiveUsage(cands, now), now)
}

/** Csak teszthez: a fiok-lista forrasanak cserelese. `null` visszaallitja. */
export function setWorkbenchAccountListerForTest(l: Lister | null): void {
  lister = l || listClaudeAccountCandidates
}

/**
 * A kiprobalando fiokok (agens-id), a legjobb elol. URES lista = nincs
 * hasznalhato elofizeteses fiok (nincs bejelentkezes, vagy mind kritikus
 * 5 oras keretnel) -- a hivo ilyenkor a szolgaltato alapertelmezettjere
 * esik vissza, ami a tenyleges okot (nincs fiok / keret) ki is mondja.
 */
export function workbenchAccounts(now: number = Date.now()): string[] {
  const cands = listAccounts(now)
  const ordered = orderClaudeAccounts(cands.map((c) => ({ ...c, sevenDayPct: null })), now, WORKBENCH_LIMIT_PCT)
  // A heti 100% nem szur ki, de a sor VEGERE kerul (#434, 2026-09-28): a
  // Munkapad kivalasztott egy 0%-os 5 oras, de heti limites fiokot, es az
  // elo munkamenet "weekly limit"-tel megszakadt, mikozben ket zold fiok volt.
  // Csak friss merest hiszunk el; elavult meres nem sorol hatra.
  const weeklyDead = new Set(cands
    .filter((c) => c.sevenDayPct != null && c.sevenDayPct >= 100 && !(c.usageAt !== null && now - c.usageAt > STALE_AFTER_MS))
    .map((c) => c.agent))
  return [...ordered.filter((c) => !weeklyDead.has(c.agent)), ...ordered.filter((c) => weeklyDead.has(c.agent))].map((c) => c.agent)
}

/** Egy fiok ELO allapota a valasztohoz (kanban #426). */
export type WorkbenchAccountState = 'online' | 'caution' | 'limited' | 'unknown'

export interface WorkbenchAccountStatus {
  agent: string
  model: string
  /** online = tud most valaszolni; limited = a heti/5 oras kerete elfogyott;
   *  caution = 95-99% (sarga: valaszol, de figyelmeztet); unknown = nincs friss meres (nem 0, hanem "nem latunk oda"). */
  status: WorkbenchAccountState
  fiveHourPct: number | null
  sevenDayPct: number | null
  /** #1033: when a 'limited' account can work again (ms); null = not limited, or the provider did not say. */
  resetsAt: number | null
}

/** #1033: one line naming every closed account and when it comes back; '' = none is known to be closed. */
export function limitedAccountsText(lang: 'hu' | 'en', now: number = Date.now()): string {
  return workbenchAccountStatuses(now).filter((r) => r.status === 'limited').map((r) => {
    const when = r.resetsAt
      ? new Date(r.resetsAt).toLocaleString(lang === 'en' ? 'en-GB' : 'hu-HU', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      : null
    if (lang === 'en') return `${r.agent} (${when ? `back: ${when}` : 'return time unknown'})`
    return `${r.agent} (${when ? `visszatér: ${when}` : 'nem tudni, mikor tér vissza'})`
  }).join(', ')
}

/**
 * MINDEN bejelentkezett fiok, az ELO allapotaval -- a Munkapad fiokvalasztojahoz.
 *
 * A `workbenchAccounts()` (az auto-valasztas) kizarja a kritikus 5 oras keretut
 * es a heti-limiteset; ITT viszont EGY fiok sem esik ki, mert a felhasznalonak
 * latnia kell a pirosat is (Boss, 2026-09-27: "meg fiok online de hogy lehessen
 * valasztani... zold vagy piros"). Az elo (zold) fiokok elol, hogy az elso
 * kesz-valasztas is jo legyen.
 */
export function workbenchAccountStatuses(now: number = Date.now()): WorkbenchAccountStatus[] {
  const cands = listAccounts(now)
  // CSAK Claude-fiokok. A Munkapad providere a `claude -p`-t inditja, tehat egy
  // nem-Claude fiok (ingyenes glm/laguna/nemotron OpenRouter-modell) itt nem
  // hasznalhato -- ugyanaz a szures, mint az auto-valasztasban (orderClaudeAccounts:
  // rankModelTier >= 200). Enelkul a valaszto olyan fiokot kinalna, amivel a
  // hivas elhasalna.
  const rows: WorkbenchAccountStatus[] = cands.filter((c) => rankModelTier(c.model) >= 200).map((c) => {
    // A window whose reset time has passed is a FINISHED window: its reading no
    // longer says anything about the account (within a window usedPct only grows
    // until the reset, so a 100% stays true only while resetsAt is in the future;
    // same rule as snapshotShowsQuotaExhausted). Without this a 100% captured
    // before the reset kept the account red in the Workbench picker for as long
    // as nobody worked in that agent's own terminal (Boss, 2026-11-17: red "your
    // quota is used up" while the account was working at 70%). Such a reading is
    // "unknown" (not green, not red), until a fresh one arrives.
    const rolled = (resetsAt: number | null | undefined): boolean => resetsAt != null && resetsAt <= now
    const fiveRolled = rolled(c.fiveHourResetsAt)
    const sevenRolled = rolled(c.sevenDayResetsAt)
    const weeklyDead = c.sevenDayPct != null && c.sevenDayPct >= 100 && !sevenRolled
    const fiveCritical = c.fiveHourPct != null && c.fiveHourPct >= WORKBENCH_LIMIT_PCT && !fiveRolled
    const fiveWarn = c.fiveHourPct != null && c.fiveHourPct >= WORKBENCH_WARN_PCT && !fiveRolled
    const noMeasure = (c.fiveHourPct == null || fiveRolled) && (c.sevenDayPct == null || sevenRolled)
    // An old reading is not a green light: the numbers only refresh while that
    // agent works in its own terminal, while the Workbench keeps spending the
    // same login (#434: 83% at 01:45, out of limit by 02:11, still green).
    const stale = c.usageAt != null && now - c.usageAt > STALE_AFTER_MS
    const status: WorkbenchAccountState =
      weeklyDead || fiveCritical ? 'limited' : noMeasure || stale ? 'unknown' : fiveWarn ? 'caution' : 'online'
    // Both windows closed = the account works again only after the later one.
    const ends = [fiveCritical ? c.fiveHourResetsAt : null, weeklyDead ? c.sevenDayResetsAt : null]
      .filter((x): x is number => typeof x === 'number' && x > now)
    const resetsAt = status === 'limited' && ends.length ? Math.max(...ends) : null
    return { agent: c.agent, model: c.model, status, fiveHourPct: c.fiveHourPct, sevenDayPct: c.sevenDayPct ?? null, resetsAt }
  })
  const rank = (s: WorkbenchAccountState): number => (s === 'online' ? 0 : s === 'caution' ? 1 : s === 'unknown' ? 2 : 3)
  rows.sort((a, b) =>
    rank(a.status) - rank(b.status)
    || (a.fiveHourPct ?? Number.POSITIVE_INFINITY) - (b.fiveHourPct ?? Number.POSITIVE_INFINITY)
    || a.agent.localeCompare(b.agent))
  return rows
}

/** A fiok-lista adott azonositoju fiokja letezik-e (a valasztott fiok
 *  ellenorzesehez, hogy egy ismeretlen nev ne kerulhessen a hivasba). */
export function isKnownWorkbenchAccount(agent: string): boolean {
  return workbenchAccountStatuses().some((a) => a.agent === agent)
}
