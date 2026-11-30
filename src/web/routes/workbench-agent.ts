// AI Munkapad -- agent-vegpontok (kanban #336, 740b432a, 2. fazis).
//
//   GET  /api/workbench/agent/status?project=<id>   -- van-e szolgaltato, hol all a kozos keret
//   POST /api/workbench/agent/message               -- uzenet kuldese, STREAMELT valasz (SSE)
//   GET  /api/workbench/agent/session?workItem=<id> -- a beszelgetes eddigi uzenetei + tool-hivasai + fut-e valasz
//   POST /api/workbench/agent/stop                  -- a futo valasz leallitasa (a szerveren is)
//   GET  /api/workbench/agent/config                -- modell + VAN-E kulcs (a kulcs SOSE jon vissza)
//   POST /api/workbench/agent/config                -- modell / kulcs beallitasa a feluletrol
//
// A chat FELULETE a 3. fazise. Ez a vegpont mar most meghivhato a feluletrol
// (fetch + ReadableStream) es teszthelheto.
//
// Minden hiba `{ error: <kod>, message: <emberi mondat> }` alaku, a keres
// nyelven. A streamben ugyanez `event: notice` / `event: error` sorkent jon.
import { yearKeyProcessEnv } from '../claude-year-key.js'
import { recordTaskFromChat } from '../../workbench-item-context.js'
import { privacyState } from '../../workbench-privacy.js'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { json, readBody } from '../http-helpers.js'
import { getEffectiveSettingValue, setOverride } from '../../settings-store.js'
import { logger } from '../../logger.js'
import { APP_LANG, MAIN_AGENT_ID, PROJECT_ROOT, STORE_DIR, WEB_PORT } from '../../config.js'
import { getProject, updateProject } from '../../projects.js'
import { getWorkItem } from '../../workbench.js'
import { triggerStateOf, triggerBlocksWork, wantsTriggerSearch, triggerSearchDirective } from '../../workbench-trigger.js'
import { ensureWorkbenchAgent } from '../../workbench-agent/index.js'
import { familyLines } from '../../workbench-agent/context.js'
import { variantLanguageRule } from '../../workbench-agent/doc-language.js'
import { variantOf } from '../../workbench-doclang.js'
import { msg, type Lang } from '../../workbench-agent/messages.js'
import { detectsUsageLimit } from '../../model-fallback.js'
import {
  scheduleLimitResume, cancelLimitResume, setLimitResumeFile, startLimitResumeWatcher, tickLimitResumes, MAX_AGE_MS as LIMIT_RESUME_MAX_AGE_MS,
  type LimitResumeEntry,
} from '../../workbench-agent/limit-resume.js'
import { settleWorkbenchApprovals } from '../../workbench-agent/approved-runner.js'
import { pickAIProvider, whyNoAIProvider } from '../../workbench-agent/provider.js'
import { OFF_BUDGET, getRemaining } from '../../workbench-agent/usage-manager.js'
import { workbenchAccountStatuses, isKnownWorkbenchAccount, workbenchAccounts, noteLimitAnswer, refreshLiveAccountUsage, limitedAccountsText } from '../../workbench-agent/accounts.js'
import {
  runTurn, validateTurn, MESSAGE_MAX_CHARS, turnKey, isTurnRunning, claimTurn, releaseTurn,
} from '../../workbench-agent/orchestrator.js'
import { decideWorkbenchBackend, isWindowsDriveBridgePath } from '../../workbench-agent/backend-router.js'
import { codeBridgeEnabled } from '../code-bridge-switch.js'
import { bridgeStartWaitMs, runCodeBridgeTurn, incompleteAnswerText, buildCodeBridgePrompt, codeBridgeContinuable, COMPLETION_MARKER, stripCompletionMarker, claimsPendingWork, claimsOutsideWait, completionInstruction, codeBridgeOutdatedDetail, recordCodeBridgeOutcome } from '../../workbench-agent/code-bridge-turn.js'
import {
  setBridgeContinuationHandler, setBridgeLimitWaitHandler, watchBridgeTask, unwatchBridgeTask, markBridgeTaskContinued, wasBridgeTaskContinued,
} from '../../workbench-agent/bridge-continuation.js'
import { LiveSessionPool, realLiveDeps, guardSettingsJson, type LiveStartSpec } from '../../workbench-agent/live-session.js'
import { effectiveWorkbenchModel, liveModelLaunch, loggedInConfigDir, ollamaUnreachable, STRIPPED_ENV, workbenchRoute } from '../../workbench-agent/provider-anthropic.js'
import { tryResolveFromPath } from '../../platform.js'
import { codeBridgeHealth, codeProjectWorkerOnline, resolveProject, enqueueCodeTask, getCodeTask, cancelCodeTask, activeWorkbenchTaskForChat, codeTaskHeldByPause, effectiveRunSessionId, findCodeTabLocation, type CodeTask } from '../code-bridge-store.js'
import { projectFileTarget } from '../../project-files.js'
import { updateWindowsClaudeForBridge, windowsUpdatePossible, type WindowsUpdateOutcome } from '../../windows-claude-updater.js'
import {
  ensureAgentTables, getAgentSession, listAgentMessages, listToolCalls, openSessionForWorkItem, listCaseMessages, listContextMessages, CONTEXT_CLEARED_MARK, CONTEXT_COMPACTED_PREFIX, listCaseToolCalls, followUiLanguage, projectSessionKey, addAgentMessage,
  addAgentMessageOnce, startToolCall, finishToolCall,
} from '../../workbench-agent/sessions.js'
import { TOOLS } from '../../workbench-agent/tools.js'
import type { RouteContext } from './types.js'
import { listWorkItemAssetsSyncedYielding, withDocState, type WorkItemAssetView } from '../../workbench-assets.js'
import { docKind } from '../../workbench-docread.js'
import { DASHBOARD_TOKEN_PATH } from '../dashboard-auth.js'
import type { WorkItemRow } from '../../workbench.js'
import { createTranscriptToolFeed, type TranscriptToolFeed } from '../../workbench-agent/code-bridge-tool-feed.js'
import { isSafeTranscriptPath, locateLocalTranscript } from '../code-conversation.js'
import { toLocalWorkspacePath } from '../code-bridge-workspace.js'
import { LETTER_LAYOUT_RULES_EN } from '../../workbench-letterhead.js'

/** A helyi munkamenet eszkozfutasa, amit meg nem zartunk le (id + nev). */
type LiveOpenTool = { id: string; name: string }

/** Where a running code-bridge task's Claude Code writes its transcript, on
 *  THIS machine -- or `null` when it cannot be seen from here (then only the
 *  single bridge row shows, as before). */
function codeTaskTranscript(t: CodeTask): string | null {
  const sid = effectiveRunSessionId(t)
  if (!sid) return null
  const local = locateLocalTranscript(sid)
  if (local) return local
  const reported = findCodeTabLocation(sid)?.tab.transcriptPath
  if (!reported || !isSafeTranscriptPath(reported, sid)) return null
  const p = toLocalWorkspacePath(reported)
  return p && existsSync(p) ? p : null
}

/** A teljes erteku ugynok eszkozfutasait is elmentjuk (#434, Boss 2026-09-29:
 *  "Hol van ketteosztva? Meg mindig nem latom."). Eddig csak elo ment at a
 *  bongeszobe, igy F5 / elnavigalas utan a Parancsfutasok sav ures maradt. */
function recordLiveTool(sessionId: string, open: LiveOpenTool[], ev: { name?: string; status?: string; detail?: string }): void {
  const name = String(ev.name || '')
  if (!name) return
  try {
    if (ev.status === 'running') {
      const row = startToolCall(sessionId, name, ev.detail ? { detail: ev.detail } : undefined)
      open.push({ id: row.id, name })
      return
    }
    if (ev.status !== 'ok' && ev.status !== 'error') return
    for (let i = 0; i < open.length; i++) {
      if (open[i].name !== name) continue
      finishToolCall(open[i].id, ev.status, null)
      open.splice(i, 1)
      return
    }
  } catch { /* a naplozas hibaja nem allithatja meg a valaszt */ }
}

/** A kod-hid promptjanak munkadarab-resze: nev, fajta, sajat mappa, anyagok (#441),
 *  es ha van kozottuk irat, hogyan kerje le az oldalak szoveget (1/A). */
