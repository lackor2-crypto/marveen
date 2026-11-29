import {
  createAgentMessage, getPendingMessages, listAgentMessages,
  getAgentConversation, getAgentConversationThreads,
  getKanbanSeqByIdPrefix,
  markMessageDone, markMessageFailed, getAgentMessage,
  closeOtelSpan,
  getPendingBacklogByAgent,
  type AgentMessage,
} from '../../db.js'
import { logger } from '../../logger.js'
import { COORDINATOR_AGENT_ID } from '../../channel-coordinator/ingest.js'
import { OWNER_DASHBOARD_SENDER } from '../agent-message-wrap.js'
import { sanitizeAgentIdent } from '../../prompt-safety.js'

/** Ids whose messages are trusted as instructions -- never spoofable as a
 *  sender, directly or via the done-echo below. */
const RESERVED_SENDERS = new Set([COORDINATOR_AGENT_ID, OWNER_DASHBOARD_SENDER])
import { isKnownAgent } from '../agent-config.js'
import { OWNER_NAME, currentOwnerName } from '../../config.js'
import { readBody, json, jsonMaybeGzip, reqLang } from '../http-helpers.js'
import { hasNoInbox, isOwnerId } from '../agent-mailbox.js'
import { normalizeKanbanRefs } from '../kanban-ref-normalize.js'
import { notLiveText, COMPLETION_REPORT_PREFIX } from '../../agent-live-gate.js'
import { decideLiveRecipient } from '../agent-live-gate-runner.js'
import { checkCardWork, cardWorkNotice, claimCardWork, resolveCardRefs, type CardWorkNotice } from '../card-work-guard.js'
import { parseQualifiedId, formatQualifiedId } from '../federation/address.js'
import { getFederationConfig } from '../federation/config.js'
import type { RouteContext } from './types.js'

