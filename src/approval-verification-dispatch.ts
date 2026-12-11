// What a dispatched approval task actually SAYS, and who it can be sent to.
import { REGRESSION_TEST_DISPATCH_HU } from './regression-test-rule.js'
import { NO_FREEZE_DISPATCH_HU } from './no-freeze-rule.js'
import { NO_DELETE_ON_MOVE_DISPATCH_HU } from './no-delete-on-move-rule.js'
import { NO_FILE_SEND_DISPATCH_HU } from './no-file-send-rule.js'
import { DISPATCHER_DECIDES_DISPATCH_HU } from './dispatcher-decides-rule.js'
//
// Two things live here that used to be inline in the route handler:
//
//  1. The MODE (Boss, 2026-08-24: "Ha hibat talal akkor viszont a jovahagyas
//     menupontban tudjam kiosztani a javitast majd valamelyik agensre!!! ...
//     ha kivalasztok egy agenst akkor tudjam meg pluszban kijelolni azt is
//     hogy vizsgalat, vagy javitas."). 'verify' is the old, read-only review.
//     'fix' asks the agent to actually repair what a review found -- a
//     fundamentally different permission set, so it gets its own prompt rather
//     than a sentence bolted onto the read-only one.
//
//  2. The code-bridge (VS Code) executor as a dispatch TARGET (Boss, same
//     message: "es ott abban a listaban remelem lathato a vscode ugynok is!
//     Mert javitasra az a legjobb!"). A VS Code executor is not an agent
//     directory and has no tmux session, so it cannot be addressed by a bare
//     name without colliding with the sub-agent lifecycle. It is addressed as
//     `code:<projectAlias>` -- and because normalizeAlias() in
//     code-bridge-store strips everything outside [a-z0-9_-], a project alias
//     can never contain a colon, so the prefix is unambiguous.
//
// Kept as a plain module with no database and no I/O so the prompt text and
// the addressing rules are unit-testable without a live dashboard.

/** 'verify' = read-only review. 'fix' = repair what a review found. */
export type VerificationMode = 'verify' | 'fix'

export const VERIFICATION_MODES: readonly VerificationMode[] = ['verify', 'fix'] as const

/**
 * Missing or unrecognised input becomes 'verify' -- NEVER an error.
 *
 * Every caller that predates the mode (an older dashboard tab still open, a
 * script, an agent copying an older curl line) sends `{agents:[...]}` with no
 * mode at all. Rejecting those would break dispatches that used to work, and
 * guessing 'fix' would hand write permission to an agent nobody asked to
 * write. The safe reading of silence is the read-only one.
 */
export function parseVerificationMode(raw: unknown): VerificationMode {
  return raw === 'fix' ? 'fix' : 'verify'
}

// --- Addressing a VS Code (code-bridge) executor -------------------------

export const CODE_AGENT_PREFIX = 'code:'

export function codeBridgeAgentId(projectAlias: string): string {
  return `${CODE_AGENT_PREFIX}${projectAlias}`
}

export function isCodeBridgeAgent(agent: string): boolean {
  return agent.startsWith(CODE_AGENT_PREFIX) && agent.length > CODE_AGENT_PREFIX.length
}

/** The project alias inside a `code:<alias>` id, or null if this is a plain agent. */
export function codeBridgeProjectOf(agent: string): string | null {
  return isCodeBridgeAgent(agent) ? agent.slice(CODE_AGENT_PREFIX.length) : null
}

// --- Landing policy for a fix ---------------------------------------------

/**
 * ⚠ LANDING POLICY -- THE ONE PLACE TO CHANGE IT.
 *
 * Whether an agent that fixed something may merge it into the main branch by
 * itself is the owner's call, and it HAS been made -- do not read this block
 * as still open. Source: Boss, Telegram message 4404, 2026-08-28, answering
 * the choice with a single letter, "A" = free rein. The fixer commits and
 * lands on its own and does not wait for a review, consistent with the rule
 * that a single reviewer must never become the fleet's bottleneck (CLAUDE.md,
 * 2026-08-25).
 *
 * The green suite is what replaces the review here, so the two halves are NOT
 * separable: "land it yourself" only holds together with the full-suite +
 * tsc gate stated in the fix prompt above this block.
 *
 * Changing the policy again is a REPLACEMENT of this array, nothing else --
 * no route and no test encodes it anywhere but here. The ONE thing that must
 * be changed WITH it is the sentence the picker shows the user
 * ('approvals.verify.mode_fix_hint' in web/lang/hu.js and en.js): a promise on
 * screen that no longer matches what the agent does is worse than no promise.
 */
