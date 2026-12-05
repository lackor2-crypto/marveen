// code-bridge-store: the session map + task queue behind the VS Code Claude Code
// bridge.
//
// WHY A BRIDGE AT ALL
// The Claude Code VS Code extension exposes exactly one external control surface:
// the URI handler `vscode://anthropic.claude-code/open?session=<id>&prompt=<text>`
// (-> command `claude-vscode.primaryEditor.open`). Measured on 2.1.237: that path
// only PREFILLS the composer (`setInputText`) and never submits, and when the
// target session's panel is already open it drops the prompt entirely and shows
// "enter it manually". So it cannot execute a task. GUI automation (AutoHotKey,
// synthetic clicks/keys, clipboard, window focus) is ruled out by design.
//
// The executor is therefore the Windows `claude.exe` CLI in headless mode:
//   claude -p "<prompt>" --resume <sessionId> --output-format json
// Measured on 2.1.226: it returns the SAME session_id, remembers the previous
// turns and APPENDS to the SAME transcript (~/.claude/projects/<enc-cwd>/<id>.jsonl)
// -- i.e. the existing session with its full history is reused, no fork, no new
// session per task. The VS Code panel stays the human-facing viewer of that very
// conversation.
//
// WHY THE WINDOWS SIDE POLLS US
// Marveen runs in WSL, Claude Code runs on Windows. On this machine /mnt/c and
// /mnt/d are mounted but every access returns EIO, and there is no passwordless
// sudo to remount -- so WSL can neither exec the Windows binary nor read the
// Windows session store. The reverse direction works: Windows reaches
// 127.0.0.1:<WEB_PORT> (verified HTTP 200) and sees WSL files over
// \\wsl.localhost. So the Windows worker makes OUTBOUND calls to this API and
// nothing listens on Windows -- zero new ports, nothing public.
//
// NO GLOBAL "CURRENT SESSION"
// Every task carries its own project alias; the alias resolves to (sessionId,
// workspacePath) through code_sessions. Several sessions are addressable at the
// same time and a task claimed for `tradingbot` can never land in `marvin`.