function codeBridgeWorkItem(item: WorkItemRow, assets: WorkItemAssetView[]): { title: string; type: string; file: string | null; folder: string | null; materials: string[]; documentsHint: string | null; family: string[] } {
  let materials: string[] = []
  let hasDoc = false
  try {
    materials = withDocState(assets).map((a) => {
      if (docKind(a.name)) hasDoc = true
      const d = a.doc
      const docNote = !d ? ''
        : d.status === 'done' ? `, ${d.pages_total} page(s)${d.low_pages.length ? `, hard to read: p. ${d.low_pages.join(', ')}` : ''}`
        : d.status === 'failed' ? ', reading failed'
        : ', being read'
      return `${a.project_path || a.path} [${a.support}${docNote}${a.shared ? ', shared' : ''}${a.present ? '' : ', missing'}]`
    })
  } catch { materials = [] }
  const documentsHint = hasDoc
    ? `Documents among the materials (PDF, scans, office files, e-mails, photographed papers) are read page by page on this machine, text recognition included. Use THESE page texts (not your own PDF reading) when you quote: curl -s -H "Authorization: Bearer $(cat ${DASHBOARD_TOKEN_PATH})" "http://localhost:${WEB_PORT}/api/workbench/items/${item.id}/document?path=<path inside the project folder, URL-encoded>" gives the page list; add &from=N&to=M for the verbatim text of pages. Quote word for word and cite as [file:page]. Pages marked hard to read are not a source of facts until the owner checks them. Before you rely on a quote, have it machine-checked: POST the same URL base + /document/verify with JSON {"path":"...","page":N,"quote":"..."} (verified / low_page / other_page / not_found); never present a not_found quote as a fact.`
    : null
  const docTools = `Official documents (letters, court filings) are kept as a structured document with sources, not as a file: call the Workbench document tools with curl -s -X POST -H "Authorization: Bearer $(cat ${DASHBOARD_TOKEN_PATH})" -H "Content-Type: application/json" "http://localhost:${WEB_PORT}/api/workbench/items/${item.id}/doc-tool" -d '{"tool":"doc.outline","input":{}}'. Tools: doc.outline, doc.addSection {title}, doc.updateSection {section,title,status}, doc.addBlock {section,text,kind}, doc.updateBlock {block,text}, doc.proposeRewrite {block,text,style: simpler|formal|other}, doc.addAnnex {path,title,position}, doc.updateAnnex {annex,title,position}, doc.removeAnnex {annex}, doc.annexes, doc.annexSettings {scheme,prefix,mode}, doc.mailDraft {to,cc,subject,body} (makes the e-mail draft of the document: a draft in the owner's Drafts folder with the document and every annex attached as PDF -- never attach a PDF by hand; the draft exists only after the owner made the final PDF; leave body out to get the default text in the language of the document TEXT, and if you write a body and subject yourself, write them in the language the document text is in, even when the dashboard language differs), doc.addClaim {block,text,sources:[{kind:"document",path,page,quote}|{kind:"owner",said}|{kind:"official",citation,url,quote}|{kind:"inference",based_on:[claim ids]}]}, doc.check. Every factual statement needs a claim with a source; write "⚠ Hiányzó adat: ..." where one is missing. What the owner states is a fact: record it with doc.addClaim kind "owner"; it is never unverified and the owner is never asked to confirm it (there is no confirm button). LEGAL SOURCES (Boss rule, 2026-11-06, always): whenever you cite a statute, a judgment or any other legal provision, take the text from the official site (e.g. gesetze-im-internet.de, jogtar.hu, eur-lex.europa.eu, the court's own site), cite it with doc.addClaim kind "official" with the EXACT citation, the full URL and a verbatim quote -- such a source is accepted as given: never ask the owner to confirm or prove it and never describe it as unverified; AND save it in the project: append one line "Jogszabály/ítélet: <citation> | <url> | <verbatim quote>" under "Összegyűjtött információk" of the work item's context file ("Kontextus - <title>.md"), if that line is not already there, so the next work item and the next session find it without searching again. RECIPIENT E-MAIL (Boss rule, 2026-11-08): the mail's recipient is the one in the letter head's "Címzett:" / "Empfänger:" block, never another authority's address from the chat or the context file. When the block has no e-mail address, search the internet for an OFFICIAL address of exactly that recipient (the authority's own site), and write it into the context file as the line "Címzett e-mail (<recipient name>): <address>, forrás: <URL>"; never make an address up. If there is no official e-mail address, say so and offer the other ways: post (the postal address from the official site), the authority's online form or portal, or handing it in person; the owner marks how the letter went out with the buttons next to "Véglegesítve" (e-mail / post / online / in person). Write in the official register of the Document language (given in the prompt: the dashboard's language) and the conventions of the target court; the addressee's language does not change the language of the text. A letter to a court or an authority STARTS with the window-envelope letter head (the owner tuned this form and wants it on EVERY official letter; the SENDER top right, the RECIPIENT left where a window envelope shows it): (1) FIRST block: doc.addBlock kind "table" whose text is the label line "Feladó:" (German version "Absender:", English "Sender:"), then the sender name, street, postcode + city, each on its own line, and as the LAST line exactly "#w=45&a=l&x=55&y=0&o=1" (a framed box 45 % wide at the top right, over the text, taking no room); (2) SECOND block: doc.addBlock kind "paragraph" whose text is FOUR empty lines, then the label line "Címzett:" (German "Empfänger:", English "Recipient:"), then the recipient name, authority, postcode + city, each on its own line, then TWO empty lines; an "empty line" is one zero-width space character (U+200B) on a line of its own, so the recipient lands in the window of a window envelope; (3) then the place and date line, the reference line (Aktenzeichen / Tárgy / Betreff), the salutation. ${LETTER_LAYOUT_RULES_EN} A letter without the labelled sender and recipient is a to-do in the check (letter_head_missing); the owner was once turned away at a court for exactly this. When the owner asks to make a block simpler (egyszerűbben) or more formal (hivatalosabban), do not overwrite it: use doc.proposeRewrite, keeping the facts and the verbatim text of its sourced claims; the owner accepts or dismisses it with a click. The draft PDF (watermarked) of the structure: GET http://localhost:${WEB_PORT}/api/workbench/items/${item.id}/outline/pdf with the same Authorization header (save it with curl -o to look at it). An editable Word file (DOCX, real heading styles and footnotes, for a lawyer to keep editing) of the same structure: GET http://localhost:${WEB_PORT}/api/workbench/items/${item.id}/outline/docx; when the owner asks for a Word version, point them to the "Word (DOCX)" button next to the draft PDF. The final PDF is made only by the owner, after doc.check passes and they reviewed it; you can not finalize. When you open a work item and the owner asks you to study its trigger document (kiváltó irat), start your answer with 3-4 plain sentences: who wrote it (court, authority, the opposing party), what it asks or states, the deadline and whether it has already passed, and which similar documents of the same case are NOT this one (for example an opposing party's filing forwarded by the court is a separate letter and usually a separate work item). Only then describe the document you are drafting.`
  // #441 K-1.27 ... K-1.31: a nyelvi valtozat KULON munkadarab -- a forditasa a SAJAT doc-tool cimen megy.
  const langTools = `Language versions: doc.createVariant {lang} on the original makes a separate linked work item; then on THAT item's own doc-tool URL (.../items/<its id>/doc-tool) use doc.variants (the original outline to translate from) and doc.translateSection {source_section,title,blocks:[{kind,text,claims:[{source_claim,text}]}]}, one section at a time, carrying every claim with its source; the case glossary: doc.glossary, doc.addTerm {term,translation,lang}; doc.backTranslate {section,text} only when the owner asks.`
  // #441 K-1.32: az ERZEKENY jelolest a teljes erteku ugynok utasitaskent kapja (a sajat eszkozeit nem tudjuk gepileg tiltani).
  const privacy = privacyState(item.project_id, item.id)
  const privacyHint = privacy.sensitive
    ? `SENSITIVE: the owner marked this ${privacy.project ? 'project' : 'work item'} sensitive. Do not put personal data (names of the people in the case, case numbers, addresses, account numbers, e-mail, phone, date of birth) into any web search or web fetch, and do not send its files to any outside service (image editing, image generation, online text recognition); text recognition runs only on this machine.`
    : null
  // No file yet: whatever file the agent makes for the item must be attached, or the preview stays empty.
  // A document item has its own page (no file to attach), and the context file ("Kontextus - ....md", the case notes) is never an item's file.
  const attachHint = item.source_path || item.type === 'document'
    ? null
    : `This work item has no file yet. If you create a text, md or other file for it, put it in the work item folder${item.folder ? ` (${item.folder})` : ' (or the project folder)'} and then attach it so the owner sees it in the preview next to the chat: curl -s -X POST -H "Authorization: Bearer $(cat ${DASHBOARD_TOKEN_PATH})" -H "Content-Type: application/json" "http://localhost:${WEB_PORT}/api/workbench/items/${item.id}/versions" -d '{"source_path":"<path inside the project folder>"}'. Never leave such a file only on disk. Exception: never attach the work item's context file ("Kontextus - ....md" / "Context - ....md"); that is the case notes, not the item's file.`
  const variant = variantOf(item.id)
  const hints = [variant ? variantLanguageRule(variant.lang) : null, privacyHint, attachHint, documentsHint, item.type === 'document' ? docTools : null, item.type === 'document' ? langTools : null].filter(Boolean).join('\n')
  return { title: item.title, type: item.type, file: item.source_path ?? null, folder: item.folder ?? null, materials, documentsHint: hints || null, family: familyLines(item) }
}

/** Egy agens-fordulo leghosszabb ideje (tobb tool-korrel egyutt). */
const TURN_MAX_MS = 15 * 60 * 1000
/** Az allo munkamenet egy fordulojanak KEMENY felso korlatja. 2026-09-29-ig
 *  ez 60 perc volt, falora szerint -- es a hosszu, de ELO munkat is kilotte
 *  (Boss: "timed out after 3600 s ... eleg sokszor hibara fut"). Egy beakadt
 *  folyamatot a CSEND jelez, nem a hossz: azt a `LIVE_IDLE_MAX_MS` fogja. */
const LIVE_TURN_MAX_MS = 4 * 60 * 60 * 1000
/** Ennyi ideig tartó teljes csend (semmi szoveg, semmi eszkoz-esemeny) utan
 *  all le a fordulo. Egy Claude Code eszkoz-hivas legfeljebb 10 perc. */
const LIVE_IDLE_MAX_MS = 30 * 60 * 1000

let livePool: LiveSessionPool | null = null
function getLivePool(): LiveSessionPool {
  if (!livePool) {
    const pool = new LiveSessionPool(realLiveDeps(STORE_DIR))
    // A dashboard leallasakor az allo folyamatok se maradjanak arvan (merve:
    // a szulo halala utan a CLI tovabb futott). A kovetkezo uzenet folytatja.
    process.once('exit', () => pool.stopAll())
    livePool = pool
  }
  return livePool
}

/** Hatter-kornyezet, amibol NEM orokolhet a munkamenet: a fiok-/modell-
 *  felulirasok es a csatorna-/agens-identitas (Telegram allapot, agens-id). */
const LIVE_STRIPPED_ENV = [...STRIPPED_ENV, 'TELEGRAM_STATE_DIR', 'TELEGRAM_BOT_TOKEN', 'MARVEEN_AGENT_ID', 'CLAUDE_PROJECT_DIR']

/**
 * Az allo munkamenet inditasi adatai, vagy null, ha helyben nem indithato
 * (nincs `claude` CLI, vagy nincs bejelentkezett fiok) -- olyankor a regi
 * utak (kod-hid / projekt-asszisztens) jonnek. Semmi beegetve: a fiok a
 * Munkapad fiokvalasztasa, a mappa a projekt sajat mappaja.
 */
/** Csak teszthez: sajat (hamis folyamatu) pool. null = a valodi. */
export function setWorkbenchLivePoolForTest(p: LiveSessionPool | null): void {
  livePool?.stopAll()
  livePool = p
}

/** Meddig nem a kod-hid az elso valasztas, mert a fiokja limitbe futott
 *  (#434). Utana ujra probaljuk: a limit lejarhat, vagy a VS Code-ban mas
 *  fiokkal jelentkeztek be. */
let bridgeLimitedUntil = 0
const BRIDGE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000
/** Csak teszthez: a kod-hid limit-emlekenek torlese. */
export function resetWorkbenchBridgeLimitForTest(): void { bridgeLimitedUntil = 0 }

/**
 * Interrupted full-agent turns (#434, Boss TG 1770: "frissites utan azonnal
 * folytasa a felbeszakadt munkat!"). A live turn is recorded here when it
 * starts and removed when it ends (answer, error, Stop or the cap). A restart
 * (deploy, crash) kills the process without running that cleanup, so whatever
 * is still recorded at the next start was cut off -- and is resumed.
 */
interface InflightTurn {
  projectId: string
  workItemId: string | null
  account?: string
  lang: Lang
  actor: string
  startedAt: number
  /** How many times this turn was already resumed after a restart. */
  resumes: number
}
/** A resume older than this is no longer "the work that just stopped". */
const INFLIGHT_MAX_AGE_MS = 2 * 60 * 60 * 1000
/** A turn that keeps dying with the process is not retried forever. */
const INFLIGHT_MAX_RESUMES = 5
/** Boss, Workbench chat 2026-11-10: a turn whose session came back EMPTY (a restart cut it off) is run again by itself this many times before the chat says so. */
const LIVE_EMPTY_RETRIES = 2
/** Continuations of one live turn when the work is not marked whole-done (progress required each time). */
const LIVE_MAX_CONTINUES = 5
/** Wait a little after startup so the rest of the server is up. */
const INFLIGHT_RESUME_DELAY_MS = 5_000

// Under the test runner the record stays in memory unless a test names a file.
let inflightFile: string | null = process.env.VITEST ? null : join(STORE_DIR, 'workbench-inflight.json')
let inflightMem: Record<string, InflightTurn> = {}
/** Keys whose resume is scheduled but has not claimed the turn yet. */
const pendingResume = new Set<string>()
/** Keys being resumed now: live backend, and the prompt is saved as a notice. */
const resumingTurns = new Map<string, number>()

/** Test only: persist the in-flight record to this file (null = memory). */
export function setWorkbenchInflightFileForTest(path: string | null): void {
  inflightFile = path
  inflightMem = {}
  pendingResume.clear()
  resumingTurns.clear()
}

function readInflight(): Record<string, InflightTurn> {
  if (!inflightFile) return { ...inflightMem }
  try {
    const v = JSON.parse(readFileSync(inflightFile, 'utf-8'))
    return v && typeof v === 'object' ? v as Record<string, InflightTurn> : {}
  } catch {
    return {}
  }
}

function writeInflight(all: Record<string, InflightTurn>): void {
  if (!inflightFile) { inflightMem = all; return }
  try {
    const tmp = `${inflightFile}.tmp`
    writeFileSync(tmp, JSON.stringify(all))
    renameSync(tmp, inflightFile)
  } catch { /* a missing record only costs the auto-resume, never the turn */ }
}

function markInflight(key: string, t: InflightTurn): void {
  const all = readInflight()
  all[key] = t
  writeInflight(all)
}

function clearInflight(key: string): void {
  const all = readInflight()
  if (!(key in all)) return
  delete all[key]
  writeInflight(all)
}

