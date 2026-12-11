// Detect whether a Claude Code agent session needs re-authentication (/login).
//
// Szabi 2026-06-03: surface a "reauth needed" badge on the dashboard agent
// card so an expired login (which silently stops the agent from working) is
// visible at a glance, with a one-click /login button next to it.
//
// We key ONLY on distinctive multi-word strings that Claude Code itself prints
// on an auth failure -- NOT a bare "/login" token, which could appear in a
// user's chat message or an assistant reply and cause a false badge. Pure +
// exported for unit testing against captured pane fixtures.

export interface ReauthState {
  needsReauth: boolean
  reason?: string
  /** MELYIK forras jelzett. A ketto NEM egyenerteku:
   *
   *  * 'status-line' -- a beviteli mezo folotti allapotsor. Ez KIRAJZOLT
   *    SZOVEG, ami ELAVULHAT: a Claude Code sikeres bejelentkezes utan sem
   *    rajzolja ujra. Merve 2026-08-29-en a Szakerton: az allapotsor "Not
   *    logged in"-t irt, kozben az ugynok ervenyes hitelesitessel DOLGOZOTT.
   *    Ezt a jelzest ezert szabad felulirni egy frissebb, lemezrol vett
   *    meressel.
   *
   *  * 'transcript' -- a naplobol vett, horgonyzott hibasor: egy KERES, amit
   *    a szolgaltatas TENYLEG VISSZAUTASITOTT. Ez esemeny, nem kirajzolt
   *    allapot, es SOSEM szabad felulirni: ha egy hivas 401-et kapott, akkor
   *    kapott, barmit is mutat a hitelesito fajl (pl. visszavont token, ami
   *    a lemezen meg nem jart le).
   *
   *  * 'first-run-gate' -- a TUI-t blokkolo elso inditasi keperno. A folyamat
   *    akkor sem tud dolgozni, ha a hitelesites ervenyes, ezert szinten nem
   *    irhato felul. */
  source?: 'status-line' | 'transcript' | 'first-run-gate' | 'credentials'
  /**
   * 'credentials' -- maga a HITELESITO FAJL a config-konyvtarban. Nem a
   * kepernyorol jon, hanem a forrasbol, ezert olyat is eszrevesz, amirol a
   * panel hallgat: kijelentkezes utan a mar kirajzolt allapotsor valtozatlan
   * marad (Boss, 2026-08-29: "a szakertot meg kijelentkeztettem es nem jelenik
   * meg a piros csik").
   *
   * Forditasi kulcs a `reason` helyett, ha van -- igy a kepernyore kerulo
   * szoveg KETNYELVU marad (a `reason` szerver-oldali magyar mondat).
   */
  reasonKey?: string
}

