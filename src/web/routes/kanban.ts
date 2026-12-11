import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { requireOwner, releaseCardClaims } from '../split-release.js'
import { listCardClaims, resolveCardRefs } from '../card-work-guard.js'
import { canApproveSpecs } from '../../owner-model.js'
import {
  listKanbanCards, createKanbanCard, updateKanbanCard, KANBAN_WRITABLE_FIELDS,
  deleteKanbanCard, moveKanbanCard, archiveKanbanCard, unarchiveKanbanCard,
  getKanbanComments, addKanbanComment, getKanbanCardEvents, listKanbanProjects,
  getKanbanCard, KANBAN_STATUSES, getChildCards, getDb, parentWouldCycle,
  createAgentMessage, markKanbanCardDispatched,
  getKanbanSeqByIdPrefix,
  listLabels, getLabel, createLabel, updateLabel, deleteLabel,
  addLabelToCard, removeLabelFromCard, getLabelsForAllCards, getLabelsForCard,
  listArchivedKanbanCards,
  revertIdeaFromKanban,
  getHeartbeatKanbanSummary, countNewHotMemories, countPlannedKanbanCards,
  getDbFileSizeMb, getTokenPruneLag, type TokenPruneLag,
} from '../../db.js'
import { normalizeKanbanRefs } from '../kanban-ref-normalize.js'
import { OWNER_NAME, BOT_NAME, MAIN_AGENT_ID, STORE_DIR, PROJECT_ROOT, WEB_HOST, WEB_PORT, KANBAN_LABEL_COLORS, KANBAN_LABEL_COLORS_REJECTED, KANBAN_LABEL_COLORS_OVERFLOW } from '../../config.js'
import { listAgentNames, readAgentDisplayName } from '../agent-config.js'
import { decideLiveRecipient } from '../agent-live-gate-runner.js'
import { redirectedContent } from '../../agent-live-gate.js'
import { resolveKanbanDispatchTarget } from '../../kanban-dispatch.js'
import { createCardWithRules, refuseArchivedProject, kanbanFieldRefusal } from '../../kanban-create.js'
import { ensureApprovalForWaitingCard, withdrawApprovalForCardLeavingWaiting } from './approvals.js'
import { generateBreakdown } from '../llm-breakdown.js'
import { logger } from '../../logger.js'
import { MAX_LABEL_PALETTE_ENTRIES, resolveLabelColor } from '../../css-color.js'
import { readBody, json, jsonMaybeGzip, methodNotAllowed, reqLang } from '../http-helpers.js'
import { getEffectiveSettingValue } from '../../settings-store.js'
import { applyCardLabels } from '../kanban-labels.js'
import type { RouteContext } from './types.js'
import { checkWaitingMove } from '../waiting-completion-guard.js'
import { checkClickthroughMove, cardTouchesWebUi } from '../ui-clickthrough-guard.js'
import { fireCodeSessionCloseNotice } from '../code-session-close-notice.js'
import { resolveProjectRef, listActiveProjectIds } from '../../projects.js'

// KANBAN_LABEL_COLORS entries that are not colours were dropped by config.ts
// (which cannot log); say so once, when the kanban routes load.
if (KANBAN_LABEL_COLORS_REJECTED.length > 0) {
  logger.warn({ rejected: KANBAN_LABEL_COLORS_REJECTED.length }, 'KANBAN_LABEL_COLORS: entries that are not a colour (hex, CSS colour name, numeric rgb()/hsl(), var(--token)) were dropped from the label palette')
}
if (KANBAN_LABEL_COLORS_OVERFLOW > 0) {
  logger.warn({ dropped: KANBAN_LABEL_COLORS_OVERFLOW, kept: KANBAN_LABEL_COLORS.length }, `KANBAN_LABEL_COLORS: the label palette is too large; the entries past the size limit (${MAX_LABEL_PALETTE_ENTRIES} distinct colours) were dropped`)
}