export const FIX_LANDING_POLICY: readonly string[] = [
  `LANDOLAS: szabad kezed van. Ha a javitas kesz es a TELJES teszt-suite + a tsc ZOLD, akkor COMMITOLD`,
  `es LANDOLD a fo agba (main) onalloan -- nem kell review-ra varnod, es nem kell megvarnod, hogy a`,
  `tulajdonos ra boljinstson. Ha barmelyik nem zold, NE landolj: az mar nem kesz munka.`,
  `Dolgozz izolalt worktree-ben (flotta-szabaly, ez tovabbra is all), es ha van a jovahagyashoz kotheto`,
  `kanban kartya, ird vissza ra, MIT javitottal es mi a commit azonositoja.`,
]

/**
 * The run must not end on a promise.
 *
 * Measured, 2026-09-30 (approval fa6cd5fc, card #446): the code-bridge
 * executor worked 28 minutes (62 turns), committed the fix with a green suite,
 * then ended its run with "the landing waits for CI in the background, I will
 * report when it is merged". A finished headless run cannot wake itself, so
 * nothing landed, verify-result was never posted, and the owner watched the
 * hourglass spin on a task that was done. The sweep's 6 reminders met the same
 * dead end. Two earlier verify tasks (644a30af, 616ff770) timed out the same way.
 *
 * So the prompt says it out loud: the report goes out BEFORE the run ends, and
 * waiting on CI is done in the foreground, not promised.
 */
export const RUN_TO_COMPLETION: readonly string[] = [
  `A FUTAS NEM ERHET VEGET IGERETTEL: amint a vegen visszaadod a valaszt, a futasod LEZARUL, es magatol`,
  `sosem ebredsz fel ("a hatterben a CI-re var, majd jelzek" = soha nem jelzel). Ezert a landolast`,
  `(scripts/land-pr.sh) ELOTERBEN futtasd, es varj meg a "MERGE-ELVE" sorra (vagy a hibara); csak utana`,
  `kuldd el a lentebbi jelentest, es csak utana fejezd be a valaszodat. Ha a CI tul sokaig tart, kuldd el`,
  `a jelentest a tenyleges allapottal (mi landolt, mi var meg), de ne maradjon el.`,
]

// --- What the identifier in the description IS -----------------------------

/**
 * A bare 8-hex kanban id reads exactly like an abbreviated git commit, and a
 * verifier acted on that reading.
 *
 * Measured, 2026-09-06: an approval said "Kártya: ... (11da9dcb) -- várakozóba
 * került". The verifying agent searched `main` and every branch for commit
 * `11da9dcb`, found nothing, and reported the approval FAILED with "a commit
 * NEM létezik". The id was a kanban card (#223); the work it stood for was on
 * main all along, under a different commit. Nothing was broken except the
 * sentence -- and the false failure cost a full second review round.
 *
 * So the prompt says out loud what the number is, and that a missing git
 * object for it is NOT a finding. This is the project rule "csupasz hash vagy
 * azonosito magyarazat nelkul SOHA", applied to the text a machine writes for
 * another machine.
 *
 * Deliberately keyed off the DESCRIPTION, not off the category: the trap is a
 * hex token that looks like a commit, and any category can carry one. No
 * token, no hint -- an unconditional paragraph would be noise in the prompts
 * that never had the problem.
 */
export function descriptionMentionsCardId(actionDescription: string): boolean {
  return /\b[0-9a-f]{8}\b/i.test(actionDescription || '')
}

export const CARD_ID_HINT: readonly string[] = [
  `AZ AZONOSITOROL: a leirasban szereplo 8 jegyu hexa szam KANBAN-KARTYA azonosito, NEM git commit. Ha`,
  `commitkent keresed, nem fogod megtalalni -- es ez onmagaban NEM hiba, tehat ne jelentsd annak. A`,
  `kartyahoz tartozo commitot a kartya kommentjeibol vagy a fo ag naplojabol keresd (git log --grep), a`,
  `kartyat magat pedig a GET /api/kanban vegponton. Ha igy sem talalod meg, azt ird meg -- ne talalgasd.`,
  `A kartyat CSAK ezzel a 8 jegyu szammal keresd: a lentebbi curl-sorban allo hosszu UUID a JOVAHAGYAS`,
  `azonositoja, nem kartyae -- azt a kanbanon sosem fogod megtalalni, es a hianya NEM hiba.`,
]

/**
 * The UUID in the report curl is the APPROVAL id -- and nothing used to say so.
 *
 * Measured, 2026-09-20 (approval c6bcca8e…, card #335 / 3a0f62fa): the verifier
 * took the only full-length identifier it could see -- the approval UUID out of
 * the curl line -- looked it up on /api/kanban, did not find it, and reported
 * the approval FAILED with "a megadott kártya azonosító a rendszerben nem
 * létezik". The card existed, in `waiting`, with its work landed on main. A
 * second false failure of the same shape as the 2026-09-06 commit-vs-card one,
 * from the opposite direction: there the card id was read as a commit, here the
 * approval id was read as a card.
 *
 * Unconditional, unlike CARD_ID_HINT: every prompt carries the UUID, so every
 * prompt carries the trap -- there is no description to key it off.
 */
