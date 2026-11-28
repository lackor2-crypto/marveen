// Wiring for the stale-verification sweep: real database, real agent
// directories, real inter-agent messages. The decision logic itself lives in
// ../approval-verification-sweep.ts so it can be unit-tested without any of
// this. Called once at dashboard startup (clears whatever a restart left in
// flight) and then on a timer.
import { existsSync } from 'node:fs'
import { currentOwnerName } from '../config.js'
import {
  createAgentMessage,
  getApproval,
  getKanbanCard,
  getPendingMessages,
  listPendingVerificationsOlderThan,
  markVerificationReminded,
  markVerificationNoResponse,
  type ApprovalVerification,
} from '../db.js'
import { logger } from '../logger.js'
import { agentDir, readAgentRemoteHost } from './agent-config.js'
import {
  runVerificationSweep,
  type AgentActivity,
  type VerificationSweepResult,
} from '../approval-verification-sweep.js'
import { kanbanCardIdFromApproval, verificationSender, VERIFY_BASE_URL, VERIFY_TOKEN_PATH } from './routes/approvals.js'
import { isMainChannelsAgent, MAIN_CHANNELS_SESSION } from './main-agent.js'
import { agentSessionName, capturePane, isSessionReadyForPrompt, sessionExistsOnHost, sessionExistsOnHostAsync, capturePaneStrippedAsync } from './agent-process.js'
import { buildVerificationReminder, codeBridgeProjectOf } from '../approval-verification-dispatch.js'
import { getCodeSession, listCodeTasks } from './code-bridge-store.js'
import { NO_RESPONSE_TASK_ENDED, NO_RESPONSE_WORKER_ERROR } from '../approval-verification-sweep.js'

/**
 * How often the timer fires. Boss, 2026-08-28: "figyelni kellene hogy milyen
 * statuszban van, es ha varakozoban, akkor mehet neki a kovetkezo!" -- so the
 * tick has to be short enough that "went idle" turns into "got the reminder"
 * inside about a minute. It used to be two minutes, which on its own added up
 * to twelve minutes of waiting for an agent that finished in one.
 *
 * A short tick is cheap here BECAUSE the expensive part is gated: the pane is
 * only read when the query actually returned a pending row past the grace
 * window. On an empty board (a fresh install, or simply nothing dispatched)
 * this is one indexed SELECT that returns nothing, and no tmux call at all.
 */
export const VERIFICATION_SWEEP_INTERVAL_MS = 30 * 1000

// The reminder re-sends the whole task in the row's own mode -- see
// buildVerificationReminder for the 2026-09-29 incident that made a bare
// "report approval <id>" nudge useless. The approval is read back for the task
// text; if it cannot be read, the nudge still goes out and says so, because a
// reminder that silently never arrives is worse than one without the body.
function reminderPrompt(row: ApprovalVerification): string {
  const approval = getApproval(row.approval_id)
  return buildVerificationReminder({
    mode: row.mode,
    approvalId: row.approval_id,
    category: approval?.category ?? '-',
    actionDescription: approval?.action_description ?? '(a jovahagyas szovege most nem olvashato vissza)',
    agent: row.agent,
    ownerName: currentOwnerName(),
    tokenPath: VERIFY_TOKEN_PATH,
    baseUrl: VERIFY_BASE_URL,
  })
}

/**
 * Az agens PILLANATNYI allapota, harom ertekkel. A harmadik nem luxus: az
 * `isSessionReadyForPrompt` magaban `false`-t ad a "dolgozik" es a "nem tudtam
 * elolvasni a panelt" esetre EGYARANT, es a kettot osszemosni pontosan az a
 * hiba, amit ez a kartya tilt -- a nulla (vagy itt: a false) ket dolgot
 * jelenthet, es a forrast kell megkerdezni, nem a talalatbol kovetkeztetni.
 *
 * Ezert kulon lepesekben:
 *   nincs munkamenet / nem olvashato a pane  -> 'unknown' (naplozzuk)
 *   olvashato es tetlen                       -> 'idle'
 *   olvashato es nem tetlen                   -> 'busy'
 */