export async function tryHandleMessages(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx

  if (path === '/api/messages' && method === 'POST') {
    const body = await readBody(req)
    // A malformed body is a CLIENT error. Letting JSON.parse throw here turned
    // every mistyped curl into a 500 "Szerver hiba", which reads as "the server
    // broke" and sends the caller looking in the wrong place. (Measured
    // 2026-08-22 16:57:59 while testing the code bridge.)
    let parsed: { from: string; to: string; content: string; origin_note?: string; card?: string }
    try {
      parsed = JSON.parse(body.toString()) as typeof parsed
    } catch {
      json(res, { error: 'invalid JSON body' }, 400)
      return true
    }
    const { from, to, content, origin_note, card } = parsed
    if (!from?.trim() || !to?.trim() || !content?.trim()) {
      json(res, { error: 'from, to, and content are required' }, 400)
      return true
    }
    // Security: the channel-coordinator id grants channel-inbound delivery
    // (verbatim <channel> + reply-expected framing) in the message-router. The
    // ONLY legitimate writer of that id is the in-process coordinator, which
    // inserts directly into the DB -- it never POSTs here. The dashboard token
    // is readable by every sub-agent, so without this guard any sub-agent could
    // forge a reply-expected message addressed at the main agent. Reject it.
    //
    // CRITICAL: normalize with the EXACT function the router matches on
    // (sanitizeAgentIdent), NOT from.trim(). The router does
    // CHANNEL_COORDINATOR_AGENTS.has(sanitizeAgentIdent(from)), and
    // sanitizeAgentIdent STRIPS [^a-zA-Z0-9_-] rather than trimming. A bypass
    // like from="@telegram-coordinator" / "telegram-coordinator." survives
    // .trim() (!= the constant) yet sanitizes to "telegram-coordinator" in the
    // router -> channel-inbound with an attacker-controlled body. Matching the
    // router's normalization here closes that asymmetry.
    if (sanitizeAgentIdent(from) === COORDINATOR_AGENT_ID) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST forging channel-coordinator id')
      json(res, { error: 'from is reserved for the in-process channel coordinator' }, 403)
      return true
    }
    // Same guard for the owner-request sender: only the in-process dashboard
    // routes may speak as the owner (it is delivered as an instruction).
    if (sanitizeAgentIdent(from) === OWNER_DASHBOARD_SENDER) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST forging the dashboard-owner sender')
      json(res, { error: 'from is reserved for owner requests made on the dashboard' }, 403)
      return true
    }
    // Reserved RECIPIENTS: a message addressed to one of these ids and later
    // marked done would echo back as "[Eredmény]" FROM that id -- i.e. as a
    // channel-inbound / owner-request (executed as an instruction). Nobody
    // legitimately writes TO them through this endpoint (kanban #321, 1139).
    if (RESERVED_SENDERS.has(sanitizeAgentIdent(to))) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST addressed to a reserved sender id')
      json(res, { error: 'to is a reserved sender id and cannot receive agent messages' }, 403)
      return true
    }
    // Federation spoof guard: a slash-qualified from ("teodor/teodor") is the
    // provenance mark of a REMOTE sender and may only ever be written by the
    // token-authenticated /api/federation/inbox. Accepting it here would let
    // any dashboard-token holder (i.e. every local sub-agent) impersonate a
    // federation peer toward another local agent.
    if (from.includes('/')) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST with qualified from (federation impersonation guard)')
      json(res, { error: 'from must be a local agent id without "/" -- federated senders are only accepted via /api/federation/inbox' }, 403)
      return true
    }
    // From-authentication: accept messages only from registered fleet agents.
    // The shared Bearer token is readable by any sub-agent, so without this
    // check any process with the token could inject messages as an arbitrary
    // sender ("from": "zack" from an external attacker who obtained the token).
    // Server-side validation: the `from` claim must match a known agent on the
    // filesystem (agents/<id>/ directory, or MAIN_AGENT_ID). This is not
    // impersonation-proof between fleet agents (they share the same token) but
    // it closes the "unknown sender" injection path without per-agent secrets.
    //
    // The human OWNER is a legitimate sender too: the dashboard "Messages" page
    // composes with from=OWNER_NAME (resolveOwnerName -> the owner assignee), so
    // without this exemption the operator's own dashboard messages 403 with
    // "unknown agent". The owner is not a fleet agent (no agents/<id>/ dir), so
    // isKnownAgent alone rejects it. Match on the router's normalization to stay
    // symmetric with the other guards above.
    // Both names count: OWNER_NAME is read at start-up, currentOwnerName() is what
    // the dashboard offers after a rename without a restart.
    const isOwnerSender = from.trim() === currentOwnerName()
      || sanitizeAgentIdent(from) === sanitizeAgentIdent(OWNER_NAME)
    if (!isOwnerSender && !isKnownAgent(sanitizeAgentIdent(from))) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST from unregistered agent')
      json(res, { error: `unknown agent '${from.trim()}' -- from must be a registered fleet agent id` }, 403)
      return true
    }
    // Qualified to ("peer/agent"): validate at creation time so the sender
    // gets an actionable error NOW instead of a silent 1h abandon. Local
    // (slash-free) recipients are untouched.
    let storedTo = to.trim()
    if (storedTo.includes('/')) {
      const target = parseQualifiedId(storedTo)
      if (!target) {
        json(res, { error: 'Invalid federated address in to (expected "<system>/<agent>")' }, 400)
        return true
      }
      const cfg = getFederationConfig()
      if (!cfg.enabled) {
        json(res, { error: 'Federation is disabled on this system' }, 400)
        return true
      }
      // System ids are case-insensitive (stored lowercase in the config).
      // Normalize the STORED prefix too: the per-peer purge SQL and the
      // bridge's peer lookup key on it, and thread grouping in the UI should
      // not split 'Teodor/x' from 'teodor/x'. The agent segment is the
      // PEER's namespace -- leave its case alone.
      const targetSystem = target.system.toLowerCase()
      if (targetSystem === cfg.systemId) {
        json(res, { error: `'${target.system}' is this system -- address the agent locally as '${target.agent}'` }, 400)
        return true
      }
      if (!cfg.peers.some((p) => p.id === targetSystem)) {
        json(res, { error: `Unknown federation peer '${target.system}'` }, 400)
        return true
      }
      storedTo = formatQualifiedId(targetSystem, target.agent)
    } else if (storedTo.includes(':')) {
      // A colon-form 'to' ("federation:teodor:teodor", copied from an
      // <untrusted source> attribute) is NOT a valid address: it has no '/',
      // so it would be treated as a LOCAL recipient, never match a session,
      // and silently sit pending until the 1h abandon window. Reject it now
      // with the correct form. Safe: sanitizeAgentIdent strips ':', so no
      // legitimate local agent id can contain one, and the channel
      // coordinator inserts directly into the DB, bypassing this endpoint.
      json(res, { error: 'Invalid recipient: use "<system>/<agent>" (slash) for a federated address, not the "federation:x:y" source form' }, 400)
      return true
    }
    // Code-side enforcement of the kanban-ref convention: rewrite any
    // `#<hex8>` token that maps to a real kanban_cards row into its
    // human-facing `#<seq>` form before persistence, so the dashboard and
    // every downstream consumer sees the canonical reference even when a
    // sub-agent forgets the CLAUDE.md rule (#75 Cuzcoo dispatch).
    const normalizedContent = normalizeKanbanRefs(content.trim(), getKanbanSeqByIdPrefix)
    // Card 06f062e4: optional attributability tag, self-declared like `from`
    // itself -- capped short so it stays a label, not a second content field.
    const trimmedOriginNote = origin_note?.trim().slice(0, 120) || null
    // Kartya 8382d142 -- "ne legyen ketszer fent". Az inter-agent kiadas ugyanugy
    // munka-kiadas, mint a kod-hid: a 2026-09-06-i duplikacio EPP igy tortent
    // (az egyik vegrehajto uzenetben kapta a feladatot, semmi nyoma nem volt a
    // code_tasks-ban). Ket kulonbseg a kod-hidhoz kepest, szandekosan:
    //   - Uzenetet SOHA nem utasitunk el. Egy uzenet lehet kerdes, valasz vagy
    //     visszajelzes; a 403 itt tobb kart okozna, mint amennyit megelozne.
    //     Csak figyelmeztetunk, es a kuldo dont.
    //   - Bejelentest (claim) CSAK a kifejezett `card` mezore irunk. Egy sima
    //     chat-emlites ("kosz a #134-et") nem foglalhatja le a kartyat; aki a
    //     mezot kitolti, az kimondta, hogy MUNKAT ad ki ra.
    let warning: CardWorkNotice | undefined
    const declared = card?.trim()
    const guardText = declared || normalizedContent
    const verdict = checkCardWork(guardText, { skipLanded: !declared, ignoreHolder: storedTo })
    if (verdict.kind === 'active') {
      const t0 = verdict.tasks[0]
      const c0 = verdict.claims[0]
      const who = t0 ? (t0.requestedBy ?? '?') : (c0 ? c0.holder : '?')
      const what = t0 ? `${t0.project} (${t0.status})` : (c0 ? c0.kind : '?')
      warning = cardWorkNotice('cb.warn.card_active_msg', { card: `#${verdict.card.seq}`, who, what })
      logger.warn({ from: from.trim(), to: storedTo, card: verdict.card.cardId, who, what }, 'Agent message dispatches work on a card that already has active work')
    } else if (declared && verdict.kind === 'landed') {
      const c = verdict.commits[0]!
      warning = cardWorkNotice('cb.warn.card_landed', { card: `#${verdict.card.seq}`, commit: c.hash.slice(0, 8), subject: c.subject })
    } else if (declared && verdict.kind === 'unknown') {
      // A NULLA ket dolgot jelenthet: ez az ag mondja ki, hogy nem lattunk oda.
      warning = cardWorkNotice('cb.warn.card_uncheckable', { detail: verdict.detail })
    }
    // #1008: work goes only to a live agent. A signed-out, stopped or
    // out-of-quota recipient (the main agent too) gets nothing queued: a live
    // agent takes the message at once and the sender is told who. With nobody
    // else live, the sender is told that instead of being left to wait.
    const sender = sanitizeAgentIdent(from)
    const live = decideLiveRecipient(from.trim(), storedTo)
    if (live.action !== 'deliver') {
      const lang = reqLang(req, url)
      const why = notLiveText(live.reason, lang)
      const self = live.action === 'redirect' && sanitizeAgentIdent(live.to) === sender
      if (live.action === 'refuse' || self) {
        const notice = cardWorkNotice(self ? 'msg.err.do_it_yourself' : 'msg.err.no_live_agent', { to: storedTo, why }, lang)
        logger.warn({ from: from.trim(), to: storedTo, reason: live.reason }, 'Agent message refused: recipient not live')
        json(res, { error: notice.message, errorKey: notice.key, message: notice.message }, 409)
        return true
      }
      warning = cardWorkNotice('msg.warn.redirected', { to: storedTo, why, standIn: live.to }, lang)
      logger.warn({ from: from.trim(), to: storedTo, standIn: live.to, reason: live.reason }, 'Agent message redirected to a live agent')
    }
    // #1003: only a browser signed in by name and password speaks as the owner.
    // The shared dashboard token (every agent reads it) and device keys do not,
    // and a federated recipient gets no local framing.
    const ownerVerified = ctx.auth?.kind === 'session' && isOwnerSender && !storedTo.includes('/')
    const msg = createAgentMessage(from.trim(), storedTo, normalizedContent, trimmedOriginNote, null, ownerVerified)
    if (declared) {
      // A cimzett a munkavegzo: a kovetkezo kiadas O rajta akad fenn, nem a kuldon.
      const target = resolveCardRefs(declared)[0]
      if (target) claimCardWork({ cardId: target.cardId, holder: msg.to_agent, kind: 'message', ref: String(msg.id) })
    }
    logger.info({ id: msg.id, from: msg.from_agent, to: msg.to_agent, originNote: msg.origin_note, card: declared ?? null, warning: warning?.key }, 'Agent message created')
    json(res, warning ? { ...msg, warning } : msg)
    return true
  }

  // Sidebar threads: one row per conversation peer (system agents excluded),
  // each with its count + most-recent message, recency computed per-peer.
  if (path === '/api/messages/threads' && method === 'GET') {
    json(res, getAgentConversationThreads())
    return true
  }

  // Backlog per agent: count + how long the oldest has been waiting. Cheap
  // enough to curl on a schedule; the point is that a growing queue behind a
  // busy agent becomes visible BEFORE someone mistakes it for lost messages.
  if (path === '/api/messages/backlog' && method === 'GET') {
    json(res, getPendingBacklogByAgent())
    return true
  }

  if (path === '/api/messages' && method === 'GET') {
    // An UNKNOWN filter param used to fall through to the global list: a typo,
    // or the plausible-but-wrong `agent_id`, silently returned the fleet's last
    // N messages instead of one agent's mailbox. Not an error, not an empty
    // list -- MORE than asked for, which is the expensive direction to be wrong
    // in: a caller acting in good faith on that answer reads other agents'
    // traffic as its own. Fail loudly instead.
    const KNOWN_PARAMS = new Set(['agent', 'status', 'limit', 'before'])
    const unknown = [...url.searchParams.keys()].filter((k) => !KNOWN_PARAMS.has(k))
    if (unknown.length) {
      json(res, {
        error: 'unknown query parameter',
        unknown,
        known: [...KNOWN_PARAMS],
        hint: 'the mailbox filter is "agent"; "agent_id" and "to" are not read',
      }, 400)
      return true
    }
    const agent = url.searchParams.get('agent') || ''
    const status = url.searchParams.get('status') || ''
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10), 200)
    const beforeRaw = url.searchParams.get('before')
    const before = beforeRaw !== null ? parseInt(beforeRaw, 10) : undefined

    let messages: AgentMessage[]
    if (status === 'pending' && agent) {
      messages = getPendingMessages(agent)
    } else if (status === 'pending') {
      messages = getPendingMessages()
    } else if (agent) {
      // SQL-filtered to THIS agent's last N (+ before-cursor pagination), not
      // global-last-N-then-JS-filter which starved rarely-active threads.
      messages = getAgentConversation(agent, limit, Number.isFinite(before as number) ? before : undefined)
    } else {
      messages = listAgentMessages(limit)
    }

    jsonMaybeGzip(req, res, messages)
    return true
  }

  const msgUpdateMatch = path.match(/^\/api\/messages\/(\d+)$/)
  if (msgUpdateMatch && method === 'PUT') {
    const id = parseInt(msgUpdateMatch[1], 10)
    const body = await readBody(req)
    const { status: newStatus, result } = JSON.parse(body.toString()) as { status: string; result?: string }

    let ok = false
    if (newStatus === 'done') ok = markMessageDone(id, result)
    else if (newStatus === 'failed') ok = markMessageFailed(id, result)

    if (ok) {
      const done = getAgentMessage(id)
      // Close the OTel span now that the message has a terminal status.
      if (done?.trace_id && done?.span_id) {
        closeOtelSpan(done.trace_id, done.span_id, Date.now(), newStatus === 'done' ? 'ok' : 'error')
      }
      // Notify the delegator: create a reverse message from executor → delegator so
      // they learn the result without polling. Use a sentinel prefix to break
      // ping-pong chains (the delegator might write back, which would trigger
      // markMessageDone on this notification; we skip creating ANOTHER notification
      // when the original content is already a completion report).
      if (done && done.from_agent !== done.to_agent && !done.content.startsWith(COMPLETION_REPORT_PREFIX)
        && !RESERVED_SENDERS.has(sanitizeAgentIdent(done.to_agent))
        // #1015: an undeliverable report became a handoff-failure notice, whose
        // closing queued the next undeliverable report.
        && !hasNoInbox(done.from_agent)) {
        const summary = result ? result.slice(0, 500) : '(nincs eredmény)'
        // #1008: a delegator that is not live gets nothing queued; with nobody
        // to take the report it stays on the original message's result.
        try {
          const report = createAgentMessage(
            done.to_agent,
            done.from_agent,
            `${COMPLETION_REPORT_PREFIX} msg_id:${id} status:${newStatus}\n\n${summary}`,
          )
          // The owner reads it on the Messages page; left pending it would fail.
          if (report.to_agent === done.from_agent && isOwnerId(report.to_agent)) {
            markMessageDone(report.id, 'Shown to the owner on the Messages page')
          }
        } catch (err) {
          logger.warn({ err, id, delegator: done.from_agent }, 'Completion report not queued')
        }
      }
      json(res, { ok: true }); return true
    }
    json(res, { error: 'Message not found or invalid status' }, 404)
    return true
  }

  return false
}
