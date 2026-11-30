/**
 * AGENT ORCHESTRATOR (kanban #336, 2. fazis, spec 5).
 *
 * A spec 16 lepese, ebben a sorrendben, egy helyen:
 *
 *   1. user message fogadasa        -> `runTurn(input)`
 *   2. session betoltese            -> `openSessionForWorkItem`
 *   3. projektkontextus             -> `buildContext`
 *   4. work item kontextus          -> `buildContext`
 *   5. releváns fajlok              -> `buildContext` (meretkorlatos)
 *   6. agent inference              -> `provider.stream()` a KOZOS kereten at
 *   7. terv                         -> a modell valasza (prozai vagy tool-hivas)
 *   8. tool kivalasztasa            -> `getTool`
 *   9. approval ellenorzes          -> `decideTool` + a MEGLEVO /api/approvals
 *  10. tool vegrehajtas             -> `runTool` (az azonnaliakat `executeTool`)
 *  11. eredmeny ellenorzese         -> a tool sajat `ok`/`code`/`detail`-je
 *  12. verzio                       -> KESOBBI FAZIS (a hook helye jelolve)
 *  13. preview                      -> KESOBBI FAZIS
 *  14. UI frissites                 -> a hivo (SSE) dolga
 *  15. agent valasz                 -> `text` esemenyek + mentes
 *  16. audit                        -> `auditWorkbench`
 *
 * MINDEN modell-hivas a kozos `UsageManager`-en megy at (spec 0.2). Ha nincs
 * szolgaltato vagy betelt a keret, az agens NEM nemul el: ember-nyelvu (HU/EN)
 * `notice` esemenyt ad, es a beszelgetesbe is bekerul.
 */
import { limitedAccountsText } from './accounts.js'
import { chatCaseKey } from '../workbench-chat-case.js'
import { readItemMaterials, recordTaskFromChat } from '../workbench-item-context.js'
import { randomUUID } from 'node:crypto'
import { MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'
import { getProject } from '../projects.js'
import { getWorkItem } from '../workbench.js'
import { createApproval, createAgentMessage, getApproval, getKanbanSeqByIdPrefix, listApprovals } from '../db.js'
import { describeToolApproval } from './approval-text.js'
import { buildContext, historyMessages } from './context.js'
import { auditWorkbench } from './audit.js'
import { runTool, toolResultForModel } from './execute.js'
import { msg, type Lang } from './messages.js'
import { triggerStateOf, triggerBlocksWork } from '../workbench-trigger.js'
import { pickAIProvider, whyNoAIProvider, type AIMessage, type AIProvider, type AIVia } from './provider.js'
import {
  addAgentMessage, claimAwaitingCallsForApproval, finishToolCall, isApprovalRunInProgress, listAgentMessages, listToolCalls, isApprovalConsumed, openSessionForWorkItem,
  projectSessionKey, startToolCall, listCaseMessages, listContextMessages,
  type AgentSessionRow,
} from './sessions.js'
import { decideTool, getTool } from './tools.js'
import { settleWorkbenchApprovals } from './approved-runner.js'
import { OFF_BUDGET, getRemaining, record, reserve } from './usage-manager.js'

/**
 * Hany tool-kor lehet egy forduloban. A tizedik kor mar nem terv, hanem kor.
 *
 * Miert 10 (es nem 4): egy hosszu fajl vegigolvasasa lapozassal (file.read
 * `offset`/`nextOffset`, #432) TOBB kort fogyaszt -- oldalankent egyet -- es a
 * 4-es keret elfogyott a valasz ELOTT. Merve (2026-09-28): egy 25 649 karakteres
 * terv-dokumentum 3-4 lapozast igenyelt, majd max_rounds-ba futott, mielott az
 * agens valaszolni tudott volna. 10 kor eleg a lapozashoz PLUSZ a valaszhoz, es
 * meg mindig megfogja a vegtelen tool-hurkot.
 */
/** #1033: the "out of quota" answers also say which account comes back when (as far as it is known). */
function withClosedAccounts(text: string, lang: 'hu' | 'en'): string {
  const list = limitedAccountsText(lang)
  return list ? `${text} ${list}.` : text
}

export const MAX_TOOL_ROUNDS = 10
/** Egy felhasznaloi uzenet felso hatara. */
export const MESSAGE_MAX_CHARS = 2_000_000

export type OrchestratorEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; status: 'running' | 'ok' | 'error' | 'needs_approval' | 'blocked'; detail?: string; approvalId?: string }
  /** Ember-nyelvu kozlendo, ami NEM a modelltol jon (keret, szolgaltato, korlat). */
  | { type: 'notice'; code: string; message: string }
  | { type: 'done'; model: string | null; via?: AIVia | null }
  | { type: 'error'; code: string; message: string; detail?: string }