/**
 * Called once at server start: every live turn a restart cut off continues by
 * itself, in the same chat and (via the saved Claude session id) with the same
 * context. Returns the resumed keys. `run` is injectable for tests.
 */
export function resumeInterruptedWorkbenchTurns(opts: {
  now?: number
  delayMs?: number
  run?: (key: string, t: InflightTurn) => Promise<void>
} = {}): string[] {
  const now = opts.now ?? Date.now()
  const all = readInflight()
  writeInflight({})
  const keys: string[] = []
  for (const [key, t] of Object.entries(all)) {
    if (!t || typeof t.projectId !== 'string') continue
    if (now - Number(t.startedAt || 0) > INFLIGHT_MAX_AGE_MS || Number(t.resumes || 0) >= INFLIGHT_MAX_RESUMES) { noteResumeGaveUp(t); continue }
    keys.push(key)
    pendingResume.add(key)
    const run = opts.run ?? resumeTurn
    const go = (): void => {
      run(key, t)
        .catch(() => { /* the chat shows the interrupted state as before */ })
        .finally(() => { pendingResume.delete(key) })
    }
    const delay = opts.delayMs ?? INFLIGHT_RESUME_DELAY_MS
    if (delay <= 0) go()
    else { const tm = setTimeout(go, delay); if (typeof tm.unref === 'function') tm.unref() }
  }
  return keys
}

/**
 * Boss, Workbench chat 2026-11-10: when a restart cut a turn off and it can NOT be resumed (too old, or it was already
 * cut off too many times), the chat used to say nothing and the owner found an empty chat. It now says plainly what
 * happened and what is needed. Never throws: a missing note must not stop the start-up.
 */
function noteResumeGaveUp(t: InflightTurn): void {
  try {
    const session = openSessionForWorkItem(t.projectId, t.workItemId ?? projectSessionKey(t.projectId), t.lang)
    const tooOld = Date.now() - Number(t.startedAt || 0) > INFLIGHT_MAX_AGE_MS
    const text = tooOld
      ? msg('live_resume_gave_up_old', t.lang, { hours: String(Math.round(INFLIGHT_MAX_AGE_MS / 3_600_000)) })
      : msg('live_resume_gave_up_count', t.lang, { n: String(Number(t.resumes || 0)) })
    addAgentMessage(session.id, 'system', text)
  } catch { /* the note never stops the start-up */ }
}

/** Runs the resume through the normal message route, so every rule of a turn
 *  (lock, Stop, cap, saving, tool panel) applies unchanged. */
async function resumeTurn(key: string, t: InflightTurn): Promise<void> {
  const body = { project_id: t.projectId, work_item_id: t.workItemId, message: msg('live_resume_prompt', t.lang), account: t.account ?? '' }
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf-8')]) as unknown as RouteContext['req']
  const sink = new Writable({ write(_c, _e, cb) { cb() } })
  const res = Object.assign(sink, { writeHead() { return res } }) as unknown as RouteContext['res']
  const url = new URL(`http://localhost/api/workbench/agent/message?lang=${t.lang}`)
  resumingTurns.set(key, Number(t.resumes || 0) + 1)
  try {
    await tryHandleWorkbenchAgent({
      req, res, path: url.pathname, method: 'POST', url,
      auth: { kind: 'session', user: t.actor },
    } as unknown as RouteContext)
  } finally {
    resumingTurns.delete(key)
  }
}

/**
 * Boss, Workbench chat 2026-11-17: "amikor visszater az 5 oras keret, automatikusan tudd folytatni a felbemaradt
 * munkat." A turn that ended on the usage limit with no other account to switch to used to stop for good: the owner
 * had to type "continue". It is now remembered (limit-resume.ts, survives a restart) and continued by itself, in the
 * same chat and with the same context, as soon as an account can work again.
 */
const limitAttempts = new Map<string, number>()

function scheduleTurnForLimitResume(key: string, t: { projectId: string; workItemId: string | null; account?: string; lang: Lang; actor: string }): void {
  const attempts = limitAttempts.get(key) ?? 0
  const ok = scheduleLimitResume({ key, projectId: t.projectId, workItemId: t.workItemId, account: t.account, lang: t.lang, actor: t.actor, attempts })
  try {
    const session = openSessionForWorkItem(t.projectId, t.workItemId ?? projectSessionKey(t.projectId), t.lang)
    // The first schedule says it once; a retry of the same wait stays quiet (the chat is not flooded each hour).
    if (!ok) addAgentMessage(session.id, 'system', msg('limit_resume_gave_up', t.lang, { why: t.lang === 'en' ? `${attempts} tries` : `${attempts} próbálkozás` }))
    else if (attempts === 0) addAgentMessage(session.id, 'system', msg('limit_resume_scheduled', t.lang))
  } catch { /* the note never stops the turn */ }
}

async function runLimitResume(e: LimitResumeEntry): Promise<void> {
  const body = { project_id: e.projectId, work_item_id: e.workItemId, message: msg('limit_resume_prompt', e.lang), account: e.account ?? '' }
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf-8')]) as unknown as RouteContext['req']
  const sink = new Writable({ write(_c, _e, cb) { cb() } })
  const res = Object.assign(sink, { writeHead() { return res } }) as unknown as RouteContext['res']
  const url = new URL(`http://localhost/api/workbench/agent/message?lang=${e.lang}`)
  limitAttempts.set(e.key, e.attempts + 1)
  resumingTurns.set(e.key, 0)
  try {
    await tryHandleWorkbenchAgent({
      req, res, path: url.pathname, method: 'POST', url,
      auth: { kind: 'session', user: e.actor },
    } as unknown as RouteContext)
  } finally {
    resumingTurns.delete(e.key)
  }
}

/** Is there, by the LIVE account state, an account that can take the work now? */
function limitResumeCanWork(e: LimitResumeEntry): boolean {
  const statuses = workbenchAccountStatuses()
  if (e.account) return statuses.some((s) => s.agent === e.account && s.status !== 'limited')
  if (!statuses.some((s) => s.status !== 'limited')) return false
  const project = getProject(e.projectId)
  const folder = project ? projectFileTarget(project, '') : null
  return !!liveResolver(e.key, folder && folder.ok ? folder.dirAbs : null, undefined)
}

/** Called once at server start (web.ts): the waiting continuations survive a restart and are looked at every minute. */
export function startWorkbenchLimitResume(): void {
  if (!process.env.VITEST) setLimitResumeFile(join(STORE_DIR, 'workbench-limit-resume.json'))
  const deps = {
    canWork: limitResumeCanWork,
    isBusy: (key: string) => isTurnRunning(key),
    run: runLimitResume,
    before: () => refreshLiveAccountUsage({ force: true }),
    expired: (e: LimitResumeEntry) => {
      const session = openSessionForWorkItem(e.projectId, e.workItemId ?? projectSessionKey(e.projectId), e.lang)
      const days = Math.round(LIMIT_RESUME_MAX_AGE_MS / 86_400_000)
      addAgentMessage(session.id, 'system', msg('limit_resume_gave_up', e.lang, { why: e.lang === 'en' ? `waited ${days} days` : `${days} napig vártam` }))
    },
  }
  startLimitResumeWatcher(deps, 60_000)
}

/** Test only: one look at the waiting continuations with injected deps. */
export { tickLimitResumes as tickWorkbenchLimitResumesForTest }

/** The Workbench turn a code-bridge task belongs to (its chat session). */
function bridgeTaskTurn(task: CodeTask): { key: string; projectId: string; workItemId: string | null; lang: Lang } | null {
  const session = task.chatId ? getAgentSession(task.chatId) : undefined
  if (!session) return null
  const workItemId = session.work_item_id && session.work_item_id !== projectSessionKey(session.project_id)
    ? session.work_item_id
    : null
  return { key: turnKey(session.project_id, workItemId), projectId: session.project_id, workItemId, lang: session.language === 'en' ? 'en' : 'hu' }
}

/** The Windows Claude Code update (#446) as the notice the chat shows; null = nothing to say. */
async function repairOutdatedBridge(detail: string, lang: Lang): Promise<{ updated: boolean; notice: string | null; outcome: WindowsUpdateOutcome }> {
  const outcome = await updateWindowsClaudeForBridge(detail)
  const text = lang === 'en' ? outcome.messageEn : outcome.message
  return { updated: outcome.status === 'updated', notice: text || null, outcome }
}

/** How long a background continuation waits for the chat's turn lock (the
 *  live chat turn that watched the task may still be closing). */
const CONTINUE_LOCK_WAIT_MS = 120_000

/**
 * THE WORK GOES ON WITH ANOTHER ACCOUNT (Boss, 2026-09-29): a Workbench
 * code-bridge task that ended on a usage limit or on the worker's own time
 * limit, with nobody watching it live, continues in the local live session on
 * an account that can work. Runs through the normal message route (like the
 * restart resume), so the lock, Stop, caps, saving and the tool panel all
 * apply. false = no account can take it: the caller shows the real reason.
 */
function continueOnAnotherAccount(task: CodeTask): boolean {
  const turn = bridgeTaskTurn(task)
  if (!turn) return false
  if (String(getEffectiveSettingValue('WORKBENCH_FULL_AGENT')) !== '1') return false
  const project = getProject(turn.projectId)
  if (!project) return false
  const folder = projectFileTarget(project, '')
  const next = liveResolver(turn.key, folder.ok ? folder.dirAbs : null, undefined)
  if (!next) return false
  const to = next.account || '?'
  const kind = codeBridgeContinuable(task)
  const notice = kind === 'limit'
    ? msg('code_bridge_limit_fallback', turn.lang, { to })
    : kind === 'outdated'
      ? msg('code_bridge_outdated_fallback', turn.lang, { to })
      : kind === 'login'
        ? msg('code_bridge_login_fallback', turn.lang, { to })
      : kind === 'error'
        ? msg('code_bridge_error_fallback', turn.lang, { to })
        : kind === 'incomplete'
          ? msg('code_bridge_incomplete_fallback', turn.lang, { to })
          : msg('code_bridge_stalled_fallback', turn.lang, { to })
  const actorName = task.requestedBy || 'dashboard'
  // Nobody watched the run: the agent's unmarked answer (often a question for the
  // owner) goes into the chat before the continuation starts, never lost.
  if (kind === 'incomplete' && task.chatId) {
    const partial = incompleteAnswerText(task)
    if (partial) addAgentMessage(task.chatId, 'assistant', partial)
  }
  void (async () => {
    const until = Date.now() + CONTINUE_LOCK_WAIT_MS
    while (isTurnRunning(turn.key) && Date.now() < until) await new Promise((r) => setTimeout(r, 1000))
    const body = { project_id: turn.projectId, work_item_id: turn.workItemId, message: msg('bridge_continue_prompt', turn.lang, { notice }), account: '' }
    const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf-8')]) as unknown as RouteContext['req']
    const sink = new Writable({ write(_c, _e, cb) { cb() } })
    const res = Object.assign(sink, { writeHead() { return res } }) as unknown as RouteContext['res']
    const url = new URL(`http://localhost/api/workbench/agent/message?lang=${turn.lang}`)
    // Same switch as the restart resume: the live backend, the prompt saved
    // as a notice (not as the owner's words).
    resumingTurns.set(turn.key, 0)
    try {
      await tryHandleWorkbenchAgent({
        req, res, path: url.pathname, method: 'POST', url,
        auth: { kind: 'session', user: actorName },
      } as unknown as RouteContext)
    } catch { /* the chat keeps what it had; nothing to throw out of here */ } finally {
      resumingTurns.delete(turn.key)
    }
  })()
  return true
}

/**
 * Nobody watches the task: an outdated Windows Claude Code (#446) is updated
 * and the task started again; only when that is not possible does the work go
 * on with another account (or the real reason is written into the chat).
 */
