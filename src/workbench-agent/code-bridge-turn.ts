/**
 * A MUNKAPAD CHAT TELJES ERTEKU HATTERE (kanban #433, B opcio).
 *
 * Amikor a teljes mod be van kapcsolva ES van online kod-hid worker (a dontest
 * a `backend-router.ts` hozza), a Munkapad chat uzenete NEM a szukitett
 * projekt-asszisztenshez megy, hanem egy VALODI Claude Code sessionhoz a
 * kod-hidon at. Ez a modul csinalja: felad egy kod-feladatot, majd a
 * befejezesig pollozza, es a valaszt UGYANABBA az esemeny-formaba tukrozi
 * vissza, amit a chat-felulet a projekt-asszisztenstol is var
 * (`OrchestratorEvent`). Igy a felulet valtozatlanul rendereli.
 *
 * Szandekosan a `result`/`error` mezoket olvassa (nem a transzkriptet
 * parszolja): az a keszre-futott feladat vegleges valasza, ami minden
 * telepitesen egyformán ott van. A lepesenkenti eszkozfutasok a `toolRuns`
 * dep-en jonnek (a kod-hid sajat transzkriptjebol, `code-bridge-tool-feed.ts`).
 *
 * A modul dep-injektalt (enqueue / getTask / now / sleep), hogy kulso worker
 * nelkul, determinisztikusan teszthelheto legyen.
 *
 * Merve (2026-09-28): a kod-hid eddig CSAK a puszta utolso mondatot kapta
 * ("na most meg tudod csinalni?") -- elozmeny, projekt, munkadarab nelkul --,
 * es a fordulo nem kerult a beszelgetesbe (ujratoltes utan eltunt, a
 * projekt-asszisztens sem latta). A prompt ezert a beszelgetes vegevel es a
 * projekt adataival indul (`buildCodeBridgePrompt`), es minden fordulo a
 * `record`-on at a beszelgetes-naploba kerul.
 */
import { REGRESSION_TEST_RULE_EN } from '../regression-test-rule.js'
import { NO_FREEZE_DISPATCH_EN } from '../no-freeze-rule.js'
import { NO_DELETE_ON_MOVE_DISPATCH_EN } from '../no-delete-on-move-rule.js'
import { NO_FILE_SEND_DISPATCH_EN } from '../no-file-send-rule.js'
import { DISPATCHER_DECIDES_DISPATCH_EN } from '../dispatcher-decides-rule.js'
import type { OrchestratorEvent } from './orchestrator.js'
import { msg, type Lang } from './messages.js'
import { documentLanguageRule } from './doc-language.js'
import { PROMPT_MAX_CHARS } from '../web/code-bridge-store.js'
import { detectsUsageLimit } from '../model-fallback.js'
import { WEB_PORT, STORE_DIR } from '../config.js'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type CodeBridgeStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled'

export interface CodeBridgeTaskView {
  status: CodeBridgeStatus
  result: string | null
  summary: string | null
  error: string | null
}

export interface CodeBridgeEnqueue {
  project: string
  prompt: string
  requestedBy: string | null
  chatId: string | null
}

export type CodeBridgeEnqueueResult =
  | { ok: true; id: string }
  | { ok: false; message: string }

export interface CodeBridgeTurnDeps {
  enqueue(input: CodeBridgeEnqueue): CodeBridgeEnqueueResult
  getTask(id: string): CodeBridgeTaskView | null
  now(): number
  /** #987: is this task waiting because the owner paused its project? Missing = never. */
  heldByPause?(id: string): boolean
  /** Varakozas ket lekerdezes kozott; az AbortSignal-t tiszteli. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  /** Lekerdezesek koze eso ido (alap 2000 ms). */
  pollMs?: number
  /** Meddig varjuk itt a befejezest, mielott a hattérnek engedjuk (alap 15 perc). */
  timeoutMs?: number
  /** A fordulo a beszelgetes-naploba (user kerdes, valasz, rendszer-sor). */
  record?(role: 'user' | 'assistant' | 'system', content: string): void
  /** A felhasznalo leallitotta: a feladatot a sorban is lezarjuk. */
  cancel?(id: string): void
  /** A chat varakozasa utan meddig figyeljuk meg a hatterben (alap 6 ora),
   *  hogy a kesve erkezo valasz is bekeruljon a beszelgetesbe. */
  backgroundMs?: number
  /** The bridge's own tool runs (Read, Bash, ...) since the previous call, read
   *  from its transcript (`code-bridge-tool-feed.ts`); `finish` closes the runs
   *  left open when the task ended. Missing = only the single bridge row. */
  toolRuns?(taskId: string, finish?: 'ok' | 'error'): OrchestratorEvent[]
  /** Can the turn go on with ANOTHER account right now (Boss, 2026-09-29)? When
   *  true, a limit / stalled outcome is NOT written into the conversation: the
   *  caller continues the work elsewhere, and the owner only ever sees the
   *  limit when every account is out. Missing = false (old behaviour). */
  canContinueElsewhere?(): boolean
  /** #998: a task still queued after this long is taken back and the turn ends with `code_bridge_not_started`,
   *  so the caller starts the work another way (only when `canContinueElsewhere` says it can). Missing = wait. */
  startElsewhereAfterMs?: number
  /** Set when the task is handed to the background: a continuation that
   *  already took the work over must not get the stale outcome written. */
  wasContinued?(taskId: string): boolean
  /** The bridge's Claude Code is too old (#446): try to update it. When it
   *  reports `updated`, the turn starts the task again ONCE; `notice` (already
   *  in the turn's language) is shown either way. Missing = no repair. */
  repairPossible?(): boolean
  repairOutdatedBridge?(detail: string, lang: Lang): Promise<{ updated: boolean; notice: string | null }>
}