export interface TurnInput {
  projectId: string
  workItemId: string | null
  message: string
  lang: Lang
  /** Ki kuldi -- az auditba es az approval `agent_id`-jebe ez kerul. */
  actor: string
  signal?: AbortSignal
  /** Melyik agens fiokjaval menjen (#402). Ures = a szolgaltato alapertelmezettje. */
  account?: string
}

export type TurnFailure =
  | { ok: false; code: 'project_not_found' | 'work_item_not_found' | 'message_required' | 'message_too_long'; message: string }

/** Egy felhasznaloi uzenet elozetes ellenorzese. Kulon, hogy a vegpont a
 *  streamelés MEGKEZDESE ELOTT tudjon rendes HTTP-hibat adni. */
export function validateTurn(input: TurnInput): TurnFailure | { ok: true } {
  const text = String(input.message ?? '').trim()
  if (!text) return { ok: false, code: 'message_required', message: msg('message_required', input.lang) }
  if (text.length > MESSAGE_MAX_CHARS) {
    return { ok: false, code: 'message_too_long', message: msg('message_too_long', input.lang, { max: MESSAGE_MAX_CHARS }) }
  }
  if (!getProject(input.projectId)) {
    return { ok: false, code: 'project_not_found', message: msg('work_item_not_found', input.lang) }
  }
  if (input.workItemId) {
    const item = getWorkItem(input.workItemId)
    if (!item || item.project_id !== getProject(input.projectId)?.id) {
      return { ok: false, code: 'work_item_not_found', message: msg('work_item_not_found', input.lang) }
    }
  }
  return { ok: true }
}

/** Egy munkadarabhoz egyszerre egy fordulo fut. */
const running = new Set<string>()
export function isTurnRunning(key: string): boolean { return running.has(key) }
/** #929: is ANY assistant turn running? (the Workbench tree then skips its remembered listing: the commands move files). */
export function anyTurnRunning(): boolean { return running.size > 0 }
/** A "fut mar" zar kulcsa: a munkadarab UGYE (mappaja, #821), vagy munkadarab nelkul a projekte.
 *  EGY helyen szamoljuk, hogy a teljes erteku mod, a felulet "fut-e meg"
 *  kerdese es a Leallitas ugyanazt a zarat lassa. */
export function turnKey(projectId: string, workItemId: string | null | undefined): string {
  return workItemId ? `item:${chatCaseKey(workItemId)}` : `project:${projectId}`
}
/** A zar lefoglalasa a projekt-asszisztensen KIVULI forduloknak (teljes
 *  erteku mod). false = mar fut egy valasz. */
export function claimTurn(key: string): boolean {
  if (running.has(key)) return false
  running.add(key)
  return true
}
export function releaseTurn(key: string): void { running.delete(key) }

/** A modell valasza tool-hivas-e. CSAK akkor, ha a TELJES valasz egy JSON
 *  objektum `tool` mezovel -- egy prozai valaszban emlitett JSON nem az. */
export function parseToolCall(text: string): { tool: string; input: Record<string, unknown> } | null {
  const whole = parseToolJson(text)
  if (whole) return whole
  // A model sometimes says a sentence first and puts the call on its own LAST line
  // (real case, 2026-10-02: "Megcsinalom neked ... {"tool":"workItem.writeText",...}" was shown
  // as text and nothing was written). A last line that is a complete call counts.
  const lines = text.trimEnd().split('\n')
  return lines.length > 1 ? parseToolJson(lines[lines.length - 1] || '') : null
}