// A headless agent cannot "drag" a card to done, so the dispatch hands it the
// exact curl commands to (1) post a short, human-readable result summary as a
// comment -- so the finished task's result lands on its OWN card, visible in the
// dashboard UI -- and (2) mark the card done. This is the lightweight
// alternative to spawning a separate per-session card for every agent run: the
// result goes where the work was asked for, with zero extra board clutter. The
// token is read from the store at call time (never embedded in the message).
export function kanbanMoveInstructions(id: string, target: string): string {
  const tokenPath = join(STORE_DIR, '.dashboard-token')
  const base = `http://${WEB_HOST}:${WEB_PORT}`
  const auth = `-H "Authorization: Bearer $(cat ${tokenPath})"`
  const moveUrl = `${base}/api/kanban/${id}/move`
  const commentUrl = `${base}/api/kanban/${id}/comments`
  const cardUrl = `${base}/api/kanban/${id}`
  // Escalation target when blocked: sub-agents hand back to the main agent
  // (their delegator), who triages and only escalates to the operator when
  // the block genuinely needs a human decision. Only the main agent itself
  // escalates directly to OWNER_NAME -- sub-agent completions/blocks route
  // through the main agent, not straight to the operator (operator feedback,
  // 2026-07-02: a finished/blocked delegated card goes back to the delegator,
  // not to the human).
  const isMainAgent = target === MAIN_AGENT_ID
  const escalateTo = isMainAgent ? OWNER_NAME : MAIN_AGENT_ID
  // FIRST line on purpose: this dispatch is fired ONCE, at the moment the card
  // enters in_progress, and the status is correct then -- the `dispatched_at`
  // guard is right and is not what needs fixing. What can slip is DELIVERY: the
  // message rides the normal inter-agent queue, and a busy session may only read
  // it after finishing that round, by which time the card has moved on. Observed
  // on a live install, on more than one card.
  //
  // A status check at dispatch time therefore cannot help (the card is not yet
  // `testing` when the message is written), so the guard has to travel WITH the
  // message and be re-evaluated by the reader. The wasted round is the mild
  // outcome; the expensive one is a second attempt producing parallel work on the
  // same target -- a SECOND test file for one controller, with its own fixture,
  // maintained in two places. The receiving agent's own rules already forbid that,
  // but they cannot fire on a task the agent has no reason to think is finished.
  //
  // The check is handed over as a runnable command, like every other step here:
  // an instruction the reader has to compose is one it can skip. There is no
  // single-card GET endpoint, hence the board fetch plus a one-field extract.
  //
  // The isinstance(list) branch is not defensive padding: measured while writing
  // this, an unreadable token makes the endpoint answer with an error OBJECT, and
  // iterating that dict yields its KEYS, so the naive one-liner dies on a Python
  // TypeError. A traceback is the one answer this line must never give -- the
  // reader would have no status and no idea why, and the likeliest reaction to a
  // broken pre-flight check is to skip it. Echoing the server's own error keeps it
  // actionable.
  const statusProbe =
    `  curl -s ${auth} ${base}/api/kanban | python3 -c "import sys,json;d=json.load(sys.stdin);print(next((c['status'] for c in d if c.get('id')=='${id}'),'nincs ilyen kartya') if isinstance(d,list) else 'ismeretlen -- a szerver nem kartya-listat adott: '+str(d)[:120])"`
  return [
    'MIELŐTT NEKIKEZDESZ: nézd meg a kártya AKTUÁLIS státuszát. Ez az üzenet egy foglalt session sorában KÉSHET, és közben a munka elkészülhetett:',
    statusProbe,
    'Ha a válasz már "testing", "waiting" vagy "done", NE kezdj bele -- az üzenet későn ért ide, a munka már áll. Egy második nekifutás párhuzamos, két helyen karbantartott munkát szül (például egy MÁSODIK teszt-fájlt ugyanarra a vezérlőre). Ilyenkor jelezd a delegálódnak, és ne írj kódot.',
    '',
    'A kártyát in_progress-re húzták. Amikor VÉGEZTÉL, két lépés (mindkettő a kártyára kerül, a web UI-ban látszik):',
    '',
    '1) Írj egy rövid eredmény-összefoglalót kommentként (1-2 mondat: mi lett a vége):',
    `  curl -s -X POST ${commentUrl} \\`,
    `    ${auth} \\`,
    `    -H 'Content-Type: application/json' \\`,
    `    -d '{"author":"${target}","content":"AZ EREDMENY ROVIDEN"}'`,
    '',
    '2) Állítsd a kártyát done-ra:',
    `  curl -s -X POST ${moveUrl} \\`,
    `    ${auth} \\`,
    `    -H 'Content-Type: application/json' \\`,
    `    -d '{"status":"done"}'`,
    '',
    `Ha elakadtál / ${escalateTo} döntésére/lépésére vársz: NE csak status="waiting"-et állíts be. HÁROM lépés kell EGYÜTT:`,
    `  a) Írj egy kommentet ami KÖZVETLENÜL ${escalateTo}-hez szól, egyértelműen megfogalmazva mit kell eldöntenie/megtennie (NE a saját belső elemzésedet írd oda) -- ugyanaz a comments hívás mint fent, "content" mezőben.`,
    `  b) Told át a kártyát ${escalateTo}-re, hogy egyértelmű legyen a felelősség (a te neved NE maradjon rajta, ha nem te vagy a blokkoló):`,
    `     curl -s -X PUT ${cardUrl} \\`,
    `       ${auth} \\`,
    `       -H 'Content-Type: application/json' \\`,
    `       -d '{"assignee":"${escalateTo}"}'`,
    `  c) Csak EZUTÁN állítsd a kártyát status="waiting"-re (a fenti move-hívással, "waiting" értékkel "done" helyett).`,
    isMainAgent
      ? `Ez azért kritikus, mert ${OWNER_NAME} nem tudja kitalálni a dashboardon hogy egy nála maradt/rossz-assignee-jű, homályos kártya rá vár -- explicit átadás + explicit kérdés nélkül a felelősség-váltás elvész.`
      : `FONTOS: ${OWNER_NAME}-hez (az operátorhoz) EGYENESEN NE told át a kártyát, még ha a blokk végül tőle igényel is döntést -- ${MAIN_AGENT_ID} a delegálód, ő triázsol és ő dönti el, hogy tovább kell-e ${OWNER_NAME}-hez eszkalálnia. Ez azért kritikus, mert ${MAIN_AGENT_ID} nem tudja kitalálni a dashboardon hogy egy nála maradt/rossz-assignee-jű kártya rá vár -- explicit átadás + explicit kérdés nélkül a felelősség-váltás elvész.`,
    'A "done"-t mindenképp te jelezd — a dashboard csak az in_progress/waiting állapotot követi automatikusan a session aktivitásából. Az eredmény-kommentet (1) ne hagyd ki: az a kártyán a látható eredmény.',
  ].join('\n')
}