export interface CodeBridgeTurnInput {
  /** A Munkapad-projekt azonositoja (a kod-hid ebbol oldja fel a workspace-t;
   *  ha nem talal kituzott sessiont, a preamble mondja meg, HOL a munka). */
  projectRef: string
  /** A felhasznalo sajat mondata -- ez kerul a beszelgetes-naploba. */
  message: string
  /** A kod-hidnak atadott feladat (kontextussal); ha nincs, a `message` megy. */
  prompt?: string
  lang: Lang
  requestedBy: string | null
  /** Ahova a valasz visszamegy: a Munkapad-beszelgetes azonositoja. A feladat
   *  lezarasakor a szerver ebbe irja a valaszt (`deliverCodeTaskToWorkbench`)
   *  -- akkor is, ha kozben ujraindult, es az elo fordulo mar nem el. */
  chatId?: string | null
  signal?: AbortSignal
}

const DEFAULT_POLL_MS = 2000
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000
const DEFAULT_BACKGROUND_MS = 6 * 60 * 60 * 1000
const BACKGROUND_POLL_MS = 10_000

/** Az elozmenybol ennyi fordulo es ennyi karakter megy a feladatba. */
export const CODE_BRIDGE_HISTORY_TURNS = 12
export const CODE_BRIDGE_HISTORY_CHARS = 16_000
const CODE_BRIDGE_TURN_CHARS = 4_000
/** A new message longer than this is not put into the prompt (the bridge refuses prompts over PROMPT_MAX_CHARS): it is
 *  saved whole to a file and the prompt names the file. Boss, TG 3838: "egy egesz regenyt lehessen ide beilleszteni". */
export const LONG_MESSAGE_SPILL_CHARS = 3_000
const SPILL_PREVIEW_CHARS = 800
const SPILL_KEEP_MS = 14 * 24 * 3600 * 1000

/** Saves a long chat message whole under store/chat-pastes/ (same text = same file) and returns its absolute path, or
 *  null when it could not be written. Files older than two weeks are removed on the way. */
export function spillLongMessage(text: string): string | null {
  try {
    const dir = join(STORE_DIR, 'chat-pastes')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, createHash('sha1').update(text).digest('hex').slice(0, 16) + '.txt')
    if (!existsSync(file)) writeFileSync(file, text, 'utf8')
    const now = Date.now()
    for (const f of readdirSync(dir)) {
      const fp = join(dir, f)
      try { if (fp !== file && now - statSync(fp).mtimeMs > SPILL_KEEP_MS) unlinkSync(fp) } catch { /* best effort */ }
    }
    return file
  } catch {
    return null
  }
}

/** What goes into the prompt for the owner's NEW message: short ones as they are, long ones as a preview plus the file. */
export function promptMessage(text: string): string {
  if (text.length <= LONG_MESSAGE_SPILL_CHARS) return text
  const file = spillLongMessage(text)
  if (!file) return text.slice(0, LONG_MESSAGE_SPILL_CHARS) + '\n[... the rest of the message could not be saved to a file]'
  return `${text.slice(0, SPILL_PREVIEW_CHARS)}\n[... this message is ${text.length} characters long: the owner pasted a long text. The WHOLE text is saved in the file ${file} -- read it completely (in parts if needed) with your file-reading tool BEFORE answering, and answer about all of it, not just the beginning above.]`
}

export interface CodeBridgePromptInput {
  projectName: string
  /** A projektmappa abszolut utja, ha be van allitva (kulonben null). */
  projectFolder: string | null
  /** `folder`: a munkadarab sajat mappaja (projekt-relativ); `materials`: a
   *  csatolt anyagai, projekt-relativ uttal es tamogatasi allapottal (#441). */
  workItem: { title: string; type: string; file?: string | null; folder?: string | null; materials?: string[]; documentsHint?: string | null; family?: string[] } | null
  /** A beszelgetes eddigi sorai, idorendben, az UJ uzenet NELKUL. */
  history: { role: string; content: string }[]
  message: string
  lang: Lang
}

/**
 * A teljes erteku ugynok feladata: KI beszel, MIROL (projekt, munkadarab,
 * mappa), mi hangzott el eddig, es mi az uj uzenet. Enelkul egy "na most meg
 * tudod?" jellegu mondat ertelmezhetetlen.
 */
const MATERIALS_IN_PROMPT = 30

/** A munkadarab mappaja es anyagai (#441) -- hogy a "toltottem fel ide egy
 *  fajlt" mondat utan az agens tudja, hol keresse. Uresen semmit nem ir. */