import { checkCardWork, cardWorkNotice, type CardWorkNotice } from './card-work-guard.js'
import {
  browseStatus, windowsParent,
  BROWSE_TTL_MS, BROWSE_PICKUP_TTL_MS,
  type BrowseEntry, type BrowseResult,
} from './code-folder-browse.js'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { locateLocalTranscript, readTranscriptTailMeta } from './code-conversation.js'
import { getDb, getKanbanCard, listKanbanCards, moveKanbanCard, addKanbanComment, type KanbanCard } from '../db.js'
import { APP_TZ, CODE_WORKTREE_ROOT, MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { toLocalWorkspacePath } from './code-bridge-workspace.js'
import { currentWakePhase, wakePhaseHoldsOrigin } from './wake-phase.js'
import { ensureCodeProjectSettingsTable, listCodeProjectSettings, projectHasOwnWorker } from './code-bridge-project-settings.js'
import { parseUsageLimitResetAt } from '../usage-limit-reset.js'
import { logger } from '../logger.js'
import {
  decideTopicSession,
  type SessionVisibility,
  type TopicSessionDeps,
} from './code-topic-session.js'
import { ol, type OwnerLang } from '../owner-lang.js'

export type CodeTaskStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled'
/** `workbench` = the Workbench (Munkapad) chat in full-agent mode (#433): the
 *  answer is delivered INTO that chat, so no Telegram completion ping. */
export type CodeTaskOrigin = 'telegram' | 'agent' | 'dashboard' | 'api' | 'workbench'

export interface CodeSession {
  project: string
  workspacePath: string
  sessionId: string
  title: string | null
  host: string | null
  transcriptMtime: number | null
  pinned: boolean
  /** #923: the owner paused THIS project: its queued tasks wait (they are kept, not cancelled) and the next one
   *  goes out after Resume. Every other project is untouched -- the global CODE_BRIDGE_ENABLED switch is a
   *  different, whole-bridge thing. */
  paused: boolean
  /** Ezt a beszelgetest MARVIN maga nyitotta (friss-inditas eredmenye), nem
   *  felderites talalta egy mar meglevo -- esetleg a tulaj altal kezzel
   *  hasznalt -- fulben. Csak ilyen sessiont hasznal ujra a claimNextCodeTask
   *  alapertelmezett (cimzes nelkuli) dispatch -- lasd `startFresh` a
   *  CodeTask-on es a kartya 032aa826-ot.
   *
   *  EGY BESZELGETESROL szol, nem a mapparol: ha a sor masik beszelgetesre all
   *  at (felderites atviszi egy nyitott fulre, vagy a tulaj kezzel kot be
   *  masikat), a jeloles TORLODIK -- lasd `upsertCodeSession`. Csak a lezarult
   *  `startFresh` feladat visszairasa allithatja vissza igazra. */
  marvinOwned: boolean
  updatedAt: number
}

export interface CodeTask {
  id: string
  project: string
  prompt: string
  status: CodeTaskStatus
  origin: CodeTaskOrigin
  requestedBy: string | null
  /** Where the answer goes back: a Telegram chat id, or -- for origin
   *  `workbench` -- the Workbench conversation (session) id. */
  chatId: string | null
  /** Ebben a beszelgetesben FUTOTT (a claim tolti ki). */
  sessionId: string | null
  /** IDE kertek: egy konkret chat ful azonositoja, ha a bekuldo valasztott.
   *  Ures = a projekt aktualis (legfrissebb) beszelgetese, mint eddig. */
  targetSessionId: string | null
  workspacePath: string | null
  host: string | null
  result: string | null
  summary: string | null
  error: string | null
  costUsd: number | null
  durationMs: number | null
  numTurns: number | null
  attempts: number
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  leaseExpiresAt: number | null
  /** A kanban kartya, amirol a feladat szol -- a szovegbol feloldva. */
  cardRef: string | null
  /** A claim allitotta be: sem cimzett ful (targetSessionId), sem mar bizonyitottan
   *  Marvin-sajat (marvinOwned) session nem volt a projekthez, ezert a worker NEM
   *  resume-el, hanem vadonatuj, ures beszelgetest indit. Enelkul az alapertelmezett
   *  dispatch a projekt "aktualis" (felderites altal talalt, akar a tulaj altal eppen
   *  kezzel hasznalt) fulebe irna -- lasd kartya 032aa826. */
  startFresh: boolean
  /** A beszelgetes, amiben a futas MOST TENYLEGESEN folyik -- a worker sajat
   *  jelentese a heartbeatben (kartya 15e9476a, #276). Egy `startFresh` futasnal
   *  a `sessionId` a claim-kori (REGI) ful, a friss fule azonositoja csak ebbol
   *  derul ki futas KOZBEN. `null` = a worker nem jelentette (regi worker, vagy
   *  meg nem jott heartbeat) -- NEM azt jelenti, hogy nincs ful. */
  runSessionId: string | null
  /** #598: null | 'pending' | 'held' | 'fresh' (see ensureTables). */
  topicState: string | null
  holdCard: string | null
  /** #774: when the owner asked a RUNNING task to stop (null = never). */
  stopRequestedAt: number | null
  /** #1005: the Telegram code bot that received the request (`codeBotKey`), null for every other origin. */
  botKey?: string | null
}

// A claimed task whose worker went silent (crash, reboot, network drop) must not
// stay 'running' forever. The worker heartbeats every 60s; three misses and the
// task is re-queued.
export const LEASE_MS = 5 * 60 * 1000
// Give up after this many claims so a task that kills its worker every time
// (OOM, a prompt that crashes the CLI) surfaces as an error instead of looping.
export const MAX_ATTEMPTS = 3

let ensured = false

/** Created lazily, like file-claims-store: only installs that actually use the
 *  bridge get the tables, and the main schema stays untouched. */
function ensureTables(): void {
  if (ensured) return
  const db = getDb()
  db.exec(`
    CREATE TABLE IF NOT EXISTS code_sessions (
      project TEXT PRIMARY KEY,
      workspace_path TEXT NOT NULL,
      session_id TEXT NOT NULL,
      title TEXT,
      host TEXT,
      transcript_mtime INTEGER,
      pinned INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )
  `)
  // A tulaj ALTAL LEVETT mappak. Enelkul a "Torles" gomb hazug lenne: a
  // felderites a kovetkezo korben (~1 perc) ujra bejelentene ugyanazt a
  // mappat, es a kartya visszajonne -- a gomb ugy nezne ki, mintha nem
  // csinalt volna semmit (Boss, 2026-08-23: "es a torles gombot is tedd fel").
  // Visszavonhato: ha a tulaj ujra bekoti a mappat a feluletrol, a sor torlodik.
  db.exec(`
    CREATE TABLE IF NOT EXISTS code_dismissed (
      workspace_key TEXT PRIMARY KEY,
      workspace_path TEXT NOT NULL,
      project TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  // A KULCS KEPZESE MEGVALTOZOTT -- a MAR TAROLT sorokat at kell szamolni.
  //
  // A MERT ESET (2026-09-13, kartya c795a495). A `workspaceKey` a UNC-utak
  // egyeztetese miatt atallt `\` -> `/` normalizalasra. A `code_dismissed`
  // viszont a kulcsot LEMEZRE irja: a tulaj altal 2026-09-12-en levett
  // `f:\Marveen\...\Fejlesztés` a REGI (backslash-es) kulccsal all a tablaban,
  // az uj kod viszont mar a perjeles kulcsot keresi -- nem talalja meg, es a
  // felderites a kovetkezo korben UJRA BEREGISZTRALTA a mappat. A tulaj ugy
  // latta, hogy amit levett, az "magatol visszajott".
  //
  // Ezert a kulcsot a TAROLT `workspace_path`-bol szamoljuk ujra. Idempotens:
  // ha a kulcs mar a mostani alakban all, nem tortenik iras. Friss telepitesen
  // a tabla ures, tehat nincs mit migralni -- ott ez a blokk nem csinal semmit.
  try {
    const rows = db.prepare('SELECT workspace_key, workspace_path FROM code_dismissed').all() as
      { workspace_key: string; workspace_path: string }[]
    const fix = db.prepare('UPDATE OR REPLACE code_dismissed SET workspace_key = ? WHERE workspace_key = ?')
    for (const r of rows) {
      const want = workspaceKey(r.workspace_path)
      if (want && want !== r.workspace_key) fix.run(want, r.workspace_key)
    }
  } catch {
    // Egy migracios hiba NEM allithatja meg a hid inditasat: a rosszabbik eset
    // az, hogy egy levett mappa ujra megjelenik (a tulaj ujra leveheti), nem az,
    // hogy a kod-hid el sem indul.
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS code_tasks (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK(status IN ('queued','running','done','error','cancelled')),
      origin TEXT NOT NULL DEFAULT 'api',
      requested_by TEXT,
      chat_id TEXT,
      session_id TEXT,
      workspace_path TEXT,
      host TEXT,
      result TEXT,
      summary TEXT,
      error TEXT,
      cost_usd REAL,
      duration_ms INTEGER,
      num_turns INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      lease_expires_at INTEGER
    )
  `)
  // KET KULON session-mezo, szandekosan:
  //   target_session_id = ide KERTEK (egy konkret chat ful), lehet ures
  //   session_id        = ebben FUTOTT (a claim tolti ki)
  // Osszevonva elveszne, hogy a cimzes explicit volt-e, es a claim felulirna a
  // kerest -- a feladat nemaan masik fulbe menne, mint amit a tulaj valasztott.
  try { db.exec('ALTER TABLE code_tasks ADD COLUMN target_session_id TEXT') } catch { /* mar letezik */ }
  // Melyik kanban kartyara szol ez a feladat (kanban 8382d142). A szovegbol
  // oldjuk fel es ITT rogzitjuk, hogy a kesobbi kiadas ne a prompt ujra-
  // olvasasabol talalgasson. Ures marad, ha a szoveg egy kartyat sem nevez meg.
  try { db.exec('ALTER TABLE code_tasks ADD COLUMN card_ref TEXT') } catch { /* mar letezik */ }
  // Kartya 032aa826: a Marvin VS Code dispatch ne az AKTUALIS (felderites
  // altal talalt, akar a tulaj altal eppen kezzel hasznalt) fulbe irjon --
  // csak olyan sessiont hasznaljon ujra alapertelmezesben, amit MAGA nyitott.
  try { db.exec('ALTER TABLE code_sessions ADD COLUMN marvin_owned INTEGER NOT NULL DEFAULT 0') } catch { /* mar letezik */ }
  // #923: a per-project pause (this project's queued tasks wait; every other project keeps running).
  try { db.exec('ALTER TABLE code_sessions ADD COLUMN paused INTEGER NOT NULL DEFAULT 0') } catch { /* already there */ }
  // #1037: set once the owner has stopped or started this programmer; discovery silence no longer removes it.
  try { db.exec('ALTER TABLE code_sessions ADD COLUMN owner_kept INTEGER NOT NULL DEFAULT 0') } catch { /* already there */ }
  try { db.exec('ALTER TABLE code_tasks ADD COLUMN start_fresh INTEGER NOT NULL DEFAULT 0') } catch { /* mar letezik */ }
  // Kartya 15e9476a (#276): a futas KOZBENI beszelgetes, a worker heartbeatjebol.
  try { db.exec('ALTER TABLE code_tasks ADD COLUMN run_session_id TEXT') } catch { /* mar letezik */ }
  // #598: a plain Telegram message is first classified against the project's open card.
  //   topic_state: NULL = normal, 'pending' = classifier running (not claimable), 'held' = unrelated to the open
  //   card, waits for hold_card to finish, 'fresh' = released, must open a fresh chat (no card inheritance).
  try { db.exec('ALTER TABLE code_tasks ADD COLUMN topic_state TEXT') } catch { /* mar letezik */ }
  try { db.exec('ALTER TABLE code_tasks ADD COLUMN hold_card TEXT') } catch { /* mar letezik */ }
  try { db.exec('ALTER TABLE code_tasks ADD COLUMN topic_at INTEGER') } catch { /* mar letezik */ }
  // #550 (6): the worker whose lease was reaped may still be running the ORIGINAL run; its answer is
  // recognised by this host, even after the task went back to the queue or was claimed by another host.
  try { db.exec('ALTER TABLE code_tasks ADD COLUMN prev_host TEXT') } catch { /* mar letezik */ }
  // #774: the owner took back the review this running task belongs to. The worker reads it on its next
  // heartbeat and stops claude.exe; the answer that still comes in closes the task as 'cancelled'.
  try { db.exec('ALTER TABLE code_tasks ADD COLUMN stop_requested_at INTEGER') } catch { /* mar letezik */ }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_code_tasks_status ON code_tasks(status, created_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_code_tasks_finished ON code_tasks(finished_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_code_tasks_project ON code_tasks(project, created_at)`)
  // Worker presence. The bridge has exactly ONE silent failure mode: the
  // Windows worker stops and nothing says so -- tasks queue up forever, the
  // session map goes stale, and every page still looks healthy. (Measured
  // 2026-08-22: the worker had been dead since 08-20 19:47 and the only trace
  // was an empty project list.) One row per host, stamped on every worker call,
  // is what lets the UI and the self-check say "the executor has been gone for
  // two days" instead of silently showing nothing.
  db.exec(`
    CREATE TABLE IF NOT EXISTS code_workers (
      host TEXT PRIMARY KEY,
      last_seen_at INTEGER NOT NULL,
      last_action TEXT,
      sessions_reported INTEGER,
      worker_version TEXT
    )
  `)
  // Meglevo telepites: az oszlop utolag kerul be. A `duplicate column` az
  // EGYETLEN hiba, amit itt le szabad nyelni -- barmi mas szoljon.
  try {
    db.exec(`ALTER TABLE code_workers ADD COLUMN worker_version TEXT`)
  } catch (err) {
    if (!/duplicate column/i.test(String((err as Error)?.message ?? ''))) throw err
  }
  // #1005: a worker started for ONE project (`-Project`) says so; empty = the shared worker.
  try {
    db.exec(`ALTER TABLE code_workers ADD COLUMN project TEXT`)
  } catch (err) {
    if (!/duplicate column/i.test(String((err as Error)?.message ?? ''))) throw err
  }
  // #1005: which Telegram code bot received the task (a hash, never the token); the answer goes back there.
  try { db.exec('ALTER TABLE code_tasks ADD COLUMN bot_key TEXT') } catch { /* already there */ }
  ensureCodeProjectSettingsTable()
  // #550: the executor's login ran out. One row per executor SIDE (the WSL VS Code and the Windows one each
  // have their own login): while `resets_at` is in the future, a queued task of that side is not handed out.
  db.exec(`
    CREATE TABLE IF NOT EXISTS code_bridge_limits (
      side TEXT PRIMARY KEY,
      resets_at INTEGER NOT NULL,
      noted_at INTEGER NOT NULL,
      estimated INTEGER NOT NULL DEFAULT 0,
      task_id TEXT,
      sentence TEXT
    )
  `)
  // The login (account e-mail) the note was made under: a note belongs to ONE login, so the moment the side
  // runs under another one, the note is void (Boss, TG 3203).
  try {
    db.exec(`ALTER TABLE code_bridge_limits ADD COLUMN account TEXT`)
  } catch (err) {
    if (!/duplicate column/i.test(String((err as Error)?.message ?? ''))) throw err
  }
  ensured = true
}

/** Test seam: a fresh in-memory DB per test needs the tables re-created. */
export function resetCodeBridgeTablesForTests(): void {
  ensured = false
  ensureTables()
}

// ---- project aliases ----------------------------------------------------

const ALIAS_MAX = 40

/** Aliases are what the owner types on a phone keyboard: lowercase, ASCII-ish,
 *  no spaces. Everything else is folded away so `/code TradingBot ...` and
 *  `/code tradingbot ...` are the same project.
 *
 *  Az ekezetet LE KELL BONTANI, nem eldobni. 2026-08-23-ig a `Fejlesztés`
 *  mappabol `fejleszts` lett -- Boss: "miert van hibasan a fejleszts.. ts?
 *  honnan van ez a szo? hibas lenne egy mapanev?" A mappanev hibatlan volt, a
 *  normalizalas ette meg az `e`-t az `é` helyen. Az NFD-bontas utan az ekezet
 *  kulon jel, amit a szures elvisz, a betu pedig megmarad: `fejlesztes`. */
export function normalizeAlias(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // Amit az NFD nem bont (o-kalapos/u-kalapos mar bomlik, de a német ß es a
    // lengyel ł nem), azt kezzel kotjuk le -- kulonben megint nemaan eltunne.
    .replace(/ß/g, 'ss')
    .replace(/ł/g, 'l')
    .replace(/[^a-z0-9_-]+/g, '')
    .slice(0, ALIAS_MAX)
}

/** What the pre-2026-08-23 rule made of a folder name: accented letters were thrown away with the rest. */
function legacyAliasFromWorkspacePath(workspacePath: string): string {
  const last = workspacePath.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? ''
  return last.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '').slice(0, ALIAS_MAX)
}

/** Egyszeri atnevezes a REGI (ekezetet eldobo) aliasokrol az ujakra.
 *
 *  Enelkul a `fejleszts` sor bent maradna, a felderites melle regisztralna a
 *  `fejlesztes`-t, es a tulaj ket kartyat latna ugyanarra a mappara -- plusz a
 *  kiosztott szerep (`vscode:fejleszts`) egy nem letezo gazdara mutatna.
 *  A hivo adja at a szerep-atiratast, hogy ez a modul ne fuggjon a brokertol. */
export function migrateLegacyAliases(renameRole?: (from: string, to: string) => void): string[] {
  ensureTables()
  const db = getDb()
  const rows = db.prepare(`SELECT project FROM code_sessions`).all() as { project: string }[]
  const renamed: string[] = []
  for (const r of rows) {
    // A regi alias mar atesett a regi normalizaláson, ezert az uj szabalyt a
    // MAPPA nevere kell futtatni; ha nincs sor hozza, marad minden.
    const row = getCodeSession(r.project)
    if (!row) continue
    const want = aliasFromWorkspacePath(row.workspacePath)
    if (!want || want === row.project) continue
    // #1043: ONLY the row that carries the old rule's own mistake. A name the owner gave is not the folder's name
    // and is not touched -- this step runs at every start and renamed the owner's "probaprogramozo" to "f".
    if (row.project !== legacyAliasFromWorkspacePath(row.workspacePath)) continue
    if (getCodeSession(want)) continue // a helyes nev mar letezik: nem irunk felul semmit
    db.prepare(`UPDATE code_sessions SET project = ? WHERE project = ?`).run(want, row.project)
    db.prepare(`UPDATE code_tasks SET project = ? WHERE project = ?`).run(want, row.project)
    if (renameRole) renameRole(`vscode:${row.project}`, `vscode:${want}`)
    renamed.push(`${row.project} -> ${want}`)
  }
  return renamed
}

/** Default alias derived from a workspace path's last segment:
 *  `d:\Tozsde_telepitesi_mappa` -> `tozsdetelepitesimappa`. Only used when the
 *  owner has not mapped an explicit alias -- the explicit map always wins. */
export function aliasFromWorkspacePath(workspacePath: string): string {
  const parts = workspacePath.replace(/[/\\]+$/, '').split(/[/\\]/)
  const last = parts[parts.length - 1] ?? ''
  return normalizeAlias(last)
}

function rowToSession(row: Record<string, unknown>): CodeSession {
  return {
    project: row['project'] as string,
    workspacePath: row['workspace_path'] as string,
    sessionId: row['session_id'] as string,
    title: (row['title'] as string | null) ?? null,
    host: (row['host'] as string | null) ?? null,
    transcriptMtime: (row['transcript_mtime'] as number | null) ?? null,
    pinned: Boolean(row['pinned']),
    paused: Boolean(row['paused']),
    marvinOwned: Boolean(row['marvin_owned']),
    updatedAt: row['updated_at'] as number,
  }
}

export function listCodeSessions(): CodeSession[] {
  ensureTables()
  const rows = getDb().prepare(`SELECT * FROM code_sessions ORDER BY project`).all() as Record<string, unknown>[]
  return rows.map(rowToSession)
}

/** MELYIK BESZELGETESBEN DOLGOZOTT AZ AGENS -- merve, nem beallitva.
 *
 *  Boss, 2026-09-12: "ne kelljen jelolgetni semmit, hanem automatikusan az
 *  legyen jelolve amit a agent hasznal. az a chat. es user ne tudja jelolgetni."
 *  A kartyan eddig egy radiogomb allitotta a `code_sessions.session_id`-t
 *  (`pinned: true`), tehat a jeloles azt mutatta, amit a FELHASZNALO valasztott.
 *  Mostantol azt mutatja, amit az AGENS tenylegesen hasznalt.
 *
 *  A forras a `code_tasks.session_id`: ezt a claim tolti ki, a befejezes pedig
 *  atallitja arra, amiben a futas VEGZODOTT (lasd routes/code.ts,
 *  `resultSessionId`) -- egy `startFresh` futasnal tehat a frissen nyitott
 *  beszelgetest nevezi meg, nem a regit.
 *
 *  A futo feladat eros: ha epp fut valami, AZ az aktualis. Ha nem fut semmi, a
 *  LEGUTOBBI futas beszelgetese marad jelolve a kovetkezo futasig (Boss
 *  valasztasa, 2026-09-12).
 *
 *  `null` KET dolgot NEM keverhet ossze: itt kizarolag azt jelenti, hogy ehhez
 *  a projekthez MEG EGYSZER SEM futott feladat (friss telepites). A hivo ezt
 *  meg tudja kulonboztetni a bekotestol -- lasd `currentSource` a
 *  /api/code/projects valaszban.
 */
export function lastAgentRunSession(project: string): {
  sessionId: string
  taskId: string
  at: number
  running: boolean
} | null {
  ensureTables()
  const row = getDb()
    .prepare(
      `SELECT id, status, at, sid AS session_id FROM (
         SELECT id, status, COALESCE(started_at, created_at) AS at,
                -- Kartya 15e9476a (#276): futas KOZBEN a worker altal jelentett
                -- ful szamit; egy friss futas jelentes nelkul nem nevez meg fult
                -- (lasd effectiveRunSessionId).
                CASE WHEN status = 'running'
                     THEN COALESCE(NULLIF(run_session_id, ''), CASE WHEN start_fresh = 1 THEN NULL ELSE session_id END)
                     ELSE session_id END AS sid
           FROM code_tasks
          WHERE project = ?
            AND status IN ('running', 'done', 'error', 'cancelled'))
        WHERE sid IS NOT NULL AND sid != ''
        ORDER BY (status = 'running') DESC, at DESC
        LIMIT 1`,
    )
    .get(project) as { id: string; session_id: string; status: string; at: number } | undefined
  if (!row) return null
  return { sessionId: row.session_id, taskId: row.id, at: Number(row.at) || 0, running: row.status === 'running' }
}

/** #987: a team view may call a project's executor "running" only when the worker answers AND the owner has not
 *  paused that project. */
export function codeSessionRunning(session: Pick<CodeSession, 'paused'>, workerOnline: boolean): boolean {
  return workerOnline && !session.paused
}

/** #987: the task still waits and will keep waiting until the owner presses Resume on its project. Whoever tells
 *  him what happens with a message he just sent asks this first. */
export function codeTaskHeldByPause(taskId: string): boolean {
  ensureTables()
  return getDb()
    .prepare(
      `SELECT 1 FROM code_tasks t JOIN code_sessions s ON s.project = t.project
        WHERE t.id = ? AND t.status = 'queued' AND s.paused = 1`,
    )
    .get(taskId) !== undefined
}

/** #923: pause / resume ONE project. Returns false when the project does not exist. */
export function setCodeProjectPaused(project: string, paused: boolean): boolean {
  ensureTables()
  const r = getDb().prepare(`UPDATE code_sessions SET paused = ?, owner_kept = 1 WHERE project = ?`).run(paused ? 1 : 0, normalizeAlias(project))
  return r.changes > 0
}

export function getCodeSession(project: string): CodeSession | null {
  ensureTables()
  const row = getDb()
    .prepare(`SELECT * FROM code_sessions WHERE project = ?`)
    .get(normalizeAlias(project)) as Record<string, unknown> | undefined
  return row ? rowToSession(row) : null
}

/**
 * Resolve what the owner typed to exactly one project. Exact alias first, then a
 * unique prefix (`/code trading ...`), then a unique substring. AMBIGUOUS INPUT
 * IS AN ERROR, never a guess: silently picking one of two projects would run a
 * refactor in the wrong repository.
 */
/** A kod-hid hibavalaszai: a nyers angol `error` (naplo/back-compat) MELLETT egy
 *  i18n-KULCS (`errorKey`) + parameterek, hogy a felulet a sajat nyelven mutassa
 *  a hibat, ne gepi angol kodot (Boss, 2026-08-23: "a user egy komuves"). */
export type CodeBridgeError = {
  error: string
  errorKey?: string
  errorParams?: Record<string, string | number>
  candidates?: string[]
}

export function resolveProject(raw: string): { session: CodeSession } | CodeBridgeError {
  const alias = normalizeAlias(raw)
  if (!alias) return { error: 'empty project name', errorKey: 'cb.err.empty_project' }
  const exact = getCodeSession(alias)
  if (exact) return { session: exact }

  const all = listCodeSessions()
  if (all.length === 0) return { error: 'no sessions registered yet -- start the Windows worker first', errorKey: 'cb.err.no_sessions_registered' }

  const byPrefix = all.filter((s) => s.project.startsWith(alias))
  if (byPrefix.length === 1) return { session: byPrefix[0]! }
  if (byPrefix.length > 1) return { error: `ambiguous project "${alias}"`, errorKey: 'cb.err.ambiguous_project', errorParams: { project: alias }, candidates: byPrefix.map((s) => s.project) }

  const bySub = all.filter((s) => s.project.includes(alias))
  if (bySub.length === 1) return { session: bySub[0]! }
  if (bySub.length > 1) return { error: `ambiguous project "${alias}"`, errorKey: 'cb.err.ambiguous_project', errorParams: { project: alias }, candidates: bySub.map((s) => s.project) }

  return { error: `unknown project "${alias}"`, errorKey: 'cb.err.unknown_project', errorParams: { project: alias }, candidates: all.map((s) => s.project) }
}

/**
 * A fallback session a kod-hid diszpecserenek, amikor a kert nev NEM old fel egy
 * kituzott sessionre (kanban #236).
 *
 * WHY (Boss, 2026-09-07): "mindegy hogy hol van fejlesztesben, mt4 alatt vagy a
 * kukaban a file, akkor is dolgozz rajta!" -- egy Claude Code session a sajat
 * kituzott mappajatol FUGGETLENUL barmelyik elerheto uton tud dolgozni. Az, hogy
 * egyetlen ablak sincs eppen a cel-repora kituzve, NEM ok az elutasitasra: a
 * claim-idoben hozzafuzott elohang (code-task-preamble) megmondja a sessionnek,
 * hol a munka. Ez a fuggveny valaszt egy elo sessiont, amelyre visszaeshetunk.
 *
 * A valasztas a LEGUTOBB AKTIV, nem kizart sessionre esik (transcript-mtime, majd
 * updatedAt szerint), determinisztikus dontetlen-feloldassal (projekt-nev), hogy
 * a viselkedes teszttel rogzitheto legyen. Ha nincs egy elerheto session sem,
 * `null` -- a hivo ilyenkor a valodi "nincs regisztralt session" hibat adja
 * (nem talalgat: a nulla itt "nem latok oda", nem "van hova kuldeni").
 */
export function pickFallbackSession(side: CodeSessionSide = 'wsl'): CodeSession | null {
  const usable = listCodeSessions()
  if (usable.length === 0) return null
  const recency = (s: CodeSession): number => s.transcriptMtime ?? s.updatedAt ?? 0
  // Boss, 2026-10-02: the session on the wanted side comes first (default: the Marvin / WSL side,
  // its VS Code has its own, live account); the Windows-side session -- whose login may be
  // exhausted -- is only the last resort, however recently it was active.
  // LIVE data, not memory: a session whose newest task ended on a usage-limit sentence (and was
  // not followed by a success) is exhausted right now, so it goes behind every working one.
  const limited = new Set(usable.filter((s) => sessionLimitedNow(s.project)).map((s) => s.project))
  const sideRank = (s: CodeSession): number => (limited.has(s.project) ? 2 : sessionSide(s.workspacePath) === side ? 0 : 1)
  return usable.sort((a, b) => (sideRank(a) - sideRank(b)) || (recency(b) - recency(a)) || a.project.localeCompare(b.project))[0]!
}

const LIMIT_SENTENCE = /(hit|reached) your .{0,24}limit|weekly limit|usage limit reached/i
/** How long a limit sentence keeps a session out of the automatic pick (the newest task decides). */
const SESSION_LIMIT_WINDOW_MS = 6 * 3600_000

/** True when the project's newest finished task failed with the CLI's own usage-limit sentence
 *  within the window -- i.e. its login is exhausted right now. */
export function sessionLimitedNow(project: string, nowMs: number = Date.now()): boolean {
  try {
    const row = getDb().prepare(
      `SELECT status, error, result, finished_at FROM code_tasks WHERE project = ? AND finished_at IS NOT NULL ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
    ).get(project) as { status: string; error: string | null; result: string | null; finished_at: number } | undefined
    if (!row || row.status === 'done') return false
    if (nowMs - Number(row.finished_at) > SESSION_LIMIT_WINDOW_MS) return false
    return LIMIT_SENTENCE.test(`${row.error ?? ''} ${row.result ?? ''}`)
  } catch { return false }
}

/** Which side's VS Code a session lives on: a Windows drive path (`f:\...`) = Windows, anything
 *  else (`\\wsl.localhost\...`, `/home/...`) = the Marvin / WSL side. */
export type CodeSessionSide = 'wsl' | 'windows'
export function sessionSide(workspacePath: string | null | undefined): CodeSessionSide {
  return /^[A-Za-z]:[\\/]/.test(String(workspacePath ?? '').trim()) ? 'windows' : 'wsl'
}

export interface UpsertSessionInput {
  project: string
  workspacePath: string
  sessionId: string
  title?: string | null
  host?: string | null
  transcriptMtime?: number | null
  pinned?: boolean
  /** Csak a claim/eredmeny-visszaolvaso hivja igazzal, amikor egy `startFresh`
   *  feladat lezarult -- lasd `CodeSession.marvinOwned` es kartya 032aa826. */
  marvinOwned?: boolean
}

/**
 * Register (or refresh) a project's session.
 *
 * PINNING is the whole point of the `pinned` flag: discovery reports the most
 * recently used transcript for a workspace, which would otherwise silently move
 * a project onto whatever session the owner last happened to open. A pinned row
 * keeps its session_id until the owner explicitly repins, so a long-running
 * conversation cannot be swapped out from under a queued task.
 */
export function upsertCodeSession(
  input: UpsertSessionInput,
  opts: {
    fromDiscovery?: boolean
    /**
     * A hivo MEGMERTE, hogy a jelenleg bekotott beszelgetes mar nincs nyitva a
     * VS Code-ban, ES hogy a most erkezo helyette nyitva VAN. Csak ilyenkor
     * szabad egy kituzott sort masik beszelgetesre allitani.
     *
     * Szandekosan nem alapertelmezett: ha a hivo nem latott oda (nincs
     * `~/.claude/sessions` mappa, regi worker), a tu marad. A "nem tudom"
     * soha nem lehet ok az atallitasra.
     */
    repointStale?: boolean
  } = {},
): CodeSession {
  ensureTables()
  const project = normalizeAlias(input.project)
  if (!project) throw new Error('project alias is empty after normalization')
  if (!input.sessionId) throw new Error('sessionId is required')
  if (!input.workspacePath) throw new Error('workspacePath is required')

  const existing = getCodeSession(project)
  const now = Date.now()

  if (existing && opts.fromDiscovery) {
    // A TU A MAPPARA VONATKOZIK, A BESZELGETESRE CSAK AMIG AZ ELETBEN VAN.
    //
    // A MERT ESET (2026-08-26). A `fejlesztes` projekt a
    // `d34fac5b-523b-4d3e-8c8d-0e4df9ab0ea1` beszelgeteshez volt szogezve, es a sora
    // 31 oraja nem frissult -- kozben a VS Code-ban ket EGESZEN MAS ful volt
    // nyitva. Minden odakuldott feladat egy bezart beszelgetesbe ment. Boss:
    // "a marveen ba beallitott chat fulek nem azonosak a vscode ban levo chat
    // fulekkel. az gaz."
    //
    // Az ok nem a tu letezese, hanem hogy KET dolgot jelentett egyszerre. A
    // `POST /api/code/projects` alapbol kituz (`pinned: body.pinned ?? true`),
    // vagyis MINDENKI ezt kapja, amint a feluletrol bekot egy mappat -- friss
    // telepitesen az elso napon. A tu SZANDEKA az volt, hogy a felderites ne
    // vigye at az aliast egy masik MAPPARA. A beszelgetes-azonosito viszont
    // termeszetenel fogva mulando: minden `/clear`, minden uj ful es minden
    // VS Code-ujrainditas ujat csinal.
    //
    // A TULAJ DONTESE (2026-08-26): amig a bekotott ful NYITVA van, senki nem
    // nyul hozza -- a kezi bekotes akkor is ur, ha regebbi fulre mutat. Amint
    // a VS Code-ban bezarul ES van helyette nyitott ful ugyanabban a mappaban,
    // a felderites atall ra. Ha egyik ful sem nyitott, MARAD a regi: olyankor
    // nem tudjuk, hova kellene atallni, es a talalgatas rosszabb a semminel.
    //
    // Azt, hogy a bekotott ful el-e, EZ A FUGGVENY NEM TUDJA -- a nyitott
    // fulek listaja a jelentesben erkezik. Ezert dontesi jog helyett egy
    // KIMONDOTT engedelyt kap a hivotol (`repointStale`), es a route szamolja
    // ki. Igy a szabaly egy helyen van, es tesztelheto.
    // A TU A BESZELGETEST VEDI, NEM A MERT ADATOT.
    //
    // A MERT ESET (2026-09-13, kartya c795a495). A `marveen` sor kituzott volt,
    // es emiatt a felderites MINDEN mezojet eldobta: a `title`, `host` es
    // `transcript_mtime` `null` maradt, az `updated_at` pedig 10 ORAJA allt,
    // mikozben a beszelgetes EPP FUTOTT. A kartyan ez ketszeresen is latszott:
    // ures cim ("nem latok oda"), es -- mert minden "legutobb aktiv" alapu
    // valasztas a FRISSEBB sort preferalja -- a tulaj a MASIK projekt (MT4)
    // beszelgeteseit kapta ott, ahol a sajatjait varta.
    //
    // A tu SZANDEKA az volt, hogy a sor ne VANDOROLJON AT egy masik
    // beszelgetesre. Ezt tovabbra is tartjuk: a `session_id` a regi marad.
    // Minden MAS mezo viszont MERES, nem valasztas -- azt frissiteni kell,
    // kulonben a kituzes nem vedelem, hanem vaksag.
    if (!sameWorkspace(existing.workspacePath, input.workspacePath)) return existing
    if (existing.pinned && !opts.repointStale) input = { ...input, sessionId: existing.sessionId }
    // Older transcript than the one we already have: ignore (out-of-order report).
    if (
      existing.transcriptMtime !== null &&
      input.transcriptMtime !== undefined &&
      input.transcriptMtime !== null &&
      input.transcriptMtime < existing.transcriptMtime
    ) {
      return existing
    }
  }

  // A `marvinOwned` EGY BESZELGETESROL allit valamit ("ezt a fult Marvin maga
  // nyitotta"), nem a mapparol. Ha tehat a sor MASIK beszelgetesre all at --
  // a felderites atviszi egy nyitott fulre (`repointStale`), vagy a tulaj
  // kezzel kot be egy masikat --, az allitas a REGI fulrol szolt, es az uj
  // fulre nem igaz: ilyenkor torolni kell, nem oroklodni.
  //
  // Enelkul (kartya f0745809, masodik kor) ket dolog romlik el egyszerre:
  //  - a "dolgozik" zold jelzes Boss SAJAT, kezzel hasznalt fulere is kigyulna,
  //    mert a sor tovabbra is "Marvin sajatja"-t allit rola, es
  //  - a `claimNextCodeTask` `startFresh = !task.targetSessionId &&
  //    !session.marvinOwned` szabalya miatt a kovetkezo cimzes nelkuli feladat
  //    NEM friss beszelgetest nyitna, hanem RESUME-elne Boss fulebe -- pont az,
  //    amit a kartya 032aa826 kizart.
  // A kifejezett `marvinOwned` (a lezarult `startFresh` feladat visszairasa)
  // termeszetesen tovabbra is nyer: az MERES, nem oroklodes.
  const sessionChanged = !!existing && existing.sessionId !== input.sessionId
  const marvinOwned =
    input.marvinOwned !== undefined
      ? input.marvinOwned
      : sessionChanged
        ? false
        : (existing?.marvinOwned ?? false)

  getDb()
    .prepare(
      `INSERT INTO code_sessions (project, workspace_path, session_id, title, host, transcript_mtime, pinned, marvin_owned, updated_at)
       VALUES (@project, @workspace_path, @session_id, @title, @host, @transcript_mtime, @pinned, @marvin_owned, @updated_at)
       ON CONFLICT(project) DO UPDATE SET
         workspace_path = excluded.workspace_path,
         session_id = excluded.session_id,
         title = COALESCE(excluded.title, code_sessions.title),
         host = COALESCE(excluded.host, code_sessions.host),
         transcript_mtime = COALESCE(excluded.transcript_mtime, code_sessions.transcript_mtime),
         pinned = excluded.pinned,
         marvin_owned = excluded.marvin_owned,
         updated_at = excluded.updated_at`,
    )
    .run({
      project,
      workspace_path: input.workspacePath,
      session_id: input.sessionId,
      title: input.title ?? null,
      host: input.host ?? null,
      transcript_mtime: input.transcriptMtime ?? null,
      pinned: input.pinned === undefined ? (existing?.pinned ?? false) ? 1 : 0 : input.pinned ? 1 : 0,
      marvin_owned: marvinOwned ? 1 : 0,
      updated_at: now,
    })
  return getCodeSession(project)!
}

export function deleteCodeSession(project: string): boolean {
  ensureTables()
  const info = getDb().prepare(`DELETE FROM code_sessions WHERE project = ?`).run(normalizeAlias(project))
  return info.changes > 0
}

/** A mappa ossze-vissza irt utja ugyanazt a helyet jelenti; a kulcs ezt
 *  normalizalja. Harom fuggetlen forras ir mast-mast ugyanarra a mappara:
 *
 *   1. kis/nagybetu (Windows nem erzekeny ra);
 *   2. `\` vs `/` elvalaszto (a worker `C:\Projects\X`-et jelent, a tulaj
 *      kezzel `C:/Projects/X`-et is beirhatna);
 *   3. UNC VEZETO BACKSLASH-SZAM -- kartya c795a495. Boss a dashboard "Csapat"
 *      fulen `\wsl.localhost\...` alakban (EGY vezeto backslash) rogzitett
 *      egy workspace-t kezzel, a worker viszont a sajat felderitesebol
 *      `\\wsl.localhost\...` (KETTO backslash, a helyes UNC-forma) alakot
 *      jelent. A ketto stringkent KULONBOZik -- a pinnelt sor emiatt SOHA nem
 *      talalta meg a worker uj jelenteset (`tabsByWorkspace` keresese), es a
 *      tulaj tovabbra is az ures, "nem latok oda" kartyat nezte volna, MEG A
 *      WSL-FELDERITES BEKAPCSOLASA UTAN IS.
 *
 *  Az elvalasztot eloszor EGYSEGESEN `/`-re hozzuk (2.), utana a vezeto
 *  perjel-sorozatot KETTORE (3.) -- igy egy sima `C:\X` es egy UNC `\\host\X`
 *  is a sajat, de STABIL alakjara kepzodik, es a ket UNC-alak (1 vs 2 vezeto
 *  backslash) mar ugyanoda esik. */
export function workspaceKey(workspacePath: string): string {
  return workspacePath
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .replace(/^\/+/, '//')
    .toLowerCase()
}

/** Ket workspace-ut UGYANAZT a helyet jelenti-e -- lasd `workspaceKey`. Az
 *  ures/whitespace-only ut sosem egyezik semmivel, meg egy masik ures uttal
 *  sem -- ket ismeretlen nem ugyanaz a hely. */
export function sameWorkspace(a: string, b: string): boolean {
  const ka = workspaceKey(a)
  return ka !== '' && ka === workspaceKey(b)
}

/** Is this folder under this install's work tree root (`<checkout>/.worktrees` or MARVEEN_WORKTREE_ROOT)? */
export function isRepoWorktreePath(localPath: string): boolean {
  const root = workspaceKey(CODE_WORKTREE_ROOT ?? join(PROJECT_ROOT, '.worktrees'))
  if (!root) return false
  const key = workspaceKey(localPath)
  // The root itself (if somebody opens that) and everything below it.
  return key === root || key.startsWith(root + '/')
}

/** #1048: the programmer's own folder, or a work tree of it: where that programmer's conversations are recorded. */
export function isProgrammersFolder(root: string, folder: string): boolean {
  if (sameWorkspace(root, folder)) return true
  const rootKey = workspaceKey(root)
  if (rootKey && workspaceKey(folder).startsWith(`${rootKey}/.worktrees/`)) return true
  // The work tree folder of this install may be moved elsewhere (MARVEEN_WORKTREE_ROOT).
  const localRoot = toLocalWorkspacePath(root)
  const local = toLocalWorkspacePath(folder)
  return !!localRoot && !!local && workspaceKey(localRoot) === workspaceKey(PROJECT_ROOT) && isRepoWorktreePath(local)
}

/**
 * #1048: whose conversation is the one recorded in this folder? The ONE answer for every list and target: the programmer
 * registered on exactly this folder, otherwise the one this folder is a work tree of. `undefined`: nobody's.
 */
export function programmerOfFolder<T extends { workspacePath: string }>(programmers: T[], folder: string): T | undefined {
  return programmers.find((p) => sameWorkspace(p.workspacePath, folder))
    ?? programmers.find((p) => isProgrammersFolder(p.workspacePath, folder))
}

/** A tulaj levette a kartyat: a felderites tobbe ne kosse be ujra ezt a mappat.
 *  A beszelgeteshez, a mappahoz es a fajlokhoz EZ NEM NYUL. */
export function dismissCodeWorkspace(workspacePath: string, project: string | null, now = Date.now()): void {
  ensureTables()
  if (!workspacePath.trim()) return
  getDb()
    .prepare(
      `INSERT INTO code_dismissed (workspace_key, workspace_path, project, created_at)
       VALUES (@key, @path, @project, @created_at)
       ON CONFLICT(workspace_key) DO UPDATE SET
         workspace_path = excluded.workspace_path,
         project = excluded.project,
         created_at = excluded.created_at`,
    )
    .run({ key: workspaceKey(workspacePath), path: workspacePath, project, created_at: now })
}

/** Visszavonas: a mappa ujra bekothetó. Ezt a kezi bekotes hivja, kulonben a
 *  tulaj a sajat feluleterol nem tudna visszahozni, amit egyszer levett. */
export function undismissCodeWorkspace(workspacePath: string): boolean {
  ensureTables()
  const info = getDb().prepare(`DELETE FROM code_dismissed WHERE workspace_key = ?`).run(workspaceKey(workspacePath))
  return info.changes > 0
}

export function isDismissedWorkspace(workspacePath: string): boolean {
  ensureTables()
  const row = getDb()
    .prepare(`SELECT 1 AS n FROM code_dismissed WHERE workspace_key = ?`)
    .get(workspaceKey(workspacePath)) as { n: number } | undefined
  return row !== undefined
}

export function listDismissedWorkspaces(): { workspacePath: string; project: string | null; createdAt: number }[] {
  ensureTables()
  const rows = getDb()
    .prepare(`SELECT workspace_path, project, created_at FROM code_dismissed ORDER BY created_at DESC`)
    .all() as Record<string, unknown>[]
  return rows.map((r) => ({
    workspacePath: r['workspace_path'] as string,
    project: (r['project'] as string | null) ?? null,
    createdAt: r['created_at'] as number,
  }))
}

/**
 * What a queued or running code task stands in, or WILL stand in (#453): its
 * recorded workspace_path, plus the worktree name its card maps to -- a queued
 * follow-up on a card reuses `code-<card>` at claim time, so the worktree sweep
 * must not take it away in between. Plain strings; the sweeper matches them
 * against a worktree's folder name.
 */
export function listBusyCodeTaskWorkspaces(nameFor: (cardRef: string | null, taskId: string) => string): string[] {
  ensureTables()
  const rows = getDb()
    .prepare(`SELECT id, workspace_path, card_ref FROM code_tasks WHERE status IN ('queued', 'running')`)
    .all() as { id: string; workspace_path: string | null; card_ref: string | null }[]
  const out: string[] = []
  for (const r of rows) {
    if (r.workspace_path) out.push(r.workspace_path)
    out.push(nameFor(r.card_ref, r.id))
  }
  return out
}

/** #1043: a row the owner made: discovery's cleanup never removes it, without pinning it. */
export function isPrefaceTitle(title: string | null | undefined): boolean {
  return /^\s*\[(KOD-HID ELOHANG|CODE BRIDGE PREFACE)/i.test(title ?? '')
}

/** The first line of the newest task that ran in this conversation. */
export function taskTitleForConversation(sessionId: string): string | null {
  ensureTables()
  const row = getDb().prepare(
    `SELECT prompt FROM code_tasks WHERE run_session_id = ? OR session_id = ? ORDER BY created_at DESC LIMIT 1`,
  ).get(sessionId, sessionId) as { prompt?: string } | undefined
  const line = (row?.prompt ?? '').split('\n').find((l) => l.trim())?.trim() ?? ''
  return line ? line.slice(0, 80) : null
}

export function keepCodeSessionForOwner(project: string): void {
  ensureTables()
  getDb().prepare('UPDATE code_sessions SET owner_kept = 1 WHERE project = ?').run(normalizeAlias(project))
}

// ---- tasks --------------------------------------------------------------

function rowToTask(row: Record<string, unknown>): CodeTask {
  return {
    id: row['id'] as string,
    project: row['project'] as string,
    prompt: row['prompt'] as string,
    status: row['status'] as CodeTaskStatus,
    origin: row['origin'] as CodeTaskOrigin,
    requestedBy: (row['requested_by'] as string | null) ?? null,
    chatId: (row['chat_id'] as string | null) ?? null,
    sessionId: (row['session_id'] as string | null) ?? null,
    targetSessionId: (row['target_session_id'] as string | null) ?? null,
    workspacePath: (row['workspace_path'] as string | null) ?? null,
    host: (row['host'] as string | null) ?? null,
    result: (row['result'] as string | null) ?? null,
    summary: (row['summary'] as string | null) ?? null,
    error: (row['error'] as string | null) ?? null,
    costUsd: (row['cost_usd'] as number | null) ?? null,
    durationMs: (row['duration_ms'] as number | null) ?? null,
    numTurns: (row['num_turns'] as number | null) ?? null,
    attempts: (row['attempts'] as number | null) ?? 0,
    createdAt: row['created_at'] as number,
    startedAt: (row['started_at'] as number | null) ?? null,
    finishedAt: (row['finished_at'] as number | null) ?? null,
    leaseExpiresAt: (row['lease_expires_at'] as number | null) ?? null,
    cardRef: (row['card_ref'] as string | null) ?? null,
    startFresh: Boolean(row['start_fresh']),
    runSessionId: (row['run_session_id'] as string | null) ?? null,
    topicState: (row['topic_state'] as string | null) ?? null,
    holdCard: (row['hold_card'] as string | null) ?? null,
    stopRequestedAt: (row['stop_requested_at'] as number | null) ?? null,
    botKey: (row['bot_key'] as string | null) ?? null,
  }
}

/** MELYIK BESZELGETESBEN FOLYIK A FUTAS EPPEN (kartya 15e9476a, #276).
 *
 *  Boss, 2026-09-13: a VS Code dolgozott, de a dashboard nem mutatta, MELYIK
 *  fulben. Az ok: egy `startFresh` futas a claim utan UJ beszelgetest nyit, a
 *  `session_id` viszont a futas vegeig a claim-kori (regi) fult nevezi meg -- a
 *  zold "most itt dolgozik" jelzes tehat egy idegen fulre esett, az aktivra nem.
 *
 *  Sorrend: a worker jelentese (`runSessionId`) nyer; folytatasnal a claim-kori
 *  ful maga a futas helye; egy friss futasnal jelentes nelkul `null` -- a nulla
 *  itt "nem latom a fulet", nem "nincs futas", ezert nem talalunk ki egyet. */
/** How long a just-finished conversation is trusted although the executor has not listed it yet. */
const COMPOSER_UNLISTED_MS = 10 * 60_000

const isComposerTask = (t: { origin: string | null; requestedBy: string | null }): boolean => t.origin === 'dashboard' && t.requestedBy === 'dashboard'

/** The finished composer task of this programmer that ran last: where the dashboard conversation lives. */
function lastComposerRun(task: { id: string; project: string }): CodeTask | null {
  const row = getDb().prepare(
    `SELECT * FROM code_tasks WHERE project = ? AND id != ? AND origin = 'dashboard' AND requested_by = 'dashboard'
       AND target_session_id IS NULL AND prompt NOT LIKE '/%' AND status = 'done' AND COALESCE(workspace_path, '') != ''
     ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
  ).get(task.project, task.id) as Record<string, unknown> | undefined
  return row ? getCodeTask(String(row['id'])) : null
}

/** The folder a finished or running task recorded for this conversation, when the executor does not list it. */
function taskFolderOfConversation(sessionId: string, excludeTaskId: string): string | null {
  const row = getDb().prepare(
    `SELECT workspace_path FROM code_tasks
      WHERE id != ? AND started_at IS NOT NULL AND COALESCE(workspace_path, '') != ''
        AND (run_session_id = ? OR (status = 'done' AND COALESCE(run_session_id, '') = '' AND start_fresh = 0 AND session_id = ?))
      ORDER BY started_at DESC, rowid DESC LIMIT 1`,
  ).get(excludeTaskId, sessionId, sessionId) as { workspace_path: string } | undefined
  return row?.workspace_path ?? null
}

/**
 * #1048: the folder the conversation this claimed task continues was recorded in. A conversation can only be resumed
 * from that folder, and it may be a work tree -- for a dashboard message, a chosen conversation and a card follow-up
 * alike. `null`: this task continues nothing, or the folder is not known to be one of its programmer's.
 */
export function conversationFolder(task: CodeTask): string | null {
  if (task.startFresh || !task.sessionId) return null
  const programmer = getCodeSession(task.project)
  if (!programmer) return null
  const folder = listCodeCandidates().find((c) => c.sessionId === task.sessionId)?.workspacePath
    ?? taskFolderOfConversation(task.sessionId, task.id)
  return folder && isProgrammersFolder(programmer.workspacePath, folder) ? folder : null
}

/** The conversation the previous composer message of this programmer ran in, if it can still be continued. */
function composerConversation(task: CodeTask, workspacePath: string, now: number): string | null {
  if (!isComposerTask(task) || task.cardRef || task.prompt.trim().startsWith('/')) return null
  const prev = lastComposerRun(task)
  const id = prev ? effectiveRunSessionId(prev) : null
  // The programmer may have been moved to another folder since: what ran there cannot be resumed from here.
  if (!prev || !id || !isProgrammersFolder(workspacePath, prev.workspacePath ?? '')) return null
  const listed = listCodeCandidates().some((c) => c.sessionId === id && isProgrammersFolder(workspacePath, c.workspacePath))
  // Not listed and not recent: it may be gone, and resuming a missing conversation fails. A new one always works.
  return listed || now - (prev.finishedAt ?? 0) < COMPOSER_UNLISTED_MS ? id : null
}

export function effectiveRunSessionId(task: Pick<CodeTask, 'sessionId' | 'runSessionId' | 'startFresh'>): string | null {
  if (task.runSessionId) return task.runSessionId
  if (task.startFresh) return null
  return task.sessionId ?? null
}

// A CLI `--session-id` kapcsoloja UUID-t var; a heartbeatbol mas nem mehet a sorba.
const RUN_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Boss TG 5799: a small novel must fit into a project chat message; 100 000 characters (was 12 000, which made a
// ~13 000-character message fail with "prompt too long"). web/app.js CONV_SEND_MAX_CHARS must match.
export const PROMPT_MAX_CHARS = 100_000

export interface EnqueueInput {
  project: string
  prompt: string
  origin?: CodeTaskOrigin
  requestedBy?: string | null
  chatId?: string | null
  /** Egy konkret chat ful azonositoja a projekt mappajabol. Ures = a projekt
   *  aktualis beszelgetese (a korabbi, valtozatlan viselkedes). */
  sessionId?: string | null
  /** A kartya-utkozes (kanban 8382d142) felulbiralasa: a hivo LATTA a masik
   *  kiadast, es tudatosan kuldi megis. Naploba kerul. */
  force?: boolean
  /** #427: KENYSZERITETT uj beszelgetes. A Jovahagyasokbol kiadott
   *  ellenorzes/javitas mindig NULLAROL indul (ures kontextus), fuggetlenul a
   *  kartya korabbi chatjetol -- a tema-folytatast a claim ilyenkor atugorja.
   *  Cimzett fulnel (`sessionId`) nincs ertelme, ott a cimzes eros. */
  startFresh?: boolean
  /** The chat's side switch (Workbench): `wsl` | `windows` forces the VS Code session of that
   *  side, even over the project's own pinned session; empty = by the project / the default. */
  side?: CodeSessionSide | null
  /** The language of the screen that sends it (#995): for the measured details quoted inside a warning. */
  lang?: OwnerLang
  /** #1005: `codeBotKey()` of the Telegram code bot that received the request. */
  botKey?: string | null
}

/** Amit a kiadas melle MONDANI kell, de nem allitja meg: mar landolt munka a
 *  kartyan, vagy egy meres, amit nem sikerult elvegezni. */
export type EnqueueWarning = CardWorkNotice & {
  /** Further warnings of the same dispatch; each has its own key, so a screen can show every one (#995). */
  also?: CardWorkNotice[]
}

export function enqueueCodeTask(input: EnqueueInput): { task: CodeTask; warning?: EnqueueWarning } | CodeBridgeError {
  ensureTables()
  const prompt = input.prompt.trim()
  if (!prompt) return { error: 'empty prompt', errorKey: 'cb.err.empty_prompt' }
  if (prompt.length > PROMPT_MAX_CHARS) return { error: `prompt too long (${prompt.length} > ${PROMPT_MAX_CHARS})`, errorKey: 'cb.err.prompt_too_long', errorParams: { len: prompt.length, max: PROMPT_MAX_CHARS } }

  let resolved = resolveProject(input.project)
  // Kanban #236: NE utasitsd el a feladatot pusztan azert, mert egyetlen VS Code
  // ablak sincs a cel-repora kituzve. Ha a nev nem old fel kituzott sessionre
  // (`unknown_project`), de VAN elerheto session, arra esunk vissza -- a claim-
  // idoben hozzafuzott elohang (code-task-preamble) mondja meg a sessionnek, HOL a
  // munka. A tobbi hiba (ambiguous, empty, no-sessions) valodi, azt tovabbadjuk.
  let pinFallback: EnqueueWarning | undefined
  if ('error' in resolved && resolved.errorKey === 'cb.err.unknown_project') {
    const fallback = pickFallbackSession(input.side ?? 'wsl')
    if (fallback) {
      pinFallback = cardWorkNotice('cb.warn.project_not_pinned', {
        project: normalizeAlias(input.project),
        session: fallback.project,
      })
      resolved = { session: fallback }
    }
  }
  // The switch wins over the project's own session: the other side's VS Code takes the work.
  if (input.side && !('error' in resolved) && sessionSide(resolved.session.workspacePath) !== input.side) {
    const other = pickFallbackSession(input.side)
    if (other && sessionSide(other.workspacePath) === input.side) resolved = { session: other }
  }
  if ('error' in resolved) return resolved

  // Fulre cimzes. A `claude.exe --resume` egy nem letezo azonositora is elindul
  // es csak a CLI hibajaval bukik el -- HAROMSZOR, mert a runner ujraprobal.
  // Ezert a ROSSZ azonositot itt fogjuk meg, ahol meg tudunk beszedes valaszt
  // adni; a "nem talalom" es a "nem latok oda" viszont KET KULON valasz, mert
  // egy epp indulo (vagy allo) workernel a jeloltlista meg ures, es olyankor a
  // hallgatas rosszabb lenne, mint atengedni a kerest a CLI-hez.
  const wantedTab = (input.sessionId ?? '').trim()
  let targetSessionId: string | null = null
  if (wantedTab) {
    const w = wantedTab.toLowerCase()
    // The same set the screen offers: the programmer's folder AND its work trees, a still unreported run included.
    const listed = listCodeCandidates()
    const tabsHere = [...listed, ...runningTaskTabCandidates(listed)].filter(
      (c) => isProgrammersFolder(resolved.session.workspacePath, c.workspacePath),
    )
    const exact = tabsHere.find((c) => c.sessionId.toLowerCase() === w)
    // A listak ROVID azonositot mutatnak (`3cfe9212`), mert egy teljes UUID-t
    // senki nem gepel at. Ezert a prefix is ervenyes cimzes -- de csak akkor,
    // ha EGYETLEN fulre illik: ket talalatnal a talalgatas rossz fulbe irna.
    const prefix = exact ? [] : tabsHere.filter((c) => c.sessionId.toLowerCase().startsWith(w))
    if (exact) {
      targetSessionId = exact.sessionId
    } else if (prefix.length === 1) {
      targetSessionId = prefix[0]!.sessionId
    } else if (prefix.length > 1) {
      const amb = prefix.map((c) => `${c.sessionId.slice(0, 8)}${c.title ? ` (${c.title})` : ''}`).join(', ')
      return { error: `"${wantedTab}" tobb fulre is illik: ${amb} -- adj meg tobb karaktert`, errorKey: 'cb.err.tab_ambiguous', errorParams: { tab: wantedTab, matches: amb } }
    } else if (tabsHere.length === 0) {
      // A worker meg nem jelentett errol a mappa rol semmit: nem tudjuk, hogy a
      // ful nincs meg, vagy csak nem latunk oda. Ezt a KETTOT nem szabad
      // osszemosni -- de vakon elkuldeni sem, mert a `--resume` egy toredek
      // azonositoval biztosan elbukik, es a hiba a runner harom probaja utan
      // jonne vissza. Teljes UUID-t atengedunk (a CLI sajat hibaja beszedes),
      // toredeket nem.
      if (/^[0-9a-f-]{36}$/i.test(wantedTab)) {
        targetSessionId = wantedTab
      } else {
        return {
          error:
            `nem latok ra a(z) "${resolved.session.project}" projekt beszelgeteseire, ezert a "${wantedTab}" ` +
            `fulet nem tudom feloldani -- fut a Windows worker? (teljes session-UUID-t cimzes nelkul is atengedek)`,
          errorKey: 'cb.err.tab_unresolvable',
          errorParams: { project: resolved.session.project, tab: wantedTab },
        }
      }
    } else {
      const known = tabsHere
        .map((c) => `${c.sessionId.slice(0, 8)}${c.title ? ` (${c.title})` : ''}`)
        .join(', ')
      return {
        error:
          `nincs "${wantedTab.slice(0, 12)}" azonositoju chat ful a(z) "${resolved.session.project}" projektben -- ` +
          `a worker ezeket a beszelgeteseket latja: ${known}`,
        errorKey: 'cb.err.tab_not_found',
        errorParams: { tab: wantedTab.slice(0, 12), project: resolved.session.project, known },
      }
    }
  }

  // "Ne legyen ketszer fent" (kanban 8382d142): megy-e mar munka erre a
  // kartyara? A FUTO masik kiadas megallitja a masodikat; a mar landolt munka
  // csak szol, mert a folytatas jogos; amit nem sikerult megmerni, azt sem
  // hallgatjuk el.
  const verdict = checkCardWork(prompt, { lang: input.lang })
  // A "nincs kituzott session" figyelmeztetes az alapertelmezes: ha a kartya-orseg
  // nem ir felul egy sajat (fontosabb) uzenettel, ez marad -- a kiadas megtortent,
  // csak jelezzuk, hova kerult valojaban.
  let warning: EnqueueWarning | undefined = pinFallback
  if (verdict.kind === 'active') {
    // Ket forrasbol johet: egy masik kod-hid task, VAGY egy agens bejelentett
    // munkaja (uzenetben kiadott feladat). A 2026-09-06-i duplikacio epp a
    // masodik fajta volt, ezert mindketto egyformán szamit.
    const other = verdict.tasks[0]
    const claim = verdict.claims[0]
    const who = other ? (other.requestedBy ?? '?') : (claim ? claim.holder : '?')
    const what = other ? other.id.slice(0, 8) : (claim?.ref ?? String(claim?.id ?? '?'))
    const state = other ? other.status : (claim ? claim.kind : '?')
    const busyParams = {
      card: `#${verdict.card.seq}`,
      title: verdict.card.title,
      task: what,
      status: state,
      project: other ? other.project : '-',
      who,
    }
    if (!input.force) {
      // `error` = ember-olvashato mondat a telepites nyelven (curl/CLI hivo is
      // ezt latja), `errorKey` = ugyanaz a felulet sajat nyelven.
      return {
        error: cardWorkNotice('cb.err.card_busy', busyParams).message,
        errorKey: 'cb.err.card_busy',
        errorParams: busyParams,
      }
    }
    warning = cardWorkNotice('cb.warn.card_forced', { card: `#${verdict.card.seq}`, task: what })
  } else if (verdict.kind === 'landed') {
    warning = cardWorkNotice('cb.warn.card_landed', { card: `#${verdict.card.seq}`, commit: verdict.commits[0]!.hash.slice(0, 8), subject: verdict.commits[0]!.subject })
  } else if (verdict.kind === 'unknown') {
    warning = cardWorkNotice('cb.warn.card_uncheckable', { detail: verdict.detail })
  }

  // #550: tell the sender when the executor's login is exhausted and when it comes back; the task still
  // queues and starts on its own then.
  const heldBy = activeCodeBridgeLimit(sessionSide(resolved.session.workspacePath))
  if (heldBy) {
    const limitNotice = cardWorkNotice(heldBy.estimated ? 'cb.warn.executor_limit_est' : 'cb.warn.executor_limit', {
      project: resolved.session.project,
      until: formatLimitReset(heldBy.resetsAt),
    })
    warning = warning
      ? { ...warning, message: `${warning.message} ${limitNotice.message}`, also: [...(warning.also ?? []), limitNotice] }
      : limitNotice
  }

  const id = randomUUID()
  const now = Date.now()
  getDb()
    .prepare(
      `INSERT INTO code_tasks (id, project, prompt, status, origin, requested_by, chat_id, target_session_id, created_at, card_ref, start_fresh, bot_key)
       VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      resolved.session.project,
      prompt,
      input.origin ?? 'api',
      input.requestedBy ?? null,
      input.chatId ?? null,
      targetSessionId,
      now,
      verdict.refs[0]?.cardId ?? null,
      // #427: a kenyszeritett uj beszelgetes csak cimzes NELKUL ertelmes (cimzett
      // fulnel a cimzes eros). A claim ezt kesobb ugyis a valos ertekre irja.
      input.startFresh && !targetSessionId ? 1 : 0,
      input.botKey ?? null,
    )
  return warning ? { task: getCodeTask(id)!, warning } : { task: getCodeTask(id)! }
}

export function getCodeTask(id: string): CodeTask | null {
  ensureTables()
  const row = getDb().prepare(`SELECT * FROM code_tasks WHERE id = ?`).get(id) as Record<string, unknown> | undefined
  return row ? rowToTask(row) : null
}

/**
 * The Workbench chat task that is still unfinished (queued or running) for one
 * chat session, if any. The chat counts it as "still working": the Workbench
 * shows the running state and queues new messages instead of reporting done.
 */
export function activeWorkbenchTaskForChat(chatId: string): CodeTask | null {
  ensureTables()
  let row: Record<string, unknown> | undefined
  try {
    row = getDb().prepare(
      `SELECT * FROM code_tasks WHERE origin = 'workbench' AND chat_id = ? AND status IN ('queued', 'running')
       ORDER BY created_at DESC LIMIT 1`,
    ).get(chatId) as Record<string, unknown> | undefined
  } catch (e) {
    // A database swapped under the cached `ensured` flag (tests re-open an
    // in-memory DB) has no code_tasks table yet: then no task was ever queued.
    if (e instanceof Error && /no such table: code_tasks/.test(e.message)) return null
    throw e
  }
  return row ? rowToTask(row) : null
}

/** Accepts the short id prefix the notification shows (first 8 chars). */
export function getCodeTaskByPrefix(prefix: string): CodeTask | null {
  ensureTables()
  const clean = prefix.trim().toLowerCase()
  if (!/^[0-9a-f-]{4,36}$/.test(clean)) return null
  const row = getDb()
    .prepare(`SELECT * FROM code_tasks WHERE id LIKE ? ORDER BY created_at DESC LIMIT 1`)
    .get(`${clean}%`) as Record<string, unknown> | undefined
  return row ? rowToTask(row) : null
}

export function listCodeTasks(opts: { project?: string; status?: CodeTaskStatus; limit?: number; promptIncludes?: string; origin?: CodeTaskOrigin; createdAtFrom?: number } = {}): CodeTask[] {
  ensureTables()
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200)
  const where: string[] = []
  const params: unknown[] = []
  if (opts.project) {
    where.push('project = ?')
    params.push(normalizeAlias(opts.project))
  }
  if (opts.status) {
    where.push('status = ?')
    params.push(opts.status)
  }
  // Filters done by SQLite, not after the fact in JS: the verification sweep and the approval cancel used to pull 200 rows
  // (a prompt of several KB each) through rowToTask per pending row only to keep a handful, a 0.7-0.9 s freeze per run.
  if (opts.promptIncludes) {
    where.push('instr(prompt, ?) > 0')
    params.push(opts.promptIncludes)
  }
  if (opts.origin) {
    where.push('origin = ?')
    params.push(opts.origin)
  }
  if (typeof opts.createdAtFrom === 'number') {
    where.push('created_at >= ?')
    params.push(opts.createdAtFrom)
  }
  const sql = `SELECT * FROM code_tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`
  const rows = getDb().prepare(sql).all(...params, limit) as Record<string, unknown>[]
  return rows.map(rowToTask)
}

export function latestCodeTaskForProject(project: string): CodeTask | null {
  const list = listCodeTasks({ project, limit: 1 })
  return list[0] ?? null
}

/** #998 (owner law, TG 7958): what a person typed into any chat starts at once. It never waits behind automatic work
 *  or behind another conversation -- only behind a run that writes into the very same conversation. Typed = a Workbench
 *  chat, a Telegram message, or the dashboard's own code-bridge composer (`requestedBy: 'dashboard'`; the Approvals
 *  page dispatches with the agent's name). Measured 2026-11-28: a chat sat 27 minutes behind queued development
 *  tasks, and Telegram tasks waited 28 minutes in the median. */
const OWNER_MESSAGE_SQL = `(origin IN ('workbench', 'telegram') OR (origin = 'dashboard' AND COALESCE(requested_by, '') = 'dashboard'))`

export function isOwnerMessage(task: { origin: string; requestedBy?: string | null }): boolean {
  return task.origin === 'workbench' || task.origin === 'telegram' || (task.origin === 'dashboard' && task.requestedBy === 'dashboard')
}

/** A typed message nobody took for this long needs one more lane (the idle lane polls every 3 s). */
export const OWNER_LANE_WANTED_MS = 8_000

/** How many typed messages wait although nothing but a free lane is missing: the worker opens one for them. */
export function ownerMessagesWaiting(now = Date.now(), scope = ''): number {
  ensureTables()
  const rows = getDb().prepare(
    `SELECT * FROM code_tasks t WHERE status = 'queued' AND ${OWNER_MESSAGE_SQL} AND created_at <= ?
        AND COALESCE(topic_state, '') NOT IN ('pending', 'asking', 'held')`,
  ).all(now - OWNER_LANE_WANTED_MS) as Record<string, unknown>[]
  return rows.map(rowToTask).filter((t) => {
    const session = getCodeSession(t.project)
    if (!session || session.paused) return false
    // #1005: a worker opens a lane only for messages it may take.
    if (codeWorkerScope(t.project) !== scope) return false
    if (t.origin !== 'workbench' && activeCodeBridgeLimit(sessionSide(session.workspacePath), now)) return false
    return !(t.targetSessionId && conversationInUse(t.project, t.targetSessionId))
  }).length
}

/** Is a running task of the project writing into this conversation right now? */
function conversationInUse(project: string, sessionId: string): boolean {
  return !!getDb().prepare(
    `SELECT 1 FROM code_tasks WHERE project = ? AND status = 'running'
        AND (run_session_id = ? OR (COALESCE(start_fresh, 0) = 0 AND session_id = ?)) LIMIT 1`,
  ).get(project, sessionId, sessionId)
}

/** What stands between a queued task and its start. Boss (TG 2409) got only
 *  "Handed over" and then silence: the task waited behind a 37-minute one. */
export interface CodeTaskQueueAhead {
  /** The task running in the SAME project: one per project runs, so this one waits for it. */
  running: CodeTask | null
  /** Queued tasks of the same project that claimNextCodeTask() takes before this one. */
  ahead: number
  /** Nothing of this project runs, but every live worker is busy with another
   *  project's task (one main-lane worker runs one task at a time, see #433). */
  busyElsewhere: CodeTask | null
}

/** Counted exactly the way claimNextCodeTask() picks: oldest first, a tie in
 *  created_at broken by insertion order (rowid). Comparing created_at alone
 *  told the head of the queue that a task enqueued in the same millisecond
 *  was waiting AHEAD of it. null = no such task. */
export function codeTaskQueueAhead(taskId: string, now = Date.now()): CodeTaskQueueAhead | null {
  ensureTables()
  const db = getDb()
  const me = db.prepare(`SELECT rowid AS rid, * FROM code_tasks WHERE id = ?`).get(taskId) as Record<string, unknown> | undefined
  if (!me) return null
  const none: CodeTaskQueueAhead = { running: null, ahead: 0, busyElsewhere: null }
  // Already claimed (the worker can take it before the receipt is phrased) or finished.
  if (me['status'] !== 'queued') return none
  const project = me['project'] as string
  const createdAt = me['created_at'] as number
  const chatLane = chatLaneAlive(now, codeWorkerScope(project))
  const typed = isOwnerMessage(rowToTask(me))
  const sameQueue = typed ? OWNER_MESSAGE_SQL : `NOT ${OWNER_MESSAGE_SQL}`
  // A typed message is held back by its own conversation only; automatic work by the project's.
  const target = typed ? (me['target_session_id'] as string | null) : null
  const runningRow = (typed
    ? target && db
      .prepare(`SELECT * FROM code_tasks WHERE project = ? AND status = 'running' AND (run_session_id = ? OR session_id = ?) ORDER BY started_at LIMIT 1`)
      .get(project, target, target)
    : db
      .prepare(`SELECT * FROM code_tasks WHERE project = ? AND status = 'running' AND ${sameQueue} ORDER BY started_at LIMIT 1`)
      .get(project)) as Record<string, unknown> | null | undefined
  const ahead = Number((db
    .prepare(
      `SELECT COUNT(*) AS n FROM code_tasks
        WHERE project = ? AND status = 'queued' AND ${sameQueue} AND (created_at < ? OR (created_at = ? AND rowid < ?))`,
    )
    .get(project, createdAt, createdAt, me['rid']) as { n: number }).n)
  if (runningRow) return { running: rowToTask(runningRow), ahead, busyElsewhere: null }

  // A typed message with a live chat lane waits for nothing: a lane takes it, or one more opens.
  if (typed && chatLane) return { ...none, ahead }
  // Main-lane tasks a worker is actually running (live lease = it heartbeats).
  const busy = (db
    .prepare(
      `SELECT * FROM code_tasks WHERE status = 'running' AND lease_expires_at > ? ${chatLane ? `AND NOT ${OWNER_MESSAGE_SQL}` : ''}
        ORDER BY started_at`,
    )
    .all(now) as Record<string, unknown>[]).map(rowToTask)
  const busyHosts = new Set(busy.map((t) => t.host))
  const liveHosts = codeWorkersFor(project).filter((w) => now - w.lastSeenAt <= WORKER_STALE_MS).map((w) => w.host)
  // #998: no chat lane, so a typed message needs a free worker. One that is running this
  // project's task does hold it back.
  const sameProject = typed ? busy.find((t) => t.project === project) : undefined
  if (sameProject && !liveHosts.some((h) => !busyHosts.has(h))) return { running: sameProject, ahead, busyElsewhere: null }
  // A free live worker takes this task next; no live worker at all is a
  // stopped worker, not "busy with another project".
  if (liveHosts.length === 0 || liveHosts.some((h) => !busyHosts.has(h))) return { ...none, ahead }
  return { running: null, ahead, busyElsewhere: busy.find((t) => liveHosts.includes(t.host ?? '')) ?? null }
}

/** Why the OLDEST queued task of a project has not started (#812, Boss TG 4492: "mire vár?"). The kinds follow the
 *  order claimNextCodeTask() skips a task, so the answer is the first thing that really holds it back. */
export type CodeTaskWaitKind =
  | 'topic' // a Telegram message waits for the topic decision / the owner's answer
  | 'no_session' // the project has no mapped VS Code session yet
  | 'limit' // the executor's login is exhausted, the task keeps its place
  | 'same_project' // another task of the SAME project runs
  | 'busy_elsewhere' // the single main-lane worker runs another project's task
  | 'no_worker' // no worker is online to take it
  | 'starting' // nothing holds it: the next worker poll takes it

export interface CodeTaskWaitReason {
  kind: CodeTaskWaitKind
  /** Queued tasks of the project in total. */
  queued: number
  /** Minutes the oldest one has been waiting. */
  waitedMin: number
  /** busy_elsewhere / same_project: the project whose task is running. */
  project?: string
}

export function codeProjectWaitReason(project: string, now = Date.now()): CodeTaskWaitReason | null {
  ensureTables()
  const db = getDb()
  const rows = db
    .prepare(`SELECT * FROM code_tasks WHERE project = ? AND status = 'queued' ORDER BY created_at, rowid`)
    .all(project) as Record<string, unknown>[]
  const oldest = rows[0]
  if (!oldest) return null
  const task = rowToTask(oldest)
  const base = { queued: rows.length, waitedMin: Math.max(0, Math.floor((now - task.createdAt) / 60000)) }
  if (task.topicState === 'pending' || task.topicState === 'asking' || task.topicState === 'held') return { kind: 'topic', ...base }
  const session = getCodeSession(project)
  if (!session) return { kind: 'no_session', ...base }
  if (task.origin !== 'workbench' && activeCodeBridgeLimit(sessionSide(session.workspacePath), now)) return { kind: 'limit', ...base }
  const ahead = codeTaskQueueAhead(task.id, now)
  if (ahead?.running) return { kind: 'same_project', project: ahead.running.project, ...base }
  if (ahead?.busyElsewhere) return { kind: 'busy_elsewhere', project: ahead.busyElsewhere.project, ...base }
  const alive = codeProjectWorkerOnline(project, now)
  return { kind: alive ? 'starting' : 'no_worker', ...base }
}

/**
 * Hand the oldest RUNNABLE queued task to a worker.
 *
 * The session id is stamped HERE, not at enqueue time: the mapping may have been
 * repinned while the task waited, and the truth that matters is "which session
 * was current when the work actually started".
 *
 * A task whose project currently has no mapping is SKIPPED, not failed: the
 * worker re-publishes discovery every 60s, so right after a dashboard restart
 * (or before the worker's first report) the map is legitimately empty for a
 * moment, and failing a task there would punish the queue for a startup race.
 * Skipping also keeps a single orphan off the head of the queue -- otherwise one
 * unmappable task would stall every runnable one behind it. Orphans that stay
 * orphans are failed (and announced) by failOrphanedCodeTasks() below.
 */
/**
 * A tema-dontes (kartya 2741d289, #252) ELO adatforrasai. Kulon fuggveny, hogy a
 * dontes maga tesztelheto maradjon adatbazis nelkul.
 */
/** #598: a card in one of these columns still has work to do; `waiting` (the agent finished) and `done` do not. */
const OPEN_WORK_STATUSES = new Set(['planned', 'in_progress', 'testing'])

/** #598: a classifier that never answers must not strand a message; after this the task is claimable again. */
const TOPIC_PENDING_MAX_MS = 5 * 60 * 1000
/** #602: how long an unanswered "which topic?" question holds the message before it falls back to continuing. */
const TOPIC_ASK_MAX_MS = 15 * 60 * 1000

/** What a plain Telegram message is compared with: the project's open card, or (#602) its latest finished chat. */
export interface OpenTopicCard {
  ref: string
  seq: number | null
  title: string
  description: string | null
  /** #602: set when the anchor is a previous chat (not a card): the session a related message continues in. */
  chatSessionId?: string
}

/** #602: without an open card, a short follow-up ("Jo, a javaslataid elfogadva") still belongs to the chat the project
 *  just had. Only a Telegram task that FINISHED within this window counts. */
const PREVIOUS_CHAT_WINDOW_MS = 6 * 60 * 60 * 1000

export function previousChatForProject(project: string, excludeTaskId: string, now = Date.now()): OpenTopicCard | null {
  ensureTables()
  const row = getDb()
    .prepare(
      `SELECT id, prompt, result, summary, session_id, run_session_id FROM code_tasks
        WHERE project = ? AND id != ? AND origin = 'telegram' AND status = 'done' AND finished_at >= ?
        ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
    )
    .get(project, excludeTaskId, now - PREVIOUS_CHAT_WINDOW_MS) as
    { id: string; prompt: string; result: string | null; summary: string | null; session_id: string | null; run_session_id: string | null } | undefined
  const sessionId = row?.run_session_id || row?.session_id
  if (!row || !sessionId) return null
  return {
    ref: row.id,
    seq: null,
    title: row.prompt.slice(0, 600),
    description: (row.result || row.summary || '').slice(0, 1500),
    chatSessionId: sessionId,
  }
}

/** #598: the project's open card (same rule the claim uses), with the text the classifier needs. */
export function openTopicCardForProject(project: string, excludeTaskId: string): OpenTopicCard | null {
  ensureTables()
  const ref = liveTopicSessionDeps({} as CodeSession).openCardRefForProject?.(project, excludeTaskId) ?? null
  if (!ref) return null
  const card = resolveCardRefToCard(ref)
  return card ? { ref, seq: card.seq ?? null, title: card.title, description: card.description } : null
}

/** #598: park a freshly enqueued Telegram task until the classifier has decided. */
export function markTopicPending(taskId: string, now = Date.now()): void {
  ensureTables()
  getDb().prepare(`UPDATE code_tasks SET topic_state = 'pending', topic_at = ? WHERE id = ? AND status = 'queued'`).run(now, taskId)
}

/** #598: apply the classifier's verdict. `related` (also the failure default) continues the open card's chat;
 *  `unrelated` holds the task until that card's work is finished. Only acts on a still-pending task. */
/** #602: the classifier was unsure -> the message waits ('asking') until the owner answers which topic it belongs to. */
export function markTopicAsking(taskId: string, card: OpenTopicCard, now = Date.now()): void {
  ensureTables()
  const anchor = card.chatSessionId ? `session:${card.chatSessionId}` : card.ref
  getDb().prepare(`UPDATE code_tasks SET topic_state = 'asking', hold_card = ?, topic_at = ? WHERE id = ? AND topic_state = 'pending'`).run(anchor, now, taskId)
}

/** The project's newest message still waiting for the owner's topic answer. */
export function askingTaskForProject(project: string, now = Date.now()): string | null {
  ensureTables()
  const row = getDb()
    .prepare(`SELECT id FROM code_tasks WHERE project = ? AND status = 'queued' AND topic_state = 'asking' AND topic_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(project, now - TOPIC_ASK_MAX_MS) as { id: string } | undefined
  return row?.id ?? null
}

export function answerTopicQuestion(taskId: string, verdict: 'related' | 'unrelated'): boolean {
  ensureTables()
  const db = getDb()
  const row = db.prepare(`SELECT hold_card FROM code_tasks WHERE id = ? AND topic_state = 'asking'`).get(taskId) as { hold_card: string | null } | undefined
  if (!row?.hold_card) return false
  const anchor = row.hold_card
  let res
  if (anchor.startsWith('session:')) {
    res = verdict === 'related'
      ? db.prepare(`UPDATE code_tasks SET topic_state = NULL, target_session_id = ? WHERE id = ? AND topic_state = 'asking'`).run(anchor.slice(8), taskId)
      : db.prepare(`UPDATE code_tasks SET topic_state = 'fresh' WHERE id = ? AND topic_state = 'asking'`).run(taskId)
  } else {
    res = verdict === 'related'
      ? db.prepare(`UPDATE code_tasks SET topic_state = NULL, card_ref = ? WHERE id = ? AND topic_state = 'asking'`).run(anchor, taskId)
      : db.prepare(`UPDATE code_tasks SET topic_state = 'held' WHERE id = ? AND topic_state = 'asking'`).run(taskId)
  }
  return res.changes > 0
}

export function resolveTopicCheck(taskId: string, verdict: 'related' | 'unrelated', card: OpenTopicCard): boolean {
  ensureTables()
  const db = getDb()
  let res
  if (card.chatSessionId) {
    // #602: the anchor is a previous chat. Related -> continue in that very session; unrelated -> a normal fresh chat.
    res = verdict === 'related'
      ? db.prepare(`UPDATE code_tasks SET topic_state = NULL, target_session_id = ? WHERE id = ? AND topic_state = 'pending' AND (target_session_id IS NULL OR target_session_id = '')`).run(card.chatSessionId, taskId)
      : db.prepare(`UPDATE code_tasks SET topic_state = 'fresh' WHERE id = ? AND topic_state = 'pending'`).run(taskId)
  } else {
    res = verdict === 'related'
      ? db.prepare(`UPDATE code_tasks SET topic_state = NULL, card_ref = ? WHERE id = ? AND topic_state = 'pending'`).run(card.ref, taskId)
      : db.prepare(`UPDATE code_tasks SET topic_state = 'held', hold_card = ? WHERE id = ? AND topic_state = 'pending'`).run(card.ref, taskId)
  }
  return res.changes > 0
}

function liveTopicSessionDeps(session: CodeSession): TopicSessionDeps {
  return {
    priorSessionsForCard: (cardRef, project, excludeTaskId) => {
      const rows = getDb()
        .prepare(
          `SELECT session_id FROM code_tasks
            WHERE card_ref = ? AND project = ? AND id != ?
              AND session_id IS NOT NULL AND session_id != ''
              AND (start_fresh = 1 OR (target_session_id IS NOT NULL AND target_session_id != ''))
            ORDER BY created_at DESC
            LIMIT 20`,
        )
        .all(cardRef, project, excludeTaskId) as { session_id: string }[]
      const seen = new Set<string>()
      const out: string[] = []
      for (const r of rows) {
        if (seen.has(r.session_id)) continue
        seen.add(r.session_id)
        out.push(r.session_id)
      }
      return out
    },
    openCardRefForProject: (project, excludeTaskId) => {
      // #598: the card of the project's latest card-bound task, while that card's work is still open.
      const rows = getDb()
        .prepare(
          `SELECT card_ref FROM code_tasks
            WHERE project = ? AND id != ? AND card_ref IS NOT NULL AND card_ref != ''
            ORDER BY created_at DESC
            LIMIT 1`,
        )
        .all(project, excludeTaskId) as { card_ref: string }[]
      const ref = rows[0]?.card_ref
      if (!ref) return null
      const card = resolveCardRefToCard(ref)
      return card && OPEN_WORK_STATUSES.has(card.status) && !card.archived_at ? ref : null
    },
    wasClosed: (cardRef, sessionId) => {
      // A tablat a code-session-close-notice.ts hozza letre az ELSO zaro
      // uzenetnel. Ha meg nincs, az nem "nem latok oda", hanem a kimondhato
      // teny, hogy meg egyetlen lezaras sem tortent -- ezert `false`.
      try {
        return !!getDb()
          .prepare('SELECT 1 FROM code_session_close_notices WHERE card_id = ? AND session_id = ?')
          .get(cardRef, sessionId)
      } catch {
        return false
      }
    },
    sessionVisible: (sessionId): SessionVisibility => {
      // A projekt BEKOTOTT sora az adatbazisban all, tehat az ujrainditast is
      // tulelli: ha a tema-szal EPP ez, akkor biztosan letezik.
      if (session.sessionId === sessionId) return 'yes'
      const here = listCodeCandidates().filter(
        (c) => isProgrammersFolder(session.workspacePath, c.workspacePath),
      )
      // URES LISTA = NEM LATUNK ODA, nem "nincs ilyen szal": a jeloltlista a
      // memoriaban el, es minden vezerlopult-ujrainditas kiuriti (amig a worker
      // ujra nem jelent). Ezt a kettot osszemosni pont az a hiba lenne, amit a
      // #255 javitott a kvota-blokknal.
      if (here.length === 0) return 'unknown'
      return here.some((c) => c.sessionId === sessionId) ? 'yes' : 'no'
    },
  }
}

/** #433: the chat lane. One Windows worker runs one task at a time, so a
 *  Workbench chat message waited behind a long development task (measured
 *  2026-09-30: a chat queued 42 minutes behind a 24-minute task of ANOTHER
 *  project, so the per-project busy rule was not the cause). A second worker
 *  process claims with lane 'chat' and only ever takes `origin = 'workbench'`
 *  tasks. While that lane is alive the main lane leaves those tasks to it; when
 *  the lane is silent for CHAT_LANE_ALIVE_MS the main lane takes them again, so
 *  a dead chat process can never strand a chat message. In memory on purpose:
 *  the lane claims every few seconds, so a restart refills it at once. */
export type CodeClaimLane = 'chat'
export const CHAT_LANE_ALIVE_MS = 30_000
/** Keyed by worker scope (#1005): '' = the shared worker, else the project its own worker serves. */
const chatLaneSeenAt = new Map<string, number>()

export function noteChatLaneSeen(now = Date.now(), scope = ''): void {
  chatLaneSeenAt.set(scope, now)
}

export function chatLaneAlive(now = Date.now(), scope = ''): boolean {
  const at = chatLaneSeenAt.get(scope) ?? 0
  return at > 0 && now - at <= CHAT_LANE_ALIVE_MS
}

/** #602: a timed-out topic check defaults to "continue": point the task at the previous chat's session. */
function continueInPreviousChat(task: CodeTask, sessionId: string | undefined | null): void {
  if (!sessionId) return
  getDb().prepare(`UPDATE code_tasks SET target_session_id = ? WHERE id = ? AND (target_session_id IS NULL OR target_session_id = '')`).run(sessionId, task.id)
  task.targetSessionId = sessionId
}

/** Test hook: forget the chat lane's liveness. */
export function resetChatLaneForTest(): void {
  chatLaneSeenAt.clear()
}

/** Log the wake-phase hold once per window, not on every claim poll. */
let lastWakeHoldLogAt: number | null = null

export function claimNextCodeTask(host: string, now = Date.now(), lane?: CodeClaimLane, workerProject?: string | null): CodeTask | null {
  ensureTables()
  const db = getDb()
  const scope = workerProject ? normalizeAlias(workerProject) : ''
  if (lane === 'chat') noteChatLaneSeen(now, scope)
  // chat lanes: typed messages only. main lane: everything, except a typed message
  // a live chat lane is about to take -- one that waited OWNER_LANE_WANTED_MS (every
  // lane busy) goes to whoever asks first.
  const originFilter = lane === 'chat'
    ? `AND ${OWNER_MESSAGE_SQL}`
    : chatLaneAlive(now, scope) ? `AND (NOT ${OWNER_MESSAGE_SQL} OR created_at <= ${Math.floor(now - OWNER_LANE_WANTED_MS)})` : ''
  // #1005: a project worker takes only its own project, and only while that project asks for one; the shared
  // worker takes everything else. In SQL, so tasks of a stopped project worker cannot fill the LIMIT below.
  const ownWorkerProjects = listCodeProjectSettings().filter((s) => s.ownWorker).map((s) => s.project)
  if (scope && !ownWorkerProjects.includes(scope)) return null
  const scopeArgs = scope ? [scope] : ownWorkerProjects
  const scopeFilter = scope
    ? 'AND project = ?'
    : ownWorkerProjects.length ? `AND project NOT IN (${ownWorkerProjects.map(() => '?').join(', ')})` : ''
  const claim = db.transaction((): CodeTask | null => {
    // Typed messages first; then oldest first, rowid breaking a created_at tie in
    // insertion order -- the order the Telegram receipt promises (codeTaskQueueAhead).
    const rows = db
      .prepare(`SELECT * FROM code_tasks WHERE status = 'queued' ${originFilter} ${scopeFilter} ORDER BY ${OWNER_MESSAGE_SQL} DESC, created_at, rowid LIMIT 50`)
      .all(...scopeArgs) as Record<string, unknown>[]

    // One running AUTOMATIC task per project, enforced here rather than by
    // trusting the worker to be a singleton: two `claude --resume` processes on
    // the SAME session id interleave their turns in one transcript, which is
    // exactly the corruption this bridge must not cause. A second worker (or a
    // restarted one racing the old process) therefore gets the next project's
    // task. A typed message (#998) skips this rule; the conversation itself is
    // checked below for every task.
    const automaticBusy = db.prepare(`SELECT 1 FROM code_tasks WHERE project = ? AND status = 'running' AND NOT ${OWNER_MESSAGE_SQL} LIMIT 1`)

    for (const row of rows) {
      const task = rowToTask(row)
      if (!isOwnerMessage(task) && automaticBusy.get(task.project)) continue
      // #598: an unclassified or held Telegram message does not go out yet.
      if (task.topicState === 'pending') {
        if (now - ((row['topic_at'] as number | null) ?? 0) < TOPIC_PENDING_MAX_MS) continue
        // The classifier never answered: fall back to the safe default (continue the open work).
        db.prepare(`UPDATE code_tasks SET topic_state = NULL WHERE id = ?`).run(task.id)
        task.topicState = null
        // #602: with no open card the work to continue is the previous chat, not a fresh empty one.
        if (!task.cardRef && !task.targetSessionId && !openTopicCardForProject(task.project, task.id)) {
          continueInPreviousChat(task, previousChatForProject(task.project, task.id, now)?.chatSessionId)
        }
      } else if (task.topicState === 'asking') {
        if (now - ((row['topic_at'] as number | null) ?? 0) < TOPIC_ASK_MAX_MS) continue
        // No answer from the owner: the safe default, continue the open work.
        db.prepare(`UPDATE code_tasks SET topic_state = NULL WHERE id = ?`).run(task.id)
        task.topicState = null
        // #602: a question about a previous chat (hold_card = 'session:<id>') defaults to that same chat.
        if (task.holdCard?.startsWith('session:') && !task.targetSessionId) {
          continueInPreviousChat(task, task.holdCard.slice(8))
        }
      } else if (task.topicState === 'held') {
        const holdCard = task.holdCard ? resolveCardRefToCard(task.holdCard) : undefined
        if (holdCard && OPEN_WORK_STATUSES.has(holdCard.status) && !holdCard.archived_at) continue
        db.prepare(`UPDATE code_tasks SET topic_state = 'fresh' WHERE id = ?`).run(task.id)
        task.topicState = 'fresh'
      }
      const session = getCodeSession(task.project)
      if (!session) continue
      // #923: a paused project keeps its queued tasks and lets every other project's task go out.
      if (session.paused) continue
      // #799: the first minutes of a 5h window may spend only WAKE_PHASE_CEILING_PCT on NEW automatic work.
      // Boss's own messages (telegram, workbench) are exempt. The reading is the main account's, so only the
      // WSL-side sessions (the main account's VS Code) are held by it; no fresh reading = nothing is held.
      if (!isOwnerMessage(task) && sessionSide(session.workspacePath) === 'wsl') {
        const wake = currentWakePhase(MAIN_AGENT_ID, now)
        if (wakePhaseHoldsOrigin(task.origin, wake)) {
          if (lastWakeHoldLogAt !== wake.openedAt) {
            lastWakeHoldLogAt = wake.openedAt
            logger.info({ task: task.id, origin: task.origin, usedPct: wake.usedPct, phaseEndsAt: wake.phaseEndsAt }, 'code-bridge: wake-phase ceiling reached, new automatic work waits for the phase to end (#799)')
          }
          continue
        }
      }
      // #550: the executor's login is exhausted -- the task keeps its place in the queue and goes out when the
      // limit lifts. (A Workbench chat task is not held: its chat continues on another account by itself.)
      if (task.origin !== 'workbench') {
        const held = activeCodeBridgeLimit(sessionSide(session.workspacePath), now)
        // A noted limit is a memory of one failed run, not a measurement of the login: every LIMIT_RETRY_MS one
        // task goes out as the probe (noted_at is bumped so the next one waits). A probe that hits the limit
        // again refreshes the note; one that succeeds clears it (completeCodeTaskDetailed).
        if (held) {
          if (now - held.notedAt < LIMIT_RETRY_MS) continue
          db.prepare(`UPDATE code_bridge_limits SET noted_at = ? WHERE side = ?`).run(now, held.side)
        }
      }

      // Kartya 2741d289 (#252): TEMA-ALAPU ujrahasznalas. Boss dontese
      // (2026-09-11, uzenet 821) szerint a "ugyanaz a tema"-t a KANBAN KARTYA
      // AZONOSITOJA donti el, kartya nelkul pedig MINDIG uj beszelgetes indul.
      // A dontes maga mellekhatas-mentesen a code-topic-session.ts-ben el.
      // #427: a Jovahagyasokbol kiadott ellenorzes/javitas KIFEJEZETTEN uj
      // beszelgetest kap (az enqueue start_fresh=1-et irt). Ilyenkor a
      // tema-folytatast at is ugorjuk -- az ellenor/javito ne lassa a fejleszto
      // korabbi gondolatmenetet, es ne egyen ra tokent. Cimzett fulnel nincs
      // forced-fresh (a cimzes eros), ezert a `!task.targetSessionId` feltetel.
      const forcedFresh = Boolean(task.startFresh) && !task.targetSessionId
      const topicDeps = liveTopicSessionDeps(session)
      // #598 (Boss TG 3272): a plain Telegram message ("folytasd") carries no card, so it used to open a fresh chat
      // that lost the context. While the project's last card-bound work is still open it continues THAT work.
      const inheritedCardRef = !forcedFresh && !task.cardRef && !task.targetSessionId && task.origin === 'telegram' && task.topicState !== 'fresh'
        ? topicDeps.openCardRefForProject?.(task.project, task.id) ?? null
        : null
      const topicCardRef = task.cardRef || inheritedCardRef
      const topic = forcedFresh
        ? null
        : decideTopicSession(
          { cardRef: topicCardRef, project: task.project, taskId: task.id },
          topicDeps,
        )
      if (inheritedCardRef && topic && topic.kind === 'reuse') {
        db.prepare(`UPDATE code_tasks SET card_ref = ? WHERE id = ?`).run(inheritedCardRef, task.id)
      }
      if (topic && topic.kind === 'fresh' && topic.why === 'cannot_see') {
        // A NULLA KET DOLGOT JELENT: nem azt mondjuk ki, hogy a szal nincs meg,
        // hanem azt, hogy nem lattunk oda -- es uj beszelgetest nyitunk, mert az
        // sosem rossz cimzett. Ez a sor az egyetlen nyoma, ezert kimondja.
        logger.warn(
          { task: task.id, project: task.project, card: task.cardRef },
          'code-bridge: nem latok ra a projekt beszelgeteseire, ezert a tema-folytatas helyett uj beszelgetes indul',
        )
      }
      // A megcimzett ful ERŐSEBB mindennel: aki egy konkret fulet valasztott,
      // annak a feladata nem csuszhat at sem a tema-folytatasba, sem abba, ami
      // kozben a legfrissebb lett.
      // #1043 (Boss TG 11304, "A"): the dashboard composer is a conversation. A message without a chosen tab, card topic
      // or "new conversation" continues what the previous such message ran in -- only a conversation Marveen itself
      // started, never a tab the owner opened by hand (#252).
      const continued = !forcedFresh && !task.targetSessionId && !(topic && topic.kind === 'reuse') ? composerConversation(task, session.workspacePath, now) : null
      const runIn = task.targetSessionId ?? continued ?? (topic && topic.kind === 'reuse' ? topic.sessionId : session.sessionId)
      // Kartya 032aa826 ota: cimzes NELKUL a projekt "aktualis" beszelgetese a
      // felderites altal legutobb latott ful -- ez lehet olyan is, amit a tulaj
      // EPP KEZZEL hasznal (pl. MetaTrader programozas), es a dispatch
      // belezavarna. A #252 ota ezt a `marvinOwned` jeloles MAR NEM oldja fel:
      // ahhoz, hogy ne friss beszelgetes induljon, TEMA-egyezes kell (ugyanaz a
      // kartya, meg nem lezart, meg lathato szalban). Kulonben a worker friss,
      // ures beszelgetest indit (lasd marvin-code-worker.ps1 Invoke-CodeTask).
      const startFresh = !task.targetSessionId && !continued && (forcedFresh || topic === null || topic.kind !== 'reuse')
      if (!startFresh && runIn && conversationInUse(task.project, runIn)) continue
      db.prepare(
        `UPDATE code_tasks
           SET status = 'running', host = ?, session_id = ?, workspace_path = ?,
               start_fresh = ?, run_session_id = NULL, started_at = COALESCE(started_at, ?), attempts = attempts + 1, lease_expires_at = ?
         WHERE id = ?`,
      ).run(host, runIn, session.workspacePath, startFresh ? 1 : 0, now, now + LEASE_MS, task.id)
      return getCodeTask(task.id)
    }
    return null
  })
  const claimed = claim()
  // Kanban #325: a task most lepett 'queued' -> 'running'. Ha van cardRef-je es a
  // hivatkozott kartya meg 'planned', lepjen 'in_progress'-be, hogy a tabla a
  // valosagot mutassa. A tranzakcion KIVUL fut, hogy a kartya-iras semmikeppen ne
  // tudja megbuktatni a mar megtortent (es visszaadott) task-claim-et.
  if (claimed) promoteCardOnClaim(claimed.cardRef, claimed.id)
  return claimed
}

/**
 * Kanban #325: amikor egy kod-hid feladat elindul es van cardRef-je, a
 * hivatkozott kanban kartya -- HA 'planned' -- lepjen 'in_progress'-be, egy rovid
 * gepi kommenttel (hogy legyen nyom, ki es mi mozgatta).
 *
 * Szigoruan FORWARD-ONLY: mast (in_progress/waiting/testing/done) SOHA nem
 * mozgatunk. Kulonosen a 'waiting'-et nem: az szandekos, es a kimozgatasa
 * visszavonna a tulaj fuggo jovahagyasat.
 *
 * Fresh-install-safe: ures/ismeretlen cardRef eseten CSENDBEN tovabb (a nulla itt
 * "nem lattam oda / nincs ilyen kartya", nem hiba). Best-effort: sosem dob, hogy a
 * task-claim-et ne buktassa.
 */
export function promoteCardOnClaim(cardRef: string | null, taskId: string): void {
  try {
    if (!cardRef) return
    const card = resolveCardRefToCard(cardRef)
    if (!card) return
    if (card.status !== 'planned') return
    moveKanbanCard(card.id, 'in_progress', card.sort_order, 'code-bridge')
    addKanbanComment(
      card.id,
      'code-bridge',
      `Auto: kod-hid feladat elindult (task ${taskId}) -> a kartya 'planned' -> 'in_progress'.`,
    )
  } catch (err) {
    // A kartya-leptetes kenyelmi nyom, nem a claim resze: ha barmi elromlik,
    // csak naplozunk, a task ettol fuggetlenul fut tovabb.
    logger.warn(
      { err, cardRef, task: taskId },
      "code-bridge: a kartya auto-leptetese ('planned' -> 'in_progress') nem sikerult; a task-claim ettol fuggetlenul all",
    )
  }
}

/**
 * A card_ref SZABAD SZOVEG: lehet 8 jegyu (vagy hosszabb) hexa kartya-id, vagy
 * sorszam-alaku ('#325' / '325'). Ez a feloldas mindkettot kezeli; ismeretlen
 * eseten undefined (a hivo csendben tovabb).
 */
function resolveCardRefToCard(cardRef: string): KanbanCard | undefined {
  const ref = cardRef.trim()
  if (!ref) return undefined
  const findBySeq = (seq: number): KanbanCard | undefined =>
    listKanbanCards().find((c) => c.seq === seq)
  // '#325' -> egyertelmuen sorszam.
  const hashMatch = ref.match(/^#(\d+)$/)
  if (hashMatch) return findBySeq(Number(hashMatch[1]))
  // A tipikus eset: a card_ref maga a kartya id-je.
  const byId = getKanbanCard(ref)
  if (byId) return byId
  // '#' nelkuli tiszta szam -> sorszam (ha id-kent nem oldodott fel).
  if (/^\d+$/.test(ref)) return findBySeq(Number(ref))
  return undefined
}

/** How long a queued task may wait for its project's session to (re)appear
 *  before it is failed. Longer than the worker's 60s discovery interval, so a
 *  restart on either side is not mistaken for a lost mapping. */
export const ORPHAN_GRACE_MS = 3 * 60 * 1000

/**
 * Fail queued tasks whose project has had no registered session for longer than
 * the grace period, and return them so the caller can notify. Without this a
 * task addressed to a session that never comes back would sit in the queue
 * forever and the owner would simply never hear about it.
 */
export function failOrphanedCodeTasks(now = Date.now(), graceMs = ORPHAN_GRACE_MS): CodeTask[] {
  ensureTables()
  const db = getDb()
  const rows = db
    .prepare(`SELECT * FROM code_tasks WHERE status = 'queued' AND created_at < ?`)
    .all(now - graceMs) as Record<string, unknown>[]
  const failed: CodeTask[] = []
  for (const row of rows) {
    const task = rowToTask(row)
    if (getCodeSession(task.project)) continue
    db.prepare(
      `UPDATE code_tasks SET status = 'error', error = ?, finished_at = ? WHERE id = ?`,
    ).run(`project "${task.project}" has no registered session any more`, now, task.id)
    const updated = getCodeTask(task.id)
    if (updated) failed.push(updated)
  }
  return failed
}

export function heartbeatCodeTask(id: string, host: string, now = Date.now(), runSessionId?: string | null): boolean {
  ensureTables()
  // A worker a heartbeatben mondja meg, melyik beszelgetesben fut (kartya
  // 15e9476a). Ervenytelen/hianyzo ertek a meglevot nem irja felul.
  const rsid = typeof runSessionId === 'string' && RUN_SESSION_ID_RE.test(runSessionId.trim()) ? runSessionId.trim() : null
  const info = getDb()
    .prepare(`UPDATE code_tasks SET lease_expires_at = ?, run_session_id = COALESCE(?, run_session_id) WHERE id = ? AND status = 'running' AND host = ?`)
    .run(now + LEASE_MS, rsid, id, host)
  return info.changes > 0
}

/** The RUNNING task whose fresh conversation this is (`run_session_id`), or
 *  null. Used by the conversation view while the worker is busy: its loop is
 *  blocked inside the task, so the fresh tab is not reported until the task
 *  ends -- but the task itself already knows which conversation it runs in. */
export function findRunningTaskByRunSession(sessionId: string): { id: string; project: string; workspacePath: string | null } | null {
  const sid = (sessionId || '').trim()
  if (!RUN_SESSION_ID_RE.test(sid)) return null
  ensureTables()
  const row = getDb()
    .prepare(`SELECT id, project, workspace_path FROM code_tasks WHERE run_session_id = ? AND status = 'running' LIMIT 1`)
    .get(sid) as Record<string, unknown> | undefined
  if (!row) return null
  return {
    id: String(row['id']),
    project: String(row['project']),
    workspacePath: row['workspace_path'] == null ? null : String(row['workspace_path']),
  }
}

export interface CompleteInput {
  ok: boolean
  result?: string | null
  error?: string | null
  costUsd?: number | null
  durationMs?: number | null
  numTurns?: number | null
}

/**
 * What happened to a result that arrived for a task nobody is waiting for any
 * more. The worker cannot be interrupted mid-run (the CLI has no remote stop),
 * so a result for a CANCELLED or already-finished task is normal traffic, not a
 * fault -- but it must not overwrite the outcome the owner already saw.
 */
export type LateResultOutcome = 'accepted' | 'cancelled' | 'already-final' | 'foreign-host' | 'limit-requeued'

// ---- #550: the executor's limit ------------------------------------------

/** How long a limit whose sentence names no reset moment holds the queue. Short on purpose: the next
 *  task then tests the limit itself, and a still-exhausted login simply sends it back (one cheap round). */
export const LIMIT_RETRY_MS = 30 * 60 * 1000
/** A named reset further out than this is a misread, not a limit (the weekly window is the longest). */
const LIMIT_MAX_HOLD_MS = 8 * 24 * 3600 * 1000
/** A long answer that merely quotes a limit sentence is not a limit. */
const LIMIT_SENTENCE_MAX_CHARS = 400

export interface CodeBridgeLimit {
  side: CodeSessionSide
  /** When the hold ends (epoch ms): the sentence's own reset moment, or `noted + LIMIT_RETRY_MS`. */
  resetsAt: number
  notedAt: number
  /** True when the sentence named no reset moment and `resetsAt` is only the retry time. */
  estimated: boolean
  taskId: string | null
  sentence: string | null
}

/** The limit sentence of a finished run, or null. Looks at the error and at the result text: the CLI reports
 *  its limit as either (kanban #434). */
export function codeTaskLimitSentence(input: { ok?: boolean; result?: string | null; error?: string | null }): string | null {
  for (const raw of [input.error, input.result]) {
    const text = (raw ?? '').trim()
    if (text && text.length <= LIMIT_SENTENCE_MAX_CHARS && isCodeUsageLimitMessage(text)) return text
  }
  return null
}

export function codeTaskSide(task: Pick<CodeTask, 'project' | 'workspacePath'>): CodeSessionSide {
  return sessionSide(task.workspacePath ?? getCodeSession(task.project)?.workspacePath)
}

// ---- the login an executor side runs under -------------------------------

/** The Windows worker reports its login with every claim; the WSL side is read from this machine's own
 *  Claude config (the WSL `claude` the worker starts through wsl.exe uses it). */
const workerLogins = new Map<CodeSessionSide, string>()
let loginReader: (side: CodeSessionSide) => string | null = defaultLoginReader

export function noteWorkerLogin(side: CodeSessionSide, email: unknown): void {
  const v = typeof email === 'string' ? email.trim().toLowerCase() : ''
  if (v && v.length <= 200) workerLogins.set(side, v)
}

function defaultLoginReader(side: CodeSessionSide): string | null {
  if (side === 'windows') return workerLogins.get('windows') ?? null
  try {
    const j = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8')) as { oauthAccount?: { emailAddress?: unknown } }
    const e = j.oauthAccount?.emailAddress
    return typeof e === 'string' && e.trim() ? e.trim().toLowerCase() : null
  } catch { return null }
}

/** Test seam. */
export function setCodeBridgeLoginReaderForTests(fn: ((side: CodeSessionSide) => string | null) | null): void {
  loginReader = fn ?? defaultLoginReader
  workerLogins.clear()
}

function currentLogin(side: CodeSessionSide): string | null {
  try { return loginReader(side) } catch { return null }
}

/** A note with no recorded login, or a login we cannot read now, is NOT voided: "not seen" is not "changed". */
function limitLoginChanged(noted: unknown, now: string | null): boolean {
  return typeof noted === 'string' && noted !== '' && now !== null && noted !== now
}

export function noteCodeBridgeLimit(side: CodeSessionSide, sentence: string, taskId: string | null, now = Date.now()): CodeBridgeLimit {
  ensureTables()
  const named = parseUsageLimitResetAt(sentence, now, APP_TZ)
  const estimated = !(named !== null && named > now && named - now <= LIMIT_MAX_HOLD_MS)
  const resetsAt = estimated ? now + LIMIT_RETRY_MS : (named as number)
  getDb()
    .prepare(
      `INSERT INTO code_bridge_limits (side, resets_at, noted_at, estimated, task_id, sentence, account) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(side) DO UPDATE SET resets_at = excluded.resets_at, noted_at = excluded.noted_at,
         estimated = excluded.estimated, task_id = excluded.task_id, sentence = excluded.sentence, account = excluded.account`,
    )
    .run(side, resetsAt, now, estimated ? 1 : 0, taskId, sentence.slice(0, LIMIT_SENTENCE_MAX_CHARS), currentLogin(side))
  logger.warn({ side, resetsAt, estimated, task: taskId }, 'code-bridge: executor limit noted, queued tasks of this side wait')
  return { side, resetsAt, notedAt: now, estimated, taskId, sentence }
}

function rowToLimit(r: Record<string, unknown>): CodeBridgeLimit {
  return {
    side: String(r['side']) === 'windows' ? 'windows' : 'wsl',
    resetsAt: Number(r['resets_at']),
    notedAt: Number(r['noted_at']),
    estimated: Number(r['estimated']) === 1,
    taskId: r['task_id'] == null ? null : String(r['task_id']),
    sentence: r['sentence'] == null ? null : String(r['sentence']),
  }
}

/** The limit holding this side's queue right now, or null. An expired row is not a limit (and is never read
 *  as one), so a limit lifts by itself. */
export function activeCodeBridgeLimit(side: CodeSessionSide, now = Date.now()): CodeBridgeLimit | null {
  ensureTables()
  try {
    const r = getDb().prepare(`SELECT * FROM code_bridge_limits WHERE side = ? AND resets_at > ?`).get(side, now) as Record<string, unknown> | undefined
    if (!r) return null
    if (limitLoginChanged(r['account'], currentLogin(side))) {
      getDb().prepare(`DELETE FROM code_bridge_limits WHERE side = ?`).run(side)
      logger.warn({ side, was: r['account'] }, 'code-bridge: the executor login changed, the old limit note is void')
      return null
    }
    return rowToLimit(r)
  } catch { return null }
}

export function listActiveCodeBridgeLimits(now = Date.now()): CodeBridgeLimit[] {
  ensureTables()
  for (const side of ['wsl', 'windows'] as const) activeCodeBridgeLimit(side, now) // voids notes of a replaced login
  try {
    return (getDb().prepare(`SELECT * FROM code_bridge_limits WHERE resets_at > ? ORDER BY side`).all(now) as Record<string, unknown>[]).map(rowToLimit)
  } catch { return [] }
}

/** The reset moment as a short local time ("16:20", or "Oct 12, 04:20" when it is not today). */
export function formatLimitReset(resetsAt: number, now = Date.now()): string {
  try {
    const sameDay = new Date(resetsAt).toLocaleDateString('en-CA', { timeZone: APP_TZ || undefined }) === new Date(now).toLocaleDateString('en-CA', { timeZone: APP_TZ || undefined })
    return new Date(resetsAt).toLocaleString(sameDay ? 'hu-HU' : 'en-GB', {
      timeZone: APP_TZ || undefined, hour: '2-digit', minute: '2-digit', hour12: false,
      ...(sameDay ? {} : { day: '2-digit', month: '2-digit' }),
    })
  } catch { return new Date(resetsAt).toISOString() }
}

export interface CompleteOutcome {
  task: CodeTask | null
  outcome: LateResultOutcome
  /** Set with 'limit-requeued': the executor's limit that sent the task back to the queue. */
  limit?: CodeBridgeLimit
}

function isFormerHostOf(id: string, host: string): boolean {
  try {
    const r = getDb().prepare(`SELECT prev_host FROM code_tasks WHERE id = ?`).get(id) as { prev_host: string | null } | undefined
    return !!r && r.prev_host === host
  } catch { return false }
}

/**
 * Record the worker's result.
 *
 * The status guard is the point. Without it a result posted after the owner
 * cancelled flipped the task back to 'done' and fired a "finished" ping for
 * work that was called off -- and a result from a worker whose lease had
 * already been reaped could overwrite the answer of the worker that took over.
 * A late result is still KEPT (it is real work, and /result should show it),
 * but it never rewrites a decided status.
 */
export function completeCodeTaskDetailed(
  id: string,
  input: CompleteInput,
  now = Date.now(),
  reportingHost?: string | null,
): CompleteOutcome {
  ensureTables()
  const existing = getCodeTask(id)
  if (!existing) return { task: null, outcome: 'accepted' }
  const result = input.result ?? null

  // Cancelled by the owner while the CLI was still running: keep the result for
  // /result, keep the status the owner was told.
  if (existing.status === 'cancelled') {
    getDb()
      .prepare(`UPDATE code_tasks SET result = COALESCE(result, ?), summary = COALESCE(summary, ?) WHERE id = ?`)
      .run(result, result ? summarizeResult(result) : null, id)
    return { task: getCodeTask(id), outcome: 'cancelled' }
  }

  // #774: the owner asked this run to stop. Whatever the worker reports now -- the killed CLI's tail, or a
  // full answer from a worker too old to stop it -- the task ends as 'cancelled', never re-queued or announced.
  if (existing.status === 'running' && existing.stopRequestedAt !== null) {
    getDb()
      .prepare(`UPDATE code_tasks SET status = 'cancelled', finished_at = ?, lease_expires_at = NULL, result = ?, summary = ? WHERE id = ?`)
      .run(now, result, result ? summarizeResult(result) : null, id)
    return { task: getCodeTask(id), outcome: 'cancelled' }
  }

  // Already decided (a duplicate POST, or a retry after a lost response):
  // idempotent, and above all no second notification.
  if (existing.status === 'done' || existing.status === 'error') {
    return { task: existing, outcome: 'already-final' }
  }

  // The lease was reaped and another host took the task over. The old worker's
  // answer belongs to a run nobody is waiting for; taking it would report the
  // WRONG run's output as this task's result.
  // #550 (6): ...unless the reporting host IS the one whose lease was reaped. It never stopped working: its
  // answer is the answer of the original run, so it closes the task (the second run's own answer then lands
  // as 'already-final') instead of being dropped while the same work starts again.
  if (
    reportingHost &&
    existing.status === 'running' &&
    existing.host &&
    existing.host !== reportingHost &&
    !isFormerHostOf(id, reportingHost)
  ) {
    return { task: existing, outcome: 'foreign-host' }
  }

  // #550: the run stopped on the executor's own limit sentence. That is not a failure of the task: it goes back
  // to the queue and is handed out again once the limit lifts (the Workbench chat continues on another account
  // by itself, so its tasks keep the old path).
  if (existing.origin !== 'workbench' && existing.status === 'running') {
    const limitText = codeTaskLimitSentence(input)
    if (limitText) {
      const limit = noteCodeBridgeLimit(codeTaskSide(existing), limitText, id, now)
      getDb()
        .prepare(
          `UPDATE code_tasks
             SET status = 'queued', host = NULL, lease_expires_at = NULL, run_session_id = NULL, error = NULL,
                 result = NULL, summary = NULL, finished_at = NULL, attempts = MAX(attempts - 1, 0)
           WHERE id = ?`,
        )
        .run(id)
      return { task: getCodeTask(id), outcome: 'limit-requeued', limit }
    }
  }

  getDb()
    .prepare(
      `UPDATE code_tasks
         SET status = ?, result = ?, summary = ?, error = ?, cost_usd = ?, duration_ms = ?, num_turns = ?,
             finished_at = ?, lease_expires_at = NULL
       WHERE id = ?`,
    )
    .run(
      input.ok ? 'done' : 'error',
      result,
      result ? summarizeResult(result) : null,
      input.error ?? null,
      input.costUsd ?? null,
      input.durationMs ?? null,
      input.numTurns ?? null,
      now,
      id,
    )
  // A successful run proves the login works: a note left over from an earlier failed run must not keep
  // holding the queue (measured 2026-10-13: an Oct 11 note held tasks until Oct 15 although the login worked).
  if (input.ok && existing.origin !== 'workbench') {
    try { getDb().prepare(`DELETE FROM code_bridge_limits WHERE side = ?`).run(codeTaskSide(existing)) } catch { /* best effort */ }
  }
  return { task: getCodeTask(id), outcome: 'accepted' }
}

/** Back-compat wrapper: the tests and older callers want just the task. */
/**
 * Atirja a feladat sorat arra a beszelgetesre, AMIBEN A FUTAS VEGZODOTT (a CLI
 * sajat jelentese, `resultSessionId`).
 *
 * MIERT KELL (kartya 2741d289, #252). A `session_id` oszlopot a claim tolti ki,
 * MIELOTT a futas elindul -- egy `startFresh` feladatnal tehat a projekt AKKORI
 * beszelgeteset tartalmazza, holott a CLI utana egy vadonatuj szalat nyitott. Ket
 * dolog epul erre a mezore, es mindketto ROSSZ szalat kapott volna:
 *   - a zaro uzenet (code-session-close-notice.ts), ami igy egy IDEGEN -- akar a
 *     tulaj altal kezzel hasznalt -- csetbe irta volna, hogy "lezarva";
 *   - a tema-folytatas (code-topic-session.ts), ami ugyanoda adta volna ki a
 *     kartya kovetkezo feladatat.
 * A projekt bekotott sorat (`code_sessions`) a hivo mar atallitotta; ez a
 * fuggveny ugyanazt teszi meg a FELADAT sorával, hogy a ketto ne mondjon mast.
 */
export function recordCodeTaskEndedSession(id: string, sessionId: string): CodeTask | null {
  ensureTables()
  const clean = sessionId.trim()
  if (!clean) return getCodeTask(id)
  getDb().prepare(`UPDATE code_tasks SET session_id = ? WHERE id = ?`).run(clean, id)
  return getCodeTask(id)
}

/**
 * Rogziti, hogy a feladat VEGUL melyik munkakonyvtarban indult el.
 *
 * MIERT KULON LEPES (kartya 3837120e, #273). A `claimNextCodeTask` egy SQLite
 * tranzakcioban fut, es a munkakonyvtar athelyezese egy `git worktree add`
 * alfolyamat -- masodpercekig tarto, fajlrendszert iro muvelet. Azt nem szabad
 * egy nyitott tranzakcioba tenni (az egesz adatbazist zarolna), ezert a
 * dontes/keszites a claim VALASZANAK osszeallitasakor tortenik (routes/code.ts),
 * es a sort utana, tranzakcion kivul irjuk at erre.
 *
 * A sor azert kovet a valaszt, mert ket dolog olvassa: a felulet (hol dolgozik
 * eppen a vegrehajto) es a kesobbi tema-folytatas. Ha a sor az elo checkoutot
 * mutatna, holott a futas egy worktree-ben megy, mindketto masat mondana, mint
 * a valosag.
 */
export function recordCodeTaskDispatchWorkspace(
  id: string,
  workspacePath: string,
  startFresh: boolean,
): CodeTask | null {
  ensureTables()
  const clean = workspacePath.trim()
  if (!clean) return getCodeTask(id)
  getDb()
    .prepare(`UPDATE code_tasks SET workspace_path = ?, start_fresh = ? WHERE id = ?`)
    .run(clean, startFresh ? 1 : 0, id)
  return getCodeTask(id)
}

export function completeCodeTask(id: string, input: CompleteInput, now = Date.now()): CodeTask | null {
  return completeCodeTaskDetailed(id, input, now).task
}

export function cancelCodeTask(id: string, now = Date.now()): CodeTask | null {
  ensureTables()
  const t = getCodeTask(id)
  if (!t) return null
  if (t.status === 'done' || t.status === 'error') return t
  getDb()
    .prepare(`UPDATE code_tasks SET status = 'cancelled', finished_at = ?, lease_expires_at = NULL WHERE id = ?`)
    .run(now, id)
  return getCodeTask(id)
}

/**
 * #774: ask a RUNNING task to stop. The row stays 'running' (claude.exe really is still going) until the
 * worker answers: its heartbeat reply carries `stop: true`, it kills the CLI, and the result it then posts
 * closes the task as 'cancelled' (see completeCodeTaskDetailed). A worker that never answers again is
 * cancelled by the lease reaper instead of being re-queued. Returns false when the task is not running.
 */
export function requestStopCodeTask(id: string, now = Date.now()): boolean {
  ensureTables()
  const info = getDb()
    .prepare(`UPDATE code_tasks SET stop_requested_at = COALESCE(stop_requested_at, ?) WHERE id = ? AND status = 'running'`)
    .run(now, id)
  return info.changes > 0
}

/**
 * Re-queue tasks whose worker stopped heartbeating; error out the ones that have
 * burned their attempts. Returns the tasks that were pushed to 'error' so the
 * caller can notify -- a silently dropped task is exactly the failure this whole
 * queue exists to avoid.
 */
/**
 * Clears finished history from the Tasks list.
 *
 * Queued and running rows are deliberately kept. A running task still has a
 * `claude.exe` behind it that will POST a result minutes later, and a queued
 * one is still owed to whoever asked for it -- dropping either would make the
 * page lie about work that is still happening. Only rows nothing is waiting on
 * are removed.
 */
export function clearFinishedCodeTasks(project?: string): number {
  ensureTables()
  // #999: `project` limits it to one programmer; an empty or unknown name must never widen to "everything".
  const only = project === undefined ? null : normalizeAlias(project)
  const info = getDb()
    .prepare(`DELETE FROM code_tasks WHERE status IN ('done', 'error', 'cancelled') AND (? IS NULL OR project = ?)`)
    .run(only, only)
  return info.changes ?? 0
}

/**
 * #550 (5): the SERVER stood still (event loop blocked, process suspended or restarted), not the workers. Their
 * heartbeats could not land, so every lease looks expired although nothing is wrong with the runs. Give every
 * running task one fresh lease window to prove itself, instead of re-queueing work that is still going on.
 */
export function extendRunningCodeLeases(now = Date.now()): number {
  ensureTables()
  const info = getDb()
    .prepare(`UPDATE code_tasks SET lease_expires_at = ? WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`)
    .run(now + LEASE_MS, now + LEASE_MS)
  return info.changes ?? 0
}

export function reapExpiredCodeLeases(now = Date.now()): { requeued: string[]; failed: CodeTask[] } {
  ensureTables()
  const db = getDb()
  const rows = db
    .prepare(`SELECT * FROM code_tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`)
    .all(now) as Record<string, unknown>[]
  const requeued: string[] = []
  const failed: CodeTask[] = []
  for (const row of rows) {
    const task = rowToTask(row)
    if (task.stopRequestedAt !== null) {
      // #774: the owner stopped it; a silent worker is no reason to start the work again.
      db.prepare(`UPDATE code_tasks SET status = 'cancelled', finished_at = ?, lease_expires_at = NULL WHERE id = ?`).run(now, task.id)
    } else if (task.attempts >= MAX_ATTEMPTS) {
      db.prepare(
        `UPDATE code_tasks SET status = 'error', error = ?, finished_at = ?, lease_expires_at = NULL WHERE id = ?`,
      ).run(`worker stopped responding after ${task.attempts} attempt(s)`, now, task.id)
      const updated = getCodeTask(task.id)
      if (updated) failed.push(updated)
    } else {
      db.prepare(`UPDATE code_tasks SET status = 'queued', lease_expires_at = NULL, prev_host = host, host = NULL WHERE id = ?`).run(task.id)
      requeued.push(task.id)
    }
  }
  return { requeued, failed }
}

// ---- programmatic summary (NO LLM) --------------------------------------

const SUMMARY_MAX = 280

/**
 * Squeeze a CLI result into one notification line WITHOUT calling a model: the
 * completion ping must cost zero tokens. Markdown scaffolding (headings, bullet
 * dashes, code fences) is stripped so the first line reads as a sentence, and
 * the LAST paragraph is preferred over the first -- a Claude Code run typically
 * ends with its conclusion, while it opens with restating the task.
 */
export function summarizeResult(result: string): string {
  const lines = result
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^```/.test(l))
    .map((l) => l.replace(/^#{1,6}\s*/, '').replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, ''))
    .filter((l) => l.length > 0)
  if (lines.length === 0) return '(empty result)'
  const tail = lines.slice(-3).join(' ')
  const text = tail.length >= 40 ? tail : lines.join(' ')
  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}\u2026` : text
}

/** Human-readable ms -> "1m 12s" / "8s". Used in notifications. */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '?'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return `${m}m ${s % 60}s`
}

// ---- worker presence -----------------------------------------------------
//
// The executor lives on the other side of the WSL boundary and can only be
// observed by the calls it makes. Everything below turns "when did a worker
// last talk to us" into an answer the dashboard and the self-check can show,
// because a dead worker is otherwise indistinguishable from an idle one.

export interface CodeWorker {
  host: string
  lastSeenAt: number
  lastAction: string | null
  sessionsReported: number | null
  /** A Windows-oldali szkript verzioja, ahogy MAGA jelenti.
   *  `null` = nem kuldott verziot -> a telepitett peldany REGEBBI annal, mint
   *  amikor a verziojeloles bekerult. Ez NEM ugyanaz, mint a "nem latok oda":
   *  a jelentes megerkezett, csak verzio nelkul. */
  version: string | null
  /** #1005: the one project this worker was started for; `null` = the shared worker. */
  project: string | null
}

/** A worker that has not called in for this long is treated as DOWN. It polls
 *  for tasks every 3s and re-publishes discovery every 60s, so five minutes of
 *  silence is far outside normal jitter -- a restart or a slow network round
 *  cannot reach it, only an actually stopped worker can. */
export const WORKER_STALE_MS = 5 * 60 * 1000
/** #1031: how old the stored sign of life may get before an unchanged one is written again. Far below WORKER_STALE_MS. */
export const WORKER_SEEN_WRITE_MS = 30 * 1000

/** Stamped by every worker-authenticated call (discovery, claim, heartbeat,
 *  result). Presence is a side effect of doing the job, never a separate
 *  "I am alive" call the worker could forget to make while failing at
 *  everything else. */
/** The script version this host last reported in a discovery round (null = never
 *  reported one, or an old worker that does not send it). */
export function getCodeWorkerVersion(host: string): string | null {
  ensureTables()
  const id = (host || 'windows').trim().slice(0, 120) || 'windows'
  const row = getDb().prepare('SELECT worker_version FROM code_workers WHERE host = ?').get(id) as { worker_version: string | null } | undefined
  return row?.worker_version ?? null
}

export function recordCodeWorkerSeen(
  host: string,
  action: string,
  sessionsReported?: number,
  now = Date.now(),
  version?: string | null,
  project?: string | null,
): void {
  ensureTables()
  const id = (host || 'windows').trim().slice(0, 120) || 'windows'
  const own = typeof project === 'string' && project.trim() ? normalizeAlias(project) || null : null
  const ver = typeof version === 'string' && version.trim() ? version.trim().slice(0, 40) : null
  // #1031: an idle worker claims every 3 s. Writing each unchanged sign of life kept the main thread at the disk
  // all day, and a synchronous write made while the disk stalls freezes the whole dashboard (measured 2026-11-30:
  // 8.4 s in state D, do_get_write_access). A claim/heartbeat that changes nothing is only a read until the
  // stored stamp is WORKER_SEEN_WRITE_MS old.
  if (action === 'claim' || action === 'heartbeat') {
    const prev = getDb().prepare('SELECT last_seen_at, last_action, sessions_reported, worker_version, project FROM code_workers WHERE host = ?')
      .get(id) as { last_seen_at: number; last_action: string | null; sessions_reported: number | null; worker_version: string | null; project: string | null } | undefined
    if (prev && prev.last_action === action
      && now >= prev.last_seen_at && now - prev.last_seen_at < WORKER_SEEN_WRITE_MS
      && (sessionsReported === undefined || sessionsReported === prev.sessions_reported)
      && (ver === null || ver === prev.worker_version)
      && (own === null || own === prev.project)) return
  }
  getDb().prepare(
    `INSERT INTO code_workers (host, last_seen_at, last_action, sessions_reported, worker_version, project)
     VALUES (@host, @now, @action, @reported, @version, @project)
     ON CONFLICT(host) DO UPDATE SET
       last_seen_at = excluded.last_seen_at,
       -- A claim or discovery of a project worker names it; a heartbeat or result does not, and keeps it.
       project = COALESCE(excluded.project, code_workers.project),
       last_action = excluded.last_action,
       -- Only a discovery round knows the session count; a claim/heartbeat must
       -- not blank out what the last discovery reported.
       sessions_reported = COALESCE(excluded.sessions_reported, code_workers.sessions_reported),
       -- A verziot a felderites FELULIR (meg NULL-lal is: igy latszik, ha valaki
       -- egy regi, verziotlan peldanyt allit vissza). A claim/heartbeat CSAK
       -- akkor irja, ha tenyleg kuldott verziot -- kulonben a 3 masodperces
       -- claim NULL-t tenne a friss worker helyere is (merve 2026-08-23).
       --
       -- #425 (2026-09-27): a claim MOSTANTOL viszi a worker verziojat, ezert az
       -- ON CONFLICT ag itt frissiti. Enelkul egy epp frissult worker addig
       -- "elavultnak" latszott, amig egy TELJES felderitesi kort le nem futott
       -- (110 beszelgetes a WSL-hatarrol olvasva, ~7,5 perc hidegcache-bol), es
       -- kozben a hid nem adott neki munkat -- pontosan a Boss latta holt ido.
       worker_version = CASE
         WHEN @isDiscovery = 1 THEN excluded.worker_version
         WHEN @version IS NOT NULL THEN @version
         ELSE code_workers.worker_version END`,
  ).run({
    host: id,
    now,
    action: action.slice(0, 40),
    reported: sessionsReported ?? null,
    version: ver,
    project: own,
    isDiscovery: action === 'discovery' ? 1 : 0,
  })
}

/** Amit a worker a LEGUTOBBI felderitesi koreben a gepen talalt -- nyersen,
 *  MIELOTT a kizaras vagy a mar-regisztralt allapot barmit kiszurne belole.
 *
 *  Ezert kell: a projekt kezi felvetelehez eddig egy Windows-utvonalat ES egy
 *  session-UUID-t kellett BEGEPELNI, olyasmit, amit a felhasznalo sehonnan nem
 *  tud fejbol (Boss: "en egy komuves vagyok! hulyebiztosra kell megcsinalni").
 *  Kozben a worker mindket adatot ismeri -- csak sosem kerult a felulet ele.
 *
 *  Memoriaban el, es ez szandekos: a worker percenkent ujra jelent, tehat egy
 *  ujraindulas utan egy percen belul betelik. Ha a worker ALL, akkor pedig a
 *  helyes valasz ugyis az, hogy "nincs vegrehajto" -- nem egy regi lista,
 *  amirol a felhasznalo azt hinne, hogy elo. */
export interface CodeCandidate {
  workspacePath: string
  sessionId: string
  mtime: number | null
  host: string
  reportedAt: number
  /** A beszelgetes cime -- a transcript `ai-title` sora, vagyis PONTOSAN az a
   *  felirat, amit a VS Code is a fulre ir; ha meg nincs, az elso user-uzenet
   *  eleje. Ket session-UUID kozott ember nem tud valasztani, ket cim kozott
   *  igen -- ezert utazik a cim a jelentessel. */
  title: string | null
  /** A mappa LEGFRISSEBB beszelgetese. Csak ez kerul be projektkent (session),
   *  a tobbi ful cimezheto marad. Regi worker ezt a mezot nem kuldi -> ott
   *  minden sor primary, vagyis a korabbi viselkedes valtozatlan. */
  primary: boolean
  /** Mennyi kontextust hasznal EPPEN ez a beszelgetes (token). A transcript
   *  utolso assistant-sorabol jon: `input_tokens + cache_creation_input_tokens
   *  + cache_read_input_tokens` -- ugyanaz a szam, amit a Claude Code maga is
   *  szamol a statuszsoraba. A `null` itt KIZAROLAG azt jelenti, hogy NEM
   *  LATUNK ODA (regi worker, meg nincs assistant-valasz, olvashatatlan
   *  transcript). Nulla tokenes elo beszelgetes nem letezik, ezert a felulet
   *  a `null`-t sosem irhatja ki 0-nak. */
  contextTokens: number | null
  /** NYITVA van-e a ful a VS Code-ban. A worker a `~/.claude/sessions/<pid>.json`
   *  fajlokbol meri (elo PID + sessionId), mert a bezart ful transcriptje ott
   *  MARAD a lemezen -- ezert latszott 5 ful, ahol a VS Code-ban 2 volt
   *  (Boss, 2026-08-23).
   *
   *  Harom allapot, mert a "nem latok oda" nem ugyanaz, mint a "nincs nyitva":
   *   - `true`  : nyitva van
   *   - `false` : MERTUK, hogy nincs nyitva
   *   - `null`  : nem latunk oda (regi worker, olvashatatlan mappa) */
  live: boolean | null
  /** A beszelgetes VALODI utolso tevekenysege (unix ms): a naplo sajat utolso
   *  `timestamp` mezoje, NEM a fajl mtime-ja.
   *
   *  Miert kulon mezo a `mtime` mellett: mert a mtime tud hazudni. Merve
   *  2026-08-30-an ot naplo mtime-ja EZREDMASODPERCRE megegyezett
   *  (1788044767588), mikozben a valodi utolso uzenetuk 08-28 11:00 es 08-29
   *  19:48 kozott szort -- egy tomeges fajlmuvelet mindet atirta. A "melyik a
   *  frissebb" kerdesre a mtime ilyenkor VELETLENSZERU valaszt ad, es pont ez
   *  allitotta sorba rosszul a kartyat.
   *
   *  `null` = nem latunk oda: regi worker, ami meg nem kuldi ezt a mezot, vagy
   *  idobelyeg nelkuli naplo. Olyankor a hivo a `mtime`-ra esik vissza -- de
   *  TUDVA, hogy az csak kozelites, nem meres. */
  lastActivity: number | null
  /** MELYIK MODELL felel ebben a beszelgetesben (pl. `claude-opus-5`). A
   *  transcript utolso assistant-sorabol jon, ugyanabbol, ahonnan a kontextus.
   *  `null` = nem latunk oda -- olyankor a felulet sem talalhat ki egyet. */
  model: string | null
  /** A beszelgetest futtato Claude Code folyamat azonositoja, ugyanabbol a
   *  `~/.claude/sessions/<pid>.json` fajlbol, amibol a `live` jon.
   *
   *  Miert kell: Boss, 2026-08-23 -- "a vscode ban nem tudom bezarni. mert nem
   *  latok ott semmit. tehat bezarni sem tudok semmit mar." Egy olyan
   *  beszelgetes, aminek a fule mar nincs sehol, de a folyamata el, CSAK igy
   *  zarhato be a feluletrol. `null` = nem latunk oda (regi worker). */
  pid: number | null
  /** A beszelgetes naplojanak TELJES utja a Claude Code gepen. A worker kuldi,
   *  mert O tudja: Marveen a WSL-ben fut, a napló a Windowson van, es a
   *  projekt-mappa neve egy slug -- azt kitalalni tippeles volna.
   *
   *  Miert kell: Boss, 2026-08-28 -- "ha me van a bekototte, akor miert nem
   *  jeleniti meg a chat beszelgetest a kartyan???". Enelkul a kartya tud a
   *  beszelgetesrol (nev, token), de a TARTALMAT nem tudja megnyitni.
   *
   *  `null` = nem latunk oda (regi worker, ami meg nem kuldi ezt a mezot). */
  transcriptPath: string | null
}

/** Egy gepen ennyi projekt folott a lista amugy is athatolhatatlan lenne, es
 *  a memoriat sem hagyjuk korlatlanul nőni egy kulso jelentes nyoman. */
const MAX_CANDIDATES = 200
let codeCandidates: CodeCandidate[] = []
/**
 * Kaptunk-e EBBEN a folyamatban legalabb egy jelentest.
 *
 * A jeloltlista memoriaban el, a szivveres viszont a lemezen -- ujrainditas
 * utan tehat a worker online, a lista megis ures. E nelkul a mezo nelkul ezt
 * nem lehet megkulonboztetni attol, hogy tenyleg nincs nyitott beszelgetes.
 */
let candidatesEverReported = false

export function recordCodeCandidates(
  host: string,
  sessions: {
    workspacePath?: string
    sessionId?: string
    mtime?: number
    title?: string
    primary?: boolean
    contextTokens?: number
    live?: boolean | null
    lastActivity?: number | null
    model?: string
    pid?: number
    transcriptPath?: string
  }[],
  now = Date.now(),
): void {
  const id = (host || 'windows').trim().slice(0, 120) || 'windows'
  // A jelentes a TELJES lista errol a geprol, tehat felulirja az elozot --
  // kulonben egy bezart projekt orokre a valaszthato listaban maradna.
  // #1005: a project worker and the shared worker may see the same conversation; the newest report wins.
  const reportedIds = new Set(sessions.map((s) => s.sessionId))
  const others = codeCandidates.filter((c) => c.host !== id && !reportedIds.has(c.sessionId))
  const mine: CodeCandidate[] = []
  // Egy REGI worker egyaltalan nem kuld `primary`-t. Olyankor minden bejelentett
  // sor primary (a 2026-08-23 elotti viselkedes), kulonben a frissites elott
  // allo gepeken egyetlen projekt sem regisztralodna.
  const reportsPrimary = sessions.some((s) => typeof s.primary === 'boolean')
  for (const s of sessions) {
    if (!s.workspacePath || !s.sessionId) continue
    const title = typeof s.title === 'string' ? s.title.trim().slice(0, 200) : ''
    mine.push({
      workspacePath: s.workspacePath,
      sessionId: s.sessionId,
      mtime: typeof s.mtime === 'number' ? s.mtime : null,
      host: id,
      reportedAt: now,
      title: title || null,
      primary: reportsPrimary ? s.primary === true : true,
      // Csak POZITIV szamot fogadunk el meresnek: a 0 es a negativ ertek itt
      // nem "ures kontextus", hanem hianyzo meres -- azt pedig `null`-kent
      // kell tovabbadni, nem nullakent kiirni.
      contextTokens:
        typeof s.contextTokens === 'number' && Number.isFinite(s.contextTokens) && s.contextTokens > 0
          ? Math.round(s.contextTokens)
          : null,
      // Csak a KIFEJEZETT logikai valasz szamit meresnek; barmi mas (hianyzo
      // mezo, regi worker) azt jelenti: nem latunk oda.
      live: typeof s.live === 'boolean' ? s.live : null,
      // Csak POZITIV, veges szamot fogadunk el meresnek. A 0 es a hianyzo mezo
      // (regi worker) nem "1970-ben volt aktiv", hanem "nem latunk oda".
      lastActivity:
        typeof s.lastActivity === 'number' && Number.isFinite(s.lastActivity) && s.lastActivity > 0
          ? Math.round(s.lastActivity)
          : null,
      model: typeof s.model === 'string' && s.model.trim() ? s.model.trim().slice(0, 60) : null,
      // Csak ervenyes, pozitiv folyamatazonositot fogadunk el: barmi mas azt
      // jelenti, hogy nem latunk oda -- olyankor a bezaras-gomb sem jelenhet
      // meg, mert nem lenne mit bezarni.
      pid: typeof s.pid === 'number' && Number.isInteger(s.pid) && s.pid > 0 ? s.pid : null,
      // A napló utja KULSO bemenet: egy `.jsonl` fajlnev kell, aminek a neve
      // maga a sessionId -- barmi mas nem "furcsa ut", hanem olyasmi, amit
      // sosem szabad megnyitni. A szigoru ellenorzes a beolvasasnal (a
      // `code-conversation.ts`-ben) is megvan; ez itt az elso szuro.
      transcriptPath:
        typeof s.transcriptPath === 'string' && s.transcriptPath.trim().length > 0 && s.transcriptPath.length <= 4096
          ? s.transcriptPath.trim()
          : null,
    })
  }
  // #1048: the cap is per reporting executor -- one long report must never wipe another programmer's list.
  codeCandidates = [...others, ...newestWithinCap(mine)]
  candidatesEverReported = true
}

/** Over the cap, the running and the registered conversations stay, then the newest ones; the report's order is kept. */
function newestWithinCap(rows: CodeCandidate[]): CodeCandidate[] {
  if (rows.length <= MAX_CANDIDATES) return rows
  const bound = new Set(listCodeSessions().map((s) => s.sessionId))
  const rank = (c: CodeCandidate): number => (c.live === true ? 2 : bound.has(c.sessionId) ? 1 : 0)
  const kept = new Set([...rows]
    .sort((a, b) => rank(b) - rank(a) || (b.lastActivity ?? b.mtime ?? 0) - (a.lastActivity ?? a.mtime ?? 0))
    .slice(0, MAX_CANDIDATES))
  return rows.filter((c) => kept.has(c))
}

export function listCodeCandidates(): CodeCandidate[] {
  return codeCandidates.slice()
}

/** Csak teszthez: a modul-szintu lista kiurítese ket eset kozott. */
export function _resetCodeCandidates(): void {
  codeCandidates = []
  candidatesEverReported = false
}

export function listCodeWorkers(): CodeWorker[] {
  ensureTables()
  const rows = getDb()
    .prepare(`SELECT * FROM code_workers ORDER BY last_seen_at DESC`)
    .all() as Record<string, unknown>[]
  return rows.map((row) => ({
    host: row['host'] as string,
    lastSeenAt: row['last_seen_at'] as number,
    lastAction: (row['last_action'] as string | null) ?? null,
    sessionsReported: (row['sessions_reported'] as number | null) ?? null,
    version: (row['worker_version'] as string | null) ?? null,
    project: (row['project'] as string | null) || null,
  }))
}

/** #1005: the worker row's project; `null` for the shared worker and for a host never seen. */
export function getCodeWorkerProject(host: string): string | null {
  ensureTables()
  const id = (host || 'windows').trim().slice(0, 120) || 'windows'
  const row = getDb().prepare('SELECT project FROM code_workers WHERE host = ?').get(id) as { project: string | null } | undefined
  return row?.project || null
}

/** #1005: the queue a project's tasks wait in: its own name when it has its own worker, '' for the shared one. */
export function codeWorkerScope(project: string): string {
  ensureTables()
  return projectHasOwnWorker(project) ? project : ''
}

/** #1005: the workers (live or not) that take this project's tasks. */
export function codeWorkersFor(project: string): CodeWorker[] {
  const scope = codeWorkerScope(project)
  return listCodeWorkers().filter((w) => (w.project ?? '') === scope)
}

export function codeProjectWorkerOnline(project: string, now = Date.now()): boolean {
  return codeWorkersFor(project).some((w) => now - w.lastSeenAt <= WORKER_STALE_MS)
}

/** Egy chat ful egy projekt mappajaban. A `sessionId` a cimezheto azonosito,
 *  a `title` az, amit EMBER felismer. */
export interface CodeTab {
  sessionId: string
  shortId: string
  title: string | null
  mtime: number | null
  primary: boolean
  /** Ide megy a feladat, ha senki nem valaszt fulet. */
  current: boolean
  /** Az eppen hasznalt kontextus tokenben, vagy `null` = nem latunk oda.
   *  Reszletek a `CodeCandidate.contextTokens`-nel. */
  contextTokens: number | null
  /** FUT-E a beszelgetes folyamata; `null` = nem latunk oda.
   *  Reszletek a `CodeCandidate.live`-nal. */
  live: boolean | null
  /** A naplo VALODI utolso idobelyege (unix ms), vagy `null` = nem latunk oda.
   *  Reszletek a `CodeCandidate.lastActivity`-nel. */
  lastActivity: number | null
  /** A beszelgetesben eppen felelo modell, vagy `null` = nem latunk oda. */
  model: string | null
  /** A futo Claude Code folyamat azonositoja; `null` = nem latunk oda.
   *  Reszletek a `CodeCandidate.pid`-nel. */
  pid: number | null
  /** A beszelgetes naplojanak TELJES utja azon a gepen, ahol a Claude Code fut
   *  (`C:\Users\...\.claude\projects\<slug>\<sessionId>.jsonl`). Ebbol tudja a
   *  vezerlopult megmutatni a beszelgetes TARTALMAT is, nem csak a nevet es a
   *  tokenszamot. `null` = nem latunk oda (regi worker, ami meg nem kuldi) --
   *  olyankor a felulet a gombot sem kinalja, mert nem lenne mit megnyitnia. */
  transcriptPath: string | null
}

export interface CodeTabProject {
  /** A regisztralt alias, VAGY null: latunk beszelgetest, de a mappa meg nincs
   *  bekotve projektkent. A kettot nem szabad osszemosni. */
  project: string | null
  workspacePath: string
  currentSessionId: string | null
  tabs: CodeTab[]
  /** A "LEGUTOBBI" csoport: a mappahoz tartozo tobbi beszelgetes, aminek most
   *  nem fut a folyamata -- a naplo VALODI utolso idobelyege szerint rendezve.
   *
   *  A nev tortenelmi (a mezot sok hivo ismeri), a jelentese viszont NEM "be
   *  van zarva": azt kivulrol nem lehet megmerni (lasd a `listCodeTabs`-ban a
   *  `state.vscdb` sirkovet). Csak annyit allit: MERTUK, hogy nem fut.
   *  Boss, 2026-08-28: "a kartyan csak eg chat van megjelenitve, most, de a
   *  vscode ban van vagy 3 beszelgetes" -- ezek ott vannak, csak nem futnak.
   *  Ures lista akkor is, ha a futast egyaltalan nem tudtuk megmerni: olyankor
   *  minden sor a `tabs`-ban marad, mert nem valogathatunk meres nelkul. */
  closedTabs: CodeTab[]
}

export interface CodeTabsView {
  projects: CodeTabProject[]
  workerOnline: boolean
  lastSeenAt: number | null
  /** MIERT ures a lista. A NULLA ket dolgot jelenthet -- "meg nincs nyitott
   *  beszelgetes" es "nem latok oda" --, es ezt a kettot a hivonak nem szabad
   *  a lista hosszabol talalgatnia. */
  note: string | null
  /** MIERT ures a lista, GEPI formaban. A `note` magyar mondat (Telegram), ez
   *  viszont kulcs, hogy a vezerlopult a sajat nyelven mondhassa el ugyanazt:
   *  a NULLA ket dolgot jelenthet, es ezt a kettot a felhasznalonak latnia kell.
   *   - `ok`            : van mit mutatni
   *   - `empty`         : a vegrehajto el, es TENYLEG nincs beszelgetes
   *   - `worker-never`  : a vegrehajto meg egyszer sem jelentkezett
   *   - `not-reported-yet`: a vegrehajto el, de EZ a folyamat (dashboard-
   *     ujrainditas ota) meg nem kapott tole jelentest -- a lista nem ures,
   *     hanem meg nem erkezett meg
   *   - `worker-stale`  : jelentkezett mar, de most nem valaszol */
  reason: 'ok' | 'empty' | 'not-reported-yet' | 'worker-never' | 'worker-stale'
  window: { maxTabsPerProject: number; maxAgeDays: number }
}

/** A worker ennyi fulet jelent projektenkent, ennyi napig visszamenoleg.
 *  Ugyanez a ket szam all a `scripts/windows/marvin-code-worker.ps1`-ben
 *  (`$script:MaxTabsPerWorkspace` / `$script:TabMaxAgeDays`); itt azert kell,
 *  hogy a felulet meg tudja mondani, MIT nem lat a listaban. */
export const TABS_MAX_PER_PROJECT = 10
export const TABS_MAX_AGE_DAYS = 21

// ---- BEZARAS-KERESEK ------------------------------------------------------
//
// Boss, 2026-08-23: "a vscode ban nem tudom bezarni. mert nem latok ott semmit.
// tehat bezarni sem tudok semmit mar. valamiert az a rendszerben maradt."
//
// Merve ugyanaznap: hat elo `claude` folyamat futott, mind ugyanannak az EGY VS
// Code ablaknak a gyereke, kozben a felulet ket beszelgetest listazott. A
// folyamat tehat tullep a fulen -- es amit a VS Code mar nem mutat, azt ott
// bezarni sem lehet. A Marveen viszont latja (PID-je van), tehat itt kell hogy
// legyen gomb ra.
//
// A kerest MEMORIABAN tartjuk, nem adatbazisban: ez egy MOSTANI szandek, aminek
// egy ujraindult vezerlopult utan mar nincs ertelme (a folyamat kozben barmi
// lehet). A worker a kovetkezo jelentesenel viszi el.
const codeTabCloseRequests = new Map<string, number>()
/** Ennyi ideig var egy kilepetlen keres a workerre. Ha ennyi alatt nem vitte
 *  el, akkor nem is fogja (all a worker) -- a keres elavul, hogy egy kesobb
 *  induló worker ne csukjon be valamit napokkal a kattintas utan. */
export const CLOSE_REQUEST_TTL_MS = 10 * 60 * 1000

/** Csak teszthez. */
export function _resetCodeTabCloseRequests(): void { codeTabCloseRequests.clear() }

export function requestCodeTabClose(sessionId: string, now = Date.now()): void {
  const id = (sessionId || '').trim()
  if (!id) return
  codeTabCloseRequests.set(id, now)
}

/** A worker jelentesekor: elviszi a kereseket. A lejartakat NEM adjuk ki. */
export function takeCodeTabCloseRequests(now = Date.now(), onlySessions?: ReadonlySet<string>): string[] {
  const out: string[] = []
  for (const [id, at] of codeTabCloseRequests) {
    // #1005: with several workers a request goes to the one that reports the conversation; the others leave it.
    if (onlySessions && !onlySessions.has(id) && now - at <= CLOSE_REQUEST_TTL_MS) continue
    if (now - at <= CLOSE_REQUEST_TTL_MS) out.push(id)
    codeTabCloseRequests.delete(id)
  }
  return out
}

/* ===================== MAPPA-TALLOZAS (kartya: agens-munkamappa) =====================
 *
 * Ugyanaz a csatorna, mint a ful-bezarasnal: a KERES a jelentes valaszaval megy
 * ki a Windows-gepre, az EREDMENY egy kulon POST-tal jon vissza. Memoriaban
 * tartjuk, nem adatbazisban -- egy tallozas masodpercekig el, es egy
 * ujrainditas utan a felhasznalo ugyis ujra rakattint. A dontesi logika a
 * `code-folder-browse.ts`-ben ul, hogy adatbazis nelkul is tesztelheto legyen.
 */
const codeBrowseRequests = new Map<string, BrowseResult>()

/** Csak teszthez. */
export function _resetCodeBrowseRequests(): void { codeBrowseRequests.clear() }

/** UJ TALLOZAS-KERES. Ures `path` = a gep MEGHAJTOI. */
export function requestFolderBrowse(path: string, now = Date.now()): BrowseResult {
  // Regi kerteket takaritunk, hogy a terkep ne nojon hatartalanul egy hosszan
  // futo peldanyban.
  for (const [id, r] of codeBrowseRequests) {
    if (now - r.createdAt > BROWSE_TTL_MS * 4) codeBrowseRequests.delete(id)
  }
  const id = randomUUID()
  const req: BrowseResult = {
    id,
    path: (path || '').trim(),
    status: 'pending',
    parent: null,
    entries: [],
    error: null,
    createdAt: now,
    answeredAt: null,
  }
  codeBrowseRequests.set(id, req)
  return req
}

/** A jelentes valaszaba: mit kell most bejarni. A kiadott keresek NEM tunnek
 *  el (kulonben az eredmenynek nem lenne hova visszajonnie), csak azok maradnak
 *  ki, amikre mar jott valasz vagy tul regiek. */
export function takeFolderBrowseRequests(now = Date.now()): { id: string; path: string }[] {
  const out: { id: string; path: string }[] = []
  for (const r of codeBrowseRequests.values()) {
    if (r.answeredAt !== null) continue
    if (now - r.createdAt > BROWSE_PICKUP_TTL_MS) continue
    out.push({ id: r.id, path: r.path })
  }
  return out
}

/** A vegrehajto valasza. A hibat SZO SZERINT taroljuk -- a felulet a gep sajat
 *  mondatat mutatja meg, nem egy kitalalt okot. */
export function recordFolderBrowseResult(
  id: string,
  data: { ok: boolean; entries?: BrowseEntry[]; parent?: string | null; error?: string | null },
  now = Date.now(),
): boolean {
  const req = codeBrowseRequests.get(id)
  if (!req) return false
  req.answeredAt = now
  req.status = data.ok ? 'ok' : 'error'
  req.entries = Array.isArray(data.entries) ? data.entries : []
  req.parent = data.parent ?? windowsParent(req.path)
  req.error = data.ok ? null : ((data.error ?? '').trim() || null)
  return true
}

/** A felulet lekerdezese. `null` = ilyen keres nincs (mar kitakaritottuk vagy
 *  sosem letezett) -- ezt a hivo 404-kent mondja el, nem ures listakent. */
export function getFolderBrowse(id: string, now = Date.now()): BrowseResult | null {
  const req = codeBrowseRequests.get(id)
  if (!req) return null
  const workers = listCodeWorkers()
  const seenAt = workers.length > 0 ? Math.max(...workers.map((w) => w.lastSeenAt)) : null
  return { ...req, status: browseStatus(req, seenAt, now, WORKER_STALE_MS) }
}

/**
 * The RUNNING task's conversation as a tab, measured by the dashboard itself.
 *
 * Boss, 2026-09-19: "a kartya feluleten is meg kene jelennie ennek a csetnek
 * es a csetnek a cimenek" -- the card said "A futo beszelgetesek nem
 * latszanak / kontextus: nem latok ra" while a task was visibly working. The
 * tab list comes ONLY from the Windows worker's report, and the worker cannot
 * report while it is blocked inside the task (single-threaded loop); a
 * dashboard restart also empties the in-memory list. So exactly the one
 * conversation the owner wants to watch was missing.
 *
 * When the task's transcript is readable from here (the run's Claude Code
 * works in the same WSL home), it becomes a tab: title = the task's own
 * prompt, context/model/activity measured from the transcript tail. A task
 * whose transcript is NOT found stays absent -- a miss is never faked into a
 * tab with invented numbers. Sessions the worker already reported are left
 * alone: its measurement wins.
 */
export function runningTaskTabCandidates(reported: CodeCandidate[], locate: (sid: string) => string | null = locateLocalTranscript): CodeCandidate[] {
  ensureTables()
  const rows = getDb()
    .prepare(`SELECT project, prompt, run_session_id, workspace_path, started_at FROM code_tasks WHERE status = 'running' AND run_session_id IS NOT NULL AND run_session_id != '' ORDER BY started_at DESC LIMIT 8`)
    .all() as Array<Record<string, unknown>>
  if (rows.length === 0) return []
  const seen = new Set(reported.map((c) => c.sessionId.toLowerCase()))
  const known = listCodeSessions()
  const out: CodeCandidate[] = []
  for (const r of rows) {
    const sid = String(r['run_session_id'])
    if (!RUN_SESSION_ID_RE.test(sid) || seen.has(sid.toLowerCase())) continue
    const path = locate(sid)
    if (!path) continue
    // Grouped under the project's REGISTERED folder, not the task's own
    // worktree -- the card looks the tabs up by the registered folder.
    const reg = known.find((k) => k.project === String(r['project']))
    const workspacePath = reg ? reg.workspacePath : (r['workspace_path'] == null ? '' : String(r['workspace_path']))
    if (!workspacePath) continue
    const meta = readTranscriptTailMeta(path)
    const firstLine = String(r['prompt'] ?? '').split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? ''
    seen.add(sid.toLowerCase())
    out.push({
      workspacePath,
      sessionId: sid,
      mtime: meta.mtime,
      host: 'dashboard',
      reportedAt: Date.now(),
      title: firstLine ? firstLine.slice(0, 120) : null,
      primary: false,
      contextTokens: meta.contextTokens,
      // The task row says it is running -- that IS the measurement of "live".
      live: true,
      lastActivity: meta.lastActivity,
      model: meta.model,
      // The dashboard does not know the Windows-side process; without a pid
      // the card offers no close button, which is correct for a running task.
      pid: null,
      transcriptPath: path,
    })
  }
  return out
}

/** A jelentett beszelgetesek projektenkent csoportositva -- ez all a
 *  `/api/code/tabs` es a `/tabs` Telegram-parancs mogott is, hogy a ket felulet
 *  ne kulon logikaval szamolja ki ugyanazt. */
export function listCodeTabs(now = Date.now()): CodeTabsView {
  const workers = listCodeWorkers()
  const lastSeenAt = workers.length > 0 ? Math.max(...workers.map((w) => w.lastSeenAt)) : null
  const workerOnline = lastSeenAt !== null && now - lastSeenAt <= WORKER_STALE_MS
  const known = listCodeSessions()

  const groups = new Map<string, CodeTabProject>()
  const reported = listCodeCandidates()
  for (const c of [...reported, ...runningTaskTabCandidates(reported)]) {
    // #1048: a work tree conversation is listed under its programmer, not as an unconnected folder of its own.
    const registered = programmerOfFolder(known, c.workspacePath)
    const folder = registered ? registered.workspacePath : c.workspacePath
    const key = workspaceKey(folder)
    let g = groups.get(key)
    if (!g) {
      g = {
        project: registered ? registered.project : null,
        workspacePath: folder,
        currentSessionId: registered ? registered.sessionId : null,
        tabs: [],
        // A szetvalogatas lentebb tortenik (a nyitottsag-szuro utan); itt meg
        // minden ful egy listaban gyulik.
        closedTabs: [],
      }
      groups.set(key, g)
    }
    g.tabs.push({
      sessionId: c.sessionId,
      shortId: c.sessionId.slice(0, 8),
      title: c.title,
      mtime: c.mtime,
      primary: c.primary,
      // Ha a mappa be van kotve, a REGISZTRALT session a celpont -- nem a
      // legfrissebb ful --, kulonben a lista mast mutatna, mint ami tortenne.
      current: registered ? registered.sessionId === c.sessionId : c.primary,
      contextTokens: c.contextTokens,
      live: c.live,
      lastActivity: c.lastActivity,
      model: c.model,
      pid: c.pid,
      transcriptPath: c.transcriptPath,
    })
  }

  // ==========================================================================
  // MIERT NEM "AMIT A VS CODE MUTAT" A SZABALY -- 2026-08-30, a 12. kor utan
  // ==========================================================================
  //
  // Boss, 2026-08-29: "ezt a hibat mar javitottuk vagy 12 szer. nem lehet ezt
  // megolvdani veglegesen hogy ugyanazt mutassa mint a vscode?" -- es
  // 2026-08-30, kepernyokeppel: "eletfa van a jobb oldalt es bal oldalt
  // egyelatalan nem latszik. nem a friss zhatet latom a maveenban."
  //
  // A valasz: NEM LEHET, es ez nem a mi logikankon mulik. A korabbi 12 kor
  // mindegyike abbol indult, hogy a VS Code panel tartalma kiolvashato a
  // `state.vscdb` -> `agentSessions.model.cache` kulcsbol. NEM AZ. Az Anthropic
  // sajat hibajegye (claude-code#74894) szo szerint:
  //   "agentSessions.model.cache in state.vscdb: Contains entries exclusively
  //    from a different provider (openai-codex), with no Claude Code entries.
  //    This is NOT a reliable source."
  //   "the actual session index appears to live in extension-host memory and
  //    does not get correctly rebuilt/rehydrated on reopen."
  // Amit a felhasznalo a panelen lat, az a bovitmeny MEMORIAJABAN van. Lemezrol
  // megmerni nem lehet -- se jol, se rosszul.
  //
  // Merve 2026-08-30 12:02-kor: a DB 6 perccel korabban irodott, megis pontosan
  // KET azonositot tartalmazott (be83a34f, 635961c4), mindketto 08-29-i, es
  // EGYIK SEM a ket akkor futo beszelgetes kozul valo. Ezert kerult a
  // "closedTabs"-ba pont az, amibe a felhasznalo eppen gepelt, es ezert
  // szerepelt elo fulkent az "Eletfa", amit o mar nem latott.
  //
  // A DONTES (Boss valasztasa, 2026-08-30): a MERHETETLEN fogalmat -- "nyitva
  // van-e a ful" -- kivesszük a termekbol. Nem tippelunk rola, es nem is
  // hallgatunk rola: helyette KET csoport all, mindketto merheto jelbol:
  //
  //   1. FUT MOST (`tabs`)        -- `live === true`: van elo folyamat, tehat
  //      a beszelgetes CIMEZHETO. Ezt a szamot a `~/.claude/sessions/<pid>.json`
  //      fajlokbol es a folyamat letezesebol tudjuk, nem talaljuk ki.
  //   2. LEGUTOBBI (`closedTabs`) -- minden mas, a naplo VALODI utolso
  //      idobelyege szerint rendezve. Nem "bezart", csak "most nem fut".
  //
  // A NULLA KET DOLGOT JELENTHET: ha a `live` SEHOL nem meres (mindenhol
  // `null` -- regi worker, vagy nincs `sessions` mappa), akkor nem "semmi nem
  // fut", hanem "nem latunk oda". Olyankor NEM szetvalogatunk: minden sor a fo
  // listaba megy, ugy, ahogy a frissites elott volt.

  /** A beszelgetes VALODI utolso tevekenysege. A `lastActivity` a meres; a
   *  `mtime` csak kozelites, amire akkor esunk vissza, ha nem latunk oda.
   *  Lasd `CodeCandidate.lastActivity`: ot naplo mtime-ja tudott ezredmasod-
   *  percre megegyezni ugy, hogy a valodi idejuk masfel napot fogott at. */
  const activityOf = (t: CodeTab): number => t.lastActivity ?? t.mtime ?? 0
  const byActivity = (a: CodeTab, b: CodeTab): number => activityOf(b) - activityOf(a)
  /** Megmertuk-e egyaltalan, hogy fut-e valami ebben a projektben. */
  const liveMeasuredIn = (tabs: CodeTab[]): boolean => tabs.some((t) => t.live !== null)

  const projects = [...groups.values()]
    .map((g) => {
      // Nem meres = nem valogatunk. Regi worker mellett valtozatlan a kep.
      if (!liveMeasuredIn(g.tabs)) {
        return { ...g, tabs: [...g.tabs].sort(byActivity), closedTabs: [] }
      }
      // A `current` akkor is a fo listaba tartozik, ha eppen nem fut: oda megy
      // a feladat, ha senki nem valaszt kulon fulet. Ha eltunne, a lap ugy
      // nezne ki, mintha a projekt cimezhetetlen lenne.
      const shown = g.tabs.filter((t) => t.live === true || t.current).sort(byActivity)
      const shownIds = new Set(shown.map((t) => t.sessionId))
      // A tobbi NEM tunik el nyomtalanul -- ez a "Legutobbi" csoport. Boss,
      // 2026-08-28: "a kartyan csak eg chat van megjelenitve, most, de a vscode
      // ban van vagy 3 beszelgetes." Ott vannak, csak nem futnak.
      const closedTabs = g.tabs.filter((t) => !shownIds.has(t.sessionId)).sort(byActivity)
      return { ...g, tabs: shown, closedTabs }
    })
    .sort((a, b) => {
      const newest = (g: CodeTabProject): number => {
        const all = [...g.tabs, ...g.closedTabs]
        return all.length === 0 ? 0 : Math.max(...all.map(activityOf))
      }
      // Elol az a projekt, ahol TENYLEG fut valami: oda mehet feladat most.
      const running = (g: CodeTabProject): number => (g.tabs.some((t) => t.live === true) ? 1 : 0)
      return running(b) - running(a) || newest(b) - newest(a)
    })

  const reason: CodeTabsView['reason'] = workerOnline
    ? projects.length === 0
      ? candidatesEverReported
        ? 'empty'
        : 'not-reported-yet'
      : 'ok'
    : lastSeenAt === null
      ? 'worker-never'
      : 'worker-stale'

  const note =
    reason === 'ok'
      ? null
      : reason === 'not-reported-yet'
        ? ol('A vegrehajto el, de a Marveen ujrainditasa ota meg nem kuldott jelentest -- ez a lista NEM azt jelenti, hogy nincs nyitott beszelgetes. Egy percen belul megjon.',
            'The executor is alive but has not reported since Marveen restarted -- this list does NOT mean there is no open conversation. It arrives within a minute.')
        : reason === 'empty'
        ? ol('A vegrehajto el, de egyetlen beszelgetest sem talalt: nyiss meg egy projektet VS Code-ban, es irj bele valamit.',
            'The executor is alive but found no conversation at all: open a project in VS Code and type something in it.')
        : reason === 'worker-never'
          ? ol('A vegrehajto (Windows worker) meg egyszer sem jelentkezett -- ez a lista NEM azt jelenti, hogy nincs nyitott beszelgetes.',
              'The executor (Windows worker) has never checked in -- this list does NOT mean there is no open conversation.')
          : ol('A vegrehajto (Windows worker) nem valaszol, ezert ez a lista elavult lehet.',
              'The executor (Windows worker) is not answering, so this list may be stale.')

  return {
    projects,
    workerOnline,
    lastSeenAt,
    note,
    reason,
    window: { maxTabsPerProject: TABS_MAX_PER_PROJECT, maxAgeDays: TABS_MAX_AGE_DAYS },
  }
}

/** Egy beszelgetes a jelentett fulek kozul -- ES a korulotte levo kornyezet.
 *
 *  Kifejezetten a `closedTabs`-ot IS nezi: a nem futo beszelgetes tartalma
 *  ugyanugy olvashato kell hogy legyen, kulonben a nezet pont azt nem mutatna
 *  meg, amiert keszult. `null` = ilyen sessiont egyetlen worker sem jelentett
 *  -- ami mas, mint hogy "ures a beszelgetes".
 *
 *  MIERT jon a ful mellett a projekt is. Utasitast kuldeni csak PROJEKT-nevvel
 *  lehet (`POST /api/code/tasks`), a projekt viszont a CSOPORTON ul, nem a
 *  fulon. Ha a hivo kulon kerdezne le, ketszer jarnank be ugyanazt a listat, es
 *  a ket valasz kozott a ful at is kerulhetne masik csoportba. Egy bejaras, egy
 *  igazsag.
 *
 *  A `workerOnline` ugyanebbol a bejarasbol jon, ingyen -- es kell, mert a
 *  NULLA KET DOLGOT JELENTHET: egy sorban allo utasitas azert nem indul el,
 *  mert meg nem kerult sorra, VAGY mert a vegrehajto egyaltalan nem jelentkezik.
 *  A ketto kozott a felhasznalonak latnia kell a kulonbseget. */
export interface CodeTabLocation {
  tab: CodeTab
  /** `null`, ha a mappa NINCS bekotve a kod-hidba. Ez nem hiba, hanem egy el
   *  nem vegzett beallitas -- a hivonak emberi mondatot kell belole csinalnia,
   *  ami a KOVETKEZO LEPEST mondja. */
  project: string | null
  workspacePath: string
  workerOnline: boolean
}

export function findCodeTabLocation(sessionId: string, now = Date.now()): CodeTabLocation | null {
  const id = (sessionId || '').trim()
  if (!id) return null
  const view = listCodeTabs(now)
  for (const g of view.projects) {
    for (const tb of [...g.tabs, ...g.closedTabs]) {
      if (tb.sessionId === id) {
        return {
          tab: tb,
          project: g.project,
          workspacePath: g.workspacePath,
          workerOnline: g.project ? codeProjectWorkerOnline(g.project, now) : view.workerOnline,
        }
      }
    }
  }
  return null
}

export interface CodeBridgeHealth {
  workerOnline: boolean
  /** Newest contact from ANY worker, null if one has never called. */
  lastSeenAt: number | null
  workers: CodeWorker[]
  sessions: number
  queued: number
  running: number
  /** Failures in the last 24h -- a bridge that accepts work and errors on all
   *  of it is broken in a way an "online" flag alone would call healthy. */
  failed24h: number
  done24h: number
}

/** A kod-hid neve a flotta-listakban (/api/agents/activity). Nem ugynok-nev:
 *  nincs mogotte tmux-session, es a felulet a `kind` mezobol tudja, hogy ezt a
 *  kartyat nem terminal, hanem beszelgetes nyitja. */
export const CODE_BRIDGE_ACTIVITY_ID = 'code-bridge'

/** A kod-hid mint FLOTTA-TAG: "dolgozik-e most, es min".
 *
 *  Miert kulon fuggveny a `codeBridgeHealth()` mellett: ezt a
 *  /api/agents/activity hivja, amit a felulet HAROM MASODPERCENKENT ker le.
 *  A health hat COUNT-ot es a teljes worker-listat futtat, plusz a 24 oras
 *  statisztikat -- annak ott van a helye, ahol egyszer nyilik meg egy ablak.
 *  Itt csak az kell, amibol a "dolgozik" allapot es a mit-csinal sor kijon.
 *
 *  A `present` a NULLA KET JELENTESET valasztja szet: nulla futo feladat egy
 *  friss telepitesen azt jelenti, hogy nincs is kod-hid (ilyenkor a flotta-
 *  listaban NEM talalunk ki egy nem letezo csapattagot), egy bekotott hidnal
 *  viszont azt, hogy epp nincs munkaja. A kettot nem a szamokbol talaljuk ki,
 *  hanem magatol a forrastol kerdezzuk: van-e valaha bejelentkezett worker
 *  vagy regisztralt beszelgetes. */
export interface CodeBridgeActivity {
  /** Letezik-e egyaltalan kod-hid ezen a telepitesen (worker vagy session). */
  present: boolean
  workerOnline: boolean
  queued: number
  /** A KIADOTT, DE MEG EL NEM INDULT feladatok (status='queued'), a legregebbi
   *  eloszor -- ugyanabban az alakban, mint a `running`, mert a felulet ugyanazt
   *  a farok-sort irja ki beloluk.
   *
   *  Miert kell kulon a `queued` SZAM melle: a "dolgozik" jelzes eddig csak a
   *  `running` sorokat nezte, ezert a kiadott munka a sorban allas ideje alatt
   *  LATHATATLAN volt. Merve 2026-09-20 (kartya 5603b3d4): a #337 javitasi
   *  feladat (cac4fcd2) 15:39:24-kor lett kiadva es csak 15:49:24-kor indult el;
   *  a kozben lefutott masik feladat vege (15:46:58) es az indulas kozott a hid
   *  szurken allt. Boss 15:48:23-kor pont ezt latta, ezert adta ki UGYANAZT a
   *  munkat meg egyszer egy masik agensnek. A kiadott munka nincs kesz, nincs
   *  lefagyva es nincs keret-hianyban, tehat a jelzesnek zoldnek kell lennie. */
  queuedTasks: Array<{ project: string; prompt: string }>
  /** A MOST futo feladatok, a legregebbi eloszor. Felso hatar, mert ez egy
   *  3 masodperces vegpont: a lista a felulet farok-sorait tolti, nem konyvel. */
  running: Array<{ project: string; prompt: string; sessionId: string | null }>
  /** AZ ELOBEN FUTO BESZELGETESEK (kanban #235).
   *
   *  A `running` CSAK azt latja, amit a Marveen KULDOTT KI a hidnak
   *  (`code_tasks`). A tulajdonos sajat VS Code-munkaja sosem hoz letre ilyen
   *  sort, ezert a kartya "nem dolgozik"-ot mutatott, mikozben harom eloben
   *  futo beszelgetes allt mellette (merve 2026-09-07: `live: true` a
   *  5164/3924/9764 PID-eken, kozben `code_tasks.running = 0`).
   *
   *  Az "elo" definicioja UGYANAZ, mint a kod-hid kartyajan (`listCodeTabs`,
   *  `live === true`): egy meres, ket felulet -- nem lesz ket kulonbozo
   *  "dolgozik" fogalom. A `live === null` (regi worker, nem latunk oda) NEM
   *  elo: csak a kifejezett igen szamit meresnek. */
  liveSessions: Array<{ project: string; title: string | null; sessionId: string; current: boolean }>
  /** #1005: connected projects whose serving worker (their own, or the shared one) is silent right now. */
  offlineProjects: string[]
  /** Mertuk-e egyaltalan az eloseget EBBEN a folyamatban.
   *
   *  A jeloltlista memoriaban el: a Marveen ujrainditasa utan a worker online,
   *  a lista megis ures. Az ures `liveSessions` ilyenkor NEM azt jelenti, hogy
   *  nincs elo beszelgetes, hanem hogy meg nem lattunk oda -- a nulla ket
   *  jelentese, kulon mezoben. */
  liveMeasured: boolean
  /** KVOTA-BLOKK: a hid fiokja epp a keretebe utkozott, tehat a keret
   *  visszaallasaig NEM dolgozik, barmennyire is "el" (`live === true`) egy ful.
   *
   *  Miert kell: a `live === true` csak annyit jelent, hogy a Claude Code
   *  FOLYAMAT el es cimezheto -- NEM azt, hogy epp general. Egy heti-limitbe
   *  futott beszelgetes folyamata is ott ul a "You've hit your weekly limit"
   *  banneren, tehat `live: true` marad, es a hid orokke "dolgozik"-ot mutatott
   *  (Boss, 2026-09-08: "a vscode agent ... a dolgozik gomb villog zolden ...
   *  tegnap este ota"). Ez pontosan a tmux-agensek mar megoldott hibaja
   *  (`computeAgentActivityLabel` + `snapshotShowsQuotaExhausted`): a tartos
   *  kvota-jel felulirja a "latszik, hogy busy"-t.
   *
   *  A jel a hid sajat, MERT jelzese: a legutobb lezart feladat egy
   *  keret-kimerules hiba. Onmagat oldja fel -- ha barmelyik elo beszelgetes
   *  VALODI tevekenysege (a napló `lastActivity`-je) frissebb annal a hibanal,
   *  a fiok mar dolgozik megint, tehat NEM blokkolt. A `lastActivity === null`
   *  (regi worker, nem latunk oda) nem old fel: csak a mert, frissebb aktivitas
   *  szamit -- ugyanaz a "nulla ket dolgot jelenthet" elv, mint a `liveMeasured`.
   *
   *  ES LEJAR MAGATOL (kanban 13fc793f): az aktivitas-alapu feloldas egyedul
   *  kevesnek bizonyult. Ha a VS Code be van zarva, egyetlen jelolt sincs,
   *  amitol frissebb aktivitas johetne -- a jel ilyenkor OROKRE igaz maradt, es
   *  a kartya a keret visszaallasa utan is a hazug "keret elfogyott"-ot
   *  allitotta. A blokk ezert a bannerben megnevezett visszaallasig tart
   *  (`quotaBlockExpiresAt`), vagy -- ha a szoveg nem hordoz idopontot --
   *  `QUOTA_BLOCK_FALLBACK_MS`-ig. */
  quotaBlocked: boolean
  /** VAN-E LEGALABB EGY ELO BESZELGETES, AMINEK MERT AKTIVITASA FRISS (Boss,
   *  2026-09-10, valos eset).
   *
   *  A `live === true` -- ugyanugy, mint a `quotaBlocked`-nel -- csak annyit
   *  jelent, hogy a VS Code Claude Code FOLYAMAT fut es cimezheto (a worker
   *  `Get-OpenSessionIds` PID-ellenorzese), NEM azt, hogy epp general valamit.
   *  Ha Boss befejez egy beszelgetest, de nyitva hagyja a VS Code-ot, a
   *  folyamat tovabbra is "el" marad -- a kartya emiatt meg ~10 perccel a
   *  beszelgetes vege utan is zold "dolgozik"-ot mutatott (Boss, Telegram:
   *  "meg mindig latom, hogy dolgozik zold, es kozben mar regen leallt a VS
   *  Code szoftver... itt mar reges regen megallt, kb 10 perce").
   *
   *  Ugyanaz a hibaosztaly, mint a `quotaBlocked`, csak masik ok: ott a
   *  keret-kimerules maszkolta a "process el, de nem dolgozik" allapotot, itt
   *  egy egyszeruen befejezett/varakozo beszelgetes. A javitas ugyanazt a
   *  mert `lastActivity` jelet hasznalja: ha EGYETLEN elo beszelgetesnek sincs
   *  a frissesegi ablakon (`LIVE_SESSION_STALE_MS`) beluli aktivitasa, ez a
   *  mezo `false` -- a hivo ilyenkor a `liveSessions`-t onmagaban mar nem
   *  veszi "dolgozik" jelnek, csak a tenylegesen kiosztott (`running`)
   *  feladatot.
   *
   *  A `lastActivity === null` (regi worker, vagy meg nincs meres) `true`-nak
   *  szamit -- nincs bizonyitekunk az inaktivitasra, tehat NEM valtoztatunk a
   *  regi viselkedesen (ugyanaz a "csak POZITIV bizonyitek dont" elv, mint a
   *  `quotaBlocked` feloldasanal, csak forditott iranyban: itt a hianyzo
   *  meres nem szigorit, hanem a regi, megengedobb allapotot tartja meg). */
  liveRecentlyActive: boolean
  /** VAN-E FRISSEN AKTIV, MARVIN-SAJAT (marvinOwned) ELO BESZELGETES (kartya
   *  f0745809, Boss hanguzenet 2026-09-10).
   *
   *  A kartya 032aa826 ota a Marvin cimzes nelkuli dispatch-nal MINDIG friss,
   *  sajat beszelgetest nyit (`CodeSession.marvinOwned`), ezert Boss szerint az
   *  osszeakadas-veszely megszunt, es a "dolgozik" zold jelzesnek IS szukulnie
   *  kell: csak akkor mutasson dolgozast, ha TENYLEGESEN a Marvin altal nyitott
   *  beszelgetesben van friss aktivitas -- NE akkor, ha Boss a SAJAT kezevel
   *  dolgozik egy MASIK, nem Marvin-nyitotta fulon (pl. MetaTrader-elemzes egy
   *  masik projektfulon). Boss szoveg szerint: "a szamitogepemben levo masik
   *  szoftverben, ha en dolgozok egy fulon, azt ne mutassa, hogy dolgozik."
   *
   *  Ez SZUKITI a `liveRecentlyActive`-et (ami barmely elo, friss aktivitasu
   *  fulre igaz, fuggetlenul attol, ki nyitotta) a marvinOwned reszhalmazra --
   *  ugyanaz a `lastActivity`/`LIVE_SESSION_STALE_MS` meres, csak a jelolt
   *  regisztralt `CodeSession.marvinOwned` mezojevel szurve. Egy nem-regisztralt
   *  (bekotetlen) live jelolt SOSE szamit ide, mert nincs `marvinOwned` allitasa
   *  -- ez szandekosan szigorubb, mint a `liveSessions` altalanos listaja, ami
   *  tovabbra is MINDEN elo fulet felsorol (a farok-szoveghez, nem a
   *  jelzo-donteshez).
   *
   *  A parositas MAPPA + BESZELGETES, nem csak mappa (masodik kor, 2026-09-10):
   *  a `code_sessions` sor projektenkent egy darab, a worker viszont EGY
   *  mappabol TOBB fulet jelent -- csak a mappara nezve a tulaj sajat kezzel
   *  hasznalt masik fule ugyanabban a projektben megint zoldet adna. Ezt a
   *  `CodeSession.marvinOwned` beszelgetes-szintu ervenyessege egesziti ki:
   *  amint a sor masik beszelgetesre all at, a jeloles torlodik. */
  liveMarvinOwnedActive: boolean
  /** #397: the projects whose Marvin-owned conversation is freshly active --
   *  the same measurement as `liveMarvinOwnedActive`, kept per project so a
   *  VS Code card only turns "working" for its OWN project. */
  liveMarvinOwnedActiveProjects: string[]
  /** #397: queued / running `code_tasks` counted per project (GROUP BY, not the
   *  8-row tail lists). A project that is absent has zero of both. */
  countsByProject: Record<string, { queued: number; running: number }>
}

/** Meddig szamit egy `live === true` beszelgetes "meg dolgozik"-nak MERT
 *  aktivitas nelkul. 3 perc: eleg rovid ahhoz, hogy egy befejezett
 *  beszelgetes ne mutasson orokke zoldet, de eleg hosszu ahhoz, hogy egy
 *  hosszabb, naplo-iras nelkuli gondolkodasi/eszkoz-lepes ne villogtassa ki
 *  hamisan. Ugyanabban a nagysagrendben, mint a fajl tobbi hasonlo hatarideje
 *  (`ORPHAN_GRACE_MS` = 3 perc). */
export const LIVE_SESSION_STALE_MS = 3 * 60 * 1000

// Igaz, ha a szoveg egy Claude Code keret-kimerules uzenet ("You've hit your
// weekly limit ...", "usage limit reached", stb.). Szandekosan tolerans: a
// pontos szoveg valtozhat, a "hit your <ablak> limit" / "usage limit reached"
// alak a stabil resze. Csak a code-hid kvota-blokk jelehez hasznaljuk (kijelzo).
export function isCodeUsageLimitMessage(text: string | null | undefined): boolean {
  if (!text) return false
  return /hit your\b[\w\s-]{0,30}\blimit\b/i.test(text) || /usage limit reached/i.test(text)
}

/** Ha a keret-kimerules uzenete NEM nevez meg visszaallasi idopontot, ennyi ido
 *  utan jar le a kvota-blokk magatol.
 *
 *  Ot ora = a LEGROVIDEBB valodi Claude-ablak. Szandekosan a rovidebb: ha rosszul
 *  becsulunk, a kartya 'idle'-t mutat egy meg mindig blokkolt hidra -- az sokkal
 *  olcsobb tevedes, mint a hazug "keret elfogyott" (ezt a kartyat epp az
 *  szulte), es a zold "dolgozik"-hoz sem vezet: ahhoz mert, FRISS aktivitas
 *  kellene, ami egy tenylegesen blokkolt fioknal nincs. */
export const QUOTA_BLOCK_FALLBACK_MS = 5 * 60 * 60 * 1000

/** Meddig all a kvota-blokk: a bannerben megnevezett visszaallasig, vagy --
 *  ha a szoveg nem hordoz idopontot -- `QUOTA_BLOCK_FALLBACK_MS`-ig.
 *
 *  A megnevezett idopontot a HIBA sajat idejehez horgonyozzuk, nem a mostanihoz:
 *  a banner nem ir evet, a csupasz ora meg napot sem, es a mostani idohoz merve
 *  egy "resets 2am" naprol napra elorecsuszna -- a lejarat sosem kovetkezne be,
 *  vagyis pontosan az a vegtelen blokk maradna, ami ellen ez a fuggveny szol.
 *
 *  A szakma ugyanezt mondja a megszakito (circuit breaker) mintanal: a nyitott
 *  allapotnak kotelezo onmagatol lejarnia (Open -> Half-Open), es ahol a
 *  szolgaltato megmondja a visszaallas idejet (Retry-After), azt kell kovetni. */
export function quotaBlockExpiresAt(message: string, blockedAt: number): number {
  // A zona a banner sajat jelolesebol ("... 9am (Europe/Budapest)"), annak
  // hianyaban a telepites zonajabol (`APP_TZ`) jon -- NEM a szolgaltatas-
  // folyamat veletlen zonajabol. Egy UTC-ben futo service kulonben ket orat
  // tevedne ugyanazon a banneren, es a blokk ket oraval korabban oldodna fel.
  const named = parseUsageLimitResetAt(message, blockedAt, APP_TZ)
  // Egy megnevezett idopont, ami NEM a blokk utan van, nem lejarat: vagy
  // felreertettuk a szoveget, vagy nem is a most nyilt ablakrol szol. Ilyenkor
  // a fallback-ablak a helyes valasz -- a nulla hosszu (azonnal lejaro) blokk
  // ugyanolyan hazug allapot, mint az orokke allo, csak a masik iranyban.
  if (named !== null && named > blockedAt) return named
  return blockedAt + QUOTA_BLOCK_FALLBACK_MS
}

export function codeBridgeActivity(now = Date.now()): CodeBridgeActivity {
  ensureTables()
  const db = getDb()
  const lastSeen = Number(
    (db.prepare(`SELECT MAX(last_seen_at) AS n FROM code_workers`).get() as Record<string, unknown> | undefined)?.['n'] ?? 0,
  )
  const sessions = Number(
    (db.prepare(`SELECT COUNT(*) AS n FROM code_sessions`).get() as Record<string, unknown> | undefined)?.['n'] ?? 0,
  )
  // #987: a command of a PAUSED project waits on purpose: it is not work in progress, so it neither lights the
  // "working" signal nor shows up as the work being done. It stays queued (the project list still counts it).
  const NOT_PAUSED = `project NOT IN (SELECT project FROM code_sessions WHERE paused = 1)`
  const queued = Number(
    (db.prepare(`SELECT COUNT(*) AS n FROM code_tasks WHERE status = 'queued' AND ${NOT_PAUSED}`).get() as Record<string, unknown> | undefined)?.['n'] ?? 0,
  )
  // A SORBAN ALLO feladatok sorai is kellenek, nem csak a darabszam: ezekbol lesz
  // a "mit csinal epp" farok-sor, amig a feladat az inditasra var. Ugyanaz a
  // felso hatar, mint a `running`-nal -- ez egy 3 masodperces vegpont.
  const queuedRows = db
    .prepare(`SELECT project, prompt FROM code_tasks WHERE status = 'queued' AND ${NOT_PAUSED} ORDER BY created_at LIMIT 8`)
    .all() as Array<Record<string, unknown>>
  const rows = db
    .prepare(`SELECT project, prompt, session_id, run_session_id, start_fresh FROM code_tasks WHERE status = 'running' ORDER BY started_at LIMIT 8`)
    .all() as Array<Record<string, unknown>>
  // Az ELO beszelgetesek ugyanabbol a forrasbol, amibol a kod-hid kartyaja
  // dolgozik (worker-jelentes), es ugyanazzal a szaballyal: `live === true`.
  // A bekotott mappa REGISZTRALT neve nyer; ha nincs bekotve, a mappanevbol
  // kepzett alias all a helyen -- nem talalunk ki projektnevet.
  const registered = listCodeSessions()
  // A mert `lastActivity` a kvota-blokk feloldasahoz kell, ezert eloszor a
  // NYERS jelolteket tartjuk meg, es csak utana kepezzuk a farok-sorokat.
  const liveCands = listCodeCandidates()
    .filter((c) => c.live === true)
    .sort((a, b) => (b.lastActivity ?? b.mtime ?? 0) - (a.lastActivity ?? a.mtime ?? 0))
    .slice(0, 8)
  const liveSessions = liveCands.map((c) => {
    const reg = programmerOfFolder(registered, c.workspacePath) ?? null
    return {
      project: reg ? reg.project : aliasFromWorkspacePath(c.workspacePath),
      title: c.title,
      sessionId: c.sessionId,
      // Melyik ful a projekt AKTUALIS beszelgetese: a felulet ezt nyitja
      // meg elsokent, hogy ugyanoda vigyen, ahova egy feladat menne.
      current: reg ? reg.sessionId === c.sessionId : c.primary,
    }
  })
  // KVOTA-BLOKK: a legutobb LEZART feladat egy keret-kimerules hiba-e, es
  // van-e ota VALODI, frissebb elo tevekenyseg (ami feloldja). Lasd a
  // `CodeBridgeActivity.quotaBlocked` dokumentaciojat.
  // Two steps: the ordering touches only the narrow columns (finished_at has an index), and the long
  // summary/error text of that ONE row is read afterwards -- the old single statement dragged every
  // finished row's text through a temp sort on every poll.
  const lastKey = db
    .prepare(
      `SELECT id, status, finished_at FROM code_tasks
       WHERE status IN ('error','done') AND finished_at IS NOT NULL
       ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
    )
    .get() as Record<string, unknown> | undefined
  const lastTerminal = lastKey
    ? ({
        ...lastKey,
        ...(String(lastKey['status']) === 'error'
          ? ((db.prepare(`SELECT summary, error FROM code_tasks WHERE id = ?`).get(String(lastKey['id'])) as Record<string, unknown> | undefined) ?? {})
          : {}),
      } as Record<string, unknown>)
    : undefined
  let quotaBlocked = false
  if (lastTerminal && String(lastTerminal['status']) === 'error') {
    const msg = `${String(lastTerminal['summary'] ?? '')} ${String(lastTerminal['error'] ?? '')}`
    if (isCodeUsageLimitMessage(msg)) {
      const blockedAt = Number(lastTerminal['finished_at'] ?? 0)
      // Csak MERT, frissebb aktivitas old fel (`lastActivity != null`). A `null`
      // (nem latunk oda) nem old fel -- a nulla ket dolgot jelenthet.
      const recovered = liveCands.some(
        (c) => c.lastActivity != null && c.lastActivity > blockedAt,
      )
      // ... ES A BLOKK MAGATOL IS LEJAR (kanban 13fc793f). Az aktivitas-alapu
      // feloldas egyedul nem eleg: ha a VS Code be van zarva, egyetlen jelolt
      // sincs, amitol frissebb aktivitas johetne, es a jel OROKRE igaz marad --
      // a kartya a keret visszaallasa utan is azt allitja, hogy "keret
      // elfogyott". Semmi nem jaratja le magatol: a lezart `code_tasks` sorokat
      // csak a kezi elozmeny-torles tunteti el. Lasd `quotaBlockExpiresAt`.
      quotaBlocked = !recovered && now < quotaBlockExpiresAt(msg, blockedAt)
    }
  }
  // #550: a limit-requeued task is no longer an 'error' row, so the stored limit keeps the card honest too.
  // Same release as above: a fresh, MEASURED live activity after the limit was noted lifts it.
  if (!quotaBlocked) {
    quotaBlocked = listActiveCodeBridgeLimits(now).some(
      (l) => !liveCands.some((c) => c.lastActivity != null && c.lastActivity > l.notedAt),
    )
  }
  // FRISS AKTIVITAS: van-e legalabb egy elo beszelgetes, aminek a MERT
  // `lastActivity`-je (vagy annak hianyaban a fajl `mtime`-ja) a frissesegi
  // ablakon belul van. Lasd `CodeBridgeActivity.liveRecentlyActive`. A meres
  // hianya (mindket ertek `null`) `true`-t ad -- nincs bizonyitek az
  // inaktivitasra, tehat nem szigoritunk a regi viselkedesen.
  const liveRecentlyActive = liveCands.some((c) => {
    const ts = c.lastActivity ?? c.mtime
    return ts == null || now - ts <= LIVE_SESSION_STALE_MS
  })
  // MARVIN-SAJAT (marvinOwned) SZUKITES: ugyanaz a meres mint `liveRecentlyActive`,
  // de csak arra az EGY beszelgetesre, amit a regisztralt `CodeSession`
  // `marvinOwned === true`-val megnevez. Egy nem-regisztralt jelolt sose szamit
  // ide (nincs `marvinOwned` allitasa). Lasd
  // `CodeBridgeActivity.liveMarvinOwnedActive`.
  //
  // A `sessionId`-t IS ossze kell vetni, nem eleg a mappa (kartya f0745809,
  // masodik kor): a `code_sessions` sor `ON CONFLICT(project)` miatt
  // PROJEKTENKENT egy darab, tehat a `marvinOwned` a mappahoz tartozna, nem a
  // beszelgeteshez -- es a worker EGY mappabol TOBB fulet jelent (`primary` +
  // `MaxTabsPerWorkspace`). Csak a mappara parositva Boss SAJAT kezzel hasznalt
  // masik fule ugyanabban a projektben megint "dolgozik"-ra valtana, pontosan
  // az, amit ez a kartya kizar. Ugyanez az osszehasonlitas all a `liveSessions`
  // `current` mezojeben is nehany sorral feljebb.
  const liveMarvinOwnedActive = liveCands.some((c) => {
    const reg = programmerOfFolder(registered, c.workspacePath)
    if (!reg?.marvinOwned) return false
    if (reg.sessionId !== c.sessionId) return false
    const ts = c.lastActivity ?? c.mtime
    return ts == null || now - ts <= LIVE_SESSION_STALE_MS
  })
  // #397: the same freshness check, per project -- one card per project.
  const liveMarvinOwnedActiveProjects = [...new Set(liveCands.filter((c) => {
    const reg = programmerOfFolder(registered, c.workspacePath)
    if (!reg?.marvinOwned || reg.sessionId !== c.sessionId) return false
    const ts = c.lastActivity ?? c.mtime
    return ts == null || now - ts <= LIVE_SESSION_STALE_MS
  }).map((c) => programmerOfFolder(registered, c.workspacePath)!.project))]
  const countsByProject = codeTaskCountsByProject()
  for (const s of registered) {
    const counts = countsByProject[s.project]
    if (s.paused && counts) countsByProject[s.project] = { ...counts, queued: 0 }
  }
  return {
    liveMarvinOwnedActiveProjects,
    countsByProject,
    present: lastSeen > 0 || sessions > 0,
    workerOnline: lastSeen > 0 && now - lastSeen <= WORKER_STALE_MS,
    offlineProjects: registered.filter((r) => !codeProjectWorkerOnline(r.project, now)).map((r) => r.project),
    queued,
    queuedTasks: queuedRows.map((r) => ({
      project: String(r['project'] ?? ''),
      prompt: String(r['prompt'] ?? ''),
    })),
    running: rows.map((r) => ({
      project: String(r['project'] ?? ''),
      prompt: String(r['prompt'] ?? ''),
      // Kartya 15e9476a (#276): az a ful, amiben a futas MOST folyik -- nem a
      // claim-kori. Lasd `effectiveRunSessionId`.
      sessionId: effectiveRunSessionId({
        sessionId: r['session_id'] == null ? null : String(r['session_id']),
        runSessionId: r['run_session_id'] == null ? null : String(r['run_session_id']),
        startFresh: Boolean(r['start_fresh']),
      }),
    })),
    liveSessions,
    liveMeasured: candidatesEverReported,
    quotaBlocked,
    liveRecentlyActive,
    liveMarvinOwnedActive,
  }
}

/** MI LATSZIK A KOD-HID (VS Code) KARTYAJAN ES A TEVEKENYSEG LAPON: a mert
 *  allapotbol EGY helyen keszul a kijelzett allapot, hogy a felulet minden
 *  fogyasztoja (Agensek lap zold jelzoje, Tevekenyseg lap, bal menu szamlaloja,
 *  "mindent ujraindit" megerosites) ugyanazt lassa -- ez az agens-paritas
 *  szabalya a meresre alkalmazva.
 *
 *  KULON FUGGVENY, mert a dontes szabalyait eddig csak SZOVEG-EGYEZTETESSEL
 *  lehetett tesztelni a route-fajlon, az pedig nem latja, mi tortenik futaskor.
 *
 *  A SORREND maga a szabaly (Boss, 2026-09-20: a zold csak akkor alszik el, ha
 *  "mar keszen van a munka, vagy eppen lefagyott, vagy eppen megallt a keret
 *  hianya miatt"):
 *   1. `limited` -- kvota-blokk. Barmilyen elo ful mellett is ez nyer.
 *   2. `stopped` -- nincs online worker, vagy a hid ki van kapcsolva: a kiadott
 *      munkat SENKI nem viszi. Ez a "lefagyott" eset, nem a zold.
 *   3. `working` -- van futo VAGY KIADOTT (sorban allo) feladat, vagy frissen
 *      aktiv marvinOwned beszelgetes. A sorban allas is munka: ki van adva,
 *      nincs kesz. Kartya 5603b3d4, merve 2026-09-20: a #337 javitasi feladat
 *      15:39:24-kor lett kiadva es 15:49:24-kor indult el; kozben a hid szurken
 *      allt, Boss ezert adta ki UGYANAZT a munkat meg egy agensnek.
 *   4. `unknown` -- nincs semmi jel, ES a jeloltlistat ebben a folyamatban meg
 *      nem mertuk (`liveMeasured === false`). A lista MEMORIABAN el, a
 *      szivveres a lemezen: minden dashboard-ujrainditas (deploy) kiuriti, es a
 *      worker csak 60 masodpercenkent kuld felderitest. A nem mert nullat nem
 *      mondjuk "varakozik"-nak.
 *   5. `idle` -- mertunk, es tenyleg nincs munka.
 *
 *  `queuedOnly`: a zoldet EGYEDUL a sor adja (meg nem indult el). A szin marad
 *  zold, de a felulet cimkeje kimondja, hogy a munka inditasra var -- igy a
 *  zold nem allit tobbet, mint amit mertunk. */
export function codeBridgeDisplayState(
  act: CodeBridgeActivity,
  bridgeEnabled: boolean,
): { state: 'limited' | 'stopped' | 'working' | 'unknown' | 'idle'; queuedOnly: boolean } {
  if (act.quotaBlocked) return { state: 'limited', queuedOnly: false }
  if (!(act.workerOnline && bridgeEnabled)) return { state: 'stopped', queuedOnly: false }
  const running = act.running.length > 0
  const queued = act.queued > 0
  if (running || queued || act.liveMarvinOwnedActive) {
    return { state: 'working', queuedOnly: queued && !running && !act.liveMarvinOwnedActive }
  }
  if (!act.liveMeasured) return { state: 'unknown', queuedOnly: false }
  return { state: 'idle', queuedOnly: false }
}

/** #397: queued / running task counts per project. The VS Code cards are one
 *  per project; the bridge-wide totals made EVERY card show "working" when any
 *  single project had a task (Boss, TG 6436: a Marveen task lit up the stock
 *  trading card too). */
export function codeTaskCountsByProject(): Record<string, { queued: number; running: number }> {
  ensureTables()
  const out: Record<string, { queued: number; running: number }> = {}
  const rows = getDb()
    .prepare(`SELECT project, status, COUNT(*) AS n FROM code_tasks WHERE status IN ('queued', 'running') GROUP BY project, status`)
    .all() as Array<{ project: string | null; status: string; n: number }>
  for (const r of rows) {
    const key = String(r.project ?? '')
    const cur = out[key] ?? (out[key] = { queued: 0, running: 0 })
    if (r.status === 'queued') cur.queued = Number(r.n) || 0
    else cur.running = Number(r.n) || 0
  }
  return out
}

/** #397: the display state of ONE project's card, from the same decision as
 *  the bridge-wide `codeBridgeDisplayState` -- only the project's own tasks and
 *  its own Marvin-owned conversation count. Account-wide signals (quota block,
 *  worker online, liveness measured) stay shared: they are not per project. */
export function codeBridgeProjectDisplayStates(
  act: CodeBridgeActivity,
  bridgeEnabled: boolean,
): Record<string, { state: 'limited' | 'stopped' | 'working' | 'unknown' | 'idle'; queuedOnly: boolean; codeSessionId: string | null; waitReason: CodeTaskWaitReason | null }> {
  const projects = new Set<string>([
    ...Object.keys(act.countsByProject),
    ...act.liveMarvinOwnedActiveProjects,
    ...act.running.map((r) => r.project),
    // #1005: one programmer's worker is down while the bridge as a whole answers: its card must say so.
    ...(act.workerOnline ? act.offlineProjects : []),
  ])
  const owned = new Set(act.liveMarvinOwnedActiveProjects)
  const out: Record<string, { state: 'limited' | 'stopped' | 'working' | 'unknown' | 'idle'; queuedOnly: boolean; codeSessionId: string | null; waitReason: CodeTaskWaitReason | null }> = {}
  for (const project of projects) {
    const running = act.running.filter((r) => r.project === project)
    const counts = act.countsByProject[project] ?? { queued: 0, running: 0 }
    // The tail list is capped; the GROUP BY count is not. A running task past
    // the cap still counts as running.
    const runningList = running.length > 0 || counts.running === 0
      ? running
      : [{ project, prompt: '', sessionId: null }]
    const { state, queuedOnly } = codeBridgeDisplayState(
      { ...act, workerOnline: act.workerOnline && !act.offlineProjects.includes(project), running: runningList, queued: counts.queued, liveMarvinOwnedActive: owned.has(project) },
      bridgeEnabled,
    )
    const live = act.liveSessions.find((l) => l.project === project && l.current)
      ?? act.liveSessions.find((l) => l.project === project) ?? null
    out[project] = {
      state,
      queuedOnly,
      codeSessionId: running[0] ? running[0].sessionId : (live ? live.sessionId : null),
      // #812: a card that only says "waiting to start" also says WHAT it waits for.
      waitReason: queuedOnly ? codeProjectWaitReason(project) : null,
    }
  }
  return out
}

export function codeBridgeHealth(now = Date.now()): CodeBridgeHealth {
  ensureTables()
  const db = getDb()
  const workers = listCodeWorkers()
  const lastSeenAt = workers.length > 0 ? (workers[0]?.lastSeenAt ?? null) : null
  const count = (sql: string, args: Record<string, unknown> = {}): number => {
    const row = db.prepare(sql).get(args) as Record<string, unknown> | undefined
    return Number(row?.['n'] ?? 0)
  }
  const dayAgo = now - 24 * 60 * 60 * 1000
  return {
    workerOnline: lastSeenAt !== null && now - lastSeenAt <= WORKER_STALE_MS,
    lastSeenAt,
    workers,
    sessions: count(`SELECT COUNT(*) AS n FROM code_sessions`),
    queued: count(`SELECT COUNT(*) AS n FROM code_tasks WHERE status = 'queued'`),
    running: count(`SELECT COUNT(*) AS n FROM code_tasks WHERE status = 'running'`),
    failed24h: count(`SELECT COUNT(*) AS n FROM code_tasks WHERE status = 'error' AND finished_at >= @t`, { t: dayAgo }),
    done24h: count(`SELECT COUNT(*) AS n FROM code_tasks WHERE status = 'done' AND finished_at >= @t`, { t: dayAgo }),
  }
}