// Option D: kanban -> agent dispatch. When a card moves to in_progress, wake the
// assigned agent once via the inter-agent message router (createAgentMessage),
// which gives retry / dedup / trust-wrapping / busy-receiver handling for free.
// dispatched_at is the once-only guard; errors never block the card move.
// `actor` is the mover: an agent that moves its own card is not re-woken (self-move).
function fireKanbanDispatch(id: string, actor?: string | null): void {
  try {
    const card = getKanbanCard(id)
    if (!card || card.dispatched_at) return
    // Who the card names. Whether that agent can work is the live gate's call
    // (#1008): signed out, stopped or out of quota = a live agent takes the card
    // at once, and with nobody live nothing is queued.
    const opts = {
      ownerName: OWNER_NAME,
      botName: BOT_NAME,
      mainAgentId: MAIN_AGENT_ID,
      agentNames: listAgentNames(),
      isRunning: () => true,
      actor,
    }
    const named = resolveKanbanDispatchTarget(card.assignee, opts)
    if (!named) return
    const verdict = decideLiveRecipient(MAIN_AGENT_ID, named)
    if (verdict.action === 'refuse') {
      logger.warn({ id, assignee: card.assignee, reason: verdict.reason }, 'Kanban dispatch not sent: no live agent')
      return
    }
    const target = verdict.action === 'redirect' ? verdict.to : named
    // The stand-in may be the very agent that moved the card.
    if (!resolveKanbanDispatchTarget(target, opts)) return
    const desc = (card.description ?? '').trim()
    const body = `[Kanban feladat #${id}]: ${card.title}${desc ? ' — ' + desc : ''}\n\n${kanbanMoveInstructions(id, target)}`
    createAgentMessage(MAIN_AGENT_ID, target, verdict.action === 'redirect' ? redirectedContent(named, verdict.reason, body) : body)
    markKanbanCardDispatched(id)
    logger.info({ id, target, assignee: card.assignee }, 'Kanban in_progress dispatch fired')
  } catch (err) {
    logger.warn({ err, id }, 'Kanban dispatch failed (card move still succeeded)')
  }
}

// Keys a PUT /api/kanban/:id body may carry: the writable fields, every real
// column (read-only ones are ignored by updateKanbanCard), the GET-embedded
// arrays and `actor`. Read from the live schema so a new column never 400s.
function kanbanPutAcceptedKeys(): Set<string> {
  const cols = (getDb().prepare('PRAGMA table_info(kanban_cards)').all() as { name: string }[]).map((c) => c.name)
  return new Set<string>([...KANBAN_WRITABLE_FIELDS, ...cols, 'seq', 'last_status_at', 'labels', 'blockers', 'actor', 'all_points_done', 'confirm_open_parts', 'ui_clickthrough_skip_reason'])
}

/** #464: refuse a move to waiting while the card has open points. Returns true when it answered 409. */
async function refuseUnfinishedWaiting(ctx: RouteContext, id: string, newStatus: unknown, body: Record<string, unknown>): Promise<boolean> {
  if (newStatus !== 'waiting') return false
  const prev = getKanbanCard(id)?.status
  const refusal = checkWaitingMove({
    prevStatus: prev,
    newStatus: 'waiting',
    agentCaller: ctx.auth?.kind !== 'session',
    allPointsDone: body.all_points_done,
    confirmOpenParts: body.confirm_open_parts,
    children: getChildCards(id).map((c) => ({ seq: c.seq, title: c.title, status: c.status })),
  })
  if (refusal) { json(ctx.res, refusal, 409); return true }
  // #763: UI work does not reach waiting without the trace of a real-browser click-through.
  const agentCaller = ctx.auth?.kind !== 'session'
  if (agentCaller && prev !== 'waiting') {
    const card = getKanbanCard(id)
    const texts = getKanbanComments(id).map((c) => c.content)
    const skip = body.ui_clickthrough_skip_reason
    const click = checkClickthroughMove({
      prevStatus: prev, newStatus: 'waiting', agentCaller,
      uiTouched: card?.seq != null ? await cardTouchesWebUi(PROJECT_ROOT, Number(card.seq), texts) : null,
      commentTexts: texts, skipReason: skip,
    })
    if (click) { json(ctx.res, click, 409); return true }
    if (typeof skip === 'string' && skip.trim().length >= 15) {
      try { addKanbanComment(id, String(body.actor || 'system'), `Felületi végigkattintás kihagyva, indok: ${skip.trim()}`) } catch { /* the move itself goes on */ }
    }
  }
  return false
}

// #419 (rebuilt from upstream HBKANBANDRIFT819): the heartbeat-summary payload,
// shaped so a TRUNCATED read still carries the truth: `counts` is the first
// key (a reader that loses the tail loses list items, never the numbers),
// titles are cut server-side, and the waiting LIST is capped while
// counts.waiting always carries the full total.
export const HEARTBEAT_SUMMARY_TITLE_MAX = 160
export const HEARTBEAT_SUMMARY_WAITING_CAP = 8

type HeartbeatSummaryCard = {
  id: string; title: string; status: string; priority: string;
  assignee?: string | null; updated_at?: number | null;
}