function workItemFileLines(w: CodeBridgePromptInput['workItem']): string[] {
  if (!w) return []
  const out: string[] = []
  if (w.folder) out.push(`Work item folder (inside the project folder): ${w.folder}`)
  // A szovegfajl-munkadarab tartalma MAGA a fajl: ebbe kell irni, nem uj, szabad fajlba -- a
  // jobb oldali elonezet ezt mutatja (Boss, 2026-10-02: "md filet" kereser a szia.md egy masik mappaba kerult).
  if (w.file && /\.(md|txt)$/i.test(w.file)) {
    out.push(`Work item file (the CONTENT of this work item, shown to the owner in the preview next to this chat): ${w.file} (path inside the project folder). When the owner asks for a note, a text or an md file, WRITE IT INTO THIS FILE (edit it in place). Do NOT create a separate new file elsewhere, and do not ask where to save it.`)
  }
  const m = w.materials || []
  if (m.length) {
    const shown = m.slice(0, MATERIALS_IN_PROMPT)
    out.push(`Work item materials (files the owner attached, path inside the project folder [support]): ${shown.join('; ')}${m.length > shown.length ? ` ... and ${m.length - shown.length} more` : ''}`)
    // What the owner attaches in the chat is already filed in the item's Uploads folder: read it there, never copy it
    // next to the work item (Boss, 2026-10-16).
    out.push('A file the owner attaches in this chat is already in the work item\'s Uploads folder (Feltöltések): use it from there, and do NOT copy or move it into the work item folder itself.')
  }
  // A file the owner marked "only for the agent" is a reference (a screenshot of what to fix, an example), not a material.
  out.push('A file listed in the message as "Csak az Agentnek" sits in the work item\'s "Agent" folder: it is only a reference for you (what the owner means, what to fix). Read it from that path; it is NOT a material of the work item: never register it, copy it or move it anywhere, and do not mention it as an upload.')
  if (w.family?.length) out.push(...w.family)
  if (w.documentsHint) out.push(w.documentsHint)
  return out
}

export function buildCodeBridgePrompt(input: CodeBridgePromptInput): string {
  const language = input.lang === 'en' ? 'English' : 'Hungarian'
  const head = [
    '[MARVEEN WORKBENCH CHAT] The owner is talking to you from the chat of the Workbench (Munkapad), not from a terminal. Your final answer is shown in that chat word for word.',
    `Project: ${input.projectName}`,
    `Project folder: ${input.projectFolder ?? '(no folder set for this project)'}`,
    `Work item: ${input.workItem ? `${input.workItem.title} (type: ${input.workItem.type})` : '(none -- project-level chat)'}`,
    ...workItemFileLines(input.workItem),
    `Answer in ${language}, in plain sentences for a non-programmer.${input.lang === 'en' ? '' : ' Address the owner informally (tegezés: "te"), never with "Ön" or "Maga".'}`,
    documentLanguageRule(input.lang === 'en' ? 'en' : 'hu'),
    REGRESSION_TEST_RULE_EN,
    NO_FREEZE_DISPATCH_EN,
    NO_DELETE_ON_MOVE_DISPATCH_EN,
    NO_FILE_SEND_DISPATCH_EN,
    DISPATCHER_DECIDES_DISPATCH_EN,
    `READING SCANNED FILES: a scanned PDF or a photo of a letter CAN be read, never tell the owner it cannot. The Marveen server does the OCR (Hungarian, German, English): GET http://localhost:${WEB_PORT}/api/workbench/read-life-file?rel=<path of the file in the Life tree, relative to the depot root> (Bearer dashboard token) returns the page list; add &from=1&to=3 for the text of those pages. A 202 "processing" answer means the OCR is running: ask again in a few seconds. Pages marked low confidence are not a source of facts until the owner checks them. Use this BEFORE saying a file is unreadable.`,
    `When you have finished EVERYTHING this request needs -- the whole task, not just one sub-step -- end your final answer with the exact marker ${COMPLETION_MARKER} on its own last line. Write it ONLY when the whole work is truly done, and never in an answer that says something is still left to do. If you were cut off, ran out of steps, hit an error, or only finished a part, do NOT write the marker: the dashboard will then automatically have you continue the work. NEVER ask the owner which part to do first, whether to continue, or for permission to do what the request already covers: decide yourself and do ALL of it. Ask only when you are truly blocked on something only the owner can give (a secret, a payment, a choice that cannot be undone). The owner never sees the marker; it is removed from your answer.`,
  ]
  const tail = ['\n--- NEW MESSAGE FROM THE OWNER ---', promptMessage(input.message)]
  const historyIntro = '\nThe conversation so far (oldest first; the project assistant answered these as ASSISTANT). The new message may refer back to it:\n\n'
  const noHistory = '\n(No earlier messages in this conversation.)'
  // #434: the code bridge refuses any prompt over PROMPT_MAX_CHARS, and the
  // history budget alone used to be larger than that -- a long conversation
  // made EVERY later message fail with "prompt too long (12187 > 12000)"
  // (Boss, TG 1764). The history gets only what the fixed parts leave free.
  const fixed = head.join('\n').length + tail.join('\n').length + historyIntro.length + 2
  const budget = Math.min(CODE_BRIDGE_HISTORY_CHARS, PROMPT_MAX_CHARS - fixed)
  const rows = input.history.filter((r) => r.role === 'user' || r.role === 'assistant').slice(-CODE_BRIDGE_HISTORY_TURNS)
  const lines: string[] = []
  let total = 0
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    const spilled = r.content.length > CODE_BRIDGE_TURN_CHARS ? spillLongMessage(r.content) : null
    const body = r.content.length > CODE_BRIDGE_TURN_CHARS
      ? `${r.content.slice(0, CODE_BRIDGE_TURN_CHARS)}\n[... shortened here only; the owner saw the full message in the chat${spilled ? `; the whole text is in the file ${spilled}` : ''}]`
      : r.content
    const line = `${r.role === 'user' ? 'OWNER' : 'ASSISTANT'}: ${body}`
    // "\n\n" joins the lines: count it, or the sum drifts past the budget.
    if (total + line.length + 2 > budget) break
    lines.unshift(line)
    total += line.length + 2
  }
  return [
    ...head,
    lines.length ? `${historyIntro}${lines.join('\n\n')}` : noHistory,
    ...tail,
  ].join('\n')
}