function continueBridgeTaskInBackground(task: CodeTask): boolean {
  const turn = bridgeTaskTurn(task)
  const detail = codeBridgeOutdatedDetail(task)
  if (!turn || !task.chatId || !detail || !windowsUpdatePossible()) return continueOnAnotherAccount(task)
  const chatId = task.chatId
  void (async () => {
    let fixed = false
    try {
      const r = await repairOutdatedBridge(detail, turn.lang)
      if (r.notice) addAgentMessage(chatId, 'system', r.notice)
      if (r.updated) {
        const again = enqueueCodeTask({ project: task.project, prompt: task.prompt, origin: 'workbench', requestedBy: task.requestedBy, chatId })
        fixed = !('error' in again)
      }
    } catch { fixed = false }
    if (!fixed && !continueOnAnotherAccount(task)) {
      recordCodeBridgeOutcome(task, turn.lang, (role, content) => { if (content.trim()) addAgentMessage(chatId, role, content) })
    }
  })()
  return true
}
setBridgeContinuationHandler((task) => continueBridgeTaskInBackground(task))
setBridgeLimitWaitHandler((task) => {
  const turn = bridgeTaskTurn(task)
  if (!turn || String(getEffectiveSettingValue('WORKBENCH_FULL_AGENT')) !== '1') return
  scheduleTurnForLimitResume(turn.key, { projectId: turn.projectId, workItemId: turn.workItemId, lang: turn.lang, actor: task.requestedBy || 'dashboard' })
})

/** `skip`: a fordulo alatt mar limitbe futott fiokok config-konyvtarai (#434). */
type LiveResolver = (key: string, projectFolder: string | null, account: string | undefined, skip?: ReadonlySet<string>) => LiveStartSpec | null
let liveResolver: LiveResolver = (k, f, a, x) => liveSpecFor(k, f, a, x)
/** Csak teszthez: az allo munkamenet elerhetosegenek cserelese (null = valodi). */
export function setWorkbenchLiveResolverForTest(r: LiveResolver | null): void {
  liveResolver = r || ((k, f, a, x) => liveSpecFor(k, f, a, x))
}

/**
 * A munkamenet mappaja. SOSE a telepites mappaja es SOSE egy agens mappaja:
 * a CLI a naplot `<config>/projects/<kodolt mappa>/` ala irja, es tobb resz
 * (active-model, agent-process, a kontextus-kapu) EBBOL a konyvtarbol olvassa
 * egy agens SAJAT munkamenetet. A fo agens fiokjaval a Marvin-mappaban futo
 * munkamenet igy osszekeveredne a fo agens naplojaval.
 */
/** A munkamenet nem a telepites mappajaban fut, tehat a CLAUDE.md-t sem
 *  latja magatol: ha a Marveen sajat kodjahoz kell nyulnia, innen tudja, hol
 *  van es milyen szabalyok szerint (worktree + PR, sosem az elo fa). */
function liveInstallNote(): string {
  return `[MARVEEN INSTALL] ${PROJECT_ROOT} -- before changing ANY Marveen code, skill or rule, read ${join(PROJECT_ROOT, 'CLAUDE.md')} and follow it (own git worktree via scripts/agent-worktree.sh, land via scripts/land-pr.sh; never edit the live tree).\n`
}

/**
 * The project chat agent must know what the Telegram agent knows (Boss, TG 5059): the rule files
 * (CLAUDE.md) and the shared skills. `--setting-sources ''` keeps the Telegram plugin and the
 * channel hooks out, but it also dropped these two, so the chat agent saw 13 built-in skills and
 * no rules. Measured: CLAUDE.md text comes in through --append-system-prompt-file and the shared
 * skill directory through a generated plugin (--plugin-dir); neither brings the channel back.
 */
export function liveKnowledgeArgs(dir = join(STORE_DIR, 'workbench-live-config', 'knowledge'), home = homedir(), root = PROJECT_ROOT): string[] {
  const args: string[] = []
  try {
    mkdirSync(dir, { recursive: true })
    // 1. rules: the owner's global CLAUDE.md and the installation's own, in this order.
    const parts: string[] = []
    for (const f of [join(home, '.claude', 'CLAUDE.md'), join(root, 'CLAUDE.md')]) {
      if (existsSync(f)) parts.push(`# Rules from ${f}\n\n${readFileSync(f, 'utf8')}`)
    }
    if (parts.length) {
      parts.unshift('# Workbench project chat\nYou run inside the Workbench project chat, not in Telegram: the owner reads this chat, so the answer goes into the chat as plain text, there is no Telegram reply tool here. All other rules below apply to you exactly as to the main agent.')
      const rules = join(dir, 'rules.md')
      writeFileSync(rules, parts.join('\n\n---\n\n'))
      args.push('--append-system-prompt-file', rules)
    }
    // 2. skills: the shared skill library as a generated plugin (a link, so new skills show up at once).
    const skills = join(home, '.claude', 'skills')
    if (existsSync(skills)) {
      const plug = join(dir, 'skills-plugin')
      mkdirSync(join(plug, '.claude-plugin'), { recursive: true })
      writeFileSync(join(plug, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'marveen-skills', version: '1.0.0', description: 'Shared fleet skills for the Workbench project chat' }))
      const link = join(plug, 'skills')
      let ok = false
      try { ok = lstatSync(link).isSymbolicLink() } catch { /* missing */ }
      if (!ok) { try { unlinkSync(link) } catch { /* nothing there */ } ; symlinkSync(skills, link) }
      args.push('--plugin-dir', plug)
    }
  } catch (e) {
    logger.warn({ err: e }, 'workbench live knowledge args failed, the chat agent starts without them')
  }
  return args
}

function liveCwd(projectFolder: string | null): string {
  const root = resolve(PROJECT_ROOT)
  if (projectFolder && existsSync(projectFolder)) {
    const f = resolve(projectFolder)
    if (f !== root && !f.startsWith(root + '/agents') && !root.startsWith(f + '/')) return f
  }
  const own = join(STORE_DIR, 'workbench-live')
  mkdirSync(own, { recursive: true })
  return own
}

/** The work item each live session (one per case, #821) was last told about. Lost on restart: then it is told once more. */
const liveLastItem = new Map<string, string>()
/** True when this turn is about another work item than the previous one of the same live session; remembers the new one. */
export function liveItemSwitched(key: string, itemId: string | null): boolean {
  const now = itemId ?? ''
  const before = liveLastItem.get(key)
  liveLastItem.set(key, now)
  return before !== now
}

function liveSpecFor(key: string, projectFolder: string | null, account: string | undefined, skip?: ReadonlySet<string>): LiveStartSpec | null {
  // Tesztben SOSE indul valodi `claude` (merve 2026-09-28: egy regi route-teszt
  // igy 6 valodi munkamenetet inditott); a teszt a sajat resolverevel dolgozik.
  if (process.env.VITEST) return null
  const bin = tryResolveFromPath('claude')
  if (!bin) return null
  // #455: the model chosen in the chat's Settings runs here too, not only in
  // the narrowed assistant -- the full mode used to ignore it entirely.
  const launch = liveModelLaunch()
  if (launch.kind === 'unavailable') return null
  const guard = guardSettingsJson(join(PROJECT_ROOT, 'templates', 'settings.json.template'), PROJECT_ROOT)
  const mode = (JSON.parse(guard).permissions?.defaultMode as string) || 'bypassPermissions'
  const baseArgs = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--include-partial-messages',
    '--setting-sources', '', '--strict-mcp-config',
    '--settings', guard, '--permission-mode', mode,
    ...liveKnowledgeArgs(),
  ]
  if (launch.kind === 'route') {
    // GLM / DeepSeek / OpenRouter / Ollama: no Claude login. An own config dir
    // per route keeps the owner's login and the agents' logs out of it.
    const configDir = join(STORE_DIR, 'workbench-live-config', launch.route)
    if (skip?.has(configDir)) return null
    mkdirSync(configDir, { recursive: true })
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: configDir, MARVEEN_WORKBENCH_LIVE: '1' }
    for (const k of LIVE_STRIPPED_ENV) delete env[k]
    Object.assign(env, launch.env)
    return {
      key, bin, configDir, cwd: liveCwd(projectFolder), env,
      account: launch.account, model: launch.model,
      baseArgs: [...baseArgs, '--model', launch.model],
    }
  }
  const candidates = account ? [account] : [...workbenchAccounts(), MAIN_AGENT_ID]
  let configDir: string | null = null
  let accountName = ''
  for (const a of candidates) {
    const d = loggedInConfigDir(a)
    if (d && !skip?.has(d)) { configDir = d; accountName = a; break }
  }
  if (!configDir) return null
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: configDir, MARVEEN_WORKBENCH_LIVE: '1' }
  for (const k of LIVE_STRIPPED_ENV) delete env[k]
  Object.assign(env, yearKeyProcessEnv(configDir))
  return {
    key,
    bin,
    configDir,
    cwd: liveCwd(projectFolder),
    env,
    account: accountName,
    model: launch.model,
    baseArgs: launch.model ? [...baseArgs, '--model', launch.model] : baseArgs,
  }
}
/** A kod-hidas (teljes erteku) fordulo ennyit var a chatben; utana a hatterben
 *  figyeli tovabb, es a kesve erkezo valasz is a beszelgetesbe kerul. */
const CODE_BRIDGE_CHAT_WAIT_MS = TURN_MAX_MS - 30_000

/**
 * Van-e meg dolgozo kod-hid feladat ezen a beszelgetesen (#434). A chat a
 * kod-hid valaszat csak egy ideig varja kozvetlenul; utana a feladat tovabb fut
 * a hatterben. Boss, 2026-09-29: "ne mutassa nekem itt hogy kesz ha meg nincs
 * keszen", es "ha dolgozik akkor is kellene vennie az uj utasitasokat, csak
 * varakozoba kellene tennie" -- ezert amig a feladat nem zarult le, a
 * beszelgetes "fut", az uj uzenet pedig sorba all (nem utasitjuk el).
 */
function bridgeStillWorking(sessionId: string): boolean {
  return !!activeWorkbenchTaskForChat(sessionId)
}
/** #998: a chat message no worker took within this time starts in the local live session instead. Longer than an
 *  extra worker lane needs to come up (a lane polls every 3 s, the server asks for one more after 8 s). */
const BRIDGE_START_WAIT_MS = 20_000
/** #998: an earlier message of this chat that was never started (its turn is gone, e.g. after a restart) must not
 *  hold the new one back. It is taken back; the conversation history carries it into the new run. */
function releaseUnstartedBridgeTask(sessionId: string, lang: Lang): void {
  const waiting = activeWorkbenchTaskForChat(sessionId)
  if (!waiting || waiting.status !== 'queued' || Date.now() - waiting.createdAt <= BRIDGE_START_WAIT_MS) return
  // Read before the cancel: only a still-queued task counts as held by a pause.
  const why = msg(codeTaskHeldByPause(waiting.id) ? 'code_bridge_paused_elsewhere' : 'code_bridge_not_started', lang)
  markBridgeTaskContinued(waiting.id)
  cancelCodeTask(waiting.id)
  addAgentMessage(sessionId, 'system', why)
}
/** #998: the chat's bridge task waits in the queue -- the screen must not call that "working". */
function bridgeStillQueued(sessionId: string): boolean {
  return activeWorkbenchTaskForChat(sessionId)?.status === 'queued'
}
/** #987: the chat's code-bridge task is waiting for Resume on a paused project (the browser says so). */
function bridgeHeldByPause(sessionId: string): boolean {
  const task = activeWorkbenchTaskForChat(sessionId)
  return !!task && codeTaskHeldByPause(task.id)
}
/** Ilyen suruen megy egy SSE-megjegyzes a csendes chat-kapcsolaton. */
export const SSE_PING_MS = 15_000