export function buildHeartbeatSummaryResponse(
  summary: { urgent: HeartbeatSummaryCard[]; in_progress: HeartbeatSummaryCard[]; waiting: HeartbeatSummaryCard[] },
  newHotMemories1h: number,
  plannedCount: number,
  dbSizeMb: number | null,
  tokenPrune: TokenPruneLag,
) {
  const trunc = (t: string) =>
    t.length > HEARTBEAT_SUMMARY_TITLE_MAX ? t.slice(0, HEARTBEAT_SUMMARY_TITLE_MAX) + '…' : t
  const slim = (c: HeartbeatSummaryCard) => ({
    id: c.id, title: trunc(c.title), status: c.status, priority: c.priority, assignee: c.assignee ?? null,
  })
  const waitingRecent = [...summary.waiting]
    .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
    .slice(0, HEARTBEAT_SUMMARY_WAITING_CAP)
  return {
    counts: {
      urgent: summary.urgent.length,
      in_progress: summary.in_progress.length,
      waiting: summary.waiting.length,
      planned: plannedCount,
      // Counted for the MAIN agent, server-side: nothing for a round to rewrite.
      new_hot_memories_1h: newHotMemories1h,
      // null = could not measure; never a fake 0.
      db_size_mb: dbSizeMb,
    },
    token_prune: tokenPrune,
    urgent: summary.urgent.map(slim),
    waiting: waitingRecent.map(slim),
    waiting_shown: Math.min(summary.waiting.length, HEARTBEAT_SUMMARY_WAITING_CAP),
  }
}

// The methods the single-card path actually serves. One source, so the Allow header can never drift from the
// branches it describes -- advertising a method that is not routed would send the caller further into the same fog.
const KANBAN_CARD_METHODS = ['GET', 'PUT', 'DELETE'] as const

