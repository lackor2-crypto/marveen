import { randomUUID } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT, MAIN_AGENT_ID, WEB_PORT, APP_LANG, currentOwnerName } from '../../config.js'
import {
  createApproval, getApproval, approvedKanbanDoneFingerprint, resolveApproval, listApprovals, expireTimedOutApprovals,
  createAgentMessage, moveKanbanCard, getKanbanCard, addKanbanComment,
  createOrResetApprovalVerification, listApprovalVerifications, resolveApprovalVerification,
  cancelPendingVerifications, deletePendingApprovalVerifications,
  listPendingApprovals, updateApprovalDescription, markApprovalDecisionUndone,
  type Approval,
} from '../../db.js'
import { logger } from '../../logger.js'
import { loadAutonomyConfig, effectiveLevel } from '../../autonomy.js'
import { readBody, json } from '../http-helpers.js'
import { agentDir, listAgentNames, readAgentDisplayName } from '../agent-config.js'
import { currentBotName } from '../../config.js'
import { startAgentProcess, isAgentRunning, sessionExistsOnHost } from '../agent-process.js'
import { isMainChannelsAgent, MAIN_CHANNELS_SESSION } from '../main-agent.js'
import { agentNotLiveReason } from '../agent-live-gate-runner.js'
import { notLiveText } from '../../agent-live-gate.js'
import { ol } from '../../owner-lang.js'
import { listKanbanCards } from '../../db.js'
import { similarCardsBeforeClose, approvalCardId, payloadCardId } from '../../kanban-related.js'
import {
  parseVerificationMode, buildVerificationPrompt,
  isCodeBridgeAgent, codeBridgeProjectOf,
  type VerificationMode,
} from '../../approval-verification-dispatch.js'
import { NO_RESPONSE_NOT_WAITING } from '../../approval-verification-sweep.js'
import { enqueueCodeTask, getCodeSession, listCodeTasks, cancelCodeTask, requestStopCodeTask } from '../code-bridge-store.js'
import { codeBridgeEnabled } from '../code-bridge-switch.js'
import type { RouteContext } from './types.js'
import { fireCodeSessionCloseNotice } from '../code-session-close-notice.js'
import { applyVerificationFinding, AUTO_TESTING_MARKER } from '../approval-finding.js'

const AUTONOMY_CONFIG_PATH = join(PROJECT_ROOT, 'store', 'autonomy-config.json')

interface AutonomyCategory {
  key: string
  timeout_minutes?: number | null
}

interface AutonomyConfig {
  categories: AutonomyCategory[]
}

function getTimeoutAt(category: string): number | null {
  try {
    if (!existsSync(AUTONOMY_CONFIG_PATH)) return null
    const config = JSON.parse(readFileSync(AUTONOMY_CONFIG_PATH, 'utf-8')) as AutonomyConfig
    const cat = config.categories.find(c => c.key === category)
    if (!cat || cat.timeout_minutes == null) return null
    return Math.floor(Date.now() / 1000) + cat.timeout_minutes * 60
  } catch {
    return null
  }
}

// Boss, 2026-08-27 (Telegram 593): "a jovoben soha ne kelljen ilyet csinalni
// hogy brmit jova kelljen hagyni nekem. csak mert a marveen t modositom.
// akarmelyik agenttel."
//
// The autonomy levels used to be advice only: they were written into every
// agent's CLAUDE.md and nothing checked them here, so an agent that had not
// re-read its file -- or was simply being careful -- still filed a request and
// the owner still got pinged. That is precisely the friction he asked to be
// rid of. So the level is now ENFORCED at the point the request arrives: if
// this agent already stands at level 3 for this category, the request is
// created AND resolved in the same breath, and nobody is woken up.
//
// It is created rather than rejected outright so the action still leaves a row
// in the approvals list -- resolved_by 'autonomy' says who decided and why. An
// unreadable config grants nothing: the request goes to the owner as before.
function autonomyGrantsCategory(agentId: string, category: string): { granted: boolean; level: number } {
  try {
    const config = loadAutonomyConfig()
    const cat = config.categories.find(c => c.key === category)
    if (!cat) return { granted: false, level: 0 }
    const level = effectiveLevel(cat, agentId, config)
    return { granted: level >= 3, level }
  } catch {
    return { granted: false, level: 0 }
  }
}

function notifyMainAgent(approval: Approval): void {
  try {
    const content = [
      `[APPROVAL_REQUEST]`,
      `id=${approval.id}`,
      `agent=${approval.agent_id}`,
      `category=${approval.category}`,
      `action=${approval.action_description}`,
      `timeout_at=${approval.timeout_at ?? 'null'}`,
    ].join(' ')
    // #1008: approving is the main agent's role; it is never handed to a
    // stand-in (which may be the requester itself). The owner sees it anyway.
    createAgentMessage('system', MAIN_AGENT_ID, content, null, null, false, { redirect: false })
  } catch (err) {
    // Non-fatal: the approval is created regardless; main-agent notification is best-effort
    logger.warn({ err, approvalId: approval.id }, 'Failed to notify main agent of approval request')
  }
}

// Push the decision straight to the agent that asked -- Boss 2026-08-05: a
// rejection with no reason left the requester (usually this same main agent)
// with nothing to act on except polling and guessing. The requester is
// notified regardless of who resolved it (self-notify when agent_id ==
// MAIN_AGENT_ID is harmless and keeps this one code path for every case).
function notifyRequester(approval: Approval): void {
  try {
    const content = [
      `[APPROVAL_RESOLVED]`,
      `id=${approval.id}`,
      `status=${approval.status}`,
      `category=${approval.category}`,
      `resolved_by=${approval.resolved_by ?? 'unknown'}`,
      `reason=${approval.resolution_reason ?? ''}`,
    ].join(' ')
    createAgentMessage('system', approval.agent_id, content, null, null, false, { redirect: false })
  } catch (err) {
    logger.warn({ err, approvalId: approval.id }, 'Failed to notify requester of approval resolution')
  }
}

// The kanban card an approval is about. Shared by the PATCH resolve handler
// (moves the card to done), the verify-result handler (posts the finding as a
// comment) and the verification sweep. It MUST be the same answer the pairing
// uses (approvalCardId): before 2026-09-24 this accepted only
// {"kanban_card_id": ...}, so an approval with a bare id or {"card_id": ...}
// payload was paired with its card (and counted as its open request) but on
// approve the card stayed in waiting -- three of them on the live board.
// No linked card just means "no linked card", never an error worth surfacing.
export function kanbanCardIdFromApproval(approval: Approval): string | null {
  return approvalCardId(approval.action_payload, approval.action_description || '')
}

/**
 * The invariant itself, checked as a whole rather than trusted event by event.
 *
 * The raising and withdrawing halves above hang off the two HTTP routes, so
 * anything that moves a card by another path leaves the counts drifting --
 * and there IS such a path: the stuck-task watchdog moves cards straight
 * through the db layer (markScheduledTaskKanbanWaiting). Old rows created
 * before either half existed drift the same way; the live board had four of
 * them when this was written.
 *
 * So once a minute both directions are re-established from the actual state:
 *   - a waiting card with no open request gets one raised,
 *   - an open `kanban_done` request whose card is no longer waiting (or no
 *     longer exists) is closed as `timeout`, never as a verdict.
 * Everything it does is logged, and it never touches other categories.
 */