export const APPROVAL_ID_NOTE: readonly string[] = [
  `A fenti URL-ben szereplo UUID a JOVAHAGYAS azonositoja -- NEM kanban-kartya es NEM git commit. Csak a`,
  `jelentes visszakuldesere valo; ne keresd a kanbanon, es a "nem talalom" NEM ellenorzesi hiba.`,
]

// --- Prompts ---------------------------------------------------------------

export interface VerificationPromptInput {
  mode: VerificationMode
  approvalId: string
  category: string
  actionDescription: string
  /** The id the agent must report back under -- a plain agent name or `code:<alias>`. */
  agent: string
  ownerName: string
  /** Absolute path to store/.dashboard-token AS THE EXECUTOR SEES IT. */
  tokenPath: string
  /** Dashboard base URL (port comes from config, never hardcoded). */
  baseUrl: string
}

function reportBlock(i: VerificationPromptInput, passMeaning: string, failMeaning: string): string[] {
  return [
    ...RUN_TO_COMPLETION,
    ``,
    `Amikor kesz vagy, jelentsd vissza az eredmenyt EZZEL a hivassal (KOTELEZO, ne csak inter-agent uzenettel):`,
    `curl -s -X POST ${i.baseUrl}/api/approvals/${i.approvalId}/verify-result \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "Authorization: Bearer $(cat ${i.tokenPath})" \\`,
    `  -d '{"agent":"${i.agent}","status":"pass","report":"rovid osszefoglalo"}'`,
    ``,
    ...APPROVAL_ID_NOTE,
    ``,
    `status "pass" = ${passMeaning}; status "fail" = ${failMeaning}. A report mezoben RÖVIDEN (max nehany`,
    `mondat) indokold.`,
  ]
}

export function buildVerificationPrompt(input: VerificationPromptInput): string {
  const head = [
    input.mode === 'fix'
      ? `Javitasi feladat (${input.ownerName} osztotta ki a Jovahagyasok oldalrol): egy ellenorzes hibat talalt ebben a fuggo jovahagyasban -- javitsd ki.`
      : `Ellenorzesi feladat (${input.ownerName} kerte, jovahagyas elott): nezd at ezt a fuggo jovahagyast alaposan.`,
    `Kategoria: ${input.category}`,
    `Leiras: ${input.actionDescription}`,
    ``,
    // Both modes get it: the fixer chasing a non-existent commit wastes the
    // same round the verifier did, and it is the one holding a write permission.
    ...(descriptionMentionsCardId(input.actionDescription) ? [...CARD_ID_HINT, ``] : []),
  ]

  if (input.mode === 'fix') {
    return [
      ...head,
      `EZ EGY JAVITASI FELADAT, nem ellenorzes: kodot IRHATSZ. Amit viszont most sem szabad: az ELO rendszer`,
      `allapotat modositani -- nincs jelszo-, felhasznalo-, agens- vagy beallitas-valtoztatas, nincs elo`,
      `levelkuldes, nincs szolgaltatas-ujrainditas, nincs torles, es semmi ami a repon kivul ir fajlt.`,
      `Egy "csak kiprobalom" hivas itt valodi kart okoz: 2026-08-24-en egy ilyen proba atallitotta a dashboard`,
      `jelszavat es kileptette a tulajdonost.`,
      ``,
      `IZOLALT MUNKAKONYVTAR: ne az elo checkoutban dolgozz, hanem sajat git worktree-ben/agon -- masik agens`,
      `commitolatlan munkaja allhat ott, es a felulirasa nema adatvesztes.`,
      ``,
      REGRESSION_TEST_DISPATCH_HU,
      ``,
      NO_FREEZE_DISPATCH_HU,
      ``,
      NO_DELETE_ON_MOVE_DISPATCH_HU,
      ``,
      NO_FILE_SEND_DISPATCH_HU,
      ``,
      DISPATCHER_DECIDES_DISPATCH_HU,
      ``,
      `A VEGEN KOTELEZO a TELJES teszt-suite (npx vitest run) es a tipusellenorzes (npx tsc --noEmit).`,
      `Ha barmelyik nem zold, az NEM kesz munka: akkor "fail"-t jelents, es ird meg, mi bukik.`,
      ``,
      ...FIX_LANDING_POLICY,
      ``,
      ...reportBlock(
        input,
        'megjavitottad, a teljes teszt-suite zold',
        'nem tudtad megjavitani -- a report mezoben KONKRETAN miert (mi bukik, hol akadtal el)',
      ),
    ].join('\n')
  }

  return [
    ...head,
    `EZ EGY CSAK-OLVASO ELLENORZES. Amit szabad: git log/git show/git diff a relevans commitra, a forrasfajlok`,
    `olvasasa es keresese, a tesztek futtatasa IZOLALT checkoutban, es olvaso (GET) API-hivas a dashboardon.`,
    `TILOS barmilyen allapotvaltoztato hivas az ELO rendszeren: nincs POST/PUT/PATCH/DELETE (az egyetlen kivetel a`,
    `lentebbi verify-result jelentes), nincs jelszo-, felhasznalo-, agens-, beallitas- vagy kartya-modositas, nincs`,
    `elo levelkuldes, nincs szolgaltatas-ujrainditas es nincs semmi, ami fajlt ir a repon kivul. Egy "csak kiprobalom"`,
    `hivas itt valodi kart okoz: 2026-08-24-en egy ilyen proba atallitotta a dashboard jelszavat es kileptette a Bosst.`,
    `Ha a valtoztatas UI-t erint, a fajlokban keresve igazold, hogy az elem tenyleg megvan -- ne kattintsd vegig elesben.`,
    `Ha az ellenorzeshez elkerulhetetlen lenne egy iro hivas, NE tedd meg: ird le a jelentesben, hogy mit nem tudtal`,
    `igy ellenorizni.`,
    ``,
    ...reportBlock(
      input,
      'minden rendben',
      'problemat talaltal -- konkretan mit talaltal hibasnak',
    ),
  ].join('\n')
}