/**
 * A futo fordulok leallito-kapcsoloja, zar-kulcs szerint. A Leallitas gomb
 * ezen at allitja le a SZERVEREN is a valaszt -- eddig csak a bongeszo
 * olvasasa allt le, a szerveren a fordulo tovabb futott, es amig vegzett,
 * minden uj uzenet "mar fut egy valasz" hibat kapott.
 */
const turnControllers = new Map<string, AbortController>()

function uiLang(url: URL): Lang {
  const v = url.searchParams.get('lang')
  return v === 'en' || v === 'hu' ? v : (APP_LANG === 'en' ? 'en' : 'hu')
}

const LOCAL_MESSAGES: Record<string, { hu: string; en: string }> = {
  project_required: {
    hu: 'Nincs megadva, melyik projekt Munkapadját nyitod meg.',
    en: 'It is not given which project\'s Workbench you are opening.',
  },
  project_not_found: {
    hu: 'Ez a projekt nem található (lehet, hogy közben törölték).',
    en: 'This project was not found (it may have been deleted).',
  },
  work_item_required: {
    hu: 'Nincs megadva, melyik munkadarabról van szó.',
    en: 'It is not given which work item this is about.',
  },
  context_busy: {
    hu: 'Az asszisztens épp válaszol: várd meg a végét (vagy nyomd meg a Leállítást), utána tömöríthetsz vagy törölhetsz.',
    en: 'The assistant is answering right now: wait for it to finish (or press Stop), then you can compact or clear.',
  },
  context_nothing: {
    hu: 'Ehhez a beszélgetéshez most nincs tömöríthető munkamenet (még nem volt üzenet, vagy a munkamenet már le van zárva), ezért nincs mit tömöríteni.',
    en: 'There is no session to compact for this conversation right now (no message yet, or the session is already closed), so there is nothing to compact.',
  },
  context_compact_failed: {
    hu: 'A tömörítés nem sikerült. A beszélgetés érintetlen maradt; próbáld újra, vagy használd a Törlést.',
    en: 'The compaction did not work. The conversation is untouched; try again, or use Clear.',
  },
  context_max_invalid: {
    hu: 'A megadott érték nem érvényes: egész számot írj (ezer tokenben), vagy hagyd üresen.',
    en: 'That value is not valid: type a whole number (in thousands of tokens), or leave it empty.',
  },
  no_known_settings: {
    hu: 'A kérés egyetlen ismert Munkapad-beállítást sem tartalmazott.',
    en: 'The request contained no known Workbench setting.',
  },
}

function fail(res: RouteContext['res'], status: number, code: string, lang: Lang, message?: string): true {
  const local = LOCAL_MESSAGES[code]
  json(res, { error: code, message: message ?? (local ? local[lang] : code) }, status)
  return true
}