export function reconcileWaitingApprovals(): { raised: number; withdrawn: number } {
  let raised = 0
  let withdrawn = 0
  try {
    const cards = listKanbanCards()
    // ONE read of the open requests for the whole pass: asking per card re-read the table once per waiting
    // card (N+1), a measured 600+ ms event-loop stall on the live board (stall sampler, #897 follow-up).
    const openOnes = listPendingApprovals()
    for (const card of cards) {
      if (card.status !== 'waiting') continue
      if (matchPendingForCard(openOnes, card.id)) continue
      if (ensureApprovalForWaitingCard(card.id, 'reconcile')) raised++
    }
    const byId = new Map(cards.map(c => [c.id, c]))
    for (const pending of listPendingApprovals()) {
      if (pending.category !== 'kanban_done') continue
      const cardId = approvalCardId(pending.action_payload, pending.action_description)
      if (!cardId) continue
      // Prefix tolerance, same as pendingApprovalForCard: descriptions carry an
      // 8-hex short id while the card row holds the full one.
      const card = byId.get(cardId)
        || cards.find(c => c.id.startsWith(cardId) || cardId.startsWith(c.id))
      if (card && card.status === 'waiting') continue
      const hol = card ? `a(z) "${card.status}" oszlopban van` : 'már nem létezik'
      const ok = resolveApproval(
        pending.id, 'withdrawn', MAIN_AGENT_ID, null,
        `A kérés tárgya nem várakozik döntésre: a kártya ${hol}. Az egyeztetés vonta vissza `
        + 'automatikusan, nem a tulajdonos döntése és nem is időbeli lejárat -- ha a munka ismét '
        + 'várakozóba kerül, új kérés keletkezik.',
      )
      if (ok) withdrawn++
    }
    if (raised || withdrawn) {
      logger.info({ raised, withdrawn }, 'Waiting/approval invariant reconciled')
    }
  } catch (err) {
    // Bookkeeping only: never let this take the sweeper (or the process) down.
    logger.warn({ err }, 'Waiting/approval reconcile failed')
  }
  return { raised, withdrawn }
}

export function startApprovalTimeoutSweeper(): NodeJS.Timeout {
  return setInterval(() => {
    try {
      const expired = expireTimedOutApprovals()
      if (expired > 0) logger.info({ expired }, 'Approval timeout sweep: expired pending approvals')
      // Same tick, same cheap SQLite reads: keep the waiting column and the
      // approvals list numerically identical, whatever moved the cards.
      reconcileWaitingApprovals()
    } catch (err) {
      logger.warn({ err }, 'Approval timeout sweep failed')
    }
  }, 60_000)
}

/** The pending approval already open for this card, if there is one. */
/**
 * #430 -- undo an accidental approval (Boss, 2026-09-27: "véletlenül rányomtam
 * egy kártyának, hogy jóváhagyás ... nem tudom visszaállítani ... egy
 * visszagomb a jóváhagyásokban mindenféleképpen kell").
 *
 * Only an approved `kanban_done` decision can be taken back, because only its
 * effect is reversible: the card moved to done and can move back. Every other
 * category may already have acted (an email sent, a file written), and a
 * button that pretended to undo that would lie.
 *
 * Only the LATEST approved request of a card counts, and only while the card
 * is still in done and not archived: once it has moved on, "undo" would drag
 * it back from wherever someone put it since.
 */
export type ApprovalUndoBlock = 'not_found' | 'not_approved' | 'not_kanban' | 'no_card' | 'card_not_done' | 'not_latest'

// The newest resolved_at per card over one pool, built ONCE per pool array. The list endpoint asks about up to 100 rows against
// a pool of 500; re-deriving each pool row's card id (JSON.parse + regexes) for every asked row was 50 000 parses, a ~0.7 s freeze.
const latestResolvedByPool = new WeakMap<Approval[], Map<string, number>>()
function latestResolvedIndex(pool: Approval[]): Map<string, number> {
  let idx = latestResolvedByPool.get(pool)
  if (!idx) {
    idx = new Map()
    for (const o of pool) {
      if (o.status !== 'approved' || o.category !== 'kanban_done') continue
      const c = kanbanCardIdFromApproval(o)
      if (!c) continue
      const at = o.resolved_at ?? 0
      if (at > (idx.get(c) ?? -Infinity)) idx.set(c, at)
    }
    latestResolvedByPool.set(pool, idx)
  }
  return idx
}

// #943: the 500-row pool (SELECT * incl. big descriptions, ~1 MB) used to be rebuilt on EVERY GET /api/approvals --
// even for a pending-only list -- blocking the event loop 0.5-3 s on a loaded machine (stall sample 2026-11-20 12:16).
// It is now kept until an approved kanban_done row appears, disappears or is re-decided; the same array object
// is returned, so the per-pool WeakMap index below is reused too.
let approvedPoolCache: { fp: string; pool: Approval[] } | null = null
export function approvedKanbanDonePool(): Approval[] {
  const fp = approvedKanbanDoneFingerprint()
  if (approvedPoolCache && approvedPoolCache.fp === fp) return approvedPoolCache.pool
  const pool = listApprovals({ category: 'kanban_done', status: 'approved', limit: 500 })
  approvedPoolCache = { fp, pool }
  return pool
}
export function _resetApprovedPoolCacheForTest(): void { approvedPoolCache = null }

export function approvalUndoBlock(approval: Approval | undefined, all?: Approval[]): ApprovalUndoBlock | null {
  if (!approval) return 'not_found'
  if (approval.category !== 'kanban_done') return 'not_kanban'
  if (approval.status !== 'approved') return 'not_approved'
  const cardId = kanbanCardIdFromApproval(approval)
  const card = cardId ? getKanbanCard(cardId) : undefined
  if (!card) return 'no_card'
  if (card.status !== 'done' || card.archived_at) return 'card_not_done'
  const pool = all ?? approvedKanbanDonePool()
  // Same rule as before: a different approved kanban_done row of the card resolved strictly later (the row itself never is).
  const newer = (latestResolvedIndex(pool).get(cardId as string) ?? -Infinity) > (approval.resolved_at ?? 0)
  return newer ? 'not_latest' : null
}