/** A hiba VALODI oka: a worker gyakran csak altalanos hibat ad
 *  ("Claude Code reported an error"), a konkret ok (pl. kimerult keret) a
 *  result/summary mezoben all. Mindkettot kiirjuk, nem talalgatunk. */
export function codeBridgeErrorDetail(task: CodeBridgeTaskView): string {
  const err = (task.error ?? '').trim()
  const why = (task.result ?? task.summary ?? '').trim()
  if (err && why && !err.includes(why)) return `${err}: ${why}`
  return err || why
}

/**
 * THE WHOLE WORK, NOT A SUB-STEP (Boss, 2026-10-02, TG 7137 + 7143): a run counts
 * as finished only when the agent DELIBERATELY marks it so, by ending its answer
 * with this marker. Its ABSENCE means the run was cut off (error, usage limit,
 * step cap) or only a sub-step was done -- then the dashboard continues the work.
 * A normal, concluded answer (including answering a question) carries the marker;
 * so absence = "did not get to conclude", never "just chatting".
 */
/** How long a task may sit in the queue before the chat says so. */
const QUEUED_NOTICE_AFTER_MS = 45_000

export const COMPLETION_MARKER = '[MINDEN_KESZ]'

/**
 * The answer says, in its closing words, that work is still ahead ("Ami
 * hátravan: ... ezzel folytatom") -- so a marker next to it is a mistake.
 * Real case (Boss, 2026-10-02): the agent wrote exactly that AND the marker,
 * and the chat stopped with the work half done. Only the tail before the
 * marker is read, so a long report that merely mentions "next step" earlier
 * is not misjudged.
 */
const PENDING_TAIL_CHARS = 900
const PENDING_CUES = new RegExp([
  'hátra\\s?van', 'hátravó', 'még hátra', 'ezzel folytatom', 'ezután folytatom', 'folytatom\\b',
  'következő lépés', 'még nincs (?:kész|meg)\\b', 'majd (?:megcsinálom|elkészítem|folytatom)',
  'still (?:to do|remaining|left)', 'remaining work', 'what(?:\'| i)s left', 'i(?:\'| wi)ll (?:now )?(?:continue|proceed)',
  'next step', 'to be continued', 'not yet (?:done|finished)',
  // Asking the owner which part to do, or whether to go on, is not finishing (Boss, 2026-10-02:
  // "melyikkel kezdjem" -- the owner does not care which, the agent just does it all).
  'nem kezdtem el', 'ha folytatni akarod', 'szólj,? (?:ha|melyik)', 'melyikkel (?:kezdjem|folytassam)',
  'melyiket (?:csináljam|kezdjem)', 'folytassam', 'kezdjem(?: el)?\\?',
  'let me know (?:if|which|whether)', 'which (?:one )?(?:should|shall) i', 'shall i (?:continue|proceed|start)', 'do you want me to',
].join('|'), 'i')

export function claimsPendingWork(text: string): boolean {
  const at = text.lastIndexOf(COMPLETION_MARKER)
  const before = at >= 0 ? text.slice(0, at) : text
  return PENDING_CUES.test(before.slice(-PENDING_TAIL_CHARS))
}

/**
 * The answer says the agent is waiting for something outside the chat (a CI run, an armed
 * watcher/monitor that will report back). Re-prompting such a turn only makes it repeat the
 * same status line, so the dashboard must not force "continue" rounds on it (Boss, TG 5054:
 * the project chat kept adding "folytatom" lines and ended in "nem tudtam tovabb haladni").
 */
const BACKGROUND_WAIT_CUES = new RegExp([
  'figyel[őo]', 'monitor', 'watcher', 'CI[- ]?(?:futás|run|ja|-ja)', 'CI-?futás', 'jelez(?:ni)?,? (?:amint|ha|a landol)',
  'will (?:notify|report|ping)', 'waiting for (?:the )?(?:CI|monitor|watcher|merge)',
  // Real closing words after the first fix (chat 492dd019, 2026-11-09): the CI/merge is waited for in plain words.
  'megy a CI', 'CI-?n\\b', 'CI (?:vég|lefut|zöld)', '(?:megvárom|várom|vár(?:ok)?) a(?:z)? (?:CI|merge|landol|PR)',
  'landolás(?:a)? (?:még )?folyik', 'ha le-?merge',
  'until the (?:CI|merge)', 'once the (?:CI|merge|PR)',
].join('|'), 'i')

export function claimsBackgroundWait(text: string): boolean {
  const at = text.lastIndexOf(COMPLETION_MARKER)
  const before = at >= 0 ? text.slice(0, at) : text
  return BACKGROUND_WAIT_CUES.test(before.slice(-PENDING_TAIL_CHARS))
}

/**
 * The answer says the NEXT step is the owner's ("azt csak te tudod megnyomni", "szólj, ha megvan", "küldd el a fotót").
 * Another round cannot move it: the agent has nothing left to do until the owner writes, so the next prompt only makes it
 * repeat the same status (Boss TG 5054; chats c9619cb2 and 587d5895 of 2026-11-08: two "folytatom" lines, then "nem tudtam
 * tovább haladni"). Asking WHICH part to start with is a different thing and stays "continue" (Boss, 2026-10-02).
 */