export async function probeAgentActivity(agent: string): Promise<AgentActivity> {
  // A kod-hid executornak nincs panelje, amit el lehetne olvasni -- rola
  // sosem allitjuk, hogy tetlen. (Nudge-ot amugy sem kap, lasd sendReminder.)
  if (codeBridgeProjectOf(agent) !== null) return 'unknown'

  const isMain = isMainChannelsAgent(agent)
  const session = isMain ? MAIN_CHANNELS_SESSION : agentSessionName(agent)
  const host = isMain ? null : readAgentRemoteHost(agent)

  // Nem fut a munkamenete: az agens LETEZIK (azt az agentExists dontötte el),
  // csak epp nincs elinditva. Ez nem tetlenseg es nem is munka -- nem latunk
  // oda. Az emlekezteto ilyenkor is bekerulhet a postaladajaba a lassu utem
  // szerint, es a router kikezbesiti, amikor elindul.
  if (!(await sessionExistsOnHostAsync(host, session))) return 'unknown'
  if ((await capturePaneStrippedAsync(session, host)) == null) return 'unknown'

  return (await isSessionReadyForPrompt(session, host)) ? 'idle' : 'busy'
}

/** Egy forduló ne induljon el, amig az elozo fut. A pane-olvasas
 *  masodpercekbe kerul agensenkent, a timer viszont 30 masodpercenkent uti --
 *  atfedo fordulok eseten ket sopres egyszerre olvasna ugyanazt a panelt, es
 *  egymas melle sorolna ket emlekeztetot. (A tarolo ezt amugy is elutasitana,
 *  de a felesleges tmux-hivasokat mar itt megsporoljuk.) */
let sweepInFlight = false

const EMPTY_RESULT: VerificationSweepResult = { reminded: [], expired: [], unreadable: [] }

export async function sweepApprovalVerifications(now = Date.now()): Promise<VerificationSweepResult> {
  if (sweepInFlight) return EMPTY_RESULT
  sweepInFlight = true
  try {
    return await sweepOnce(now)
  } finally {
    sweepInFlight = false
  }
}

async function sweepOnce(now: number): Promise<VerificationSweepResult> {
  const result = await runVerificationSweep({
    now,
    listPendingOlderThan: listPendingVerificationsOlderThan,
    // A foagensnek NINCS agents/<nev>/ mappaja (merve: agents/lackor2-bot nem
    // letezik), ezert a mappa-teszt rola azt allitotta volna, hogy "az ugynok
    // mar nem letezik", es 10 perc utan minden ellenorzeset lezarta volna --
    // mikozben Marvin el es epp dolgozik. Rola a sajat forrasat kerdezzuk: fut-e
    // a channels munkamenete.
    agentExists: (agent) => {
      // A VS Code executor (`code:<alias>`) has no agents/<name> directory, so
      // the folder test would have called EVERY code-bridge row "the agent no
      // longer exists" ten minutes after dispatch -- the exact class of lie
      // this sweep was written to stop telling about the main agent. Ask the
      // bridge instead: a project that is still registered can still answer.
      const codeProject = codeBridgeProjectOf(agent)
      if (codeProject !== null) return getCodeSession(codeProject) !== null
      return isMainChannelsAgent(agent)
        ? sessionExistsOnHost(null, MAIN_CHANNELS_SESSION)
        : existsSync(agentDir(agent))
    },
    // BOSS 2026-09-07: "csak addig futtathat amig a varakozoban van a kartya.
    // ha mar kikerult onnan attol a pillanattol ne kezdjen bele semmibe sem."
    //
    // Ket kerdes, ebben a sorrendben, es MINDKETTOT a sajat forrasatol
    // kerdezzuk meg -- nem a sor korabol kovetkeztetunk:
    //   1. fut-e meg a jovahagyas (pending), es
    //   2. ha kartyahoz kotodik, a kartya a 'waiting' oszlopban all-e.
    //
    // Amit NEM zarunk le: amit nem tudtunk megnezni. Ha a lekerdezes dob, vagy
    // a jovahagyas nem talalhato, `true`-t adunk -- a "nem latok oda" nem
    // ugyanaz, mint a "nem kell tobbe", es egy olvasasi hiba miatt eldobott
    // ellenorzes nemaan veszitene el egy valodi feladatot.
    isStillNeeded: (row) => {
      try {
        const approval = getApproval(row.approval_id)
        if (!approval) return true
        if (approval.status !== 'pending') return false
        const cardId = kanbanCardIdFromApproval(approval)
        if (!cardId) return true
        const card = getKanbanCard(cardId)
        if (!card) return true
        return card.status === 'waiting'
      } catch (err) {
        logger.warn({ err, row: row.id }, 'Could not check whether a verification is still needed; keeping it')
        return true
      }
    },
    sendReminder: (row) => {
      // A code-bridge row cannot be nudged: there is no inbox to put a message
      // in, and re-queueing the task would make the executor do the work a
      // second time -- for a 'fix' that means applying the same change twice.
      // So it is left to time out normally ('noresponse:timeout'), which is the
      // honest outcome: the task was handed over and no report came back.
      if (codeBridgeProjectOf(row.agent) !== null) {
        logger.info({ agent: row.agent, approvalId: row.approval_id }, 'Code-bridge verification not nudged (no inbox); left to time out')
        return false
      }
      try {
        // Same sender rule as the dispatch path: the main agent must not be
        // nudged by a message that appears to come from itself.
        createAgentMessage(verificationSender(row.agent), row.agent, reminderPrompt(row), null, null, false, { redirect: false })
        return true
      } catch (err) {
        // A dead agent is exactly what this sweep is for -- log it and let the
        // row time out normally rather than failing the whole pass.
        logger.warn({ err, agent: row.agent, approvalId: row.approval_id }, 'Verification reminder could not be queued')
        return false
      }
    },
    markReminded: markVerificationReminded,
    markNoResponse: markVerificationNoResponse,
    probeActivity: probeAgentActivity,
    // A router magatol kivarja a tetlenseget bekuldes elott, tehat egy mar
    // sorban allo emlekezteto ugyis kikezbesitodik -- masodikat betenni
    // melle csak zaj lenne.
    hasUndeliveredMessage: (agent) => {
      try {
        return getPendingMessages(agent).length > 0
      } catch (err) {
        // Nem tudtuk megnezni. Ilyenkor NE kuldjunk: a felesleges csend
        // olcsobb, mint a duplan bekuldott feladat.
        logger.warn({ err, agent }, 'Could not read pending inbox before nudging; skipping this pass')
        return true
      }
    },
  })
  const settled = settleFailedCodeVerifications(now)
  if (settled) logger.info({ settled }, 'Code-bridge verifications closed: their task ended without a report')
  if (result.reminded.length || result.expired.length) {
    logger.info({ reminded: result.reminded.length, expired: result.expired.length }, 'Stale approval verifications swept')
  }
  // Kulon sor, es akkor is, ha semmi mas nem tortent: "nem lattam oda" nem
  // ugyanaz, mint "nincs teendo". Enelkul egy elerhetetlen gep miatt allo
  // ellenorzes csendben varna ki a negy orat.
  if (result.unreadable.length) {
    logger.warn({ rows: result.unreadable.length }, 'Verification sweep could not read some agents\' state (not idle, not busy -- unreadable)')
  }
  return result
}