export async function tryHandleKanban(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (path === '/api/kanban' && method === 'GET') {
    // Embed each card's labels in one extra JOIN query (getLabelsForAllCards)
    // instead of an N+1 per-card lookup, so the footer-pill UI gets
    // everything it needs in a single round trip.
    const labelsByCard = getLabelsForAllCards()
    const cards = listKanbanCards().map((card) => ({ ...card, labels: labelsByCard.get(card.id) ?? [] }))
    jsonMaybeGzip(req, res, cards)
    return true
  }

  if (path === '/api/kanban/heartbeat-summary' && method === 'GET') {
    json(res, buildHeartbeatSummaryResponse(getHeartbeatKanbanSummary(), countNewHotMemories(MAIN_AGENT_ID), countPlannedKanbanCards(), getDbFileSizeMb(), getTokenPruneLag()))
    return true
  }

  if (path === '/api/kanban/labels' && method === 'GET') {
    json(res, listLabels())
    return true
  }

  // Just the ids, board + archive. The frontend turns a card id appearing in
  // ANY text (activity feed, messages, approvals, comments, memories...) into a
  // link, and agents write those references inconsistently -- "#<id>", "Kartya
  // <id>", or the bare id -- so the only reliable test of "is this hex blob a
  // card?" is membership in this set. Ids only: one cheap query, no card bodies.
  // Every card id, plus just enough to LABEL a reference. The linkifier used
  // to render a bare "e88fd8e2", which tells the reader nothing -- Boss asked
  // for the subject next to the number ("minden egyes szam utan legyen egy
  // targymezo leiras"). Seq/title/status live here rather than being looked up
  // from the kanban page's own card array because references are linkified on
  // pages that never load that array (approvals, activity feed).
  if (path === '/api/kanban/card-ids' && method === 'GET') {
    // seq is the rowid, exactly as listKanbanCards() derives it -- there is no
    // seq column, and the number the board shows has to match this one.
    const rows = getDb().prepare('SELECT id, rowid AS seq, title, status FROM kanban_cards').all() as
      { id: string; seq: number | null; title: string; status: string }[]
    jsonMaybeGzip(req, res, rows)
    return true
  }

  if (path === '/api/kanban/labels' && method === 'POST') {
    const body = await readBody(req)
    const { name, color } = JSON.parse(body.toString()) as { name?: string; color?: string }
    if (!name || !name.trim()) { json(res, { error: 'Címke neve kötelező' }, 400); return true }
    // Colour is validated against the configured palette (KANBAN_LABEL_COLORS)
    // rather than accepted as free-text, so every label's colour traces back
    // to the single configurable source instead of an arbitrary per-request value.
    // (compared normalized: a palette written as `red` matches a request for red)
    const { color: resolvedColor, replaced } = resolveLabelColor(color, KANBAN_LABEL_COLORS)
    if (replaced && color !== undefined) logger.warn({ path }, 'Kanban label POST: colour not in the palette, the first palette colour was used')
    const id = randomUUID().slice(0, 8)
    const label = createLabel({ id, name: name.trim(), color: resolvedColor })
    json(res, label)
    return true
  }

  const labelMatch = path.match(/^\/api\/kanban\/labels\/([^/]+)$/)
  if (labelMatch && method === 'PUT') {
    const id = decodeURIComponent(labelMatch[1])
    const body = await readBody(req)
    const { name, color } = JSON.parse(body.toString()) as { name?: string; color?: string }
    const fields: { name?: string; color?: string } = {}
    if (name !== undefined) {
      if (!name.trim()) { json(res, { error: 'Címke neve kötelező' }, 400); return true }
      fields.name = name.trim()
    }
    if (color !== undefined) {
      // a client sending a legacy label's current colour back keeps it
      const existing = getLabel(id)
      const resolved = resolveLabelColor(color, KANBAN_LABEL_COLORS, existing?.color)
      // (an unknown id gets a 404 below, not a log line)
      if (resolved.replaced && existing) logger.warn({ id }, 'Kanban label PUT: colour not in the palette and not the label\'s own, the first palette colour was used')
      fields.color = resolved.color
    }
    if (updateLabel(id, fields)) { json(res, { ok: true }); return true }
    json(res, { error: 'Címke nem található' }, 404)
    return true
  }
  if (labelMatch && method === 'DELETE') {
    const id = decodeURIComponent(labelMatch[1])
    if (deleteLabel(id)) { json(res, { ok: true }); return true }
    json(res, { error: 'Címke nem található' }, 404)
    return true
  }

  const cardLabelsMatch = path.match(/^\/api\/kanban\/([^/]+)\/labels$/)
  if (cardLabelsMatch && method === 'GET') {
    const cardId = decodeURIComponent(cardLabelsMatch[1])
    json(res, getLabelsForCard(cardId))
    return true
  }
  if (cardLabelsMatch && method === 'POST') {
    const cardId = decodeURIComponent(cardLabelsMatch[1])
    if (!getKanbanCard(cardId)) { json(res, { error: 'Kártya nem található' }, 404); return true }
    const body = await readBody(req)
    // Accept `id` as an alias for `labelId` -- API callers reasonably send either,
    // since GET /api/kanban/labels returns objects keyed by `id`, not `labelId`.
    const parsed = JSON.parse(body.toString()) as { labelId?: string; id?: string }
    const labelId = parsed.labelId ?? parsed.id
    if (!labelId) { json(res, { error: 'labelId mező kötelező' }, 400); return true }
    if (!getLabel(labelId)) {
      // Common mistake: sending the label's `name` where an `id` is expected -- GET
      // /api/kanban/labels lists both, so this is an easy mix-up. Point at the real id
      // instead of a bare "not found" that reads as if the label doesn't exist at all.
      const byName = listLabels().find((l) => l.name === labelId)
      if (byName) {
        json(res, { error: `Címke nem található id alapján -- a "${labelId}" egy név, nem id. Használd az id-t: ${byName.id}` }, 404)
        return true
      }
      json(res, { error: 'Címke nem található' }, 404)
      return true
    }
    addLabelToCard(cardId, labelId)
    json(res, { ok: true })
    return true
  }

  const cardLabelDeleteMatch = path.match(/^\/api\/kanban\/([^/]+)\/labels\/([^/]+)$/)
  if (cardLabelDeleteMatch && method === 'DELETE') {
    const cardId = decodeURIComponent(cardLabelDeleteMatch[1])
    const labelId = decodeURIComponent(cardLabelDeleteMatch[2])
    if (removeLabelFromCard(cardId, labelId)) { json(res, { ok: true }); return true }
    json(res, { error: 'A kártyán nincs ilyen címke' }, 404)
    return true
  }

  if (path === '/api/kanban-projects' && method === 'GET') {
    // A projektek (Iroda -> Projektek) akkor is a szurobe tartoznak, ha meg
    // nincs kartyajuk -- kulonben egy friss projekt szurese "Mind"-re ugrana.
    const values = listKanbanProjects()
    const seen = new Set(values)
    for (const pid of listActiveProjectIds()) if (!seen.has(pid)) values.push(pid)
    json(res, values)
    return true
  }

  if (path === '/api/kanban/assignees' && method === 'GET') {
    const agents = listAgentNames().map((name) => ({ name, type: 'agent', displayName: readAgentDisplayName(name) || name }))
    json(res, [
      { name: OWNER_NAME, type: 'owner' },
      { name: BOT_NAME, type: 'bot' },
      ...agents,
    ])
    return true
  }

  if (path === '/api/kanban' && method === 'POST') {
    const body = await readBody(req)
    const data = JSON.parse(body.toString())
    // A kartya-letrehozas OSSZES szabalya (kotelezo cimke, kapcsolodo kartyak
    // ketiranyu belinkelese, projekt-kotes) egy helyen all: `kanban-create.ts`.
    // Azert ott, mert a Munkapad agense UGYANAZT a kaput hasznalja -- ket
    // masolatbol az egyik elobb-utobb lemaradna.
    const out = createCardWithRules(data)
    if (!out.ok) {
      if (out.code === 'related_required') { json(res, { error: out.error, similar: out.similar }, 400); return true }
      if (out.code === 'same_project') { json(res, { error: out.error, code: 'same_project', cards: out.cards }, 409); return true }
      if (out.code === 'project_required') { json(res, { error: out.error, code: 'project_required', projects: out.projects }, 400); return true }
      if (out.code === 'id_taken') { json(res, { error: out.error, id: out.id, archived: out.archived }, 409); return true }
      json(res, { error: out.error }, 400)
      return true
    }
    json(res, { ok: true, id: out.id, labels: out.labels, linked: out.linked })
    return true
  }

  // Rebuilt from upstream 1b0878897 (#1807): a write that lands on an ARCHIVED card used to answer exactly
// like one on a live card, so the writer never learned that nobody reads the card any more. The write
// still happens (a 409 would break every caller that closes or comments after archiving); the successful
// response says it, additively. On a live card the response is unchanged: no field at all.
const archivedNote = (card: { archived_at: number | null } | undefined): { archived?: true } =>
  card && card.archived_at != null ? { archived: true } : {}

  const kanbanCardMatch = path.match(/^\/api\/kanban\/([^/]+)$/)
  if (kanbanCardMatch && method === 'PUT') {
    const id = decodeURIComponent(kanbanCardMatch[1])
    const body = await readBody(req)
    const data = JSON.parse(body.toString())
    // Rebuilt from upstream 48b90ba6 (#413): an unknown key (e.g. a
    // `description_append` that is not a column) was dropped silently while the
    // PUT answered 200 -- a closing note lost with a success reply. Refuse it,
    // naming what IS accepted. Accepted-and-ignored: every real column (the
    // dashboard PUTs a whole `{...card}` from SELECT *, so the list is read from
    // the table itself and a later migration cannot turn UI edits into 400s),
    // the GET-embedded arrays, and `actor` (who moved it -- approvals).
    const known = kanbanPutAcceptedKeys()
    const unknown = Object.keys(data ?? {}).filter((k) => !known.has(k))
    if (unknown.length > 0) {
      const accepted = KANBAN_WRITABLE_FIELDS.join(', ')
      json(res, {
        error: 'unknown_field',
        fields: unknown,
        accepted: [...KANBAN_WRITABLE_FIELDS],
        message: `Ismeretlen mező a kártya-módosításban: ${unknown.join(', ')} -- a kártya NEM változott. Írható mezők: ${accepted}. / Unknown field(s) in the card update: ${unknown.join(', ')} -- the card was NOT changed. Writable fields: ${accepted}.`,
      }, 400)
      return true
    }
    const badField = kanbanFieldRefusal(data)
    if (badField) { json(res, { error: 'invalid_field', message: badField }, 400); return true }
    if (data.project !== undefined) data.project = resolveProjectRef(data.project)
    // #795: a card may stay in a project that was archived later (the dashboard sends the whole card back), but
    // it cannot be moved INTO one.
    if (typeof data.project === 'string' && data.project && data.project !== getKanbanCard(id)?.project) {
      const refusal = refuseArchivedProject(data.project)
      if (refusal) { json(res, { error: refusal.error, code: refusal.code, projects: refusal.projects }, 400); return true }
    }
    // Rebuilt from upstream 94765127: a re-parent that would close a loop is
    // refused, and a parent that does not exist is a clean 404 (it used to reach
    // the UPDATE and throw a FOREIGN KEY error).
    if (typeof data.parent_id === 'string' && data.parent_id) {
      if (!getKanbanCard(data.parent_id)) {
        json(res, { error: 'A szülő kártya nem található / Parent card not found' }, 404)
        return true
      }
      if (parentWouldCycle(id, data.parent_id)) {
        json(res, { error: 'A szülő kártya hurkot zárna (a kártya a saját őse lenne) / That parent would make the card its own ancestor' }, 409)
        return true
      }
    }
    if (await refuseUnfinishedWaiting(ctx, id, data.status, data)) return true
    if (updateKanbanCard(id, data)) {
      if (data.status === 'waiting') ensureApprovalForWaitingCard(id, data.actor)
      // ...and the symmetric half: leaving waiting closes the request that
      // entering it raised. Guarded on status being present at all, because this
      // PUT also edits a card's text without touching its column.
      else if (typeof data.status === 'string' && data.status) {
        withdrawApprovalForCardLeavingWaiting(id, data.status, data.actor)
      }
      json(res, { ok: true, ...archivedNote(getKanbanCard(id)) })
      return true
    }
    json(res, { error: 'Kártya nem található' }, 404)
    return true
  }

  if (kanbanCardMatch && method === 'DELETE') {
    const id = decodeURIComponent(kanbanCardMatch[1])
    revertIdeaFromKanban(id)
    if (deleteKanbanCard(id)) { json(res, { ok: true }); return true }
    json(res, { error: 'Kártya nem található' }, 404)
    return true
  }

  const kanbanMoveMatch = path.match(/^\/api\/kanban\/([^/]+)\/move$/)
  if (kanbanMoveMatch && method === 'POST') {
    const id = decodeURIComponent(kanbanMoveMatch[1])
    const body = await readBody(req)
    const parsed = JSON.parse(body.toString())
    const { status, sort_order, actor, expected_status } = parsed
    // Upstream #1975 (rebuilt): optional compare-and-set guard. Absent
    // (undefined/null) keeps the old unconditional move. Present, it must name a
    // real status: an unknown value could never match, and a 409 would wrongly
    // suggest someone else moved the card.
    const hasExpected = expected_status !== undefined && expected_status !== null
    if (hasExpected && !(KANBAN_STATUSES as readonly string[]).includes(expected_status)) {
      json(res, { error: `Invalid expected_status. Accepted: ${KANBAN_STATUSES.join(', ')}` }, 400)
      return true
    }
    // #959: the move target is required and must be a real column -- same shared check as create/PUT, a clear 400 instead of a bare 500.
    const badStatus = kanbanFieldRefusal({ status: String(status) })
    if (badStatus) { json(res, { error: 'invalid_field', message: badStatus }, 400); return true }
    if (await refuseUnfinishedWaiting(ctx, id, status, parsed)) return true
    if (moveKanbanCard(id, status, sort_order ?? 0, actor, hasExpected ? { expectedStatus: expected_status } : undefined)) {
      // Wake the assigned agent once when the card enters in_progress -- unless
      // that agent is the one who moved it (self-pickup needs no wake-up).
      if (status === 'in_progress') fireKanbanDispatch(id, actor)
      // Kanban 2741d289 (#252). Boss: "ha az [a kartya] mar le van zarva, akkor
      // oda mar nem irok tobbet." A lezaras jelet a CSET-ben kell hagyni, mert a
      // kovetkezo dispatch-ot vegzo agens azt latja, nem az adatbazist.
      if (status === 'done') fireCodeSessionCloseNotice(id)
      // A card only belongs in waiting once the work on it is finished, so
      // waiting MEANS "done, awaiting Boss" -- and then Boss must actually have
      // something to decide about. Raising the approval here rather than
      // leaving it as a second, forgettable step is Boss's instruction of
      // 2026-08-11: "az hogy betesz barki barmit a varakozoba, az valtja ki
      // hogy a jovairasba is bekeruljon". Covers the dashboard drag too, not
      // just agents following the workflow by hand.
      if (status === 'waiting') ensureApprovalForWaitingCard(id, actor)
      // Boss 2026-08-16: the waiting column and the approvals page must show the
      // same number. Entering raises, leaving withdraws -- without this half a
      // card dragged back to in_progress left its request pending for good.
      else withdrawApprovalForCardLeavingWaiting(id, status, actor)
      json(res, { ok: true, ...archivedNote(getKanbanCard(id)) })
      return true
    }
    // Nothing changed: a missing card stays the old 404; an existing card means
    // the guard did not hold, so tell the caller what the status actually is.
    const current = hasExpected ? getKanbanCard(id) : undefined
    if (current) {
      json(res, { error: 'status_conflict', current_status: current.status, expected_status }, 409)
      return true
    }
    json(res, { error: 'Kártya nem található' }, 404)
    return true
  }

  const kanbanArchiveMatch = path.match(/^\/api\/kanban\/([^/]+)\/archive$/)
  if (kanbanArchiveMatch && method === 'POST') {
    const id = decodeURIComponent(kanbanArchiveMatch[1])
    revertIdeaFromKanban(id)
    if (archiveKanbanCard(id)) { json(res, { ok: true }); return true }
    json(res, { error: 'Kártya nem található' }, 404)
    return true
  }

  if (path === '/api/kanban/archived' && method === 'GET') {
    const sp      = ctx.url.searchParams
    const q       = sp.get('q')?.trim() || undefined
    const project = sp.get('project')?.trim() || undefined
    const label   = sp.get('label')?.trim() || undefined
    const from    = sp.get('from')  ? Number(sp.get('from'))  : undefined
    const to      = sp.get('to')    ? Number(sp.get('to'))    : undefined
    const limit   = Math.min(Number(sp.get('limit') ?? 0) || Number(getEffectiveSettingValue('KANBAN_ARCHIVED_MAX_ROWS')), 5000)
    const labelsByCard = getLabelsForAllCards()
    const cards = listArchivedKanbanCards({ q, project, label, from, to, limit })
      .map(card => ({ ...card, labels: labelsByCard.get(card.id) ?? [] }))
    json(res, { cards, total: cards.length, limit })
    return true
  }

  const kanbanUnarchiveMatch = path.match(/^\/api\/kanban\/([^/]+)\/unarchive$/)
  if (kanbanUnarchiveMatch && method === 'POST') {
    const id = decodeURIComponent(kanbanUnarchiveMatch[1])
    if (unarchiveKanbanCard(id)) { json(res, { ok: true }); return true }
    json(res, { error: 'Kártya nem található vagy nincs archiválva' }, 404)
    return true
  }

  // Owner-only force release of the live claims on one card (#1057 / #1070). requireOwner runs FIRST: a 403 reads and
  // writes nothing and does not reveal whether the card exists.
  // The live claims on a card, for the card panel. `canRelease` tells the panel whether to draw the owner's button; the
  // POST below still decides by itself.
  const kanbanClaimsMatch = path.match(/^\/api\/kanban\/([^/]+)\/claims$/)
  if (kanbanClaimsMatch && method === 'GET') {
    const ref = decodeURIComponent(kanbanClaimsMatch[1])
    const card = resolveCardRefs(/^\d+$/.test(ref) ? `#${ref}` : ref)[0]
    json(res, { claims: card ? listCardClaims(card.cardId) : [], canRelease: canApproveSpecs(ctx.auth) })
    return true
  }

  const kanbanReleaseMatch = path.match(/^\/api\/kanban\/([^/]+)\/release-claims$/)
  if (kanbanReleaseMatch && method === 'POST') {
    const owner = requireOwner(ctx)
    if (!owner.ok) { json(res, { ok: false, error: owner.error, message: owner.message }, owner.status); return true }
    const out = releaseCardClaims(decodeURIComponent(kanbanReleaseMatch[1]), owner.username, { lang: reqLang(req, ctx.url) })
    json(res, out.body, out.status)
    return true
  }

  const kanbanCommentsMatch = path.match(/^\/api\/kanban\/([^/]+)\/comments$/)
  if (kanbanCommentsMatch && method === 'GET') {
    const cardId = decodeURIComponent(kanbanCommentsMatch[1])
    json(res, getKanbanComments(cardId))
    return true
  }
  if (kanbanCommentsMatch && method === 'POST') {
    const cardId = decodeURIComponent(kanbanCommentsMatch[1])
    // A comment for a card that does not exist used to be STORED, with HTTP 200:
    // `addKanbanComment` writes whatever card_id it is handed, and this branch
    // never looked the card up. The row then hangs off an id no board view
    // resolves -- the comment is invisible -- while the caller's only success
    // signal says it landed. The `/breakdown` branch below has always guarded
    // this way; the comment branch had not.
    //
    // This is not a hypothetical typo. `templates/CLAUDE.md.template` hands the
    // agent a curl with a literal `KARTYA_ID` to substitute; an agent that
    // forgets to substitute it gets a 200 and a comment on a card called
    // "KARTYA_ID". The same shape reaches the endpoint from a truncated id
    // column, or from a loop whose body kept its placeholder. Every one of
    // those is silent today.
    //
    // The lookup is exact, matching `getKanbanCard` everywhere else: no caller
    // in this repo constructs a prefix id (the dispatch instructions in
    // `kanbanMoveInstructions` interpolate the full id), so rejecting a
    // non-resolving id turns away only writes that were already lost.
    const card = getKanbanCard(cardId)
    if (!card) {
      json(res, { error: `Kártya nem található: ${cardId}. A komment NEM jött létre. Teljes azonosító kell, a rövidített (prefix) alak nem működik.` }, 404)
      return true
    }
    const body = await readBody(req)
    const { author, content } = JSON.parse(body.toString())
    if (!author || !content) { json(res, { error: 'Szerző és tartalom kötelező' }, 400); return true }
    // #404: egy elgepelt azonositora (pl. `cd19e75c-`) a komment eddig
    // "sikeresen" letrejott, de egy nem letezo kartyahoz -- a tablan sehol nem
    // latszott, a kuldo pedig azt hitte, megvan. A breakdown-ut mar igy vedekezik.
    if (!getKanbanCard(cardId)) { json(res, { error: 'Kártya nem található' }, 404); return true }
    // Code-side kanban-ref enforcement: rewrite `#<hex8>` references that map
    // to a real card into the human-facing `#<seq>` form before persistence
    // (#75 Cuzcoo dispatch). Random hex / non-matching tokens pass through.
    const normalizedContent = normalizeKanbanRefs(content, getKanbanSeqByIdPrefix)
    json(res, { ...addKanbanComment(cardId, author, normalizedContent), ...archivedNote(card) })
    return true
  }

  const kanbanEventsMatch = path.match(/^\/api\/kanban\/([^/]+)\/events$/)
  if (kanbanEventsMatch && method === 'GET') {
    const cardId = decodeURIComponent(kanbanEventsMatch[1])
    json(res, getKanbanCardEvents(cardId))
    return true
  }

  const breakdownMatch = path.match(/^\/api\/kanban\/([^/]+)\/breakdown$/)
  if (breakdownMatch && method === 'POST') {
    const cardId = decodeURIComponent(breakdownMatch[1])
    const card = getKanbanCard(cardId)
    if (!card) { json(res, { error: 'Kártya nem található' }, 404); return true }
    const existing = getChildCards(cardId)
    if (existing.length > 0) { json(res, { error: 'A kártya már rendelkezik subtask-okkal' }, 409); return true }
    try {
      const result = await generateBreakdown(card.title, card.description)
      json(res, { subtasks: result.subtasks })
    } catch (err) {
      logger.error({ err, cardId }, 'Breakdown generation failed')
      json(res, { error: (err as Error).message }, 500)
    }
    return true
  }

  const acceptMatch = path.match(/^\/api\/kanban\/([^/]+)\/breakdown\/accept$/)
  if (acceptMatch && method === 'POST') {
    const parentId = decodeURIComponent(acceptMatch[1])
    const parent = getKanbanCard(parentId)
    if (!parent) { json(res, { error: 'Szülő kártya nem található' }, 404); return true }
    const archivedRefusal = refuseArchivedProject(parent.project)
    if (archivedRefusal) { json(res, { error: archivedRefusal.error, code: archivedRefusal.code, projects: archivedRefusal.projects }, 400); return true }
    const body = await readBody(req)
    const { subtasks } = JSON.parse(body.toString()) as {
      subtasks: Array<{ title: string; description: string; assignee: string | null; priority: string }>
    }
    if (!Array.isArray(subtasks) || subtasks.length === 0) {
      json(res, { error: 'Subtask lista kötelező' }, 400)
      return true
    }
    const db = getDb()
    const created = db.transaction(() => {
      const ids: string[] = []
      for (const st of subtasks) {
        const id = randomUUID().slice(0, 8).toUpperCase()
        createKanbanCard({
          id,
          title: st.title,
          description: st.description,
          assignee: st.assignee ?? undefined,
          priority: (st.priority as any) ?? 'normal',
          project: parent.project ?? undefined,
          parent_id: parentId,
        })
        // Subtasks inherit the parent's labels -- a generated breakdown must
        // not be able to put label-less cards on the board either.
        applyCardLabels(id, getLabelsForCard(parentId).map(l => l.id))
        ids.push(id)
      }
      addKanbanComment(parentId, BOT_NAME, `Auto-breakdown: ${ids.length} subtask létrehozva (${ids.join(', ')})`)
      return ids
    })()
    json(res, { ok: true, created })
    return true
  }

  const childrenMatch = path.match(/^\/api\/kanban\/([^/]+)\/children$/)
  if (childrenMatch && method === 'GET') {
    const parentId = decodeURIComponent(childrenMatch[1])
    json(res, getChildCards(parentId))
    return true
  }

  // Rebuilt from upstream 1b0878897 (#1807): ONE card by id, archived ones included (the list GET leaves
  // those out), with its description. Last, after every fixed single-segment path (/api/kanban/archived,
  // /labels, /card-ids ...): placed earlier, those words would be read as a card id.
  const singleCardGetMatch = path.match(/^\/api\/kanban\/([^/]+)$/)
  if (singleCardGetMatch && method === 'GET') {
    const id = decodeURIComponent(singleCardGetMatch[1])
    const card = getKanbanCard(id)
    if (!card) { json(res, { error: `Kártya nem található: ${id}` }, 404); return true }
    json(res, card)
    return true
  }

  // Last, deliberately: every other single-card matcher above has had its turn, including the fixed paths that also
  // happen to be one segment long (/api/kanban/archived among them). Reached only when the path IS a single-card
  // path and the method is not one this route serves. Without it the request falls through to the server's
  // catch-all 404, whose body cannot be told apart from "no such card" (upstream #1375).
  if (path.match(/^\/api\/kanban\/([^/]+)$/)) {
    methodNotAllowed(res, method, KANBAN_CARD_METHODS)
    return true
  }

  return false
}