// Each entry: a distinctive marker Claude Code renders on an auth failure, the
// short reason kept for LOGS and owner escalations (English, verbatim marker
// wording -- it is evidence), and the i18n key for the SCREEN.
//
// Boss, 2026-08-30: "a segedmunkas bejelentkezesnel latok egy not logged in
// feliratot. pedig most magyarra van allitva a felulet nyelve!" -- merve: a
// kartya a nyers `reason`-t irta ki. Minden bejegyzesnek KOTELEZO a kulcsa
// (`reasonKey`), kulonben angol szoveg kerul a magyar feluletre; a
// `reauth-reason-ketnyelvu` teszt bukik, ha egy uj marker kimarad.
const REAUTH_MARKERS: { rx: RegExp; reason: string; reasonKey: string; firstRunGate?: true; rejected?: true }[] = [
  // The account is signed in, yet every request is refused: the organisation
  // switched subscription access off (measured 2026-12-11 on a live pane that
  // read "available" meanwhile). The credential file is valid, so this is a
  // rejected request (`rejected`), never a stale status line. Anchored on the
  // CLI's own bullet so prose quoting the sentence does not match.
  { rx: /[●⎿✗∷]\s*Your\s+organization\s+has\s+disabled\s+Claude\s+subscription\s+access/i,
    reason: 'Claude subscription access disabled by the organization',
    reasonKey: 'agents.reauth.m_subscription_disabled', rejected: true },
  // Not a token failure: Claude Code's FIRST-RUN picker, shown when
  // ~/.claude.json lost hasCompletedOnboarding. It blocks the TUI exactly like
  // a dead login (2026-07-15 bootcamp "mass /login": the on-disk credential was
  // valid the whole time) and needs the same owner-visible badge/escalation.
  // A monitored respawn self-heals it via ensureSharedClaudeOnboarded().
  { rx: /Select login method/i, reason: 'First-run onboarding picker (Select login method)',
    reasonKey: 'agents.reauth.m_first_run_picker', firstRunGate: true },
  // The state the picker advances into when something blindly hits Enter on it
  // (e.g. channels.sh's first-run guard): a browser OAuth prompt no headless
  // box can complete. Same first-run-gate family, same restart heal.
  { rx: /Use the url below to sign in|Paste code here if prompted/i, reason: 'Browser sign-in screen (first-run gate)',
    reasonKey: 'agents.reauth.m_first_run_browser', firstRunGate: true },
  { rx: /Invalid authentication credentials/i, reason: 'Invalid authentication credentials (401)',
    reasonKey: 'agents.reauth.m_invalid_credentials' },
  { rx: /Please run\s+\/login/i, reason: 'Please run /login',
    reasonKey: 'agents.reauth.m_needs_login' },
  { rx: /Not logged in/i, reason: 'Not logged in',
    reasonKey: 'agents.reauth.m_not_logged_in' },
  { rx: /\bAPI Error:\s*401\b/i, reason: 'API Error: 401',
    reasonKey: 'agents.reauth.m_api_401' },
  { rx: /OAuth token (?:has )?expired/i, reason: 'OAuth token expired',
    reasonKey: 'agents.reauth.m_oauth_expired' },
  { rx: /Invalid API key/i, reason: 'Invalid API key',
    reasonKey: 'agents.reauth.m_invalid_api_key' },
  { rx: /session has expired.*\/login/i, reason: 'Session expired',
    reasonKey: 'agents.reauth.m_session_expired' },
]

// Only scan the live tail of the pane, not the whole scrollback. A real auth
// failure shows in the active error/prompt region at the bottom; scanning the
// full capture would false-positive whenever an agent merely *discusses* these
// strings higher up -- e.g. an agent reviewing THIS code, or a chat about a 401.
// (Caught in review 2026-06-03: the reviewer's own pane was full of these
// markers from reading reauth-detect.ts and would have falsely badged.)
const TAIL_LINES = 15

// Self-quote guard (found 2026-07-13: 5 false escalations in ~18h, each
// shortly after the alert text was pasted back into the chat). The healer's
// own escalation message embeds the raw marker `reason` string verbatim, e.g.
// "... jelez (Please run /login) ...". Once that message is quoted back into
// the pane -- the owner forwarding it, the dashboard rendering it, or the
// agent discussing the bug -- it re-matches REAUTH_MARKERS against its own
// alert and re-fires, forever. These substrings are unique to
// buildEscalationMessage / buildQuietSummaryMessage in reauth-healer.ts and
// never appear in a real Claude Code CLI auth failure.
const ESCALATION_QUOTE_MARKERS: RegExp[] = [
  /ágens halott OAuth tokent jelez/i,
  /Manuális browser \/login kell a dashboardon/i,
]

function tailOf(pane: string, n: number): string {
  const lines = pane.split('\n')
  return lines.slice(Math.max(0, lines.length - n)).join('\n')
}

// A 15-line tail is still too coarse for a *transcript* line that scrolls with
// the conversation. Devy 2026-07-12: an agent that hit an expired token, then
// ran /login and got "Login successful", still carried the older
// "Not logged in - Please run /login" transcript result inside the tail window
// -- and the dashboard badged a healthy, logged-in agent.
//
// Claude Code renders a *live status line* directly above the input box, and
// that line -- not the scrolling transcript -- is what tracks auth state: it
// reads "Not logged in - Run /login" while broken and flips to the context
// readout once login succeeds. So when the pane has the box UI, scan only that
// live region and ignore the transcript above it. Panes without the box (print
// mode, plain captures, unit fixtures) keep the tail heuristic.
const BOX_BORDER_RX = /─{10,}/

/**
 * The live status region: the status line + the input box + the hint lines
 * under it. Returns null when the pane has no input box to anchor on.
 */