async function readJson(req: RouteContext['req']): Promise<Record<string, unknown> | null> {
  try {
    const raw = (await readBody(req)).toString('utf-8').trim()
    if (!raw) return {}
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? v as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** Ki kuldi. A bejelentkezett munkamenet neve; semmi beegetve. */
function actor(ctx: RouteContext): string {
  const a = ctx.auth
  if (!a) return 'dashboard'
  if (a.kind === 'session' && a.user) return a.user
  if (a.kind === 'federation' && a.peer) return a.peer
  if (a.kind === 'device' && a.device) return a.device
  return a.kind
}

export async function tryHandleWorkbenchAgent(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx
  if (!path.startsWith('/api/workbench/agent')) return false
  const lang = uiLang(url)
  ensureWorkbenchAgent()
  ensureAgentTables()

  // --- allapot: van-e szolgaltato, hol all a kozos keret --------------------
  if (path === '/api/workbench/agent/status' && method === 'GET') {
    // #434: the live account answer (the one the quota monitor shows) decides
    // green/red, not only the agent's own statusline file.
    if (!process.env.VITEST) await refreshLiveAccountUsage()
    const provider = pickAIProvider()
    // A keret annak a fioknak a kerete, amelyikkel a kovetkezo valasz
    // MENNE (#402) -- nem mindig a fo agense.
    let account: string | null = null
    try { account = provider?.accounts?.()[0] || null } catch { account = null }
    // #455: a GLM / DeepSeek / OpenRouter / Ollama model is not on a Claude
    // account -- the Claude 5-hour limit neither blocks it nor describes it.
    let onClaudeBudget = true
    try { onClaudeBudget = provider?.onClaudeBudget?.() ?? true } catch { onClaudeBudget = true }
    const remaining = getRemaining(onClaudeBudget ? account || undefined : OFF_BUDGET)
    const u = remaining.usage
    json(res, {
      provider: provider
        ? { id: provider.id, model: provider.model(), account, available: true }
        // A ket eset KULONBOZIK: nincs beallitva vs nem latunk oda.
        : { id: null, model: null, available: false, message: whyNoAIProvider(lang) },
      usage: {
        // usedPct === null = NINCS meres. Nem 0%.
        usedPct: u.usedPct,
        measured: u.usedPct !== null,
        measuredAt: u.measuredAt,
        stale: u.stale,
        resetsAt: u.resetsAt,
        tier: u.tier,
        inFlight: u.inFlight,
        message: !onClaudeBudget ? msg('usage_off_budget', lang) : u.usedPct === null ? msg('usage_unknown', lang) : null,
      },
      allowed: remaining.allowed,
      blockedReason: remaining.reason,
      // #426: MINDEN bejelentkezett fiok, elo zold/piros allapottal -- a
      // feluleti fiokvalasztohoz. Az elso a jelenlegi 'auto' valasztasa.
      accounts: workbenchAccountStatuses(),
      // The chat's side switch (Boss, 2026-10-02): '' = off (the baked-in folder rule), 'wsl' | 'windows'.
      side: (() => {
        try { const pr = getProject(String(url.searchParams.get('project') || '')); return pr?.bridge_side || '' } catch { return '' }
      })(),
      // #687: the account picked for this project; a name that is no longer a logged-in account reads as automatic ('').
      account_pref: (() => {
        try {
          const pr = getProject(String(url.searchParams.get('project') || ''))
          return pr?.chat_account && isKnownWorkbenchAccount(pr.chat_account) ? pr.chat_account : ''
        } catch { return '' }
      })(),
      tools: TOOLS.map((t) => ({
        name: t.name, destructive: t.destructive, reversible: t.reversible,
        external_effect: t.external_effect, autonomyCategory: t.autonomyCategory,
      })),
      maxMessageChars: MESSAGE_MAX_CHARS,
    })
    return true
  }

  // --- #687: the two chat pickers (side, account) are remembered per project on the server ---------
  if (path === '/api/workbench/agent/chat-prefs' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang, msg('bad_json', lang))
    const pr = getProject(String(body.project ?? ''))
    if (!pr) return fail(res, 404, 'not_found', lang)
    const patch: { bridge_side?: string | null; chat_account?: string | null } = {}
    if (body.side !== undefined) {
      const w = String(body.side ?? '').trim().toLowerCase()
      patch.bridge_side = w === 'wsl' || w === 'windows' ? w : null
    }
    if (body.account !== undefined) {
      const a = String(body.account ?? '').trim()
      patch.chat_account = a && a !== 'auto' && isKnownWorkbenchAccount(a) ? a : null
    }
    const upd = updateProject(pr.id, patch)
    if (!upd.ok) return fail(res, 400, upd.code, lang)
    json(res, { ok: true, side: upd.project.bridge_side || '', account: upd.project.chat_account || '' })
    return true
  }

  // --- modell a feluletrol ----------------------------------------------------
  //
  // Csak a modell allithato. A sajat Anthropic API-kulcs utja a tulajdonos
  // dontesere (#404) kikerult: a Munkapad kizarolag a bejelentkezett
  // Claude-elofizetest hasznalja. Egy POST-ban kuldott regi
  // `WORKBENCH_ANTHROPIC_API_KEY` mezot nem mentunk el (nem ismert beallitas).
  if (path === '/api/workbench/agent/config' && method === 'GET') {
    json(res, { WORKBENCH_MODEL: String(getEffectiveSettingValue('WORKBENCH_MODEL') ?? '') })
    return true
  }

  if (path === '/api/workbench/agent/config' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang, msg('bad_json', lang))
    const saved: string[] = []
    if ('WORKBENCH_MODEL' in body) {
      const raw = body['WORKBENCH_MODEL']
      const out = setOverride('WORKBENCH_MODEL', raw === null ? '' : raw)
      if (!out.ok) return fail(res, 400, 'config_invalid', lang, out.error)
      saved.push('WORKBENCH_MODEL')
    }
    if (saved.length === 0) return fail(res, 400, 'no_known_settings', lang)
    json(res, { saved })
    return true
  }

  // --- egy beszelgetes eddigi tartalma --------------------------------------
  //
  // KET beszelgetes-fajta van, es mindkettot vissza kell tudni olvasni:
  //   ?workItem=<id>  -- egy munkadarabhoz tartozo beszelgetes
  //   ?project=<id>   -- a munkadarab NELKULI, projekt-szintu beszelgetes
  // A masodik nelkul az oldal ujratoltese utan a mar lefolytatott beszelgetes
  // URESNEK latszana, holott ott all az adatbazisban -- vagyis a felulet a
  // "meg nincs semmi"-t es a "nem latok oda"-t osszemosna.
  if (path === '/api/workbench/agent/session' && method === 'GET') {
    const workItemId = (url.searchParams.get('workItem') || '').trim()
    const projectId = (url.searchParams.get('project') || '').trim()
    if (!workItemId && projectId) {
      const project = getProject(projectId)
      if (!project) return fail(res, 404, 'project_not_found', lang)
      const session = openSessionForWorkItem(project.id, projectSessionKey(project.id), lang)
      await settleWorkbenchApprovals(session.id).catch(() => 0)
      json(res, {
        session,
        messages: listAgentMessages(session.id),
        toolCalls: listToolCalls(session.id),
        // Elnavigalas utan visszaterve a felulet ebbol tudja, hogy a valasz
        // meg KESZUL a szerveren (es megvarja), nem pedig elveszett.
        running: isTurnRunning(turnKey(project.id, null)) || pendingResume.has(turnKey(project.id, null)) || bridgeStillWorking(session.id),
        queued: bridgeStillQueued(session.id),
        paused: bridgeHeldByPause(session.id),
      })
      return true
    }
    if (!workItemId) return fail(res, 400, 'work_item_required', lang)
    const item = getWorkItem(workItemId)
    if (!item) return fail(res, 404, 'work_item_not_found', lang, msg('work_item_not_found', lang))
    const session = openSessionForWorkItem(item.project_id, item.id, lang)
    await settleWorkbenchApprovals(session.id).catch(() => 0)
    json(res, {
      session,
      // #821: the chat of the CASE -- every work item of the folder shows the same conversation.
      messages: listCaseMessages(session.id),
      toolCalls: listCaseToolCalls(session.id),
      running: isTurnRunning(turnKey(item.project_id, item.id)) || pendingResume.has(turnKey(item.project_id, item.id)) || bridgeStillWorking(session.id),
      queued: bridgeStillQueued(session.id),
      paused: bridgeHeldByPause(session.id),
    })
    return true
  }

  // --- a futo valasz leallitasa ----------------------------------------------
  if (path === '/api/workbench/agent/stop' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang, msg('bad_json', lang))
    const projectId = String(body.project_id ?? '').trim()
    if (!projectId) return fail(res, 400, 'project_required', lang)
    const project = getProject(projectId)
    if (!project) return fail(res, 404, 'project_not_found', lang)
    const workItemId = body.work_item_id === undefined || body.work_item_id === null
      ? null
      : String(body.work_item_id).trim() || null
    const key = turnKey(project.id, workItemId)
    const ac = turnControllers.get(key)
    if (ac) ac.abort()
    const liveStopped = livePool ? livePool.stop(key) : false
    // A mar csak a hatterben dolgozo kod-hid feladatot is lezarjuk: a
    // Leallitas azt allitja meg, amit a chat "fut"-nak mutat.
    const stopSession = openSessionForWorkItem(project.id, workItemId ?? projectSessionKey(project.id), lang)
    const bgTask = activeWorkbenchTaskForChat(stopSession.id)
    if (bgTask) { try { cancelCodeTask(bgTask.id) } catch { /* a lezaras hibaja nem uj hiba */ } }
    json(res, {
      stopped: !!ac || liveStopped || !!bgTask,
      running: isTurnRunning(key) || bridgeStillWorking(stopSession.id),
    })
    return true
  }

  // --- #924: a beszelgetes kontextusa: Tomorites / Torles ---------------------
  if ((path === '/api/workbench/agent/context-clear' || path === '/api/workbench/agent/context-compact') && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang, msg('bad_json', lang))
    const projectId = String(body.project_id ?? '').trim()
    if (!projectId) return fail(res, 400, 'project_required', lang)
    const project = getProject(projectId)
    if (!project) return fail(res, 404, 'project_not_found', lang)
    const workItemId = body.work_item_id === undefined || body.work_item_id === null
      ? null
      : String(body.work_item_id).trim() || null
    const item = workItemId ? getWorkItem(workItemId) : null
    if (workItemId && !item) return fail(res, 404, 'work_item_not_found', lang, msg('work_item_not_found', lang))
    const key = turnKey(project.id, workItemId)
    const session = item
      ? openSessionForWorkItem(project.id, item.id, lang)
      : openSessionForWorkItem(project.id, projectSessionKey(project.id), lang)
    // No turn may run while the context is changed (the same lock a message takes).
    if (!claimTurn(key)) return fail(res, 409, 'context_busy', lang)
    try {
      if (path.endsWith('/context-clear')) {
        const had = livePool ? livePool.reset(key) : getLivePool().reset(key)
        addAgentMessage(session.id, 'system', CONTEXT_CLEARED_MARK)
        json(res, { ok: true, result: 'cleared', had_live_session: had })
        return true
      }
      let target: number | null = null
      const rawMax = body.max_k
      if (rawMax !== undefined && rawMax !== null && String(rawMax).trim() !== '') {
        const n = Number(rawMax)
        if (!Number.isFinite(n) || n <= 0 || Math.floor(n) !== n) return fail(res, 400, 'context_max_invalid', lang)
        target = n
      }
      const wantAccount = String(body.account ?? '').trim()
      const account = wantAccount && wantAccount !== 'auto' && isKnownWorkbenchAccount(wantAccount) ? wantAccount : undefined
      const folder = projectFileTarget(project, '')
      const spec = liveResolver(key, folder && folder.ok ? folder.dirAbs : null, account)
      if (!spec) { json(res, { ok: true, result: 'nothing', message: LOCAL_MESSAGES.context_nothing[lang] }); return true }
      const instruction = target
        ? `Summarize the whole conversation in at most ${target} thousand tokens. Keep the owner's decisions, the open tasks, the names of the documents and files worked on, and every fact the owner stated.`
        : 'Keep the owner\'s decisions, the open tasks, the names of the documents and files worked on, and every fact the owner stated.'
      const r = await getLivePool().compact(spec, instruction)
      if (!r.ok) {
        if (r.code === 'nothing') { json(res, { ok: true, result: 'nothing', message: LOCAL_MESSAGES.context_nothing[lang] }); return true }
        if (r.code === 'busy') return fail(res, 409, 'context_busy', lang)
        return fail(res, 502, 'context_compact_failed', lang)
      }
      addAgentMessage(session.id, 'system', `${CONTEXT_COMPACTED_PREFIX}${r.pre ?? ''}:${r.post ?? ''}:${target ?? ''}]]`)
      json(res, { ok: true, result: 'compacted', pre_tokens: r.pre, post_tokens: r.post, target_k: target })
      return true
    } finally {
      releaseTurn(key)
    }
  }

  // --- uzenet + streamelt valasz -------------------------------------------
  if (path === '/api/workbench/agent/message' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang, msg('bad_json', lang))
    const projectId = String(body.project_id ?? '').trim()
    if (!projectId) return fail(res, 400, 'project_required', lang)
    let project = getProject(projectId)
    if (!project) return fail(res, 404, 'project_not_found', lang)
    const workItemId = body.work_item_id === undefined || body.work_item_id === null
      ? null
      : String(body.work_item_id).trim() || null

    // #426: a felhasznalo valaszthat KONKRET fiokot; egy ismeretlen nevet nem
    // engedunk a hivasba (ures / 'auto' / ismeretlen -> a rendes auto-valasztas
    // fut a fallbackkal). Igy egy elgepelt vagy elavult nev nem nemitja el a
    // Munkapadot.
    const wantAccount = String(body.account ?? '').trim()
    const account = wantAccount && wantAccount !== 'auto' && isKnownWorkbenchAccount(wantAccount)
      ? wantAccount
      : undefined

    // The chat's side switch rides along with the message and is stored on the project, so the
    // continuation turns (which carry no side of their own) use the same one.
    if (body.side !== undefined) {
      const wantSide = String(body.side ?? '').trim().toLowerCase()
      const nextSide = wantSide === 'wsl' || wantSide === 'windows' ? wantSide : null
      if ((project.bridge_side || null) !== nextSide) {
        const upd = updateProject(project.id, { bridge_side: nextSide })
        if (upd.ok) project = upd.project
      }
    }

    const input = {
      projectId: project.id,
      workItemId,
      message: String(body.message ?? ''),
      lang,
      actor: actor(ctx),
      account,
    }
    // A streamelés MEGKEZDESE ELOTT rendes HTTP-hiba, hogy a felulet a
    // megszokott modon tudja kiirni.
    const v = validateTurn(input)
    if (!v.ok) return fail(res, v.code === 'work_item_not_found' || v.code === 'project_not_found' ? 404 : 400, v.code, lang, v.message)

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })

    const ac = new AbortController()
    // A bongeszo elmenese (elnavigalas, ujratoltes) NEM allitja le a valaszt:
    // a fordulo a szerveren vegigfut es a beszelgetesbe mentodik, visszaterve a
    // felulet betolti (a session-lekeres `running` mezoje mondja meg, hogy meg
    // keszul). Leallitani a Leallitas gomb (/stop) vagy a felso idokorlat tud.
    // Merve (Node 22): a `req` 'close' a body beolvasasa utan mar NEM sul el;
    // a kapcsolat bontasat a `res` 'close' jelzi -- azt csak arra hasznaljuk,
    // hogy ne irjunk egy lezart kapcsolatba.
    let clientGone = false
    res.on('close', () => { clientGone = true })
    // Felso korlat egy fordulora: ha a szolgaltato kapcsolata megakad, a
    // "fut mar" zar ne foghassa orokre a munkadarabot.
    let turnCap = setTimeout(() => ac.abort(), TURN_MAX_MS)
    const key = turnKey(project.id, workItemId)
    // Csak a SAJAT fordulonk kapcsoloja kerul a nyilvantartasba: egy "mar fut"
    // miatt elutasitott keres nem irhatja felul a futoet.
    const ownsController = !turnControllers.has(key)
    if (ownsController) turnControllers.set(key, ac)

    const send = (event: string, data: unknown): void => {
      if (clientGone) return
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) } catch { clientGone = true }
    }

    // #433 (B opcio): a teljes erteku mod eldontese. A kapcsolo ALAPBOL ki:
    // ilyenkor a megszokott projekt-asszisztens fut, semmi nem valtozik. Ha be
    // van kapcsolva ES van online kod-hid worker -> a valodi Claude Code
    // sessionhoz iranyitunk; ha be van kapcsolva, de nincs worker, a chat NEM
    // hal meg: setup-jelzest kuldunk, es tovabb fut a megszokott asszisztens.
    const fullAgentEnabled = String(getEffectiveSettingValue('WORKBENCH_FULL_AGENT')) === '1'
    // #434 (C opcio): az allo, helyi munkamenet -- elso ut, ha nincs online
    // kod-hid, ha a kod-hid fiokja kimerult, vagy ha fiokot valasztottak.
    const liveFolder = fullAgentEnabled ? projectFileTarget(project, '') : null
    const liveSpec = fullAgentEnabled
      ? liveResolver(key, liveFolder && liveFolder.ok ? liveFolder.dirAbs : null, account)
      : null
    // #1005: the executor that would take THIS project's task; an unconnected folder falls back to any.
    const bridgeTarget = fullAgentEnabled ? resolveProject(project.name || project.id) : null
    const workerOnline = !bridgeTarget ? false
      : 'error' in bridgeTarget ? codeBridgeHealth().workerOnline : codeProjectWorkerOnline(bridgeTarget.session.project)
    // Boss (2026-09-28): ha van online kod-hid, az valaszoljon (a VS Code
    // rendszere); kifejezetten valasztott fioknal a helyi munkamenet fut.
    // An interrupted live turn continues in the live session that has its context.
    const resumeCount = resumingTurns.get(key)
    // Boss (2026-10-02): the side is decided by where the folder lives (a Windows drive ->
    // the Windows-side bridge, a WSL folder -> the Marvin side); the project's own switch
    // (`bridge_side`) overrides it: `wsl` sends even a Windows-drive project to the live
    // session with the best account.
    let windowsDriveBridge = false
    try {
      const code = resolveProject(project.name || project.id)
      windowsDriveBridge = !('error' in code) && isWindowsDriveBridgePath(code.session.workspacePath) && project.bridge_side === 'wsl'
    } catch { windowsDriveBridge = false }
    const forceWindows = project.bridge_side === 'windows' && !account
    const bridgeFirst = forceWindows || (!account && resumeCount === undefined && Date.now() >= bridgeLimitedUntil && !(windowsDriveBridge && !!liveSpec))
    // #455: a GLM / DeepSeek / OpenRouter / local Ollama model runs only in the
    // live session -- the code bridge has the worker's own Claude login.
    const modelRoute = fullAgentEnabled ? workbenchRoute(effectiveWorkbenchModel()) : 'claude'
    const nonClaudeModel = modelRoute !== 'claude'
    const decision = decideWorkbenchBackend({ fullAgentEnabled, workerOnline, liveAvailable: !!liveSpec, bridgeFirst, nonClaudeModel })

    // A csendes kapcsolat eletben tartasa (#433): a kod-hidas fordulo percekig
    // nem kuld semmit (csak az elejen es a vegen), es egy kozbeeso proxy vagy
    // a bongeszo a tetlen kapcsolatot lezarhatja -- a valasz akkor mar nem er
    // oda. A `:` kezdetu sor SSE-megjegyzes: a felulet nem esemenykent kezeli.
    const ping = setInterval(() => {
      if (clientGone) return
      try { res.write(': ping\n\n') } catch { clientGone = true }
    }, SSE_PING_MS)

    // Az allo, helyi munkamenet egy fordulója (#434). `prior`: a kod-hid
    // fordulo elotti elozmeny -- a kerdest (es a limit-sort) a kod-hid mar
    // beirta, igy az nem kerul be masodszor sem a naploba, sem a promptba.
    // #794 (Boss TG 3807): set when a held turn is the owner's "find and link it" request; the model then gets only that job.
    let triggerDirective = ''
    const runLive = async (first: LiveStartSpec, prior?: ReturnType<typeof listAgentMessages>, note?: string): Promise<void> => {
      const item = workItemId ? getWorkItem(workItemId) : null
      const session = item
        ? openSessionForWorkItem(project.id, item.id, lang)
        : openSessionForWorkItem(project.id, projectSessionKey(project.id), lang)
      send('session', { type: 'session', sessionId: session.id })
      // Az elozmeny a mentes ELOTT keszul, kulonben az uj uzenet ketszer
      // allna a promptban.
      const history = prior ?? listContextMessages(session.id)
      const text = input.message.trim()
      if (!prior) addAgentMessage(session.id, resumeCount !== undefined ? 'system' : 'user', text)
      if (!prior && resumeCount === undefined && item) { try { recordTaskFromChat(item, project, text) } catch { /* the notes never stop a chat turn */ } }
      // #455: a stopped local Ollama would make the CLI retry for minutes and
      // then say nothing useful -- ask it first and name the actual error.
      if (modelRoute === 'ollama') {
        const down = await ollamaUnreachable()
        if (down) {
          const m = msg('provider_failed', lang, { detail: msg('ollama_unreachable', lang, down) })
          addAgentMessage(session.id, 'system', m)
          send('error', { type: 'error', code: 'live_failed', message: m })
          return
        }
      }
      // What the session is asked: the message, plus -- when the work moves to
      // another account mid-way -- where it stopped (Boss, 2026-09-29).
      let turnText = note ? `${text}\n\n${note}` : text
      if (triggerDirective) turnText = `${turnText}\n\n${triggerDirective}`
      // Silence stops a turn, length does not (see LIVE_IDLE_MAX_MS).
      clearTimeout(turnCap)
      const hardCap = setTimeout(() => ac.abort(), LIVE_TURN_MAX_MS)
      const stillAlive = (): void => {
        clearTimeout(turnCap)
        turnCap = setTimeout(() => ac.abort(), LIVE_IDLE_MAX_MS)
      }
      stillAlive()
      if (resumeCount === undefined) { cancelLimitResume(key); limitAttempts.delete(key) }
      markInflight(key, {
        projectId: project.id, workItemId, account, lang, actor: input.actor,
        startedAt: Date.now(), resumes: resumeCount ?? 0,
      })
      try {
        let answer = ''
        let failed = ''
        const openTools: LiveOpenTool[] = []
        // #434: automatikus fiokvalasztasnal a limitbe futott fiok helyett a
        // kovetkezo jon (a tulajdonos: "Mindig azt hasznalja, ahol van").
        // Munka KOZBEN is (Boss, 2026-09-29: "ha van, akkor folytassa azzal a
        // munkat"): a kovetkezo fiok azt is megkapja, meddig jutott az elozo.
        // Kivalasztott fioknal nincs csere. A limit sora csak akkor latszik,
        // ha mar nincs kire valtani.
        const limited = new Set<string>()
        let spec: LiveStartSpec | null = first
        let lastSpec: LiveStartSpec = first
        // Boss, 2026-10-02: "amig az EGESZ munka nincs kesz, folytasd" -- ez az
        // ut (a masik fiokkal folytato, helyi munkamenet) eddig egy fordulo utan
        // megallt. Egy fordulo akkor KESZ, ha a vegen ott a jel, a szoveg nem
        // mond hatralevo munkat, vagy nem is dolgozott (sima valasz).
        const bridgeAssets = item ? await listWorkItemAssetsSyncedYielding(item.id).catch(() => []) : []
        let rounds = 0
        let lastStatusKey = ''
        let toolsThisRound = 0
        let emptyRetries = 0
        outer: for (;;) {
        while (spec) {
          const cur: LiveStartSpec = spec
          lastSpec = cur
          spec = null
          for await (const ev of getLivePool().turn(
            cur,
            // #821: one live session serves the whole case (folder). When the owner moved to ANOTHER work item of it,
            // the session must be told which document the message is about, or it goes on editing the previous one.
            (fresh) => [fresh, liveItemSwitched(key, item ? item.id : null)].some(Boolean)
              ? liveInstallNote() + buildCodeBridgePrompt({
                projectName: project.name || project.id,
                projectFolder: liveFolder && liveFolder.ok ? liveFolder.dirAbs : null,
                workItem: item ? codeBridgeWorkItem(item, bridgeAssets) : null,
                history,
                message: turnText,
                lang,
              })
              : `${turnText}\n\n${completionInstruction()}`,
            lang,
            ac.signal,
          )) {
            stillAlive()
            // The CLI's own limit sentence: the account picker shows it red (#434).
            if (ev.type === 'error' && ev.code === 'live_limit') noteLimitAnswer(ev.message, { configDir: cur.configDir })
            if (ev.type === 'error' && ev.code === 'live_limit' && !account) {
              limited.add(cur.configDir)
              const next = liveResolver(key, liveFolder && liveFolder.ok ? liveFolder.dirAbs : null, account, limited)
              if (next && !limited.has(next.configDir)) {
                if (answer.trim()) {
                  turnText = `${text}\n\n${msg('live_switch_continue', lang, { partial: answer.trim().slice(-3000) })}`
                  addAgentMessage(session.id, 'assistant', stripCompletionMarker(answer))
                  answer = ''
                }
                // Boss, 2026-09-29: the chat says which account ran out and
                // which one carries on -- not the limit error itself.
                const switched = msg('live_account_switched', lang, { from: cur.account || '?', to: next.account || '?' })
                addAgentMessage(session.id, 'system', switched)
                send('notice', { type: 'notice', code: 'live_account_switched', message: switched })
                spec = next
                break
              }
            }
            // #1033: no account left to switch to. Not "send it again" (the work continues by itself): what is
            // closed and until when.
            const out = ev.type === 'error' && ev.code === 'live_limit'
              ? { ...ev, message: msg('live_limit_stopped', lang, {
                detail: ev.detail || ev.message,
                accounts: limitedAccountsText(lang) || cur.account || '?',
              }) }
              : ev
            if (ev.type === 'text') answer += ev.text
            if (out.type === 'error') failed = out.message
            if (ev.type === 'tool') { toolsThisRound++; recordLiveTool(session.id, openTools, ev) }
            // A kliens elmenetele utan is vegigolvassuk: a valasz igy a
            // beszelgetesbe kerul, nem szakad felbe. A befejezes jele nem a
            // tulajdonosnak szol: a folyamból is kimarad.
            send(out.type, out.type === 'text' && typeof out.text === 'string' ? { ...out, text: out.text.split(COMPLETION_MARKER).join('') } : out)
          }
        }
        if (answer.trim()) addAgentMessage(session.id, 'assistant', stripCompletionMarker(answer))
        if (failed) addAgentMessage(session.id, 'system', failed)
        // Boss, 2026-11-17: ended on the usage limit with no account left to switch to: the work is NOT over, it
        // continues by itself when the limit is back (limit-resume.ts); a normal end clears the wait.
        if (failed && !ac.signal.aborted && modelRoute === 'claude' && detectsUsageLimit(failed)) {
          scheduleTurnForLimitResume(key, { projectId: project.id, workItemId, account, lang, actor: input.actor })
        } else if (!failed) {
          cancelLimitResume(key)
          limitAttempts.delete(key)
        }
        // An empty turn (no text, no tool, no error, not stopped by the owner) used to leave nothing
        // behind and the page showed a bare red "no answer" (Boss TG 5074): say it in the chat itself.
        // Boss, Workbench chat 2026-11-10: a restart (update) left the chat with only "the session ended without
        // an answer, write the message again". Now the empty turn is RUN AGAIN by itself (a session that comes back
        // empty is the usual sign of a cut-off one); only when that brings nothing either does the chat say, with
        // facts, how it ended.
        const emptyTurn = !answer.trim() && !failed && toolsThisRound === 0 && !ac.signal.aborted
        if (emptyTurn && modelRoute === 'claude' && emptyRetries < LIVE_EMPTY_RETRIES) {
          emptyRetries++
          const note = msg('live_empty_retry_note', lang, { n: String(emptyRetries), max: String(LIVE_EMPTY_RETRIES) })
          addAgentMessage(session.id, 'system', note)
          send('notice', { type: 'notice', code: 'live_empty_retry', message: note })
          turnText = msg('live_empty_retry_prompt', lang)
          answer = ''
          toolsThisRound = 0
          spec = lastSpec
          continue outer
        }
        if (emptyTurn) {
          const lastSaid = (() => {
            try {
              const rows = listAgentMessages(session.id).filter((m) => m.role === 'assistant')
              const t = rows.length ? String(rows[rows.length - 1].content || '').replace(/\s+/g, ' ').trim() : ''
              return t ? t.slice(0, 240) : ''
            } catch { return '' }
          })()
          const empty = msg('live_empty_turn', lang, { tries: String(emptyRetries), last: lastSaid || msg('live_empty_last_none', lang) })
          addAgentMessage(session.id, 'system', empty)
          send('error', { type: 'error', code: 'live_empty', message: empty })
        }
        // Folytatas-dontes. Csak Claude-modellnel (a masik modellek nem ismerik a
        // jelet), hiba nelkul, es ha a tulajdonos nem allitotta le.
        const worked = toolsThisRound > 0
        const finished = answer.includes(COMPLETION_MARKER) && !claimsPendingWork(answer)
        const wantsMore = !failed && !ac.signal.aborted && modelRoute === 'claude'
          && !finished && (worked || claimsPendingWork(answer))
        if (!wantsMore) break outer
        // The agent only waits for a CI run / armed watcher: another round cannot make it work, it
        // would just repeat the status line. Stop quietly, its own answer already says what it waits for.
        // Also when it did use tools this round (polling the CI is "work"): the closing words still say it
        // waits for the outside, and a round that merely repeats the previous status adds nothing (Boss TG 5068:
        // five identical "CI-futás tart" rounds, then "nem tudtam tovább haladni").
        const statusKey = answer.replace(COMPLETION_MARKER, '').replace(/\s+/g, ' ').trim().slice(0, 160)
        if (claimsOutsideWait(answer)) break outer
        const repeated = rounds > 0 && !!statusKey && statusKey === lastStatusKey
        lastStatusKey = statusKey
        if (rounds > 0 && (!worked || repeated)) {
          addAgentMessage(session.id, 'system', msg('live_continue_stuck', lang))
          send('notice', { type: 'notice', code: 'live_continue_stuck', message: msg('live_continue_stuck', lang) })
          break outer
        }
        if (rounds >= LIVE_MAX_CONTINUES) {
          addAgentMessage(session.id, 'system', msg('live_continue_stuck', lang))
          send('notice', { type: 'notice', code: 'live_continue_stuck', message: msg('live_continue_stuck', lang) })
          break outer
        }
        rounds++
        const cont = msg('live_continue_note', lang)
        addAgentMessage(session.id, 'system', cont)
        send('notice', { type: 'notice', code: 'live_continue_note', message: cont })
        turnText = msg('live_continue_prompt', lang)
        answer = ''
        toolsThisRound = 0
        spec = lastSpec
        }
      } finally {
        clearTimeout(hardCap)
        clearInflight(key)
      }
    }

    try {
      const chatSession = openSessionForWorkItem(project.id, workItemId ?? projectSessionKey(project.id), lang)
      followUiLanguage(chatSession.id, lang)
      const injectText = input.message.trim()
      // #794 (Boss TG 3795/3802): the trigger-document gate holds for EVERY backend (code bridge, live session, plain
      // assistant): an empty Kiváltó irat folder without the "no document" tick ends the turn here, before any model.
      let triggerHeld = false
      if (workItemId) {
        try {
          const wi = getWorkItem(workItemId)
          const st = wi ? triggerStateOf(project, wi) : null
          triggerHeld = !!st && triggerBlocksWork(st)
          // Only the "find and link it" request passes, and only where a model with shell access runs.
          if (triggerHeld && st?.folder && wantsTriggerSearch(injectText) && (decision.backend === 'code-bridge' || (decision.backend === 'live-session' && liveSpec))) {
            triggerHeld = false
            triggerDirective = triggerSearchDirective(st.folder, project.id)
          }
        } catch { /* an unreadable state never blocks */ }
      }
      if (body.inject_only !== true && !account && liveSpec && !isTurnRunning(key)) releaseUnstartedBridgeTask(chatSession.id, lang)
      if (triggerHeld) {
        const held = msg('trigger_missing', lang)
        addAgentMessage(chatSession.id, 'user', injectText)
        addAgentMessage(chatSession.id, 'assistant', held, { model: null, via: null })
        send('session', { type: 'session', sessionId: chatSession.id })
        send('text', { type: 'text', text: held })
        send('done', { type: 'done', model: null })
      } else if (livePool && injectText && !bridgeStillWorking(chatSession.id) && isTurnRunning(key)
        && livePool.inject(key, `${injectText}\n\n${completionInstruction()}`)) {
        // Boss, 2026-10-16: a message written while the agent works goes to the
        // model right away (the running turn takes it in); it is not queued.
        addAgentMessage(chatSession.id, 'user', injectText)
        send('session', { type: 'session', sessionId: chatSession.id })
        send('injected', { type: 'injected' })
      } else if (body.inject_only === true) {
        // The page asked only to hand the message to a running turn; nothing runs
        // that can take it (code bridge, or the turn just ended): it queues as before,
        // and never starts a second turn from this request.
        send('error', { type: 'error', code: 'busy', message: msg('busy', lang) })
      } else if (bridgeStillWorking(chatSession.id)) {
        // Az elozo uzenet kod-hid feladata meg dolgozik: az uj uzenet nem
        // indit masodik vegrehajtot (es nem is utasitjuk el) -- a felulet a
        // `busy`-bol sorba allitja, es a feladat vegen magatol elkuldi.
        send('error', { type: 'error', code: 'busy', message: msg('busy', lang) })
      } else if (decision.backend === 'live-session' && liveSpec) {
        if (!claimTurn(key)) {
          send('error', { type: 'error', code: 'busy', message: msg('busy', lang) })
        } else {
          try {
            await runLive(liveSpec)
          } finally {
            releaseTurn(key)
          }
        }
      } else if (decision.backend === 'code-bridge') {
        // Ugyanaz a "fut mar" zar, mint a projekt-asszisztensnel: igy a
        // felulet visszaterve latja, hogy keszul a valasz, es a Leallitas is mukodik.
        if (!claimTurn(key)) {
          send('error', { type: 'error', code: 'busy', message: msg('busy', lang) })
        } else {
          try {
            const item = workItemId ? getWorkItem(workItemId) : null
            const session = item
              ? openSessionForWorkItem(project.id, item.id, lang)
              : openSessionForWorkItem(project.id, projectSessionKey(project.id), lang)
            send('session', { type: 'session', sessionId: session.id })
            let liveFallback: LiveStartSpec | null = null
            let bridgeTaskId: string | null = null
            let bridgeStalled = false
            let bridgeOutdated = false
            let bridgeLogin = false
            let bridgeError = false
            let bridgeIncomplete = false
            let bridgeNotStarted = false
            let bridgePaused = false
            let bridgeRefusal: string | null = null
            const liveDir = liveFolder && liveFolder.ok ? liveFolder.dirAbs : null
            let bridgeFeed: TranscriptToolFeed | null = null
            const bridgeOpenTools: LiveOpenTool[] = []
            const turnStartSec = Math.floor(Date.now() / 1000)
            const folder = projectFileTarget(project, '')
            const bridgeAssets = item ? await listWorkItemAssetsSyncedYielding(item.id).catch(() => []) : []
            const history = listContextMessages(session.id)
            const prompt = buildCodeBridgePrompt({
              projectName: project.name || project.id,
              projectFolder: folder.ok ? folder.dirAbs : null,
              workItem: item ? codeBridgeWorkItem(item, bridgeAssets) : null,
              history,
              message: triggerDirective ? `${input.message.trim()}\n\n${triggerDirective}` : input.message.trim(),
              lang,
            })
            for await (const ev of runCodeBridgeTurn(
              {
                projectRef: project.name || project.id,
                message: input.message,
                prompt,
                lang,
                requestedBy: input.actor ?? null,
                // A valasz ide megy vissza -- ujrainditas utan is (code-bridge-delivery.ts).
                chatId: session.id,
                signal: ac.signal,
              },
              {
                enqueue: (i) => {
                  const r = enqueueCodeTask({ project: i.project, prompt: i.prompt, origin: 'workbench', requestedBy: i.requestedBy, chatId: i.chatId, side: project.bridge_side })
                  if ('error' in r) { bridgeRefusal = r.error; return { ok: false, message: r.error } }
                  // While this turn watches the task, IT continues the work on
                  // another account if needed (bridge-continuation.ts).
                  bridgeTaskId = r.task.id
                  watchBridgeTask(r.task.id)
                  return { ok: true, id: r.task.id }
                },
                repairPossible: () => windowsUpdatePossible(),
                repairOutdatedBridge: async (detail, l) => {
                  const r = await repairOutdatedBridge(detail, l)
                  return { updated: r.updated, notice: r.notice }
                },
                canContinueElsewhere: () => !account && !ac.signal.aborted && !!liveResolver(key, liveDir, account),
                wasContinued: (id) => wasBridgeTaskContinued(id),
                startElsewhereAfterMs: bridgeStartWaitMs(codeBridgeEnabled(), BRIDGE_START_WAIT_MS),
                heldByPause: (id) => codeTaskHeldByPause(id),
                getTask: (id) => {
                  const t = getCodeTask(id)
                  return t ? { status: t.status, result: t.result, summary: t.summary, error: t.error } : null
                },
                now: () => Date.now(),
                sleep: (ms, signal) => new Promise<void>((resolve) => {
                  const to = setTimeout(resolve, ms)
                  signal?.addEventListener('abort', () => { clearTimeout(to); resolve() }, { once: true })
                }),
                timeoutMs: CODE_BRIDGE_CHAT_WAIT_MS,
                // A valaszt a feladat lezarasakor a szerver is beirja (ujrainditas
                // ellen): ami mar bent van, az nem kerul be masodszor.
                record: (role, content) => {
                  if (!content.trim()) return
                  if (role === 'user') addAgentMessage(session.id, role, content)
                  else addAgentMessageOnce(session.id, role, content, turnStartSec)
                },
                cancel: (id) => { cancelCodeTask(id) },
                toolRuns: (id, finish) => {
                  const t = getCodeTask(id)
                  if (!t) return []
                  if (!bridgeFeed) {
                    if (!t.startedAt) return []
                    bridgeFeed = createTranscriptToolFeed(t.startedAt)
                  }
                  return bridgeFeed.read(codeTaskTranscript(t), finish)
                },
              },
            )) {
              // The bridge's tool runs are saved too, so the panel comes back after F5.
              if (ev.type === 'tool') recordLiveTool(session.id, bridgeOpenTools, ev)
              // A kod-hid fiokja kimerult (#434), vagy a worker leallitotta a
              // futast (idokorlat): automatikus fioknal a helyi munkamenet
              // folytatja egy masik fiokkal, ugyanebben a fordulóban; limitnel
              // egy ideig a kovetkezo uzenetek is egyenesen oda mennek.
              // Boss, 2026-10-02: a sima hiba (`code_bridge_error`) is folytatodik
              // egy masik fiokkal, nem csak a keret/elakadas/elavult -- amig a
              // munka nincs kesz. Ha nincs szabad fiok, a hiba kiirodik (lenti ag).
              // Boss, 2026-10-02: a sima hiba (`code_bridge_error`) ES a befejezetlen
              // futas (`code_bridge_incomplete` -- hianyzik a teljes-kesz jel) is
              // folytatodik egy masik fiokkal, nem csak a keret/elakadas/elavult --
              // amig a munka nincs kesz. Ha nincs szabad fiok, a sor kiirodik (lent).
              if (ev.type === 'error' && (ev.code === 'code_bridge_limit' || ev.code === 'code_bridge_stalled' || ev.code === 'code_bridge_outdated' || ev.code === 'code_bridge_login' || ev.code === 'code_bridge_error' || ev.code === 'code_bridge_incomplete' || ev.code === 'code_bridge_paused_elsewhere' || ev.code === 'code_bridge_not_started' || ev.code === 'code_bridge_enqueue_failed')) {
                // A signed-out worker fails every run the same way: the next messages go straight to a working
                // account for a while, so the owner does not get the same failure line under every answer.
                if (ev.code === 'code_bridge_limit' || ev.code === 'code_bridge_outdated' || ev.code === 'code_bridge_login') bridgeLimitedUntil = Date.now() + BRIDGE_LIMIT_COOLDOWN_MS
                const fallback = !account && !ac.signal.aborted ? liveResolver(key, liveDir, account) : null
                if (fallback) {
                  liveFallback = fallback
                  bridgeStalled = ev.code === 'code_bridge_stalled'
                  bridgeOutdated = ev.code === 'code_bridge_outdated'
                  bridgeLogin = ev.code === 'code_bridge_login'
                  bridgeError = ev.code === 'code_bridge_error'
                  bridgeIncomplete = ev.code === 'code_bridge_incomplete'
                  bridgePaused = ev.code === 'code_bridge_paused_elsewhere'
                  bridgeNotStarted = bridgePaused || ev.code === 'code_bridge_not_started' || ev.code === 'code_bridge_enqueue_failed'
                  if (bridgeTaskId) markBridgeTaskContinued(bridgeTaskId)
                  break
                }
              }
              // A kliens elmenetele utan is vegigolvassuk: a valasz igy a
              // beszelgetesbe kerul, nem szakad felbe.
              send(ev.type, ev)
            }
            if (bridgeTaskId) unwatchBridgeTask(bridgeTaskId)
            if (liveFallback) {
              const to = liveFallback.account || '?'
              const switched = bridgeRefusal !== null
                ? msg('code_bridge_refused_fallback', lang, { detail: bridgeRefusal, to })
                : bridgePaused
                ? msg('code_bridge_paused_fallback', lang, { to })
                : bridgeNotStarted
                ? msg('code_bridge_not_started_fallback', lang, { to })
                : bridgeStalled
                ? msg('code_bridge_stalled_fallback', lang, { to })
                : bridgeOutdated
                  ? msg('code_bridge_outdated_fallback', lang, { to })
                  : bridgeLogin
                    ? msg('code_bridge_login_fallback', lang, { to })
                  : bridgeError
                    ? msg('code_bridge_error_fallback', lang, { to })
                    : bridgeIncomplete
                      ? msg('code_bridge_incomplete_fallback', lang, { to })
                      : msg('code_bridge_limit_fallback', lang, { to })
              addAgentMessage(session.id, 'system', switched)
              send('notice', { type: 'notice', code: 'code_bridge_limit_fallback', message: switched })
              // Nobody worked on a task that never started: no "another account was cut off" note then.
              await runLive(liveFallback, history, bridgeNotStarted ? undefined : msg('bridge_continue_note', lang))
            }
          } finally {
            releaseTurn(key)
          }
        }
      } else {
        // Bekapcsolt teljes mod worker nelkul: eloszor a setup-jelzes, aztan a
        // megszokott asszisztens valaszol (sose halott chat).
        if (decision.needsWorkerSetup) {
          send('notice', { type: 'notice', code: 'code_bridge_no_worker', message: msg('code_bridge_no_worker', lang) })
        }
        for await (const ev of runTurn({ ...input, signal: ac.signal })) {
          // A kliens elmenetele utan is vegigolvassuk (lasd fent).
          send(ev.type, ev)
        }
      }
    } catch (e) {
      // SOSE talalgatjuk az okot: a tenyleges hiba megy ki.
      send('error', { type: 'error', code: 'internal', message: msg('provider_failed', lang, { detail: e instanceof Error ? e.message : String(e) }) })
    } finally {
      clearTimeout(turnCap)
      clearInterval(ping)
      if (ownsController && turnControllers.get(key) === ac) turnControllers.delete(key)
    }
    if (!clientGone) { try { res.end() } catch { /* mar lezarult */ } }
    return true
  }

  return false
}