const OWNER_WAIT_CUES = new RegExp([
  'csak te (?:tudod|nyomhatod|tudsz|teheted)', 'azt csak te', 'te (?:tudod|nyomod|kell)\\b[^.\\n]{0,40}(?:megnyomni|elkészíteni|megcsinálni|elküldeni|megnyom)',
  'szólj,? (?:ha|amint) (?:megvan|kész|elkészült|megnyomtad|megcsináltad)', 'szólj,? és', 'írj egy sort', 'ha (?:megvan|kész|elkészült|megnyomtad)[^.\\n]{0,80}szólj',
  'küldd el (?:a |az )?(?:képernyő|fot|screenshot)', 'ha az .{0,60}küldd el', 'ezt kell csinálnod', 'ezt kell tenned',
  // The "next step" / "to do" block addresses the owner (chats 1e39b306, 204a53fc, 90779a92 of 2026-11-10..13):
  // review, sign, finalise, hand the text over -- nothing the agent can do in another round.
  'következő lépés(?:ek)?\\W{0,8}(?:nézd|szúrd|írd|küldd|válaszolj|döntsd|hozd|véglegesítsd|add|olvasd|ellenőrizd|nyisd|kattints|tedd|töltsd|másold|jelezd|döntsd)',
  'a te dolgod', 'te döntésed', 'a te döntésed', 'add át nekem', 'add át (?:ide|a|az) ',
  'only you can', 'tell me (?:when|once)', 'once you(?:\'ve)? ', 'send me (?:a |the )?(?:screenshot|photo)',
].join('|'), 'i')
const WHICH_PART_CUES = /melyik(?:kel|et)? (?:kezdjem|csináljam|folytassam)|folytassam|kezdjem(?: el)?\?|which (?:one )?(?:should|shall) i|shall i (?:continue|proceed|start)|do you want me to/i

export function claimsOwnerWait(text: string): boolean {
  const at = text.lastIndexOf(COMPLETION_MARKER)
  const tail = (at >= 0 ? text.slice(0, at) : text).slice(-PENDING_TAIL_CHARS)
  return OWNER_WAIT_CUES.test(tail) && !WHICH_PART_CUES.test(tail)
}

/** Waiting for something outside the chat: a CI run / watcher, or the owner's own step. No continue round helps either. */
export function claimsOutsideWait(text: string): boolean {
  return claimsBackgroundWait(text) || claimsOwnerWait(text)
}

/** The answer text of a finished task that did NOT carry the whole-work marker, marker removed
 *  ('' when there is none). It is shown to the owner even though the work is continued. */
export function incompleteAnswerText(task: CodeBridgeTaskView): string {
  if (task.status !== 'done' || codeBridgeFullyDone(task)) return ''
  return stripCompletionMarker((task.result ?? task.summary ?? '').trim())
}

/** True when the finished task's answer carries the whole-work-done marker (and does not itself say work is left). */
export function codeBridgeFullyDone(task: CodeBridgeTaskView): boolean {
  if (task.status !== 'done') return false
  const text = task.result ?? task.summary ?? ''
  // Waiting for CI / a watcher / the owner's step: a continue round only repeats the status line (#862).
  if (claimsOutsideWait(text)) return true
  return text.includes(COMPLETION_MARKER) && !claimsPendingWork(text)
}

/** The marker instruction, for prompts that continue an already running session. */
export function completionInstruction(): string {
  return `When you have finished EVERYTHING this request needs -- the whole task, not just one sub-step -- end your final answer with the exact marker ${COMPLETION_MARKER} on its own last line. Write it ONLY when the whole work is truly done, and never in an answer that says something is still left to do. Never ask the owner which part to start with or whether to go on: decide and do all of it.`
}

/** The answer shown in the chat, with the marker removed (the owner never sees it). */
export function stripCompletionMarker(text: string): string {
  return text.split(COMPLETION_MARKER).join('').replace(/[ \t]+\n/g, '\n').trim()
}

/** #998: how long a queued task waits for the worker before the work starts another way. A switched-off bridge
 *  has no worker to wait for. */
export function bridgeStartWaitMs(bridgeOn: boolean, waitMs: number): number {
  return bridgeOn ? waitMs : 0
}

/**
 * Egy Munkapad-fordulo a kod-hidon at. Ugyanazokat az esemenyeket adja
 * (`session` kivetelevel, azt a hivo mar kiadta), amiket a projekt-asszisztens.
 *
 * `input.message` a felhasznalo SAJAT mondata (ez kerul a naploba);
 * `input.prompt` -- ha van -- a kod-hidnak atadott, kontextussal bovitett
 * feladat (`buildCodeBridgePrompt`).
 */