function liveStatusRegion(pane: string): string | null {
  const lines = pane.split('\n')
  const borders: number[] = []
  for (let i = lines.length - 1; i >= 0 && borders.length < 2; i--) {
    if (BOX_BORDER_RX.test(lines[i])) borders.push(i)
  }
  if (borders.length < 2) return null
  const top = Math.min(borders[0], borders[1])
  return lines.slice(Math.max(0, top - 1)).join('\n')
}

// --- Transcript wedge (added 2026-08-08 after a real incident) ---------------
//
// The live-status-region narrowing above is correct for a DEAD ON-DISK
// CREDENTIAL: Claude Code knows it has no usable token and says so in the
// status line. But it is blind to the other failure family, which is what bit
// the owner on 2026-08-08: the CLI *believes* it is authenticated (a
// CLAUDE_CODE_OAUTH_TOKEN env var was set), so the status line stays perfectly
// healthy, and the rejection only surfaces per-request, as a TRANSCRIPT line:
//
//     ● Please run /login · API Error: 401 Invalid bearer token
//
// In a tall terminal with a short conversation that line sits dozens of blank
// rows above the input box, far outside the live region -- so the old detector
// returned false and Marvin sat wedged for hours with nothing escalating.
// Verified empirically against the captured pane before this change.
//
// Scanning the transcript reopens the two false-positive holes the narrowing
// was built to close, so this check is deliberately stricter than a substring
// match on both axes:
//
//   0. WHITESPACE-TOLERANT: Claude Code renders a NON-BREAKING space
//      (U+00A0) between the bullet and the text. A plain space/tab anchor
//      silently missed it -- measured 2026-08-29 on a live pane sitting at
//      "Not logged in" with NO badge on its card, while another agent whose
//      failure landed in the live status line badged fine. Blank-looking is
//      not the same as blank. We therefore accept ANY horizontal whitespace
//      ([^\S\r\n]) rather than enumerating invisible characters -- the next
//      renderer change (U+202F, U+2007, U+FEFF...) must not blind us again.
//   1. ANCHORED: the marker must be the START of a rendered result line (right
//      after Claude Code's own bullet), never buried in prose. An agent that
//      merely discusses "...then it prints Please run /login..." cannot match.
//   2. SUPERSEDED: a failure that is followed later in the same transcript by a
//      successful login is history, not state. This is exactly the Devy
//      2026-07-12 case ("Not logged in" then "Login successful"), which the
//      live-region rule got right and a naive transcript scan would regress.
//
// First-run-gate markers are excluded on purpose: that picker is a full-screen
// state which always lands in the live region, and matching it in scrollback is
// the documented 2026-07-15 false positive.
const BULLET_FAILURE_RX =
  /^[^\S\r\n]*[●⎿✗][^\S\r\n]*(?:Please run\s+\/login|API Error:\s*401|Invalid bearer token|Invalid authentication credentials|OAuth token (?:has )?expired|Not logged in)/i

// The renderer wraps this refusal over several lines, so it is matched on the
// bullet line joined with its continuation, not on one line.
const DISABLED_ACCESS_RX =
  /^[●⎿✗∷]\s*Your organization has disabled Claude subscription access/i
const REPLY_BULLET_RX = /^[^\S\r\n]*●/

function isDisabledAccess(lines: string[], i: number): boolean {
  return DISABLED_ACCESS_RX.test(lines.slice(i, i + 3).map((l) => l.trim()).join(' '))
}

function isFailureLine(lines: string[], i: number): boolean {
  return BULLET_FAILURE_RX.test(lines[i]) || isDisabledAccess(lines, i)
}

// A later success in the same transcript retires an earlier failure.
const RECOVERY_RX = /(?:Login successful|Logged in successfully|Successfully logged in|Login complete)/i

// #1023: a sign-in finished elsewhere (the dashboard flow has its own window)
// also retires a failure. A retired failure is remembered together with the
// lines above it: the same line still matches while it scrolls up the screen,
// but an identical NEW rejection has different lines above it.
const RETIRED_CONTEXT_LINES = 8
const RETIRED_MAX = 40
let retired: string[][] = []