/** Where a trailing line that may be a tool call starts (so the prose before it can be shown, the JSON never). */
export function trailingCallStart(soFar: string): number | null {
  const m = /(?:^|\n)([ \t]*\{[^\n]*)$/.exec(soFar)
  return m ? soFar.length - (m[1] as string).length : null
}

function parseToolJson(text: string): { tool: string; input: Record<string, unknown> } | null {
  const s = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  if (!s.startsWith('{') || !s.endsWith('}')) return null
  let j: unknown
  try { j = JSON.parse(s) } catch { return null }
  if (!j || typeof j !== 'object') return null
  const o = j as Record<string, unknown>
  if (typeof o.tool !== 'string' || !o.tool.trim()) return null
  const input = o.input && typeof o.input === 'object' ? o.input as Record<string, unknown> : {}
  return { tool: o.tool.trim(), input }
}

/** Lehet-e meg tool-hivas ebbol a szovegbol (streaming kozben). Amig igen,
 *  nem kuldjuk ki a darabokat -- kulonben a felhasznalo nyers JSON-t latna. */
export function mayBeToolCall(soFar: string): boolean {
  const s = soFar.trimStart().replace(/^```(?:json)?\s*/i, '').trimStart()
  return s === '' || s.startsWith('{') || '{'.startsWith(s.slice(0, 1))
}

/** #455: why THIS provider cannot answer -- a missing key of the chosen model is
 *  named, not reported as "no Claude account signed in". */
export function notReadyMessage(provider: AIProvider, lang: Lang): string {
  let keyFor: string | undefined
  try { keyFor = provider.availability().keyFor } catch { keyFor = undefined }
  return keyFor ? msg('model_key_missing', lang, { model: provider.model(), provider: keyFor }) : msg('no_provider', lang)
}

export function usageNotice(lang: Lang, account?: string): { code: string; message: string } | null {
  const r = getRemaining(account)
  if (r.allowed) return null
  if (r.reason === 'too_many_in_flight') {
    return { code: 'too_many_in_flight', message: msg('too_many_in_flight', lang, { n: r.usage.inFlight }) }
  }
  const pct = r.usage.usedPct === null ? '?' : Math.round(r.usage.usedPct)
  const reset = r.usage.resetsAt
    ? msg('limit_reset_known', lang, { when: new Date(r.usage.resetsAt).toLocaleString(lang === 'en' ? 'en-GB' : 'hu-HU') })
    : msg('limit_reset_unknown', lang)
  return { code: 'limit_critical', message: msg('limit_critical', lang, { pct, reset }) }
}

/**
 * A MEGLEVO jovahagyas-rendszer jegye egy toolhoz.
 *
 * Nem uj mechanizmus: ugyanaz a `createApproval` + `[APPROVAL_REQUEST]`
 * ertesites, amit a `routes/approvals.ts` hasznal, ugyanabba a listaba.
 */
export function requestToolApproval(params: {
  tool: string
  category: string
  actor: string
  projectId: string
  workItemId: string | null
  input: Record<string, unknown>
  lang?: Lang
}): string {
  const id = randomUUID()
  let projectName: string | null = null
  let workItemTitle: string | null = null
  try { projectName = getProject(params.projectId)?.name ?? null } catch { projectName = null }
  try { workItemTitle = params.workItemId ? getWorkItem(params.workItemId)?.title ?? null : null } catch { workItemTitle = null }
  const description = describeToolApproval({
    tool: params.tool, lang: params.lang ?? 'hu', projectName, projectId: params.projectId,
    workItemTitle, actor: params.actor || null, input: params.input, seqOf: getKanbanSeqByIdPrefix,
  })
  createApproval({
    id,
    // H4: a jegy gazdaja a fo agens (a Munkapad az o neveben dolgozik); a
    // dashboard-felhasznalo neve nem agens-azonosito -- az a leirasba kerul.
    agent_id: MAIN_AGENT_ID,
    category: params.category,
    action_description: description,
    // #406 bugkereses 5.: a KERO is a jegyben marad -- a jovahagyas utani futas
    // (approved-runner) az o nevében fut, nem a fo agensében.
    action_payload: JSON.stringify({ source: 'workbench', tool: params.tool, project: params.projectId, workItem: params.workItemId, input: params.input, actor: params.actor || null }),
  })
  try {
    createAgentMessage('system', MAIN_AGENT_ID, [
      '[APPROVAL_REQUEST]', `id=${id}`, `agent=${MAIN_AGENT_ID}`,
      `category=${params.category}`, `action=${description}`, 'timeout_at=null',
    ].join(' '))
  } catch (err) {
    logger.warn({ err, approvalId: id }, 'workbench-agent: approval notification failed')
  }
  return id
}

/**
 * A tool-bemenet kanonikus alakja (kulcs-sorrend fuggetlen), hogy egy
 * jovahagyas PONTOSAN arra a bemenetre szoljon, amit a tulajdonos latott.
 */
export function canonicalToolInput(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(norm)
    if (x && typeof x === 'object') {
      const o: Record<string, unknown> = {}
      for (const k of Object.keys(x as Record<string, unknown>).sort()) o[k] = norm((x as Record<string, unknown>)[k])
      return o
    }
    return x
  }
  return JSON.stringify(norm(v ?? {}))
}

/**
 * Van-e MAR jovahagyott, MEG FEL NEM HASZNALT jegy PONTOSAN erre a
 * tool-hivasra (tool + bemenet) -- igy a tulajdonos "igen"-je utan a
 * kovetkezo keres tenylegesen lefut, ujabb kerdes nelkul.
 *
 * A jegy a bemenethez kotott es EGYSZER hasznalhato: egy "igen" egy
 * konkret "Uj ajanlat" letrehozasara korabban a projekt osszes jovobeli
 * azonos nevu tool-hivasat engedte (barmilyen bemenettel, idokorlat nelkul)
 * -- egy torlesre adott igen igy barmelyik masik fajl torleset is fedte.
 *
 * ELOSZOR a SAJAT beszelgetes tool-hivasait nezzuk meg: ott a jegy azonositoja
 * BE VAN IRVA (`approval_id`), tehat pontosan, egy lekerdezessel eldol. A
 * projekt-szintu vegigolvasas csak tartalek, es az MERETKORLATOS.
 */
export function approvedApprovalFor(tool: string, projectId: string, sessionId?: string | null, input?: unknown): string | null {
  const want = canonicalToolInput(input)
  const usable = (id: string): boolean => {
    if (getApproval(id)?.status !== 'approved') return false
    // #406 bugkereses 3.: ha nem tudjuk megnezni, elhasznalt-e a jegy, akkor
    // NINCS jog -- egy mar felhasznalt "igen" nem futtathat ujra.
    try { return !isApprovalConsumed(id) } catch { return false }
  }
  if (sessionId) {
    try {
      for (const call of listToolCalls(sessionId)) {
        if (call.tool_name !== tool || !call.approval_id || call.status !== 'needs_approval') continue
        let got: unknown = {}
        try { got = JSON.parse(call.input_json || '{}') } catch { continue }
        if (canonicalToolInput(got) !== want) continue
        if (usable(call.approval_id)) return call.approval_id
      }
    } catch { /* nincs meg tabla: nincs jog, de ez nem hiba */ }
  }
  let rows: { id: string; action_payload: string | null }[]
  try {
    rows = listApprovals({ status: 'approved', limit: 500 }) as { id: string; action_payload: string | null }[]
  } catch {
    // Nincs meg approvals tabla (friss telepites): nincs jog, de ez nem hiba.
    return null
  }
  for (const a of rows) {
    try {
      const p = JSON.parse(a.action_payload || '{}')
      if (p.source === 'workbench' && p.tool === tool && p.project === projectId
        && canonicalToolInput(p.input) === want && usable(a.id)) return a.id
    } catch { /* egy serult payload nem ad jogot */ }
  }
  return null
}

/**
 * EGY beszelgetes-fordulo. Esemenyeket ad vissza, ahogy keletkeznek.
 *
 * A hivo (SSE-vegpont) csak tovabbitja oket; minden mentes (uzenet,
 * tool-hivas, audit) itt tortenik, tehat egy megszakadt kliens-kapcsolat nem
 * veszejti el a mar megtortent munkat.
 */
export async function* runTurn(input: TurnInput, providerOverride?: AIProvider): AsyncGenerator<OrchestratorEvent> {
  const lang = input.lang
  const project = getProject(input.projectId)
  if (!project) {
    yield { type: 'error', code: 'project_not_found', message: msg('work_item_not_found', lang) }
    return
  }
  const workItem = input.workItemId ? getWorkItem(input.workItemId) ?? null : null
  if (input.workItemId && (!workItem || workItem.project_id !== project.id)) {
    yield { type: 'error', code: 'work_item_not_found', message: msg('work_item_not_found', lang) }
    return
  }

  const key = turnKey(project.id, workItem?.id)
  if (running.has(key)) {
    yield { type: 'error', code: 'busy', message: msg('busy', lang) }
    return
  }
  running.add(key)
  // A tulajdonos EGY kerese: amit az agent erre a vasznon tesz, az a
  // visszavonasi naploban EGY lepes (v4 spec K-2.1).
  const turnId = randomUUID()

  let session: AgentSessionRow | null = null
  try {
    session = workItem
      ? openSessionForWorkItem(project.id, workItem.id, lang)
      : openSessionForWorkItem(project.id, projectSessionKey(project.id), lang)
    yield { type: 'session', sessionId: session.id }

    addAgentMessage(session.id, 'user', input.message.trim())
    // #794 (Boss TG 3795): an empty Kiváltó irat folder (and no "no document" tick) stops the turn BEFORE any model call:
    // the assistant says only that the trigger document must be found or ticked off first. Nothing is recorded or run.
    if (workItem) {
      let blocked = false
      try { blocked = triggerBlocksWork(triggerStateOf(project, workItem)) } catch { /* an unreadable state never blocks */ }
      if (blocked) {
        const m = msg('trigger_missing', lang)
        addAgentMessage(session.id, 'assistant', m, { model: null, via: null })
        yield { type: 'text', text: m }
        yield { type: 'done', model: null }
        return
      }
    }
    if (workItem) { try { recordTaskFromChat(workItem, project, input.message) } catch { /* the notes never stop a chat turn */ } }
    // #794 (Boss TG 10480): what was uploaded since the last pass is read out NOW, so this very turn already sees it. Bounded:
    // a slow OCR never holds the chat (it goes on in the background and the next turn / pass has it).
    if (workItem) {
      try { await Promise.race([readItemMaterials(workItem, project), new Promise<number>((r) => setTimeout(() => r(0), 25_000).unref?.())]) } catch { /* the sweep catches up */ }
    }
    auditWorkbench({ agent: input.actor, tool: 'workbench.chat', op: 'user-message', target: workItem?.id || project.id, cwd: project.id })

    const provider = providerOverride ?? pickAIProvider()
    if (!provider) {
      const m = whyNoAIProvider(lang)
      addAgentMessage(session.id, 'system', m)
      yield { type: 'notice', code: 'no_provider', message: m }
      yield { type: 'done', model: null }
      return
    }
    const avail = provider.availability()
    if (!avail.available) {
      const m = notReadyMessage(provider, lang)
      addAgentMessage(session.id, 'system', m)
      yield { type: 'notice', code: 'no_provider', message: m }
      yield { type: 'done', model: null }
      return
    }

    const ctx = await buildContext(project, workItem, lang)
    // #404 H2: a kozben eldontott jovahagyasok eredmenye MEG ez elott a
    // fordulo elott a beszelgetesbe kerul, hogy a modell is lassa.
    await settleWorkbenchApprovals(session.id).catch(() => 0)
    const history = historyMessages(listContextMessages(session.id))
    // A kontextus-blokk az ELSO user-uzenet ele kerul, hogy a modell a
    // tenyeket a keressel egyutt lassa.
    const messages: AIMessage[] = history.length
      ? [{ role: 'user', content: `${ctx.contextText}\n\n${history[0].content}` }, ...history.slice(1)]
      : [{ role: 'user', content: `${ctx.contextText}\n\n${input.message.trim()}` }]

    let lastModel: string | null = null
    let lastVia: AIVia | null = null
    // Az a fiok, amelyik ebben a korben mar valaszolt: a kovetkezo korben
    // elol marad, hogy egy beszelgetes ne ugraljon fiokok kozott.
    let stickyAccount: string | undefined
    // #455: a GLM / DeepSeek / OpenRouter / Ollama model is not on any Claude
    // account: no Claude 5-hour limit gates it and no account switch helps it.
    const onClaudeBudget = provider.onClaudeBudget?.() ?? true

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      // --- melyik fiokkal (#402) ------------------------------------------
      // Kimondott fiok: csak az. Kulonben a szolgaltato sorrendje (a legtobb
      // 5 oras kerettel rendelkezo elol); ha nincs lista, a szolgaltato
      // alapertelmezettje (`undefined` = fo fiok vagy API-kulcs).
      let candidates: (string | undefined)[] = !onClaudeBudget ? [] : input.account ? [input.account] : (provider.accounts?.() || [])
      if (stickyAccount && candidates.includes(stickyAccount)) {
        candidates = [stickyAccount, ...candidates.filter((a) => a !== stickyAccount)]
      }
      if (!candidates.length) candidates = [undefined]

      let full = ''
      let emitted = 0
      let failure: { code: string; message: string } | null = null
      let blockedAll: { code: string; message: string } | null = null
      let called = false

      for (let ai = 0; ai < candidates.length; ai++) {
        const account = candidates[ai]
        const isLast = ai === candidates.length - 1
        // --- a kozos keret kapuja (spec 0.2): a VALASZTOTT fiok 5 oras kerete
        const budgetKey = onClaudeBudget ? account : OFF_BUDGET
        const blocked = usageNotice(lang, budgetKey)
        if (blocked) {
          blockedAll = blocked
          // A levegoben levo hivasok szama nem fiokfuggo: masik fiok sem segit.
          if (blocked.code === 'too_many_in_flight') break
          continue
        }
        const res = reserve(budgetKey)
        if (!res.ok) {
          blockedAll = {
            code: res.reason,
            message: res.reason === 'too_many_in_flight'
              ? msg('too_many_in_flight', lang, { n: res.usage.inFlight })
              : msg('limit_critical', lang, { pct: res.usage.usedPct === null ? '?' : Math.round(res.usage.usedPct), reset: msg('limit_reset_unknown', lang) }),
          }
          if (res.reason === 'too_many_in_flight') break
          continue
        }

        called = true
        const startedAt = Date.now()
        full = ''
        emitted = 0
        failure = null
        let outcome: 'ok' | 'error' | 'limit' = 'ok'

        try {
          for await (const chunk of provider.stream({ system: ctx.system, messages, lang, signal: input.signal, account })) {
            if (chunk.kind === 'text') {
              full += chunk.text
              // Amig tool-hivas is lehet belole, nem kuldunk ki semmit.
              if (!mayBeToolCall(full)) {
                // A last line that starts like a call is held back too: prose before it goes out, the JSON never.
                const limit = trailingCallStart(full) ?? full.length
                const pending = full.slice(emitted, Math.max(emitted, limit))
                if (pending) { emitted += pending.length; yield { type: 'text', text: pending } }
              }
            } else if (chunk.kind === 'done') {
              lastModel = chunk.model
              lastVia = chunk.via ?? null
            } else {
              outcome = chunk.code === 'limit' ? 'limit' : 'error'
              // #426: ha a SZOLGALTATO utasitotta el limittel, ez a fiok
              // kerete fogyott el -- nem a kozos 5 oras kapu. Ha volt fallback,
              // ez a `failure` ugyis felulirodik a kovetkezo fiokkal; csak
              // akkor latszik, ha MINDEN fiok limitelt (auto), vagy ha a
              // felhasznalo EGY konkret, limitelt fiokot valasztott.
              failure = chunk.code === 'limit'
                ? !onClaudeBudget
                  ? { code: 'model_provider_limited', message: msg('model_provider_limited', lang, { model: provider.model() }) }
                  : input.account
                    ? { code: 'chosen_account_limited', message: withClosedAccounts(msg('chosen_account_limited', lang, { account: input.account }), lang) }
                    : { code: 'all_accounts_limited', message: withClosedAccounts(msg('all_accounts_limited', lang), lang) }
                : chunk.code === 'not_configured'
                  ? { code: 'no_provider', message: notReadyMessage(provider, lang) }
                  : chunk.code === 'no_answer'
                    ? { code: 'provider_no_answer', message: msg('provider_no_answer', lang) }
                    : { code: 'provider_failed', message: msg('provider_failed', lang, { detail: chunk.detail }) }
            }
          }
        } catch (e) {
          outcome = 'error'
          failure = { code: 'provider_failed', message: msg('provider_failed', lang, { detail: e instanceof Error ? e.message : String(e) }) }
        } finally {
          record(res.reservation.id, {
            agent: input.actor, model: provider.model(), outcome, durationMs: Date.now() - startedAt,
          })
        }

        // A fiok kerete elfogyott, es a user meg semmit nem latott: a
        // kovetkezo fiok probalja (#402). Kiment szoveg utan nincs csere --
        // egy felbeszakadt valaszt nem kezdunk ujra masik hangon.
        if (outcome === 'limit' && emitted === 0 && !isLast) {
          logger.info({ account, next: candidates[ai + 1] }, 'workbench: account hit its limit, trying the next one')
          continue
        }
        if (!failure && account) stickyAccount = account
        break
      }

      if (!called && blockedAll) {
        addAgentMessage(session.id, 'system', blockedAll.message)
        yield { type: 'notice', code: blockedAll.code, message: blockedAll.message }
        yield { type: 'done', model: lastModel, via: lastVia }
        return
      }

      if (failure) {
        addAgentMessage(session.id, 'system', failure.message)
        yield { type: 'notice', code: failure.code, message: failure.message }
        yield { type: 'done', model: lastModel, via: lastVia }
        return
      }

      const call = parseToolCall(full)
      if (!call) {
        // Prozai valasz: ami meg nem ment ki (mert tool-hivasnak nezett), most megy.
        const pending = full.slice(emitted)
        if (pending) yield { type: 'text', text: pending }
        addAgentMessage(session.id, 'assistant', full, { model: lastModel, via: lastVia })
        auditWorkbench({ agent: input.actor, tool: 'workbench.chat', op: 'agent-answer', target: workItem?.id || project.id, cwd: project.id })
        yield { type: 'done', model: lastModel, via: lastVia }
        return
      }

      // --- 8-11: tool kivalasztas, approval, vegrehajtas -------------------
      const tool = getTool(call.tool)
      if (!tool) {
        const m = msg('tool_unknown', lang, { tool: call.tool })
        yield { type: 'tool', name: call.tool, status: 'error', detail: m }
        messages.push({ role: 'assistant', content: full })
        messages.push({ role: 'user', content: `TOOL RESULT (${call.tool}): error -- no such tool. Use only the listed tools, or answer in prose.` })
        continue
      }

      const row = startToolCall(session.id, tool.name, call.input)
      yield { type: 'tool', name: tool.name, status: 'running' }

      const decision = decideTool(tool, input.actor)
      if (decision.kind === 'blocked') {
        const m = msg('tool_blocked', lang, { tool: tool.name })
        finishToolCall(row.id, 'blocked', { reason: 'autonomy_level', level: decision.level })
        auditWorkbench({ agent: input.actor, tool: tool.name, op: 'blocked', target: workItem?.id || project.id, cwd: project.id })
        yield { type: 'tool', name: tool.name, status: 'blocked', detail: m }
        messages.push({ role: 'assistant', content: full })
        messages.push({ role: 'user', content: `TOOL RESULT (${tool.name}): blocked by the owner's autonomy settings. Tell the owner in plain words; do not retry.` })
        continue
      }
      // A felhasznalt jegyet a futas soraba irjuk: igy egy "igen" EGY futast
      // enged (isApprovalConsumed), nem a kovetkezoket is.
      let usedApproval: string | null = null
      let claimedOriginals: string[] = []
      if (decision.kind === 'approval') {
        const already = approvedApprovalFor(tool.name, project.id, session.id, call.input)
        if (already) {
          // #406 bugkereses 2.: az eredeti varakozo sort MI foglaljuk le, hogy
          // a jovahagyas-feldolgozo ne futtassa le masodszor. Ha o mar viszi,
          // nem futtatjuk parhuzamosan -- az eredmeny magatol a beszelgetesbe kerul.
          claimedOriginals = claimAwaitingCallsForApproval(already)
          if (!claimedOriginals.length && isApprovalRunInProgress(already)) {
            finishToolCall(row.id, 'error', { code: 'approved_run_in_progress', approvalId: already })
            yield { type: 'tool', name: tool.name, status: 'error', detail: msg('tool_approved_run_in_progress', lang, { tool: tool.name }) }
            messages.push({ role: 'assistant', content: full })
            messages.push({ role: 'user', content: `TOOL RESULT (${tool.name}): this approved step is already running by itself; its result will be added to this chat. Do not call it again.` })
            continue
          }
          usedApproval = already
        }
        if (!already) {
          const approvalId = requestToolApproval({
            tool: tool.name, category: decision.category, actor: input.actor,
            projectId: project.id, workItemId: workItem?.id ?? null, input: call.input, lang,
          })
          const m = msg('tool_needs_approval', lang, { tool: tool.name })
          finishToolCall(row.id, 'needs_approval', { approvalId }, approvalId)
          auditWorkbench({ agent: input.actor, tool: tool.name, op: 'approval-request', target: workItem?.id || project.id, cwd: project.id })
          yield { type: 'tool', name: tool.name, status: 'needs_approval', detail: m, approvalId }
          messages.push({ role: 'assistant', content: full })
          messages.push({ role: 'user', content: `TOOL RESULT (${tool.name}): waiting for the owner's approval. Once approved it runs BY ITSELF with exactly this input, and the result is added to this chat. Tell the owner in plain words that you filed an approval request; do not call this tool again for the same step.` })
          continue
        }
      }

      // #406 bugkereses 4.: egy dobo eszkoz (EACCES, EISDIR) eddig 'running'-ban
      // hagyta a sort, es a modell nem kapott TOOL RESULT-ot -- mint az
      // approved-runnerben, a kivetel is rendes hibaeredmeny lesz.
      let result: Awaited<ReturnType<typeof runTool>>
      try {
        result = await runTool(tool.name, call.input, { projectId: project.id, workItemId: workItem?.id ?? null, lang, actor: input.actor, turnId })
      } catch (e) {
        result = { ok: false as const, code: 'failed', detail: e instanceof Error ? e.message : String(e) }
      }
      // A lefoglalt eredeti sor(ok) is lezarulnak, ne maradjanak 'running'-ban.
      for (const id of claimedOriginals) {
        if (result.ok) finishToolCall(id, 'ok', { ran_in: row.id }, usedApproval)
        else finishToolCall(id, 'error', { code: result.code, detail: result.detail, ran_in: row.id }, usedApproval)
      }
      if (result.ok) {
        finishToolCall(row.id, 'ok', result.data, usedApproval)
        auditWorkbench({ agent: input.actor, tool: tool.name, op: tool.destructive ? 'write' : 'read', target: workItem?.id || project.id, cwd: project.id })
        yield { type: 'tool', name: tool.name, status: 'ok' }
        // 12-13: verzio + preview -- KESOBBI FAZIS. A hely itt van; a 2.
        // fazis szandekosan nem keszit verziot egy tool-futasbol.
        messages.push({ role: 'assistant', content: full })
        messages.push({ role: 'user', content: `TOOL RESULT (${tool.name}): ${toolResultForModel(result.data)}` })
      } else {
        const m = msg('tool_failed', lang, { tool: tool.name, detail: result.detail })
        finishToolCall(row.id, 'error', { code: result.code, detail: result.detail })
        auditWorkbench({ agent: input.actor, tool: tool.name, op: 'error', target: workItem?.id || project.id, cwd: project.id })
        yield { type: 'tool', name: tool.name, status: 'error', detail: m }
        messages.push({ role: 'assistant', content: full })
        messages.push({ role: 'user', content: `TOOL RESULT (${tool.name}): error ${result.code} -- ${result.detail}. Do not invent the answer; tell the owner what is missing.` })
      }
    }

    // Kifutottunk a korokbol: ez nem hallgatas, es NEM provider-hiba -- a sajat
    // lepes-keretunk telt be. A sajat mondata legyen, kulonben (mint 2026-09-28)
    // provider-hibanak latszik, holott a modell dolgozott, csak sok lepes kellett.
    const m = msg('max_rounds_reached', lang)
    addAgentMessage(session.id, 'system', m)
    yield { type: 'notice', code: 'max_rounds', message: m }
    yield { type: 'done', model: lastModel, via: lastVia }
  } finally {
    running.delete(key)
  }
}

/** Csak teszthez: a "fut mar" jelzo nullazasa. */
export function resetRunningForTest(): void { running.clear() }