// --- The reminder ----------------------------------------------------------

/**
 * The reminder carries the WHOLE task again, not just the approval id.
 *
 * Measured, 2026-09-29 (approvals 7df7d89e, e606e379, 115de717, 67fca7f5 --
 * card #381 among them): four fix tasks reached lackor3 while it was mid-turn
 * on another card. Claude Code absorbed them into that turn, and three minutes
 * later the session was restarted (its agent config changed) before it got to
 * them, so the fresh session had never seen them. The sweep's reminder arrived
 * as designed -- and said only "you got a task for approval <id>, report it".
 * With nothing to act on, the agent reported every one as "never received,
 * checked nothing". The repeat exists precisely for "it was working and lost
 * the task" (approval-verification-sweep.ts), so a reminder that cannot
 * restore the task defeats its own purpose.
 *
 * Two more things the old text got wrong:
 *  - it told EVERY row "az ellenorzes CSAK-OLVASO", fix rows included, so a
 *    fixer was reminded that it may not write. The body is now the mode's own
 *    prompt, and each mode carries its own limits.
 *  - a reminder can reach the agent AFTER it already reported: it waits in the
 *    inbox while the agent is busy doing that very task. Carrying the task
 *    makes a re-run tempting, and for a fix that is the same change applied
 *    twice -- so the first instruction is a read-only look at the row.
 */
export function buildVerificationReminder(input: VerificationPromptInput): string {
  const kind = input.mode === 'fix' ? 'javitasi' : 'ellenorzesi'
  return [
    `Emlekezteto: kaptal egy ${kind} feladatot (jovahagyas ${input.approvalId}), es a rendszer meg nem latta a jelentesedet.`,
    ``,
    `ELOSZOR nezd meg, nyitott-e meg -- ez egy olvaso (GET) hivas:`,
    `curl -s ${input.baseUrl}/api/approvals/${input.approvalId} -H "Authorization: Bearer $(cat ${input.tokenPath})"`,
    `A valasz "verifications" listajaban a te sorod (agent: "${input.agent}") "status" mezoje: ha mar NEM "pending",`,
    `a jelentesed beert, es NINCS teendod -- ne csinald meg ujra.`,
    ``,
    `Ha meg "pending": a feladatot lent TELJES egeszeben megismetlem, mert lehet, hogy az eredeti nem maradt meg`,
    `nalad (ujraindulas, tomorites, vagy munka kozben erkezett es elsikkadt). Ha mar elvegezted, csak a jelentest`,
    `kuldd el; ha nem, most vegezd el.`,
    `Egy panelben leirt valasz NEM szamit jelentesnek -- a rendszer csak a lenti verify-result hivast latja.`,
    `Ha nem tudod elvegezni (modell-hiba, nincs hozzaferes, barmi), akkor is jelentsd: status "fail", a report mezoben egy mondatban miert.`,
    `Ha hamarosan nem erkezik jelentes, a rendszer "nem valaszolt"-kent zarja le ezt a sort.`,
    ``,
    `----- A FELADAT (valtozatlanul) -----`,
    buildVerificationPrompt(input),
  ].join('\n')
}