/** A task that ran to the end has normally reported already -- the verify-result call is made from inside
 *  the run, before the worker posts the task's own result. This only covers the two posts arriving out of order. */
export const TASK_ENDED_REPORT_GRACE_MS = 2 * 60 * 1000

/**
 * A VS Code verification whose bridge task already ENDED is not "in progress" any more. Boss (TG 2425) saw
 * the hourglass spin on the Approvals page while Telegram had long said "worker stopped responding". The
 * task is found by the approval id inside its prompt, among the tasks created since the row was (re)requested;
 * a still queued/running task for the same approval keeps the row pending.
 *
 * The newest task decides the reason: an error closes the row at once as 'worker_error'; a task that ran
 * to the end (or was stopped) without a report closes as 'task_ended' after a short grace -- the same 4-hour
 * hourglass otherwise (#499). A report that arrives later still wins: verify-result overwrites the row.
 */
export function settleFailedCodeVerifications(now = Date.now()): number {
  let settled = 0
  try {
    for (const row of listPendingVerificationsOlderThan(Math.floor(now / 1000) + 1)) {
      const project = codeBridgeProjectOf(row.agent)
      if (project === null) continue
      // Newest first (listCodeTasks orders by created_at DESC).
      const mine = listCodeTasks({ project, limit: 200, promptIncludes: row.approval_id, createdAtFrom: row.requested_at * 1000 - 2000 })
      if (!mine.length) continue
      if (mine.some((t) => t.status === 'queued' || t.status === 'running')) continue
      const last = mine[0]!
      let reason: string
      if (last.status === 'error') {
        reason = NO_RESPONSE_WORKER_ERROR
      } else {
        if (now - (last.finishedAt ?? 0) < TASK_ENDED_REPORT_GRACE_MS) continue
        reason = NO_RESPONSE_TASK_ENDED
      }
      if (markVerificationNoResponse(row.id, reason, Math.floor(now / 1000))) settled += 1
    }
  } catch (err) {
    logger.warn({ err }, 'Could not settle failed code-bridge verifications; leaving them pending')
  }
  return settled
}