export function undoApprovedDecision(
  id: string, actor: string,
): { ok: true; approval: Approval; reopened: Approval | null } | { ok: false; block: ApprovalUndoBlock } {
  const approval = getApproval(id)
  const block = approvalUndoBlock(approval)
  if (block || !approval) return { ok: false, block: block ?? 'not_found' }
  const card = getKanbanCard(kanbanCardIdFromApproval(approval)!)!
  const when = approval.resolved_at
    ? new Date(approval.resolved_at * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
    : '?'
  const reason = `Visszavonva: a ${when} jóváhagyást (${approval.resolved_by || '?'}) ${actor} visszavonta, `
    + 'a kártya visszakerült a várakozóba, és új jóváhagyás-kérés nyílt rá.'
  if (!markApprovalDecisionUndone(approval.id, actor, reason)) return { ok: false, block: 'not_approved' }
  moveKanbanCard(card.id, 'waiting', card.sort_order, actor)
  // Same text as the request that was taken back: the verification context
  // (what was built, which PR) must not be lost to the default wording.
  const reopened = ensureApprovalForWaitingCard(card.id, approval.agent_id, approval.action_description)
  try {
    addKanbanComment(card.id, actor, `↩️ Jóváhagyás visszavonva: a kártya a Kész oszlopból visszakerült a várakozóba, új jóváhagyás-kérés nyílt rá${reopened ? ` (${reopened.id.slice(0, 8)})` : ''}.`)
  } catch (err) {
    logger.warn({ err, cardId: card.id }, 'Failed to post approval undo as a kanban comment')
  }
  logger.info({ id, cardId: card.id, actor, reopened: reopened?.id }, 'Approval decision undone')
  return { ok: true, approval: getApproval(id)!, reopened }
}

export function matchPendingForCard(pending: Approval[], cardId: string): Approval | undefined {
  return pending.find(a => {
    const id = approvalCardId(a.action_payload, a.action_description)
    return id != null && (id === cardId || cardId.startsWith(id) || id.startsWith(cardId))
  })
}

export function pendingApprovalForCard(cardId: string): Approval | undefined {
  return matchPendingForCard(listPendingApprovals(), cardId)
}

/**
 * How the card names ITSELF in an approval that a machine wrote.
 *
 * The old wording was `Kártya: <cím> (11da9dcb)`. A bare 8-hex token reads
 * exactly like an abbreviated git commit, and on 2026-09-06 a verifying agent
 * read it that way: it searched the main branch and every other branch for
 * commit `11da9dcb`, found nothing, and reported the approval FAILED --
 * "a commit NEM létezik". It was a kanban card id (#223), and the work it
 * stood for had been on main for hours under a different commit. The code was
 * fine; the sentence was not, and the false failure cost a second review round
 * plus a fix dispatch.
 *
 * So the identifier says what it IS, in the sentence that carries it. Same
 * project rule as in agent messages: "Csupasz hash vagy azonosito magyarazat
 * nelkul SOHA."
 *
 * `seq` is optional on the card, and a missing one is NOT printed as `#undefined`
 * -- an absent running number means "this row has none", not "number unknown",
 * and inventing either would be worse than leaving it out.
 */
export function autoApprovalCardLabel(card: { id: string; seq?: number; title: string }): string {
  const seq = typeof card.seq === 'number' ? `#${card.seq} ` : ''
  return `Kártya ${seq}(kanban-azonosító: ${card.id}, nem git commit): ${card.title}`
}

/**
 * Raise the approval that a card entering `waiting` implies.
 *
 * Boss, 2026-08-11: "ha mar egyszer bekerult a varakozo kanban dobozba akkor
 * mar bent kellene lennie a jovairasokban!!! az hogy betesz barki barmit a
 * varakozoba, az valtja ki hogy a jovairasba is bekeruljon!" -- and he is
 * right about the semantics too: a card may only enter waiting once the work
 * on it is finished. `waiting` therefore MEANS "done, awaiting Boss", and a
 * waiting card with nobody being asked is a card parked in silence.
 *
 * The audit found four of those on the live board, which is what a
 * separate-step design produces: the move and the request were two actions,
 * and the second one is the one that gets forgotten. So the move raises it
 * itself, from the dashboard drag just as much as from the API.
 *
 * Idempotent on purpose -- a card dragged out of waiting and back must not
 * stack up requests, and an agent that afterwards files its own properly
 * written request updates this one rather than adding a second.
 */
export function ensureApprovalForWaitingCard(
  cardId: string, actor?: string | null, descriptionOverride?: string | null,
): Approval | null {
  try {
    if (pendingApprovalForCard(cardId)) return null
    const card = getKanbanCard(cardId)
    if (!card) return null
    const requester = (actor || card.assignee || MAIN_AGENT_ID).trim()
    // The default text states that the work is finished, because that is what a
    // card entering waiting normally means. One caller parks a card in waiting
    // for the opposite reason -- a scheduled task that may be STUCK -- and must
    // not have that claim written in its name, so it passes its own wording.
    const approval = createApproval({
      id: randomUUID(),
      agent_id: requester,
      category: 'kanban_done',
      action_description: descriptionOverride?.trim()
        || `${autoApprovalCardLabel(card)} -- várakozóba került, tehát a munka elkészült rajta. `
        + AUTO_TESTING_MARKER
        + `a felelős ágens egészítse ki, mielőtt ${currentOwnerName()} dönt.`,
      action_payload: JSON.stringify({ kanban_card_id: card.id }),
      timeout_at: getTimeoutAt('kanban_done'),
    })
    notifyMainAgent(approval)
    logger.info({ cardId, requester, approvalId: approval.id }, 'Approval auto-raised for card entering waiting')
    return approval
  } catch (err) {
    // Non-fatal: the move itself already succeeded and must not be undone by a
    // bookkeeping failure. The kanban-audit sweep catches what slips through.
    logger.warn({ err, cardId }, 'Failed to auto-raise approval for waiting card')
    return null
  }
}

/**
 * The other half of the same invariant: a card that LEAVES waiting must not
 * leave an open request standing behind it.
 *
 * Boss, 2026-08-16: "a jovahagyasok menupont alatt 19 van soron ami jovahagyasra
 * var. de a kanban ban a varakozoban pedig kevesebb van. ennek a kettonek
 * pontosan ugyanannak a szamnak kellene lennie." He is right, and until now the
 * mechanism only had an entering side -- so pulling a card back to in_progress
 * left its request pending forever. That is exactly what the audit kept
 * reporting as orphans, and what made the two counts drift apart.
 *
 * Resolved as `timeout`, deliberately not `rejected`: Boss did not judge the
 * work, the card simply went back to being worked on. `rejected` would land in
 * the red "elutasitva" column and imply a verdict nobody gave. The reason line
 * says which column it moved to, so the history stays readable.
 *
 * Only the auto-raised `kanban_done` request is touched. A pending request of
 * any other category that happens to mention the same card belongs to somebody
 * else's workflow and is left alone.
 */
export function withdrawApprovalForCardLeavingWaiting(
  cardId: string, newStatus: string, actor?: string | null,
): boolean {
  try {
    const pending = pendingApprovalForCard(cardId)
    if (!pending || pending.category !== 'kanban_done') return false
    const resolvedBy = (actor || MAIN_AGENT_ID).trim()
    const ok = resolveApproval(
      pending.id, 'withdrawn', resolvedBy, null,
      `A kártya átkerült a(z) "${newStatus}" oszlopba, tehát már nem várakozik döntésre. `
      + 'A kérést a mozgatás vonta vissza automatikusan, nem a tulajdonos döntése és nem is időbeli '
      + 'lejárat -- ha a munka később ismét várakozóba kerül, új kérés keletkezik.',
    )
    if (ok) {
      logger.info({ cardId, newStatus, approvalId: pending.id },
        'Approval withdrawn for card leaving waiting')
    }
    // A kartya elhagyta a varakozot -- innentol senki ne dolgozzon rajta
    // tovabb. Akkor is lezarjuk, ha a visszavonas maga nem sikerult: a futo
    // ellenorzesek attol meg feleslegesek.
    stopVerificationsForApproval(pending.id, `card_left_waiting:${newStatus}`)
    return ok
  } catch (err) {
    // Non-fatal for the same reason as the raising side: the move already
    // succeeded and must not be undone by bookkeeping.
    logger.warn({ err, cardId }, 'Failed to withdraw approval for card leaving waiting')
    return false
  }
}


export interface VerifyCancelResult {
  /** Pending review rows taken off the approval (the hourglass and the "handed to whom" line disappear). */
  removed: number
  /** Queued VS Code tasks called off: these no longer hold the executor. */
  cancelledTasks: number
  /** VS Code tasks already RUNNING: asked to stop -- the worker kills claude.exe on its next heartbeat
   *  (within about a minute), and whatever it still reports is filed as cancelled. */
  runningTasks: number
}

/**
 * Boss (TG 10319, #774): "visszavonom a munkat ... lenullaz". Takes back every review still running
 * on this approval: the pending rows are deleted, and the queued VS Code tasks behind them are
 * cancelled so the executor is free for other work. A task that is already running is asked to
 * stop (requestStopCodeTask): the worker kills the CLI on its next heartbeat, and the count is
 * reported, not hidden.
 */
export function cancelVerificationsForApproval(approvalId: string): VerifyCancelResult {
  const rows = deletePendingApprovalVerifications(approvalId)
  let cancelledTasks = 0
  let runningTasks = 0
  for (const row of rows) {
    const project = codeBridgeProjectOf(row.agent)
    if (project === null) continue
    // The task carries the approval id in its prompt (buildVerificationPrompt) and was queued by the dashboard for this agent.
    const mine = listCodeTasks({ project, limit: 200, promptIncludes: approvalId, origin: 'dashboard' })
      .filter((t) => t.status === 'queued' || t.status === 'running')
    for (const t of mine) {
      if (t.status === 'running') { if (requestStopCodeTask(t.id)) runningTasks++; continue }
      cancelCodeTask(t.id)
      cancelledTasks++
    }
  }
  return { removed: rows.length, cancelledTasks, runningTasks }
}

/**
 * Leallitja az OSSZES meg futo ellenorzest ezen a jovahagyason.
 *
 * Boss, 2026-09-07: "amikor egy kartya a kesz be kerul akkor onnantol mar ne
 * futtason semmit sem az ingyenes sem. ... ha mar kikerult onnan attol a
 * pillanattol ne kezdjen bele semmibe sem."
 *
 * A sopres 30 masodpercenkent ut -- az "attol a pillanattol" ennel pontosabb,
 * ezert a kartya-mozgatas es a dontes maga is meghivja ezt. A ketto nem
 * duplikalja egymast: a lezaras `status = 'pending'` feltetelre megy, tehat a
 * masodik hivas nulla sort erint, es egy MAR BEJELENTETT pass/fail eredmenyt
 * soha nem ir felul.
 */
export function stopVerificationsForApproval(approvalId: string, why: string): number {
  try {
    const stopped = cancelPendingVerifications(approvalId, NO_RESPONSE_NOT_WAITING, Math.floor(Date.now() / 1000))
    if (stopped > 0) {
      logger.info({ approvalId, stopped, why }, 'Running verifications stopped -- the approval is no longer open for review')
    }
    return stopped
  } catch (err) {
    // Nem fatalis: a dontes/mozgatas mar megtortent, es egy konyveles-hiba nem
    // vonhatja vissza. A sopres a kovetkezo fordulóban ugyanezt lezarja.
    logger.warn({ err, approvalId }, 'Failed to stop running verifications')
    return 0
  }
}

/**
 * MIERT NEM INDULHAT ITT ELLENORZES. `null` = indulhat.
 *
 * Boss, 2026-09-07: "csak addig futtathat amig a varakozoban van a kartya".
 * A kapu tehat nem azt nezi, KI inditja (a tulajdonos valaszto-ablaka, egy
 * agens vagy egy szkript ugyanazt a vegpontot hivja), hanem azt, hogy a munka
 * MEG NYITVA all-e dontesre.
 *
 * A "nem latok oda" itt sem tiltas: ha a jovahagyashoz nem tartozik kartya,
 * vagy a kartyat nem talaljuk, nem talalunk ki tiltast -- csak azt allitjuk
 * meg, amirol MERTUK, hogy mar nem varakozik.
 */
export type VerifyBlockedReason = 'approval_closed' | 'card_not_waiting'

export function verificationDispatchBlockedReason(approval: Approval): VerifyBlockedReason | null {
  if (approval.status !== 'pending') return 'approval_closed'
  const cardId = kanbanCardIdFromApproval(approval)
  if (!cardId) return null
  let card
  try {
    card = getKanbanCard(cardId)
  } catch {
    return null
  }
  if (!card) return null
  return card.status === 'waiting' ? null : 'card_not_waiting'
}

/** A felhasznalonak szolo mondat, mindket nyelven (a felulet a `message`
 *  mezot mutatja, nem az `error` kodot -- user-is-not-a-programmer). */
const VERIFY_BLOCKED_TEXT: Record<VerifyBlockedReason, { hu: string; en: string }> = {
  approval_closed: {
    hu: 'Ez a jóváhagyás már le van zárva, ezért nem indítható rá új ellenőrzés. Ha mégis kell, a kártyát előbb vissza kell tenni a várakozó oszlopba.',
    en: 'This approval is already closed, so no new review can be started on it. If you still need one, move the card back to the waiting column first.',
  },
  card_not_waiting: {
    hu: 'A kártya nem a várakozó oszlopban áll, ezért nem indítható rá ellenőrzés. Ellenőrzést csak addig futtatunk, amíg a kártya döntésre vár.',
    en: 'The card is not in the waiting column, so no review can be started on it. Reviews only run while the card is waiting for a decision.',
  },
}

/**
 * Agents that already have a verification in flight ('pending') on this
 * approval. Starting one again silently RESETS the row and re-sends the task
 * (createOrResetApprovalVerification), which throws away someone else's running
 * work -- so the caller must confirm first (the "Mégis" / "Start anyway" button).
 */
export function busyVerificationAgents(approvalId: string, agents: string[]): string[] {
  const pending = new Set(
    listApprovalVerifications(approvalId).filter(v => v.status === 'pending').map(v => v.agent),
  )
  return agents.filter(a => pending.has(a))
}

const VERIFY_BUSY_TEXT = {
  hu: (list: string) => `Ezt már valaki csinálja: ${list}. Ha újraindítod, a most futó munka megszakad, és elölről indul.`,
  en: (list: string) => `Someone is already working on this: ${list}. If you start it again, the run in progress is dropped and starts over.`,
}

export function verifyBusyMessage(agents: string[]): string {
  const list = agents.join(', ')
  return APP_LANG === 'hu' ? VERIFY_BUSY_TEXT.hu(list) : VERIFY_BUSY_TEXT.en(list)
}

export function verifyBlockedMessage(reason: VerifyBlockedReason): string {
  return APP_LANG === 'hu' ? VERIFY_BLOCKED_TEXT[reason].hu : VERIFY_BLOCKED_TEXT[reason].en
}

/**
 * Map whatever the caller called itself to this install's canonical agent id.
 *
 * Accepts the id itself (unchanged), the main agent's display name, or any
 * sub-agent's display name. Anything unrecognised is returned as-is: a wrong
 * guess here would misfile the request, and an unknown name is more likely a
 * new agent than a typo.
 */
export function canonicalAgentId(raw: string): string {
  const value = raw.trim()
  if (!value) return value
  if (value === MAIN_AGENT_ID) return value
  if (value.toLowerCase() === currentBotName().toLowerCase()) return MAIN_AGENT_ID
  try {
    for (const name of listAgentNames()) {
      if (name === value) return name
      if (readAgentDisplayName(name).toLowerCase() === value.toLowerCase()) return name
    }
  } catch { /* agent listing unavailable -- fall through to the raw value */ }
  return value
}

/**
 * Who a verification task is sent "from". See the call sites for the why; kept
 * here so the dispatch path and the stale-verification sweep cannot drift apart.
 */
/** Where the executor reads the bearer token from, and which dashboard it
 *  reports to. The port comes from config -- a hardcoded 3420 breaks every
 *  install that runs on a different one (host-agnostic-development). */
export const VERIFY_TOKEN_PATH = join(PROJECT_ROOT, 'store', '.dashboard-token')
export const VERIFY_BASE_URL = `http://localhost:${WEB_PORT}`

export function verificationSender(targetAgent: string): string {
  return isMainChannelsAgent(targetAgent) ? 'system' : MAIN_AGENT_ID
}

export async function tryHandleApprovals(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx

  // POST /api/approvals -- create new approval request
  if (path === '/api/approvals' && method === 'POST') {
    let body: { agent_id?: unknown; category?: unknown; action_description?: unknown; action_payload?: unknown; noKanbanCard?: unknown; similar_reviewed?: unknown }
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }

    const { agent_id, category, action_description, action_payload, noKanbanCard } = body
    const similarReviewedRaw = body.similar_reviewed
    if (typeof agent_id !== 'string' || !agent_id.trim()) {
      json(res, { error: 'agent_id is required' }, 400)
      return true
    }
    // An agent that files a request under its PERSONA ("Marvin") instead of its
    // id ("lackor2-bot") splits its own history in two: the approvals list then
    // offers both as separate agents, and the verification dispatch -- which
    // addresses a real agent id -- cannot reach "Marvin" at all. Canonicalise on
    // the way in, so the id is the id no matter what the caller typed.
    const requesterId = canonicalAgentId(agent_id.trim())
    if (typeof category !== 'string' || !category.trim()) {
      json(res, { error: 'category is required' }, 400)
      return true
    }
    if (typeof action_description !== 'string' || !action_description.trim()) {
      json(res, { error: 'action_description is required' }, 400)
      return true
    }
    if (action_payload !== undefined && typeof action_payload !== 'string') {
      json(res, { error: 'action_payload must be a string (JSON) if provided' }, 400)
      return true
    }

    // Boss 2026-08-10 ("ne is jöhessen létre kártya nélkül"): every
    // approval must be traceable back to a kanban card, either via the
    // structured payload (kanban_done's own contract, see the
    // kanban-approval-workflow skill) or a bare 8-hex-char id somewhere in
    // the description (the fallback the dashboard's "Kártya megnyitása"
    // button now also scrapes for, web/app.js _approvalKanbanCardId).
    // A handful of approval categories genuinely have nothing to do with a
    // kanban card (e.g. an autonomy-level email/payment approval from the
    // CLAUDE.md Level 2 flow) -- those must pass `noKanbanCard: true`
    // explicitly rather than being silently exempted by category name,
    // so the choice is always a deliberate one, not a default.
    if (noKanbanCard !== true) {
      // Same answer as the pairing and the resolve path (approvalCardId):
      // a third, stricter parser here rejected payloads the others accept.
      const hasCardRef = approvalCardId(action_payload, action_description) !== null
      if (!hasCardRef) {
        json(res, {
          error: 'Ez a jóváhagyás-kérés nem hivatkozik kanban kártyára (se action_payload kártya-azonosítóval, se 8-jegyű azonosító a leírásban). ' +
            'Ha tényleg nincs kapcsolódó kártya (pl. email/fizetés jóváhagyás), küldd el "noKanbanCard": true mezővel is.',
        }, 400)
        return true
      }
    }

    // A card is not finished when its code is finished -- it is finished when the
    // BOARD says so, and that includes the cards next to it. Boss, 2026-08-11:
    // five cards were handed out as work, three of them were long done and
    // simply never moved or submitted. His instruction after that was blunt:
    // "kenyszeritsd ki hogy vegye eszre" -- a rule written in a skill had been
    // in place since 2026-08-05 and was still skipped, so this is the same
    // enforcement the create path already applies, moved to the moment a card
    // is declared done.
    //
    // The caller answers with `similar_reviewed`: the ids it looked at, or an
    // empty array meaning "checked, nothing else is covered by this work".
    const requestCardId = noKanbanCard === true ? null : approvalCardId(action_payload, action_description)

    if (noKanbanCard !== true) {
      // One listKanbanCards() call, not one per lookup: it also runs the
      // done-card auto-archive UPDATE, so each call is a write.
      const board = listKanbanCards().map(c => ({ id: c.id, seq: c.seq ?? null, title: c.title, status: c.status }))
      const similar = similarCardsBeforeClose(requestCardId, board, similarReviewedRaw)
      if (similar.length > 0) {
        json(res, {
          error: 'Mielőtt lezárod: nézd át a hasonló, MÉG NYITOTT kártyákat -- lehet hogy ezt a munkát már lefedi valamelyik, '
            + 'vagy részben lefedi. Mindegyikkel csinálj valamit: add fel jóváhagyásra, vagy fűzd hozzá kommentben mi készült el belőle. '
            + 'Aztán küldd újra a "similar_reviewed" mezővel: similar_reviewed: ["<id>", ...] az átnézettekkel, vagy [] ha egyik sem kapcsolódik.',
          similar,
        }, 400)
        return true
      }
    }

    // Moving a card to waiting now raises an approval by itself, so by the time
    // the responsible agent files its own -- with the description that actually
    // says what was built and how it was tested -- one is usually already open.
    // Update that row instead of adding a second: Boss decides about a piece of
    // work once, not twice, and two rows for one card is exactly the confusion
    // this whole mechanism exists to remove.
    if (requestCardId) {
      const existing = pendingApprovalForCard(requestCardId)
      if (existing) {
        // Only a payload that names a card may replace the stored one: an
        // unparseable or card-less payload over a good {"kanban_card_id"}
        // left the approval with no readable card, so approving it never
        // moved the card to done (2026-09-24).
        updateApprovalDescription(
          existing.id,
          action_description.trim(),
          payloadCardId(action_payload) ? (action_payload as string) : null,
        )
        const refreshed = getApproval(existing.id) ?? existing
        logger.info({ id: existing.id, agent_id, cardId: requestCardId }, 'Existing pending approval updated instead of duplicated')
        json(res, refreshed, 200)
        return true
      }
    }

    const id = randomUUID()
    const timeout_at = getTimeoutAt(category)
    const approval = createApproval({
      id,
      agent_id: requesterId,
      category: category.trim(),
      action_description: action_description.trim(),
      action_payload: typeof action_payload === 'string' ? action_payload : null,
      timeout_at,
    })

    const grant = autonomyGrantsCategory(requesterId, category.trim())
    if (grant.granted) {
      resolveApproval(
        id, 'approved', 'autonomy', null,
        `Az önállósági beállítás szerint a(z) "${category.trim()}" kategória ennél az ágensnél `
        + `${grant.level}. szinten van, tehát nem kell hozzá tulajdonosi jóváhagyás. `
        + 'Ez a dashboard Beállítások / Autonómia lapján megváltoztatható.',
      )
      const resolved = getApproval(id) ?? approval
      logger.info({ id, agent_id, category, level: grant.level }, 'Approval auto-approved by autonomy level')
      json(res, resolved, 201)
      return true
    }

    notifyMainAgent(approval)
    logger.info({ id, agent_id, category }, 'Approval request created')
    json(res, approval, 201)
    return true
  }

  // GET /api/approvals -- list with filters
  if (path === '/api/approvals' && method === 'GET') {
    const agent_id = url.searchParams.get('agent') ?? undefined
    const category = url.searchParams.get('category') ?? undefined
    const status = url.searchParams.get('status') ?? undefined
    const limitRaw = url.searchParams.get('limit')
    const limit = limitRaw ? Math.min(parseInt(limitRaw, 10) || 100, 500) : 100

    const items = listApprovals({ agent_id, category, status, limit })
    // Embed each approval's verification rows so the dashboard list can show
    // the green-check/red-X state without an extra round trip per row.
    // #430: which decided rows may show the "Visszavonás" button -- computed
    // here, where the card state is known, not guessed by the page.
    const undoPool = items.some(a => a.status === 'approved' && a.category === 'kanban_done') ? approvedKanbanDonePool() : []
    const withVerifications = items.map(a => ({
      ...a,
      verifications: listApprovalVerifications(a.id),
      undoable: a.status === 'approved' && a.category === 'kanban_done' && approvalUndoBlock(a, undoPool) === null,
    }))
    json(res, withVerifications)
    return true
  }

  // GET /api/approvals/:id -- status poll
  const idMatch = path.match(/^\/api\/approvals\/([^/]+)$/)
  if (idMatch && method === 'GET') {
    const approval = getApproval(idMatch[1])
    if (!approval) {
      json(res, { error: 'Not found' }, 404)
      return true
    }
    json(res, { ...approval, verifications: listApprovalVerifications(approval.id) })
    return true
  }

  // PATCH /api/approvals/:id -- resolve (approve/reject/timeout)
  if (idMatch && method === 'PATCH') {
    let body: { status?: unknown; resolved_by?: unknown; telegram_message_id?: unknown; reason?: unknown }
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }

    const { status, resolved_by, telegram_message_id, reason } = body
    if (status !== 'approved' && status !== 'rejected' && status !== 'timeout') {
      json(res, { error: 'status must be approved, rejected, or timeout' }, 400)
      return true
    }
    if (typeof resolved_by !== 'string' || !resolved_by.trim()) {
      json(res, { error: 'resolved_by is required' }, 400)
      return true
    }
    const msgId = typeof telegram_message_id === 'number' ? telegram_message_id : null
    const resolutionReason = typeof reason === 'string' && reason.trim() ? reason.trim() : null

    // Self-approval guard: the requesting agent cannot approve its own request.
    // This is a best-effort check on the self-declared resolved_by value (all fleet
    // agents share the same bearer token, so server-side identity is not enforceable).
    // It catches naive/accidental self-approvals; the real control lives on the
    // main-agent side (approval-request-handling skill).
    const target = getApproval(idMatch[1])
    if (target && resolved_by.trim() === target.agent_id) {
      json(res, { error: 'The requesting agent cannot approve its own request' }, 403)
      return true
    }

    const updated = resolveApproval(idMatch[1], status, resolved_by.trim(), msgId, resolutionReason)
    if (!updated) {
      // Either not found or already resolved
      const existing = getApproval(idMatch[1])
      if (!existing) {
        json(res, { error: 'Not found' }, 404)
      } else {
        json(res, { error: `Already resolved as ${existing.status}` }, 409)
      }
      return true
    }

    const approval = getApproval(idMatch[1])
    logger.info({ id: idMatch[1], status, resolved_by, reason: resolutionReason }, 'Approval resolved')
    if (approval) notifyRequester(approval)
    // #446: an approved "update the Windows Claude Code" ticket runs right now,
    // not on the next bridge message. Fire and forget; the outcome goes to the
    // main agent, which relays it to the owner.
    if (approval) {
      import('../../windows-claude-updater.js')
        .then(m => m.windowsUpdateFromApproval(approval))
        .then(out => { if (out && out.status !== 'not_applicable') createAgentMessage('system', MAIN_AGENT_ID, `[WINDOWS_CLAUDE_UPDATE] ${out.status}: ${out.message}`) })
        .catch(err => logger.warn({ err, approvalId: approval.id }, 'Approved Windows Claude update failed to start'))
    }
    // A dontes megszuletett: a meg futo ellenorzeseknek nincs mit eldonteniuk.
    // Ez az "attol a pillanattol" fele -- a sopres kulonben csak a kovetkezo
    // fordulóban (max. 30 mp) venne eszre, es addig meg kimehetne egy nudge.
    stopVerificationsForApproval(idMatch[1], `approval_resolved:${status}`)
    // #404 H2: egy Munkapad-lepes jovahagyasa utan a lepes MOST fut le a
    // tarolt bemenettel (elutasitasnal a beszelgetes ertesul). Dinamikus
    // import: az approvals route ne huzza be a Munkapad teljes lancat.
    // #406, 9. pont: munkadarab-jegynel a munkadarab kovesse a dontest.
    void import('../../workbench-approval.js')
      .then((m) => { m.applyWorkItemApprovalOutcome(idMatch[1]) })
      .catch((err) => logger.warn({ err }, 'workbench item approval outcome failed'))
    void import('../../workbench-agent/approved-runner.js')
      .then((m) => m.settleWorkbenchApprovals())
      .catch((err) => logger.warn({ err }, 'workbench approval settle failed'))
    // #406, 14. pont B: egy naptar-jegy dontese utan a teendo esemenye MOST
    // megy ki (elutasitasnal a teendon latszik).
    void import('../../workbench-todo-gcal.js')
      .then((m) => m.settleTodoCalendarApprovals())
      .catch((err) => logger.warn({ err }, 'workbench todo calendar settle failed'))
    // #797: a jovahagyott Munkapad-kuldest a rendszer kuldi el, a kozos kuldon (elutasitasnal semmi nem megy ki).
    void import('../../workbench-export.js')
      .then((m) => m.settleSendApprovals())
      .catch((err) => logger.warn({ err }, 'workbench send settle failed'))
    // #406, 18. pont: a betekinto link a jovahagyassal elesedik (elutasitasnal nem).
    void import('../../workbench-share.js')
      .then((m) => m.settleShareApprovals())
      .catch((err) => logger.warn({ err }, 'workbench share settle failed'))
    // Kártya 62c63a5e (#108): a verify-result ág már régóta rámásolja a
    // reviewer-agent leletét a kapcsolódó kártyára, de maga a záró döntés
    // (ez az endpoint) eddig semmit nem írt oda -- a resolutionReason csak
    // az approval sorban maradt, a kártyán soha nem látszott miért lett
    // approved/rejected. Ugyanazt a best-effort mintát követi mint lent a
    // verify-result ág: soha nem blokkolja a választ, hiányzó/hibás
    // kártya-kapcsolat csendben kimarad.
    if (approval) {
      const linkedCardId = kanbanCardIdFromApproval(approval)
      if (linkedCardId) {
        try {
          const icon = status === 'approved' ? '✅' : status === 'rejected' ? '❌' : '⏱️'
          addKanbanComment(linkedCardId, resolved_by.trim(), `${icon} Jóváhagyás lezárva (${status}): ${resolutionReason || '(nincs indoklás)'}`)
        } catch (err) {
          logger.warn({ err, approvalId: idMatch[1], linkedCardId }, 'Failed to post approval resolution as a kanban comment')
        }
      }
    }
    // Closes the loop Boss asked for (2026-08-05): "amikor en ott nyomom hogy
    // ok, akkor kerüljön at a kesz dobozba" -- clicking approve on a
    // kanban_done request is itself what moves the card to "done", not a
    // separate agent poll-then-PUT step. action_payload carries
    // {"kanban_card_id": "..."} (see the "Jóváhagyásra küldés" button on the
    // kanban card detail modal, web/app.js). Best-effort: a malformed/missing
    // payload or an already-archived card just skips this, never blocks the
    // approval response itself.
    if (approval && status === 'approved' && approval.category === 'kanban_done') {
      const linkedCardId = kanbanCardIdFromApproval(approval)
      if (linkedCardId) {
        try {
          const card = getKanbanCard(linkedCardId)
          if (card) {
            moveKanbanCard(card.id, 'done', card.sort_order, resolved_by.trim())
            // Kanban 2741d289 (#252): a masodik ut a `done`-ra. A zaro uzenet
            // ITT is ki kell menjen, kulonben a jovahagyas-gombbal lezart
            // kartyanal a cset utolso uzenete tovabbra is elo temanak latszik.
            fireCodeSessionCloseNotice(card.id)
          }
        } catch { /* malformed payload -- approval itself already succeeded, don't fail the request over this */ }
      }
    }
    json(res, approval)
    return true
  }

  // POST /api/approvals/:id/undo -- #430: take back an approved kanban_done
  // decision; the card goes back to waiting with a fresh pending request.
  const undoMatch = path.match(/^\/api\/approvals\/([^/]+)\/undo$/)
  if (undoMatch && method === 'POST') {
    let body: { actor?: unknown } = {}
    try {
      const raw = (await readBody(req)).toString()
      body = raw.trim() ? JSON.parse(raw) : {}
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const actor = typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'dashboard'
    const result = undoApprovedDecision(undoMatch[1], actor)
    if (!result.ok) {
      json(res, { error: result.block }, result.block === 'not_found' ? 404 : 409)
      return true
    }
    json(res, { ok: true, approval: result.approval, reopened: result.reopened })
    return true
  }

  // POST /api/approvals/:id/verify/cancel -- Boss (#774): take back the running reviews of this approval.
  const verifyCancelMatch = path.match(/^\/api\/approvals\/([^/]+)\/verify\/cancel$/)
  if (verifyCancelMatch && method === 'POST') {
    const approvalId = verifyCancelMatch[1]
    if (!getApproval(approvalId)) { json(res, { error: 'Not found' }, 404); return true }
    json(res, cancelVerificationsForApproval(approvalId))
    return true
  }

  // POST /api/approvals/:id/verify -- dispatch a review of this approval to
  // 1+ agents (Boss 2026-08-08: "jóváhagyás előtt ellenőriztessük le
  // ingyenes modellekkel"). Each named agent gets a fresh 'pending' row and
  // an inter-agent task instructing it to review the change and report back
  // via POST .../verify-result -- decoupled from any particular session
  // being alive to relay the answer (unlike a plain inter-agent reply, which
  // only the ORIGINAL requester's live session would see).
  const verifyMatch = path.match(/^\/api\/approvals\/([^/]+)\/verify$/)
  if (verifyMatch && method === 'POST') {
    const approvalId = verifyMatch[1]
    const approval = getApproval(approvalId)
    if (!approval) { json(res, { error: 'Not found' }, 404); return true }

    // A KAPU (Boss, 2026-09-07): ellenorzest csak addig lehet kiosztani, amig a
    // munka tenylegesen dontesre var. Ez zarja ki azt is, hogy barmi
    // automatikusan elinduljon egy mar lezart kartyan -- fuggetlenul attol,
    // hogy a tulajdonos valaszto-ablaka, egy agens vagy egy szkript hivja.
    const blocked = verificationDispatchBlockedReason(approval)
    if (blocked) {
      json(res, { error: blocked, message: verifyBlockedMessage(blocked) }, 409)
      return true
    }

    let body: { agents?: unknown; mode?: unknown; force?: unknown }
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const agents = Array.isArray(body.agents) ? body.agents.filter((a): a is string => typeof a === 'string' && a.trim().length > 0) : []
    if (agents.length === 0) { json(res, { error: 'agents (non-empty string array) is required' }, 400); return true }
    // Missing/unknown mode is NEVER an error -- an older dashboard tab or a
    // copied curl line sends no mode at all, and the safe reading of silence is
    // the read-only review. See parseVerificationMode().
    const mode: VerificationMode = parseVerificationMode(body.mode)

    // Restarting a run that is already going resets it under whoever is doing
    // it. Refuse until the caller confirms with force:true ("Mégis").
    if (body.force !== true) {
      const busy = busyVerificationAgents(approvalId, agents)
      if (busy.length > 0) {
        json(res, { error: 'already_running', message: verifyBusyMessage(busy), agents: busy }, 409)
        return true
      }
    }

    const dispatched: string[] = []
    const failed: Array<{ agent: string; error: string }> = []
    // OpenRouter's :free models share a single 20 req/min budget ACROSS THE
    // WHOLE ACCOUNT, not per agent (kanban 45c3cfad, Boss 2026-08-08: several
    // agents 429'd simultaneously when a 14-agent verification round fired
    // near-instantly). This loop used to sleep between free-tier sends to pace
    // them, which paced only ITSELF -- a second round overlapping this one blew
    // the shared ceiling anyway, and a 12-agent pick held the HTTP response open
    // for ~44s. The pacing now lives in the message router, on process-wide
    // state every dispatch path shares (see src/openrouter-dispatch-throttle.ts),
    // so this endpoint just queues the work and answers immediately. The
    // verification rows below are created up front, so the UI shows each agent
    // as pending while the router feeds them out under the shared budget.
    for (const agent of agents) {
      if (agent === approval.agent_id) {
        // The requester verifying its own work defeats the point -- same
        // guard as the self-approval check on PATCH, applied here too.
        failed.push({ agent, error: 'The requesting agent cannot verify its own request' })
        continue
      }
      // A VS Code (code-bridge) executor is addressed as `code:<projectAlias>`.
      // It has no agents/<name> directory and no tmux session, so NONE of the
      // sub-agent lifecycle below applies to it: the task goes on the bridge
      // queue and the Windows worker picks it up. Handled before the existence
      // checks, which would otherwise resolve agentDir('code:x') to a path that
      // does not exist and report "Agent not found" for a perfectly live
      // executor.
      const codeProject = codeBridgeProjectOf(agent)
      if (codeProject !== null) {
        if (!codeBridgeEnabled()) {
          failed.push({ agent, error: 'The code bridge is turned off (CODE_BRIDGE_ENABLED=0) -- turn it on on the Code bridge card, then start this again' })
          continue
        }
        // Ask the SOURCE whether the project exists, rather than inferring it
        // from an empty result later: an unknown alias and a bridge we cannot
        // see into are different answers and get different sentences.
        if (!getCodeSession(codeProject)) {
          failed.push({ agent, error: `No VS Code project "${codeProject}" is registered on the code bridge -- open it in VS Code and add it on the Code bridge card` })
          continue
        }
        const row = createOrResetApprovalVerification(approvalId, agent, mode)
        const enqueued = enqueueCodeTask({
          project: codeProject,
          prompt: buildVerificationPrompt({
            mode, approvalId, category: approval.category,
            actionDescription: approval.action_description,
            agent, ownerName: currentOwnerName(), tokenPath: VERIFY_TOKEN_PATH, baseUrl: VERIFY_BASE_URL,
          }),
          origin: 'dashboard',
          requestedBy: agent,
          // #427 (Boss, 2026-09-27): a Jovahagyasokbol kiadott ellenorzes/javitas
          // mindig NULLAROL induljon -- ne folytassa a kartya korabbi chatjet, mert
          // az tokent eszik es a fejleszto gondolatmenete rontja a fuggetlen atnezest.
          startFresh: true,
        })
        if ('error' in enqueued) {
          // The pending row was already created; leave it resolved as a failure
          // rather than as a row that will silently wait out the timeout.
          resolveApprovalVerification(approvalId, agent, 'fail', `Nem sikerult kiosztani a kod-hidon: ${enqueued.error}`)
          logger.warn({ approvalId, agent, err: enqueued.error, row: row.id }, 'Code-bridge verification dispatch failed')
          failed.push({ agent, error: enqueued.error })
          continue
        }
        dispatched.push(agent)
        continue
      }
      // #1008: an agent that is signed out or out of quota gets nothing, the
      // main agent included -- and nobody else is silently put in its place,
      // because the owner picked WHO checks. A stopped, signed-in one is
      // started below.
      if (isMainChannelsAgent(agent) || existsSync(agentDir(agent))) {
        const notLive = agentNotLiveReason(agent)
        if (notLive === 'signed_out' || notLive === 'quota') {
          failed.push({ agent, error: ol(
            `Nem adtam ki: ${agent} ${notLiveText(notLive, 'hu')}. Semmit nem tettem sorba; válassz egy bejelentkezett, szabad ügynököt.`,
            `Not sent: ${agent} ${notLiveText(notLive, 'en')}. Nothing was queued; pick a signed-in agent with quota.`,
          ) })
          continue
        }
      }
      // The main agent (Marvin) is pickable too (Boss 2026-08-24), but its
      // lifecycle is NOT the sub-agent one: it has no agents/<name> dir and no
      // `agent-<name>` tmux session, so agentDir() would resolve to the project
      // root (existsSync always true) and startAgentProcess() would spawn a rogue
      // duplicate session. See isMainChannelsAgent() in main-agent.ts. Its session
      // is service-managed (systemd/launchd), so this path only CHECKS it and, if
      // it is down, says so with the next step instead of starting anything.
      if (isMainChannelsAgent(agent)) {
        if (!sessionExistsOnHost(null, MAIN_CHANNELS_SESSION)) {
          failed.push({ agent, error: `Main agent session (${MAIN_CHANNELS_SESSION}) is not running -- restart it on the Agents page (its own card), then start the verification again` })
          continue
        }
      } else {
        if (!existsSync(agentDir(agent))) {
          failed.push({ agent, error: 'Agent not found' })
          continue
        }
        if (!isAgentRunning(agent)) {
          const startResult = startAgentProcess(agent)
          if (!startResult.ok) {
            failed.push({ agent, error: startResult.error || 'Failed to start agent' })
            continue
          }
        }
      }
      createOrResetApprovalVerification(approvalId, agent, mode)
      const prompt = buildVerificationPrompt({
        mode, approvalId, category: approval.category,
        actionDescription: approval.action_description,
        agent, ownerName: currentOwnerName(), tokenPath: VERIFY_TOKEN_PATH, baseUrl: VERIFY_BASE_URL,
      })
      try {
        // Sender: MAIN_AGENT_ID stands for "the dashboard/coordinator" for
        // sub-agents. For the main agent itself that would be a from === to
        // self-message, which classifyAgentMessage() rejects as trusted (see
        // team-trust.ts) AND which reads to the agent as a message from itself.
        // 'system' is the same sender the approval notifications already use.
        createAgentMessage(verificationSender(agent), agent, prompt, null, null, false, { redirect: false })
        dispatched.push(agent)
      } catch (err) {
        resolveApprovalVerification(approvalId, agent, 'fail', ol('Nem sikerult kiadni.', 'Could not be sent.'))
        failed.push({ agent, error: err instanceof Error ? err.message : 'Failed to dispatch' })
      }
    }
    logger.info({ approvalId, mode, dispatched, failed }, 'Approval verification dispatched')
    json(res, { ok: true, mode, dispatched, failed })
    return true
  }

  // POST /api/approvals/:id/verify-result -- an agent reports its verification
  // finding. Any agent can call this for itself (same bearer-token trust model
  // as every other fleet-facing endpoint); it only ever resolves the row for
  // the (approval, agent) pair named in the body, never someone else's.
  const verifyResultMatch = path.match(/^\/api\/approvals\/([^/]+)\/verify-result$/)
  if (verifyResultMatch && method === 'POST') {
    const approvalId = verifyResultMatch[1]
    if (!getApproval(approvalId)) { json(res, { error: 'Not found' }, 404); return true }

    let body: { agent?: unknown; status?: unknown; report?: unknown }
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const { agent, status, report } = body
    if (typeof agent !== 'string' || !agent.trim()) { json(res, { error: 'agent is required' }, 400); return true }
    if (status !== 'pass' && status !== 'fail') { json(res, { error: 'status must be pass or fail' }, 400); return true }
    const reportText = typeof report === 'string' ? report.trim().slice(0, 2000) : null

    const updated = resolveApprovalVerification(approvalId, agent.trim(), status, reportText)
    if (!updated) { json(res, { error: 'No pending verification for this approval/agent -- was it dispatched via /verify?' }, 404); return true }
    logger.info({ approvalId, agent, status }, 'Approval verification resolved')

    // The description must always carry the LATEST finding. Kanban a2d2470e
    // (#334): this used to splice the finding in by replacing the
    // auto-generated "még nincs benne, mi lett tesztelve" marker, so a SECOND
    // report (the common fail -> pass sequence) found no marker and left the
    // first, stale finding standing -- the owner then decided on an outdated
    // result. applyVerificationFinding() replaces an earlier finding block too,
    // and appends one even when the description was written by an agent and
    // never had the marker at all.
    const approvalBefore = getApproval(approvalId)
    if (approvalBefore) {
      updateApprovalDescription(
        approvalId,
        applyVerificationFinding(approvalBefore.action_description, agent.trim(), status, reportText),
      )
    }

    // Boss 2026-08-08: "el is lehetne azt is tárolni, hogy mit talált, és a
    // kártyába is tegye hozzá" -- if this approval traces back to a kanban
    // card, leave the finding as a comment there too, not just on the
    // approval row, so the context lives next to the actual task. Best-effort:
    // no linked card (most approvals) or a comment-write failure never blocks
    // the verify-result response itself.
    const approvalForComment = getApproval(approvalId)
    const linkedCardId = approvalForComment ? kanbanCardIdFromApproval(approvalForComment) : null
    if (linkedCardId) {
      try {
        const icon = status === 'pass' ? '✅' : '❌'
        addKanbanComment(linkedCardId, agent.trim(), `${icon} Ellenőrzés (${status}): ${reportText || '(nincs indoklás)'}`)
      } catch (err) {
        logger.warn({ err, approvalId, linkedCardId }, 'Failed to post verification result as a kanban comment')
      }
    }
    json(res, { ok: true })
    return true
  }

  // GET /api/approvals/:id/verify -- list verification rows for this approval
  // (poll target for the dashboard while agents are still reviewing).
  if (verifyMatch && method === 'GET') {
    const approvalId = verifyMatch[1]
    if (!getApproval(approvalId)) { json(res, { error: 'Not found' }, 404); return true }
    json(res, listApprovalVerifications(approvalId))
    return true
  }

  return false
}