export async function* runCodeBridgeTurn(
  input: CodeBridgeTurnInput,
  deps: CodeBridgeTurnDeps,
): AsyncGenerator<OrchestratorEvent> {
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const record = (role: 'user' | 'assistant' | 'system', content: string): void => {
    try { deps.record?.(role, content) } catch { /* a naplo hibaja nem allitja meg a valaszt */ }
  }
  // A transcript that cannot be read never breaks the answer: no rows, that's all.
  const toolRuns = (id: string, finish?: 'ok' | 'error'): OrchestratorEvent[] => {
    try { return deps.toolRuns?.(id, finish) ?? [] } catch { return [] }
  }

  record('user', input.message.trim())

  const enq = deps.enqueue({
    project: input.projectRef,
    prompt: input.prompt ?? input.message,
    requestedBy: input.requestedBy,
    chatId: input.chatId ?? null,
  })
  if (!enq.ok) {
    // #998: a bridge that refuses the task (e.g. no session registered for the
    // folder) is no reason to start nothing while another way can work.
    if (deps.cancel && deps.canContinueElsewhere?.()) {
      yield { type: 'error', code: 'code_bridge_enqueue_failed', message: msg('code_bridge_enqueue_failed', input.lang, { detail: enq.message }) }
      return
    }
    // A feladat nem indult el: a chat a megszokott hiba-mondatot mutatja,
    // nem nemul el.
    const m = msg('code_bridge_enqueue_failed', input.lang, { detail: enq.message })
    record('system', m)
    yield { type: 'notice', code: 'code_bridge_enqueue_failed', message: m }
    yield { type: 'done', model: null }
    return
  }

  let taskId = enq.id
  let repairTried = false
  // #987: a paused project does not work on it -- never claim it does.
  const held = (id: string): boolean => deps.heldByPause?.(id) === true
  // #998: there is another way to run it, so a task nobody takes does not have to wait.
  const canStartElsewhere = (): boolean => deps.startElsewhereAfterMs !== undefined && !!deps.cancel && !!deps.canContinueElsewhere?.()
  // Paused AND another way exists: nothing to announce here, the loop takes it back at once.
  const heldAtStart = held(taskId)
  const leavesAtOnce = heldAtStart && canStartElsewhere()
  let pausedNoticeSent = heldAtStart && !leavesAtOnce
  if (!leavesAtOnce) {
    const handedOff = pausedNoticeSent ? 'code_bridge_paused' : 'code_bridge_handed_off'
    yield { type: 'notice', code: handedOff, message: msg(handedOff, input.lang, { id: taskId }) }
  }
  // Latszo folyamatjelzo a chat-panelen (a kod-hid-nezetre mutat a szoveg).
  // #987: not while it waits for Resume -- the row would read as work; it comes when the task really runs.
  let runRowShown = !heldAtStart
  if (runRowShown) yield { type: 'tool', name: 'code-bridge', status: 'running' }

  const start = deps.now()
  let lastStatus: CodeBridgeStatus | '' = ''
  let queuedNoticeSent = false

  for (;;) {
    if (input.signal?.aborted) {
      // Leallitas: a sorban is lezarjuk, hogy a worker ne dolgozzon tovabb
      // egy olyan kerdesen, amire mar senki nem var.
      try { deps.cancel?.(taskId) } catch { /* a lezaras hibaja nem uj hiba a chatben */ }
      yield* toolRuns(taskId, 'ok')
      const m = msg('code_bridge_cancelled', input.lang)
      record('system', m)
      yield { type: 'tool', name: 'code-bridge', status: 'ok' }
      yield { type: 'notice', code: 'code_bridge_cancelled', message: m }
      yield { type: 'done', model: null }
      return
    }

    const task = deps.getTask(taskId)
    if (!task) {
      const m = msg('code_bridge_lost', input.lang)
      record('system', m)
      yield { type: 'tool', name: 'code-bridge', status: 'error' }
      yield { type: 'error', code: 'code_bridge_lost', message: m }
      return
    }

    if (task.status !== lastStatus) {
      lastStatus = task.status
      if (task.status === 'running') {
        yield { type: 'notice', code: 'code_bridge_running', message: msg('code_bridge_running', input.lang) }
        if (!runRowShown) { runRowShown = true; yield { type: 'tool', name: 'code-bridge', status: 'running' } }
      }
    }

    // #998 (owner law, TG 7958): what was typed starts at once. Nobody took the task: take it back and run it
    // another way. Status check and cancel run in one synchronous step, so no worker can claim it in between.
    // #987: a paused project's worker will never take it, so that one is not waited for at all.
    if (task.status === 'queued' && deps.startElsewhereAfterMs !== undefined) {
      const paused = held(taskId)
      if ((paused || deps.now() - start > deps.startElsewhereAfterMs) && canStartElsewhere()) {
        deps.cancel?.(taskId)
        const code = paused ? 'code_bridge_paused_elsewhere' : 'code_bridge_not_started'
        if (runRowShown) yield { type: 'tool', name: 'code-bridge', status: 'ok' }
        yield { type: 'error', code, message: msg(code, input.lang) }
        return
      }
    }

    // Boss, 2026-10-14: the chat sat 44 minutes behind another task and said
    // nothing. After a short wait the chat says it is queued, once.
    const waitsForResume = task.status === 'queued' && held(taskId)
    if (waitsForResume && !pausedNoticeSent) {
      pausedNoticeSent = true
      yield { type: 'notice', code: 'code_bridge_paused', message: msg('code_bridge_paused', input.lang, { id: taskId }) }
    }

    if (task.status === 'queued' && !waitsForResume && !queuedNoticeSent && deps.now() - start > QUEUED_NOTICE_AFTER_MS) {
      queuedNoticeSent = true
      const waited = Math.max(1, Math.round((deps.now() - start) / 60000))
      yield { type: 'notice', code: 'code_bridge_queued', message: msg('code_bridge_queued', input.lang, { minutes: String(waited) }) }
    }

    if (task.status === 'running') yield* toolRuns(taskId)

    if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') {
      yield* toolRuns(taskId, task.status === 'error' ? 'error' : 'ok')
      // #446: a too-old bridge program is repaired and the task started again,
      // once per turn (the updater itself allows one attempt per hour).
      const outdated = task.status === 'error' && !repairTried && deps.repairOutdatedBridge ? codeBridgeOutdatedDetail(task) : null
      if (outdated && deps.repairOutdatedBridge) {
        repairTried = true
        if (deps.repairPossible?.() !== false) {
          yield { type: 'notice', code: 'code_bridge_updating', message: msg('code_bridge_updating', input.lang) }
        }
        let fix: { updated: boolean; notice: string | null } | null = null
        try { fix = await deps.repairOutdatedBridge(outdated, input.lang) } catch { fix = null }
        if (fix?.notice) {
          record('system', fix.notice)
          yield { type: 'notice', code: 'code_bridge_update_result', message: fix.notice }
        }
        if (fix?.updated) {
          const again = deps.enqueue({ project: input.projectRef, prompt: input.prompt ?? input.message, requestedBy: input.requestedBy, chatId: input.chatId ?? null })
          if (again.ok) {
            taskId = again.id
            lastStatus = ''
            continue
          }
        }
      }
      const quiet = !!codeBridgeContinuable(task) && !!deps.canContinueElsewhere?.()
      // The agent's own words are NEVER dropped, even when the work is continued
      // elsewhere: an unmarked answer is often a question for the owner (Boss,
      // 2026-10-14, TG 3391: the von Geld chat showed only "thinking" while the
      // agent's question was swallowed). Only limit / error lines stay quiet.
      yield* finishedEvents(task, input.lang, quiet ? (role, content) => { if (role === 'assistant') record(role, content) } : record)
      return
    }

    if (deps.now() - start > timeoutMs) {
      // Nem hagyjuk oroktol fogva nyitva a chat-kapcsolatot: a munka a
      // hattérben tovabb mehet, a Kod-hidon kovetheto -- ES a kesve erkezo
      // valasz is bekerul a beszelgetesbe (kulonben sehol nem latszana a chatben).
      // #998: a task nobody has started is not "working". #987: one held by a pause says that.
      const timeoutCode = task.status === 'queued' ? 'code_bridge_timeout_queued' : 'code_bridge_timeout'
      const m = msg(held(taskId) ? 'code_bridge_paused' : timeoutCode, input.lang, { id: taskId })
      record('system', m)
      void followInBackground(taskId, deps, input.lang, record)
      // NEM mondjuk kesznek (Boss, 2026-09-29: "ne mutassa nekem itt hogy kesz
      // ha meg nincs keszen"): se zold pipa, se `done`. A folyam `done` nelkul
      // zarul, a felulet a szervert kerdezi, ami a meg futo feladat miatt
      // "fut"-ot mond -- a chat figyel tovabb, az uj uzenet sorba all.
      yield { type: 'notice', code: timeoutCode, message: m }
      return
    }

    await deps.sleep(pollMs, input.signal)
  }
}