/** The non-blank lines up to and including `index`, newest last. */
function failureContext(lines: string[], index: number): string[] {
  return lines.slice(0, index + 1).map((l) => l.trim()).filter(Boolean).slice(-(RETIRED_CONTEXT_LINES + 1))
}

function isRetired(context: string[]): boolean {
  return retired.some((old) => context.length <= old.length
    && context.every((line, i) => line === old[old.length - context.length + i]))
}

/** Retire the newest transcript failure of this pane. False when there is none. */
export function retireTranscriptFailure(pane: string): boolean {
  const lines = pane.split('\n')
  let index = lines.length - 1
  while (index >= 0 && !isFailureLine(lines, index)) index--
  if (index < 0) return false
  const context = failureContext(lines, index)
  if (!isRetired(context)) retired = [...retired, context].slice(-RETIRED_MAX)
  return true
}

export function retiredTranscriptFailures(): string[][] {
  return retired
}

export function restoreRetiredFailures(saved: unknown): void {
  if (!Array.isArray(saved)) return
  retired = saved.filter((c): c is string[] => Array.isArray(c) && c.length > 0 && c.every((l) => typeof l === 'string'))
    .slice(-RETIRED_MAX)
}

export function _resetRetiredFailuresForTest(): void {
  retired = []
}

/**
 * The most recent auth failure rendered in the transcript, or null when there
 * is none or a later login already resolved it.
 */
function transcriptWedge(pane: string): ReauthState | null {
  const lines = pane.split('\n')
  let lastFail = -1
  let lastFailLine = ''
  let lastRecovery = -1
  for (let i = 0; i < lines.length; i++) {
    if (isFailureLine(lines, i)) {
      lastFail = i
      lastFailLine = lines.slice(i, i + 3).map((l) => l.trim()).join(' ')
    } else if (RECOVERY_RX.test(lines[i])
      // A refusal of the whole account is also over once the model answers again.
      || (lastFail >= 0 && isDisabledAccess(lines, lastFail) && REPLY_BULLET_RX.test(lines[i]))) lastRecovery = i
  }
  if (lastFail < 0 || lastRecovery > lastFail) return null
  if (isRetired(failureContext(lines, lastFail))) return null
  const marker = REAUTH_MARKERS.find((m) => !m.firstRunGate && m.rx.test(lastFailLine))
  return {
    needsReauth: true,
    reason: marker ? marker.reason : 'Auth failure in transcript',
    reasonKey: marker ? marker.reasonKey : 'agents.reauth.m_transcript_generic',
  }
}

/**
 * Inspect a captured pane and decide whether the session needs re-auth.
 * Returns { needsReauth:false } for a null/empty pane (capture failed / not
 * running) -- absence of evidence is not evidence of an auth problem. Scans the
 * live status region when the pane has Claude Code's input box, else falls back
 * to the last TAIL_LINES, so scrollback that merely mentions the markers does
 * not trigger a false badge. A region that is itself a quote of a prior
 * escalation message is also excluded (see ESCALATION_QUOTE_MARKERS).
 */
export function detectReauthNeeded(pane: string | null | undefined): ReauthState {
  if (!pane) return { needsReauth: false }
  const region = liveStatusRegion(pane) ?? tailOf(pane, TAIL_LINES)
  if (ESCALATION_QUOTE_MARKERS.some((rx) => rx.test(region))) return { needsReauth: false }
  for (const m of REAUTH_MARKERS) {
    if (m.rx.test(region)) {
      return {
        needsReauth: true,
        reason: m.reason,
        reasonKey: m.reasonKey,
        source: m.firstRunGate ? 'first-run-gate' : m.rejected ? 'transcript' : 'status-line',
      }
    }
  }
  // Fall back to the transcript for the "CLI thinks it is authenticated but the
  // API rejects every call" family, which never reaches the live status line.
  // The self-quote guard is re-applied across the WHOLE pane here: a quoted
  // escalation lives in the transcript, which is exactly what we are about to
  // scan.
  if (ESCALATION_QUOTE_MARKERS.some((rx) => rx.test(pane))) return { needsReauth: false }
  const wedge = transcriptWedge(pane)
  return wedge ? { ...wedge, source: 'transcript' } : { needsReauth: false }
}