/** Egy lezarult feladat esemenyei + naplo-sora. */
/** A limit-szoveg rovid: egy hosszu, valodi valasz, ami csak idez egy
 *  limit-mondatot, nem limit. */
const LIMIT_TEXT_MAX_CHARS = 400

/**
 * A kod-hid (VS Code) fiokja kimerult-e (kanban #434). A worker nem mondja meg,
 * melyik fiokkal fut, ezert a feladat SAJAT kimenetebol olvassuk ki: a Claude
 * Code a limitnel "You've hit your weekly limit · resets ..." szoveggel zar --
 * hol eredmenykent (`done`), hol hibakent (`error`). Ilyenkor a hivo masik
 * fiokkal, a helyi munkamenettel folytathatja.
 */
export function codeBridgeLimitDetail(task: CodeBridgeTaskView): string | null {
  if (task.status !== 'done' && task.status !== 'error') return null
  const text = task.status === 'done'
    ? (task.result ?? task.summary ?? '').trim()
    : codeBridgeErrorDetail(task)
  if (!text || text.length > LIMIT_TEXT_MAX_CHARS) return null
  return detectsUsageLimit(text) ? text : null
}

/** The worker stopped the run without an answer (its own time limits:
 *  "timed out after N s" / "no progress for N s"). Not the owner's Stop. */
export function codeBridgeStallDetail(task: CodeBridgeTaskView): string | null {
  if (task.status !== 'error') return null
  const text = codeBridgeErrorDetail(task)
  return /\btimed out after\b|\bno progress for\b/i.test(text) ? text : null
}

/** The worker's Claude Code is too old for the requested model ("Claude Code
 *  2.1.226 does not support this model; version 2.1.280 or newer is required").
 *  Not a quota problem and not the owner's mistake: the run never started. */
export function codeBridgeOutdatedDetail(task: CodeBridgeTaskView): string | null {
  if (task.status !== 'error') return null
  const text = codeBridgeErrorDetail(task)
  if (!text || text.length > LIMIT_TEXT_MAX_CHARS) return null
  return /does not support this model|or newer is required/i.test(text) ? text : null
}

/** The worker's Claude Code is signed out ("Failed to authenticate: OAuth session expired and could not be
 *  refreshed", "Not logged in", "Please run /login"). Not a quota problem and not a fault of the work: the run
 *  never started, and it will not start until the owner signs in again on that machine. */
export function codeBridgeLoginDetail(task: CodeBridgeTaskView): string | null {
  if (task.status !== 'error') return null
  const text = codeBridgeErrorDetail(task)
  if (!text || text.length > LIMIT_TEXT_MAX_CHARS) return null
  return /failed to authenticate|oauth (session|token)[^.\n]{0,40}(expired|revoked)|not logged in|please run \/login|invalid api key|authentication_error/i.test(text) ? text : null
}

/** A limit, an outdated worker or a stalled run: the work was NOT finished and another account
 *  can take it over (Boss, 2026-09-29: "Az elso dolog az legyen, hogy megnezi,
 *  hogy milyen masik fiokban van limit es tud dolgozni"). */
export function codeBridgeContinuable(task: CodeBridgeTaskView): 'limit' | 'outdated' | 'login' | 'stalled' | 'error' | 'incomplete' | null {
  if (codeBridgeLimitDetail(task)) return 'limit'
  if (codeBridgeOutdatedDetail(task)) return 'outdated'
  if (codeBridgeLoginDetail(task)) return 'login'
  if (codeBridgeStallDetail(task)) return 'stalled'
  // Boss, 2026-10-02 (TG 7117 + 7127): ANY other error-stop is continued too,
  // not only the three recognized kinds -- as long as the work is not done, the
  // dashboard keeps it going. The run only truly stops when no account can work
  // (the limit floor, handled by the caller) or when it stops making progress
  // (a repeating error -- capped by the continuation layer, not here).
  if (task.status === 'error') return 'error'
  // Boss, 2026-10-02 (TG 7137 + 7143): a finished run WITHOUT the whole-work-done
  // marker is not really done (cut off, or only a sub-step) -- continue it too.
  if (task.status === 'done' && !codeBridgeFullyDone(task)) return 'incomplete'
  return null
}

function* finishedEvents(
  task: CodeBridgeTaskView,
  lang: Lang,
  record: (role: 'user' | 'assistant' | 'system', content: string) => void,
): Generator<OrchestratorEvent> {
  const limit = codeBridgeLimitDetail(task)
  if (limit) {
    // Nem valasz: a limit-mondat nem kerulhet a beszelgetesbe valaszkent.
    const m = msg('code_bridge_limit', lang, { detail: limit })
    record('system', m)
    yield { type: 'tool', name: 'code-bridge', status: 'error' }
    yield { type: 'error', code: 'code_bridge_limit', message: m }
    return
  }
  if (task.status === 'done') {
    const raw = (task.result ?? task.summary ?? '').trim()
    if (!codeBridgeFullyDone(task)) {
      // Finished WITHOUT the whole-work-done marker: the work is not really over
      // (cut off, or only a sub-step). Keep the partial answer (it shows only when
      // no account can continue -- `record` is a no-op while continuing), and emit
      // a continue event so the route hands the work on.
      const partial = stripCompletionMarker(raw)
      if (partial) {
        record('assistant', partial)
        yield { type: 'text', text: partial }
      }
      yield { type: 'tool', name: 'code-bridge', status: 'error' }
      yield { type: 'error', code: 'code_bridge_incomplete', message: msg('code_bridge_incomplete', lang) }
      return
    }
    yield { type: 'tool', name: 'code-bridge', status: 'ok' }
    const answer = stripCompletionMarker(raw)
    if (answer) {
      record('assistant', answer)
      yield { type: 'text', text: answer }
    } else {
      const m = msg('code_bridge_done_empty', lang)
      record('system', m)
      yield { type: 'notice', code: 'code_bridge_done_empty', message: m }
    }
    yield { type: 'done', model: null }
    return
  }
  if (task.status === 'error') {
    const detail = codeBridgeErrorDetail(task)
    const login = codeBridgeLoginDetail(task)
    // A signed-out worker is said in the owner's words, with what to do; the raw error line would not tell them.
    const m = login ? msg('code_bridge_login', lang) : detail ? msg('code_bridge_error_detail', lang, { detail }) : msg('code_bridge_error', lang)
    record('system', m)
    yield { type: 'tool', name: 'code-bridge', status: 'error' }
    const code = codeBridgeStallDetail(task) ? 'code_bridge_stalled'
      : codeBridgeOutdatedDetail(task) ? 'code_bridge_outdated' : login ? 'code_bridge_login' : 'code_bridge_error'
    yield { type: 'error', code, message: m }
    return
  }
  const m = msg('code_bridge_cancelled', lang)
  record('system', m)
  yield { type: 'tool', name: 'code-bridge', status: 'ok' }
  yield { type: 'notice', code: 'code_bridge_cancelled', message: m }
  yield { type: 'done', model: null }
}

/** Egy LEZARULT feladat vegeredmenyenek naplo-sora (valasz, hiba vagy
 *  leallitas) -- ugyanaz a szoveg, amit az elo fordulo is beirna. */
export function recordCodeBridgeOutcome(
  task: CodeBridgeTaskView,
  lang: Lang,
  record: (role: 'user' | 'assistant' | 'system', content: string) => void,
): void {
  if (task.status !== 'done' && task.status !== 'error' && task.status !== 'cancelled') return
  for (const _ of finishedEvents(task, lang, record)) { /* csak a naplo-sor kell */ }
}

/** A chat mar nem var, de a feladat vegeredmenye meg a beszelgetesbe kerul. */
async function followInBackground(
  id: string,
  deps: CodeBridgeTurnDeps,
  lang: Lang,
  record: (role: 'user' | 'assistant' | 'system', content: string) => void,
): Promise<void> {
  const until = deps.now() + (deps.backgroundMs ?? DEFAULT_BACKGROUND_MS)
  const poll = deps.pollMs ?? BACKGROUND_POLL_MS
  try {
    while (deps.now() < until) {
      await deps.sleep(poll)
      const task = deps.getTask(id)
      if (!task) return
      if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') {
        if (deps.wasContinued?.(id)) return
        // A limit / stalled end belongs to the completion hook: it either hands
        // the work to another account or writes the real reason (it always runs,
        // restarts included). Recording it here too would race the hook.
        if (deps.wasContinued && codeBridgeContinuable(task)) return
        recordCodeBridgeOutcome(task, lang, record)
        return
      }
    }
  } catch { /* hatterben: a hiba nem dobhat ki a szerverbol */ }
}
