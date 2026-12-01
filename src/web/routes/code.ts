// REST surface of the VS Code Claude Code bridge.
//
// Two kinds of caller:
//   * PRODUCERS  -- the owner (dashboard / curl), the Telegram code bot, and
//     Marvin's dispatch skill. They create tasks and read status.
//   * THE WORKER -- the Windows-side executor. It reports discovered sessions,
//     claims one task at a time, heartbeats while `claude.exe` runs, and posts
//     the result back.
//
// Every path here sits behind the normal dashboard auth gate (Authorization:
// Bearer <store/.dashboard-token>) -- no new public surface was opened for the
// worker. On top of that, the worker paths additionally require a LOOPBACK peer:
// the Windows host reaches WSL through localhost forwarding and shows up as
// 127.0.0.1 (measured), so a remote caller with a leaked token still cannot
// impersonate the executor or drain the queue.

import { json, readBody, serveFile, reqLang } from '../http-helpers.js'
import { parseMultipart } from '../multipart.js'
import { probeWorkspace, toLocalWorkspacePath } from '../code-bridge-workspace.js'
import { AGENTS_BASE_DIR } from '../agent-config.js'
import { generateSkillMd } from '../agent-scaffold.js'
import { parseHumanSkillScope, withSkillScope, seedGlobalSkill, HUMAN_SKILL_SCOPES } from '../skill-scope.js'
import { atomicWriteFileSync } from '../atomic-write.js'
import { logger } from '../../logger.js'
import { expectedWorkerVersion } from '../code-worker-version.js'
import {
  CODE_PERMISSION_MODE, CODE_MODEL, CODE_WORKTREE_ROOT, PROJECT_ROOT,
  CODE_BOT_TOKEN, CODE_BOT_ALLOWED_CHAT_IDS, CODE_BRIDGE_EXCLUDE,
} from '../../config.js'
import { codeBridgeEnabled } from '../code-bridge-switch.js'
import { executorJobFor } from '../../windows-programs-install.js'
import { adoptOwnExecutor, startExecutorInstall } from '../code-own-executor.js'
import { giveEveryProgrammerOwnSettings, sharedBotToken } from '../code-own-settings.js'
import { makeWorkFolder } from '../code-new-folder.js'
import { sharedBotProject } from '../code-shared-bot.js'
import { probeThisMachine, canInstallHere, installState, startVsCodeInstall, VSCODE_DOWNLOAD_URL, CLAUDE_EXTENSION_URL } from '../../vscode-setup.js'
import {
  listCodeSessions, getCodeSession, upsertCodeSession, deleteCodeSession,
  setCodeProjectPaused, dismissCodeWorkspace, undismissCodeWorkspace, isDismissedWorkspace,
  enqueueCodeTask, getCodeTask, getCodeTaskByPrefix, listCodeTasks,
  claimNextCodeTask, ownerMessagesWaiting, noteWorkerLogin, heartbeatCodeTask, completeCodeTaskDetailed, cancelCodeTask,
  recordCodeTaskEndedSession, recordCodeTaskDispatchWorkspace,
  clearFinishedCodeTasks,
  pruneUnreportedCodeSessions,
  keepCodeSessionForOwner,
  isPrefaceTitle, taskTitleForConversation,
  recordCodeCandidates,
  lastAgentRunSession,
  listCodeCandidates,
  aliasFromWorkspacePath, normalizeAlias, isExcludedProject,
  sameWorkspace, workspaceKey,
  getCodeWorkerProject, codeProjectWorkerOnline, codeWorkersFor,
  recordCodeWorkerSeen, getCodeWorkerVersion, codeBridgeHealth, codeTaskCountsByProject, WORKER_STALE_MS, listCodeTabs,
  requestCodeTabClose, takeCodeTabCloseRequests, findCodeTabLocation, findRunningTaskByRunSession,
  requestFolderBrowse, takeFolderBrowseRequests, recordFolderBrowseResult, getFolderBrowse,
  activeCodeBridgeLimit, sessionSide,
  type CodeTaskStatus, type CodeTaskOrigin, type CodeTab,
} from '../code-bridge-store.js'
import {
  getCodeProjectSettings, saveCodeProjectSettings, projectPermissionMode, projectDispatchModel,
  type CodeProjectSettings, type CodeProjectSettingsPatch,
} from '../code-bridge-project-settings.js'
import { readCodeConversation, statCodeConversation, locateLocalTranscript } from '../code-conversation.js'
import { displayName } from '../code-folder-browse.js'
import { readFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync, copyFileSync, readdirSync, statSync, rmSync } from 'node:fs'
import { join, extname, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { getEffectiveSettingValue, setOverride } from '../../settings-store.js'
import { notifyCodeTaskFinished, notifyCodeTaskPartial, notifyCodeTaskDeferred } from '../code-bridge-notify.js'
import { resolveCodeBotIdentity, peekCodeBotIdentity } from '../code-bridge-telegram.js'
import { readBrokerConfig } from '../context-broker-store.js'
import { BROKER_ROLE_IDS } from '../../context-broker.js'
import { withCodeTaskPreamble } from '../code-task-preamble.js'
import { resolveTaskWorkspace } from '../code-live-tree-worktree.js'
import { knownModelCostPerM } from '../model-suggest.js'
import type { RouteContext } from './types.js'

/** #1005: one programmer's own settings plus what applies to it right now. The bot token is never echoed. */
function projectSettingsView(project: string, own: CodeProjectSettings = getCodeProjectSettings(project), now = Date.now()) {
  const workers = codeWorkersFor(project)
  const newest = workers[0] ?? null
  const releaseModel = projectDispatchModel(project, effectiveDispatchModel())
  return {
    ownWorker: own.ownWorker,
    own: { permissionMode: own.permissionMode, model: own.model, allowedChatIds: own.allowedChatIds },
    botConfigured: own.botToken.length > 0,
    // Whose bot it is, as far as already known (`null` = no own bot, or not asked yet).
    bot: peekCodeBotIdentity(own.botToken),
    permissionMode: projectPermissionMode(project, CODE_PERMISSION_MODE),
    releaseModel: releaseModel || null,
    releaseCostPerMInput: releaseModel ? knownModelCostPerM(releaseModel) : null,
    // Never checked in (null) and silent (a time in the past) are two different answers.
    worker: {
      online: codeProjectWorkerOnline(project, now),
      lastSeenAt: newest ? newest.lastSeenAt : null,
      host: newest ? newest.host : null,
      version: newest ? newest.version : null,
    },
  }
}

/** #1005: folder browsing goes to the shared worker; project workers get it only when no shared one answers, so
 *  two machines cannot answer the same request with their own drives. */
function browseRequestsFor(workerProject: string, now = Date.now()): { id: string; path: string }[] {
  if (workerProject && codeBridgeHealth(now).workers.some((w) => !w.project && now - w.lastSeenAt <= WORKER_STALE_MS)) return []
  return takeFolderBrowseRequests()
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/**
 * Which kind of host Marveen itself runs on -- 'wsl', 'windows' or 'unix'.
 *
 * This decides what the install card may print as the token's path, and there
 * is exactly one topology where a `\\wsl.localhost\...` path is right. A
 * fresh install can just as easily be Marveen native on Windows, or Marveen on
 * a Linux host with the worker on a separate PC -- and the page prints what it
 * is told, so guessing wrong hands the new owner a command that cannot work
 * and no hint as to why.
 *
 * `WSL_DISTRO_NAME` is NOT the detector: it is absent under a systemd user
 * service, which is how Marveen actually runs. /proc/version carries the
 * 'microsoft' marker in every WSL2 kernel and survives losing the env.
 */
export function detectHostKind(): 'wsl' | 'windows' | 'unix' {
  if (process.platform === 'win32') return 'windows'
  if (process.platform !== 'linux') return 'unix'
  if (process.env['WSL_DISTRO_NAME'] || process.env['WSL_INTEROP']) return 'wsl'
  try {
    if (/microsoft/i.test(readFileSync('/proc/version', 'utf8'))) return 'wsl'
  } catch {
    // No /proc (a container without it, a BSD): plain unix is the safe answer.
  }
  return 'unix'
}

// ---- identitas + skillek: hol laknak a fajlok -------------------------------
//
// A kod-hid egy UGYNOK a feluleten, de nincs `agents/<nev>` mappaja, ezert a
// sajat holmija ide kerul. Friss telepitesen ez a mappa NINCS meg: minden
// olvaso ag ugy van megirva, hogy a hianya = "meg nincs beallitva", nem hiba.
const CODE_BRIDGE_DIR = join(PROJECT_ROOT, 'store', 'code-bridge')
const VSCODE_OFFER_FILE = join(PROJECT_ROOT, 'store', 'vscode-offer.json')
const AVATAR_EXTS = ['.png', '.jpg', '.jpeg', '.webp']

function avatarCandidates(): string[] {
  return AVATAR_EXTS.map((ext) => join(CODE_BRIDGE_DIR, `avatar${ext}`))
}

function findCodeBridgeAvatar(): string | null {
  for (const p of avatarCandidates()) if (existsSync(p)) return p
  return null
}

/** Mappaneve lesz belole, tehat ugyanaz a szigor kell, mint az ugynok-skillekre:
 *  se `..`, se elvalaszto, se rejtett nev. Ures string = elutasitas. */
function sanitizeCodeSkillName(raw: string): string {
  const name = (raw || '').trim().replace(/\s+/g, '-')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) return ''
  if (name.includes('..')) return ''
  return name
}

/** Egy VS Code-projekt skilljei a MAPPAJABAN laknak (`.claude/skills/`), mert a
 *  headless `claude.exe` is onnan olvassa oket. Nem Marveen `~/.claude/skills`-e:
 *  az egy MASIK gep masik fajlrendszere, oda irt skillt a Windows-oldali Claude
 *  soha nem latna. */
function codeSkillsDir(localWorkspacePath: string): string {
  return join(localWorkspacePath, '.claude', 'skills')
}

function readCodeSkillDescription(dir: string): string {
  try {
    const md = readFileSync(join(dir, 'SKILL.md'), 'utf-8')
    const fm = md.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    const desc = fm?.[1]?.match(/^description:\s*(.+)$/m)?.[1]?.trim()
    if (desc) return desc.replace(/^["']|["']$/g, '')
    // Nincs frontmatter: az elso ertelmes sor is tobb a semminel.
    const line = md.split('\n').find((l) => l.trim() && !l.startsWith('#') && !l.startsWith('---'))
    return (line ?? '').trim()
  } catch {
    return ''
  }
}

function isLoopback(remote: string | undefined): boolean {
  return Boolean(remote && LOOPBACK.has(remote))
}

/** A malformed percent-escape ("%", "%zz") makes decodeURIComponent THROW, and
 *  an uncaught throw in a route turns a bad URL into a 500 "Szerver hiba". The
 *  raw segment is the honest fallback: it simply will not match any id. */
function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

async function parseJsonBody<T>(ctx: RouteContext): Promise<T | null> {
  try {
    const body = await readBody(ctx.req, { maxBytes: 2 * 1024 * 1024 })
    if (body.length === 0) return {} as T
    return JSON.parse(body.toString()) as T
  } catch {
    return null
  }
}

/**
 * A flotta sajat agens-munkakonyvtara-e (`<PROJECT_ROOT>/agents/<nev>`).
 *
 * Host-agnosztikus: a telepites SAJAT gyokerebol szarmazik (AGENTS_BASE_DIR),
 * nem beegetett utvonalbol -- egy masik gepen mashol all, es ott is mukodik.
 * Maga az `agents` mappa NEM esik ide, csak ami ALATTA van: ha valaki oda
 * nyitna egy beszelgetest, az valodi valasztas volt.
 */
export function isUnderAgentsDir(localPath: string): boolean {
  const base = workspaceKey(AGENTS_BASE_DIR)
  if (!base) return false
  return workspaceKey(localPath).startsWith(base + '/')
}

/**
 * Is this workspace a TEMPORARY folder (the system temp directory of either side)?
 *
 * #914, measured 2026-11-13: an isolated test instance's Workbench chat opened a Claude
 * conversation in its throw-away depot under `/tmp`. Discovery registered the folder as a
 * project, the owner got a second external-programmer card nobody asked for, and the
 * fallback pick sent two real Workbench chats into the scratch folder. A temporary folder
 * is where tests and tools work, not where a project lives -- so discovery does not turn
 * it into a card BY ITSELF. It stays visible as a candidate, and a hand-made (pinned)
 * connection is kept: this is a default, not a limit.
 *
 * Host-agnostic: the server's own temp directory comes from the OS, the rest are the
 * fixed temp locations of Linux and Windows. Only a path prefix counts -- a real folder
 * that merely has "tmp" or "Temp" in its name is not temporary.
 */
export function isTempWorkspacePath(workspacePath: string): boolean {
  const raw = String(workspacePath ?? '').trim()
  if (!raw) return false
  const under = (key: string, base: string): boolean => !!base && base !== '/' && (key === base || key.startsWith(base + '/'))
  // The WSL UNC form is parsed here too (not only through toLocalWorkspacePath, which on a
  // Windows server returns the path unchanged), so the verdict does not depend on the host.
  const unc = raw.match(/^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)?$/i)
  const local = unc ? (unc[1] ?? '\\').replace(/\\/g, '/') || '/' : toLocalWorkspacePath(raw)
  if (local) {
    const key = workspaceKey(local)
    for (const base of [tmpdir(), '/tmp', '/var/tmp']) if (under(key, workspaceKey(base))) return true
  }
  // Windows side: the user's and the system's temp directory, on any drive -- both as
  // `C:\...` and as WSL sees the same folder (`/mnt/c/...`).
  const asDrive = (p: string): string => p.replace(/\\/g, '/').toLowerCase().replace(/^\/mnt\/([a-z])(\/|$)/, '$1:$2')
  return [raw, local ?? ''].some((p) => {
    const win = asDrive(p)
    return /^[a-z]:\/users\/[^/]+\/appdata\/local\/temp(\/|$)/.test(win) || /^[a-z]:\/windows\/temp(\/|$)/.test(win)
  })
}

/**
 * A DISPATCH WORKTREE-e ez az ut (`<liveRoot>/.worktrees/code-<ref>`).
 *
 * A telepites SAJAT git worktree-gyokere (`.worktrees/`) alatt MINDEN mappa
 * UGYANANNAK a reponak egy munkafaja -- nem kulon projekt. Ket forras tolti fel:
 *  - a kiadott (dispatch) kanban-feladat izolalt build-mappaja
 *    (resolveTaskWorkspace -> worktreeNameFor => `code-<ref>`), es
 *  - az agens-fejlesztoi worktree-k (`agent-worktree.sh`, pl. `l3-...`).
 * Mindket esetben a worker felderiti a worktree-ben NYITOTT VS Code ablakot, es
 * kulon PROJEKTKENT jelentene be -- egy duplikalt "Marvin VS Code" kartya a
 * valodi projekt mellett (Boss #960: "3 vscode kartya", pedig csak 1 valodi van).
 *
 * Ezert a szuro a TELJES worktree-gyokeret zarja ki, nem csak a `code-` prefixet:
 * Boss (2026-09-16) kifejezett kovetelmenye, hogy SEMMILYEN javitas/agens keze
 * nyoman ne keletkezhessen ujra 3 (vagy tobb) VS Code kartya. Barmelyik worktree-
 * ablak duplikatum, tehat egyik sem lehet projekt-kartya.
 *
 * Host-agnosztikus: az alap a telepites SAJAT worktree-gyokerebol szarmazik
 * (CODE_WORKTREE_ROOT, kulonben `<PROJECT_ROOT>/.worktrees`), nem beegetett
 * utvonalbol. FIGYELEM (#289): ezt a szurot NE lazitsd es NE kerüld meg -- a
 * `code-bridge` regresszios teszt bukik, ha egy worktree-ablak megint kartyava
 * valna.
 */
export function isRepoWorktreePath(localPath: string): boolean {
  const root = workspaceKey(CODE_WORKTREE_ROOT ?? join(PROJECT_ROOT, '.worktrees'))
  if (!root) return false
  const key = workspaceKey(localPath)
  // A gyoker maga (ha valaki azt nyitja meg) es barmely alatta levo mappa is ide esik.
  return key === root || key.startsWith(root + '/')
}

/** #1042: a folder the owner did not make: a temporary one, or a work tree of this install. */
export function isOwnWorkFolder(workspacePath: string): boolean {
  if (isTempWorkspacePath(workspacePath)) return true
  const local = toLocalWorkspacePath(workspacePath)
  return !!local && isRepoWorktreePath(local)
}

// A KIADOTT MUNKA modellje ELOBOL, nem a boot-ideju `CODE_MODEL` konstansbol.
// Boss, 2026-09-13: a Marvin VS Code kulso programozo REJTETT sessionokben
// dolgozik, amiket a VS Code-ban nem lat/nem tud atallitani -- a modellt CSAK a
// dashboardrol lehet allitani. Ha a boot-konstanst hasznalnank, a valasztobeli
// valtozas csak dashboard-restart utan hatna (gyakorlatilag disz). Az override-
// tarat elobol olvasva a kovetkezo kiadott munka MAR az uj modellel indul.
// Ures = ervenyes valasztas: nincs `--model`, a CLI sajat valasztasa marad.
function effectiveDispatchModel(): string {
  return String(getEffectiveSettingValue('CODE_MODEL') ?? '').trim()
}

// #425: hold new tasks back from a worker that reported an older script
// version, so the empty claim makes it update itself. Per host, in memory: a
// dashboard restart only restarts the grace window.
const OUTDATED_GATE_MS = 10 * 60_000
const outdatedSince = new Map<string, number>()
export function outdatedWorkerHeld(host: string, now = Date.now()): boolean {
  const expect = expectedWorkerVersion()
  const have = getCodeWorkerVersion(host)
  if (expect === null || have === null || have === expect) { outdatedSince.delete(host); return false }
  const since = outdatedSince.get(host) ?? now
  if (!outdatedSince.has(host)) {
    outdatedSince.set(host, now)
    logger.warn({ host, have, expect }, 'code-bridge: outdated worker -- no new task until it updates itself')
  }
  return now - since < OUTDATED_GATE_MS
}

export async function tryHandleCode(ctx: RouteContext): Promise<boolean> {
  const { res, path, method, url } = ctx
  if (!path.startsWith('/api/code/')) return false

  // The health/config/installer surface answers even when the bridge is OFF --
  // that is exactly when the owner needs to see WHY nothing happens and switch it
  // back on. Gating these too would mean the only way back from a switch flipped
  // in the UI is hand-editing a file, which is the failure this whole page exists
  // to remove. Everything that actually MOVES a task stays behind the gate.
  // Az avatar a kartya IKONJA: kikapcsolt hid mellett is latszik a kartya,
  // tehat az ikonjanak is latszania kell -- kulonben a kikapcsolas ugy nezne
  // ki, mintha az ugynok identitasa is elveszett volna.
  const alwaysOn = path === '/api/code/health' || path === '/api/code/config'
    || path === '/api/code/worker-script' || path === '/api/code/avatar'
    // #1040: setting up the external programmer starts BEFORE the bridge is on.
    || path === '/api/code/vscode' || path === '/api/code/vscode/install' || path === '/api/code/vscode/offer'
    || path === '/api/code/executor/install'
    // #923: the project cards stay on the Team page when the whole bridge is switched off (they show as stopped),
    // so the read-only project list answers too. Moving a task stays behind the gate.
    || (path === '/api/code/projects' && method === 'GET')
    // The cards keep their Pause / Resume button then, so pressing it must work: it only flips one project's flag.
    || (method === 'POST' && /^\/api\/code\/projects\/[^/]+\/pause$/.test(path))
    // #1005: one programmer's settings are set up while the bridge may still be off.
    || /^\/api\/code\/projects\/[^/]+\/settings$/.test(path)
  if (!codeBridgeEnabled() && !alwaysOn) {
    json(res, { error: 'code bridge disabled (CODE_BRIDGE_ENABLED=0)', errorKey: 'cb.err.bridge_disabled' }, 503)
    return true
  }

  // ---- projects / session map -------------------------------------------

  // ---- #1040: is VS Code here, and installing it from the page -----------
  if (path === '/api/code/vscode' && method === 'GET') {
    const probe = await probeThisMachine()
    json(res, {
      ...probe,
      canInstall: canInstallHere(probe.host),
      install: installState(),
      executorInstall: executorJobFor().state(),
      downloadUrl: VSCODE_DOWNLOAD_URL,
      extensionUrl: CLAUDE_EXTENSION_URL,
      // The one-time question on a new install: never answered, and no programmer yet.
      offer: !existsSync(VSCODE_OFFER_FILE) && listCodeSessions().length === 0,
    })
    return true
  }
  if (path === '/api/code/vscode/offer' && method === 'POST') {
    const body = await parseJsonBody<{ answer?: string }>(ctx)
    const answer = body?.answer === 'yes' ? 'yes' : 'later'
    mkdirSync(dirname(VSCODE_OFFER_FILE), { recursive: true })
    atomicWriteFileSync(VSCODE_OFFER_FILE, JSON.stringify({ answer, at: new Date().toISOString() }))
    json(res, { saved: answer })
    return true
  }
  // Only the owner's own click on the page starts an installation.
  if (path === '/api/code/vscode/install' && method === 'POST') {
    const probe = await probeThisMachine()
    const started = startVsCodeInstall(probe.host)
    if (!started.ok) { json(res, { error: 'cannot install from here on this system', errorKey: 'vsc.err.not_supported' }, 409); return true }
    json(res, { ...started, install: installState() })
    return true
  }

  // #1041: the Windows executor, installed by one click of the owner instead of two downloads and a pasted command.
  // #1043: with a project, the install (and its state) is that programmer's own executor.
  if (path === '/api/code/executor/install' && method === 'GET') {
    const host = (await probeThisMachine()).host
    const project = normalizeAlias(url.searchParams.get('project') ?? '')
    json(res, { canInstall: canInstallHere(host), install: executorJobFor(project).state() })
    return true
  }
  if (path === '/api/code/executor/install' && method === 'POST') {
    const body = await parseJsonBody<{ project?: string }>(ctx)
    const asked = String(body?.project ?? '').trim()
    const project = asked ? normalizeAlias(asked) : ''
    if (asked && !project) { json(res, { error: 'a name is required', errorKey: 'cb.err.new_name_required' }, 400); return true }
    try {
      if (await startExecutorInstall(project) === 'not_supported') {
        json(res, { error: 'cannot install from here on this system', errorKey: 'winst.err.not_supported' }, 409)
        return true
      }
    } catch (err) {
      logger.warn({ err, project }, 'code-bridge: the executor install could not be prepared')
      json(res, { error: 'could not prepare the install', errorKey: 'winst.err.prepare' }, 500)
      return true
    }
    json(res, { project, install: executorJobFor(project).state() })
    return true
  }

  // ---- health / config / installer --------------------------------------
  //
  // Everything below exists so the bridge can be OPERATED from the dashboard
  // alone. Before these, a fresh install had no way to see whether the executor
  // was alive, no way to set the bot token without hand-editing .env, and no
  // way to get the worker onto Windows without a terminal.

  if (path === '/api/code/health' && method === 'GET') {
    const health = codeBridgeHealth()
    // Where the worker will read the dashboard token from, AS THE WORKER'S OWN
    // MACHINE SEES IT -- or `null` when no such path exists, which is the case
    // whenever the worker is on a DIFFERENT machine than Marveen. A null here
    // is not a failure: it tells the page to print the `-Token` form instead of
    // a path that would resolve to nothing on the executor's side.
    //
    // WSL_DISTRO_NAME is absent under a systemd user service, so 'Ubuntu' is the
    // fallback -- wrong only on a renamed distro, where the owner can still edit
    // the printed path by hand.
    const distro = (process.env['WSL_DISTRO_NAME'] ?? '').trim() || 'Ubuntu'
    const hostKind = detectHostKind()
    const winRoot = PROJECT_ROOT.replace(/\//g, '\\')
    const tokenPath =
      hostKind === 'wsl' ? `\\\\wsl.localhost\\${distro}${winRoot}\\store\\.dashboard-token`
      : hostKind === 'windows' ? `${winRoot}\\store\\.dashboard-token`
      : null
    // Hany mappat TALALT MAR a vegrehajto, amibol meg nem lett projekt. Enelkul
    // a nulla-projektes kartya csak azt tudja mondani, hogy "nyiss meg egy
    // projektet VS Code-ban" -- ami annak a tulajdonosnak, akinek az egyetlen
    // workspace-e kizarva var a listaban, pont a rossz iranyba mutat.
    const knownWorkspaces = listCodeSessions()
    let candFree = 0
    let candExcluded = 0
    // Boss, 2026-08-23: "a vscode os kartyarol eltunt minden miert ?" -- egy
    // levett mappa utan a kartya ugyanazt mondta, mint egy FRISS telepites
    // ("meg egyik sincs felveve"), holott a ket allapot nem ugyanaz. A nulla
    // ket dolgot jelent, ezert a levett mappakat KULON szamoljuk, es a felulet
    // ki is mondja, hogy nem hianyzik, hanem le van veve.
    let candDismissed = 0
    for (const c of listCodeCandidates()) {
      if (knownWorkspaces.some((k) => sameWorkspace(k.workspacePath, c.workspacePath))) continue
      if (isOwnWorkFolder(c.workspacePath)) continue
      if (isDismissedWorkspace(c.workspacePath)) candDismissed++
      else if (isExcludedProject(normalizeAlias(aliasFromWorkspacePath(c.workspacePath)))) candExcluded++
      else candFree++
    }
    json(res, {
      ...health,
      candidates: { free: candFree, excluded: candExcluded, dismissed: candDismissed },
      // Van-e sajat ikonja a hidnak. Merve (letezik-e a fajl), nem feltetelezve:
      // `false` mellett a kartya a monogramot rajzolja, ami friss telepitesen a
      // helyes alapertelmezes.
      avatar: findCodeBridgeAvatar() !== null,
      staleAfterMs: WORKER_STALE_MS,
      enabled: codeBridgeEnabled(),
      // The switch is live (#993), so the saved and the running value are the same; the field stays for pages
      // that still compare the two.
      savedEnabled: codeBridgeEnabled(),
      permissionMode: CODE_PERMISSION_MODE,
      // The token itself is NEVER returned -- only whether one is configured.
      botConfigured: sharedBotToken().length > 0,
      // A kartya NEVE. `reason` valasztja szet a "nincs bot beallitva"-t a
      // "van, de nem tudtam lekerdezni"-tol; a masodikat a felulet kimondja.
      codeBot: await resolveCodeBotIdentity(),
      // #1043: the programmer the shared code bot belongs to ('' = nobody yet).
      codeBotProject: sharedBotProject(),
      allowedChatIds: CODE_BOT_ALLOWED_CHAT_IDS,
      excluded: CODE_BRIDGE_EXCLUDE,
      // `tokenFile` is the path on THIS machine (always true, whatever the
      // topology) so a remote-worker install can be told which file to open.
      installHint: { tokenPath, distro, hostKind, tokenFile: `${PROJECT_ROOT}/store/.dashboard-token` },
    })
    return true
  }

  // The five settings the bridge runs on. A secret is reported as a boolean
  // ("is one set"), never echoed back -- a page that redisplays a bot token
  // puts it in the browser history, the DOM and every screenshot.
  if (path === '/api/code/config' && method === 'GET') {
    json(res, {
      // Always 1/0: .env may spell it true/yes/off, and the page compares with '1' (#993).
      CODE_BRIDGE_ENABLED: codeBridgeEnabled() ? '1' : '0',
      CODE_PERMISSION_MODE: String(getEffectiveSettingValue('CODE_PERMISSION_MODE')),
      CODE_MODEL: String(getEffectiveSettingValue('CODE_MODEL')),
      CODE_BOT_ALLOWED_CHAT_IDS: String(getEffectiveSettingValue('CODE_BOT_ALLOWED_CHAT_IDS')),
      CODE_BRIDGE_EXCLUDE: String(getEffectiveSettingValue('CODE_BRIDGE_EXCLUDE')),
      botConfigured: String(getEffectiveSettingValue('CODE_BOT_TOKEN')).length > 0,
      CODE_BOT_PROJECT: sharedBotProject(),
      // Stored values differ from LIVE ones until the dashboard restarts; the
      // page uses this to show the "restart needed" badge honestly instead of
      // pretending a saved setting already took effect.
      live: {
        enabled: codeBridgeEnabled(),
        permissionMode: CODE_PERMISSION_MODE,
        // A modell MAR elobol jon (a claim is ezt hasznalja), ezert a "live" es
        // a "stored" ertek egyezik -> nincs hamis "ujrainditas kell" jelzes a
        // modellnel. A tobbi mezo boot-ideju konstans marad.
        model: effectiveDispatchModel(),
        botConfigured: sharedBotToken().length > 0,
        allowedChatIds: CODE_BOT_ALLOWED_CHAT_IDS,
        excluded: CODE_BRIDGE_EXCLUDE,
      },
    })
    return true
  }

  if (path === '/api/code/config' && method === 'POST') {
    const body = await parseJsonBody<Record<string, unknown>>(ctx)
    if (!body) { json(res, { error: 'invalid JSON', errorKey: 'cb.err.invalid_json' }, 400); return true }
    const ALLOWED = [
      'CODE_BRIDGE_ENABLED', 'CODE_PERMISSION_MODE', 'CODE_MODEL', 'CODE_BOT_TOKEN',
      'CODE_BOT_ALLOWED_CHAT_IDS', 'CODE_BRIDGE_EXCLUDE', 'CODE_BOT_PROJECT',
    ]
    const saved: string[] = []
    // Only a value that really CHANGED can ask for a restart: the page posts every field of a form at once.
    const changed: string[] = []
    for (const key of ALLOWED) {
      if (!(key in body)) continue
      const raw = body[key]
      // An untouched secret field posts back empty; that must not silently WIPE
      // a configured token. Clearing is deliberate: send null.
      if (key === 'CODE_BOT_TOKEN' && raw === '') continue
      const before = String(getEffectiveSettingValue(key))
      const out = setOverride(key, raw === null ? '' : raw)
      if (!out.ok) { json(res, { error: key + ': ' + out.error, errorKey: 'cb.err.config_invalid', errorParams: { key, detail: out.error } }, 400); return true }
      saved.push(key)
      if (String(getEffectiveSettingValue(key)) !== before) changed.push(key)
    }
    if (saved.length === 0) { json(res, { error: 'no known settings in body', errorKey: 'cb.err.no_known_settings' }, 400); return true }
    logger.info({ saved }, 'code-bridge: config updated from dashboard')
    // A CODE_MODEL es a fokapcsolo (#993) AZONNAL el -- ezek NEM igenyelnek
    // ujrainditast. A tobbi mezo boot-ideju konstans, azoknal marad a
    // restart-jelzes. Igy egy modell-valtas utan a felulet nem hazudik
    // "ujrainditas kell"-t (Boss, 2026-09-13: eddig ez tette hasznalhatatlanna).
    const restartRequired = changed.some((k) => k !== 'CODE_MODEL' && k !== 'CODE_BRIDGE_ENABLED' && k !== 'CODE_BOT_PROJECT')
    json(res, { saved, restartRequired, modelLive: saved.includes('CODE_MODEL') })
    return true
  }

  // Hands the worker's own source to the browser, so Windows can be set up by
  // downloading two files from this page -- no repo checkout, no UNC path to
  // type, no terminal. Served from PROJECT_ROOT and hard-restricted to the two
  // known basenames: a path parameter here would be an arbitrary file read
  // behind the dashboard token.
  if (path === '/api/code/worker-script' && method === 'GET') {
    const which = url.searchParams.get('file') === 'cmd' ? 'cmd' : 'ps1'
    const name = which === 'cmd' ? 'marvin-code-worker.cmd' : 'marvin-code-worker.ps1'
    try {
      const text = readFileSync(join(PROJECT_ROOT, 'scripts', 'windows', name), 'utf8')
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="' + name + '"',
        'Cache-Control': 'no-store',
      })
      res.end(text)
    } catch (err) {
      logger.warn({ err, name }, 'code-bridge: worker script unreadable')
      json(res, { error: 'worker script not found in this install', errorKey: 'cb.err.worker_script_missing' }, 404)
    }
    return true
  }

  // ---- IDENTITAS: a kartya ikonja ---------------------------------------
  //
  // Boss, 2026-08-23: "attekintesben lehessen ugy pld az ikont kepet
  // valtoztatni". Ugyanaz a ket ut, mint barmelyik ugynok-kartyan: galeriabol
  // valasztas vagy sajat kep feltoltese -- vegig a FELULETROL, terminal nelkul.
  if (path === '/api/code/avatar') {
    if (method === 'GET') {
      const found = findCodeBridgeAvatar()
      // A 404 itt NEM hiba: azt jelenti, hogy meg nincs beallitva kep, es a
      // felulet a monogramot rajzolja. Friss telepitesen ez a normalis allapot.
      if (!found) { json(res, { error: 'no avatar set' }, 404); return true }
      serveFile(ctx.req, res, found, { cacheSeconds: 3600 })
      return true
    }

    if (method === 'DELETE') {
      for (const p of avatarCandidates()) { try { unlinkSync(p) } catch { /* nem volt ott */ } }
      json(res, { ok: true })
      return true
    }

    if (method === 'POST') {
      const contentType = ctx.req.headers['content-type'] || ''
      const body = await readBody(ctx.req, { maxBytes: 4 * 1024 * 1024 })
      // A regi kepeket takaritani KELL (kulonben egy .png utan feltoltott .jpg
      // mellett a regi .png maradna "az" avatar), de CSAK akkor, amikor mar van
      // mit a helyere tenni. Elobb torolni annyit jelentene, hogy egy elhasalt
      // feltoltes (nincs fajl a kerelemben, nem letezo galeria-kep) elveszi a
      // meglevo ikont is -- a felhasznalo egy sikertelen muvelet utan MEG
      // rosszabb allapotban lenne, mint elotte.
      const replaceAvatar = (write: (target: string) => void, ext: string): void => {
        mkdirSync(CODE_BRIDGE_DIR, { recursive: true })
        for (const p of avatarCandidates()) { try { unlinkSync(p) } catch { /* nem volt ott */ } }
        write(join(CODE_BRIDGE_DIR, `avatar${ext}`))
      }

      if (contentType.includes('application/json')) {
        let galleryAvatar = ''
        try { galleryAvatar = String((JSON.parse(body.toString()) as { galleryAvatar?: string }).galleryAvatar ?? '') } catch { /* lentebb elbukik */ }
        if (!galleryAvatar) { json(res, { error: 'no avatar specified', errorKey: 'cb.err.no_avatar_specified' }, 400); return true }
        if (galleryAvatar.includes('..') || galleryAvatar.includes('/') || galleryAvatar.includes('\\')) {
          json(res, { error: 'invalid avatar name', errorKey: 'cb.err.invalid_avatar_name' }, 400); return true
        }
        const srcPath = join(PROJECT_ROOT, 'web', 'avatars', galleryAvatar)
        if (!existsSync(srcPath)) { json(res, { error: 'avatar not found', errorKey: 'cb.err.avatar_not_found' }, 404); return true }
        const ext = AVATAR_EXTS.includes(extname(galleryAvatar).toLowerCase()) ? extname(galleryAvatar).toLowerCase() : '.png'
        replaceAvatar((target) => copyFileSync(srcPath, target), ext)
        json(res, { ok: true })
        return true
      }

      const { file } = parseMultipart(body, contentType)
      if (!file) { json(res, { error: 'no file uploaded', errorKey: 'cb.err.no_file_uploaded' }, 400); return true }
      const ext = AVATAR_EXTS.includes(extname(file.name).toLowerCase()) ? extname(file.name).toLowerCase() : '.png'
      replaceAvatar((target) => writeFileSync(target, file.data), ext)
      json(res, { ok: true })
      return true
    }
  }

  // ---- SKILLEK ----------------------------------------------------------
  //
  // Boss, 2026-08-23: "skilleket is lehet ehhez irni. ugye miert ne lhetne."
  //
  // Egy VS Code-projekt skilljei a projekt SAJAT mappajaban laknak
  // (`<workspace>/.claude/skills/<nev>/SKILL.md`), mert a feladatot vegrehajto
  // headless `claude.exe` is onnan olvassa oket. Marveen `~/.claude/skills`-e
  // ide nem jo: az egy masik gep masik fajlrendszere.
  //
  // ★ EZERT VAN MINDEN VALASZBAN `reachable` + `reason`. A dashboard a WSL-ben
  // ul, a mappa a Windowson; ha nem latunk oda, a nulla skill NEM azt jelenti,
  // hogy nincs egy sem. A kettot a felulet KULON mondja ki, es az okot a
  // tenyleges hibauzenetbol veszi -- nem talalgatja.
  if (path === '/api/code/skills') {
    const project = normalizeAlias(url.searchParams.get('project') ?? '')
    const readProject = (alias: string): { session: ReturnType<typeof getCodeSession>; probe: ReturnType<typeof probeWorkspace> | null } => {
      const session = getCodeSession(alias)
      return { session, probe: session ? probeWorkspace(session.workspacePath, reqLang(ctx.req, url)) : null }
    }

    if (method === 'GET') {
      if (!project) { json(res, { error: 'project query parameter is required', errorKey: 'cb.err.project_required' }, 400); return true }
      const { session, probe } = readProject(project)
      if (!session || !probe) { json(res, { error: 'unknown project: ' + project, errorKey: 'cb.err.unknown_project', errorParams: { project } }, 404); return true }
      if (!probe.reachable) {
        json(res, { project, ...probe, skills: [] })
        return true
      }
      const dir = codeSkillsDir(probe.localPath!)
      let skills: Array<{ name: string; description: string; hasSkillMd: boolean }> = []
      try {
        skills = readdirSync(dir)
          .filter((f) => { try { return statSync(join(dir, f)).isDirectory() } catch { return false } })
          .map((f) => ({
            name: f,
            description: readCodeSkillDescription(join(dir, f)),
            hasSkillMd: existsSync(join(dir, f, 'SKILL.md')),
          }))
      } catch (err) {
        // A mappa hianya a normalis kezdoallapot (meg egy skill sincs); barmi
        // MAS olvasasi hiba viszont "nem latok oda", es ki kell mondani.
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'ENOENT') {
          json(res, { project, ...probe, reachable: false, reason: err instanceof Error ? err.message : String(err), skills: [] })
          return true
        }
      }
      json(res, { project, ...probe, skillsDir: dir, skills })
      return true
    }

    if (method === 'POST') {
      const body = await parseJsonBody<{ project?: string; name?: string; description?: string; skillScope?: string }>(ctx)
      if (!body) { json(res, { error: 'invalid JSON', errorKey: 'cb.err.invalid_json' }, 400); return true }
      const alias = normalizeAlias(String(body.project ?? ''))
      const skillName = sanitizeCodeSkillName(String(body.name ?? ''))
      const description = String(body.description ?? '').trim()
      if (!alias) { json(res, { error: 'project is required', errorKey: 'cb.err.project_required' }, 400); return true }
      if (!skillName) { json(res, { error: 'invalid skill name', errorKey: 'cb.err.invalid_skill_name' }, 400); return true }
      if (!description) { json(res, { error: 'skill description is required', errorKey: 'cb.err.skill_description_required' }, 400); return true }
      // Scope nelkul itt sincs skill -- a kapu minden letrehozo uton ugyanaz.
      const skillScope = parseHumanSkillScope(body.skillScope)
      if (!skillScope) {
        json(res, { error: 'skillScope is required', errorKey: 'cb.err.skill_scope_required', allowed: HUMAN_SKILL_SCOPES, code: 'skill_scope_required' }, 400)
        return true
      }

      const { session, probe } = readProject(alias)
      if (!session || !probe) { json(res, { error: 'unknown project: ' + alias, errorKey: 'cb.err.unknown_project', errorParams: { project: alias } }, 404); return true }
      // Nem irunk vakon: ha nem latunk a mappara, azt mondjuk meg, es nem azt,
      // hogy "sikerult". A `reason` a tenyleges hibauzenet.
      if (!probe.reachable) { json(res, { error: probe.reason, errorKey: 'cb.err.project_unreachable', errorParams: { reason: probe.reason }, ...probe }, 409); return true }

      const skillDir = join(codeSkillsDir(probe.localPath!), skillName)
      if (existsSync(skillDir)) { json(res, { error: 'skill already exists', errorKey: 'cb.err.skill_exists' }, 409); return true }
      mkdirSync(skillDir, { recursive: true })
      let seeded = false
      try {
        const skillMd = withSkillScope(await generateSkillMd(skillName, description), skillScope, skillName)
        atomicWriteFileSync(join(skillDir, 'SKILL.md'), skillMd)
        // Egy kod-projektben szuletett altalanos skill is beeg a Marveenbe:
        // "menet kozben is ha egy olyan altalanos skill jon letre azt is mind
        // be kell egetni" (Boss, 2026-08-30).
        seeded = seedGlobalSkill(skillName, skillMd, skillScope).seeded
      } catch (err) {
        rmSync(skillDir, { recursive: true, force: true })
        logger.warn({ err, alias, skillName }, 'code-bridge: skill generation failed')
        json(res, { error: err instanceof Error ? err.message : String(err), errorKey: 'cb.err.skill_generate_failed', errorParams: { detail: err instanceof Error ? err.message : String(err) } }, 500)
        return true
      }
      logger.info({ alias, skillName, skillDir, skillScope, seeded }, 'code-bridge: skill created')
      json(res, { ok: true, name: skillName, skillDir, skillScope, seeded })
      return true
    }

    if (method === 'DELETE') {
      const skillName = sanitizeCodeSkillName(url.searchParams.get('name') ?? '')
      if (!project) { json(res, { error: 'project query parameter is required', errorKey: 'cb.err.project_required' }, 400); return true }
      if (!skillName) { json(res, { error: 'invalid skill name', errorKey: 'cb.err.invalid_skill_name' }, 400); return true }
      const { session, probe } = readProject(project)
      if (!session || !probe) { json(res, { error: 'unknown project: ' + project, errorKey: 'cb.err.unknown_project', errorParams: { project } }, 404); return true }
      if (!probe.reachable) { json(res, { error: probe.reason, errorKey: 'cb.err.project_unreachable', errorParams: { reason: probe.reason }, ...probe }, 409); return true }
      const skillDir = join(codeSkillsDir(probe.localPath!), skillName)
      if (!existsSync(skillDir)) { json(res, { error: 'skill not found', errorKey: 'cb.err.skill_not_found' }, 404); return true }
      rmSync(skillDir, { recursive: true, force: true })
      logger.info({ project, skillName }, 'code-bridge: skill deleted')
      json(res, { ok: true })
      return true
    }
  }

  // Mit lat a worker EZEN a gepen. Harom allapot, mert harom kulon teendo:
  // a mar regisztralt sor nem kell megegyszer, a kizart csak a kizaras
  // feloldasa utan vehető fel, az uj pedig egy kattintassal.
  if (path === '/api/code/candidates' && method === 'GET') {
    const known = listCodeSessions()
    const all = listCodeCandidates()
    // Ez a lista MAPPAKROL szol ("tallozas"), nem beszelgetesekrol: mappankent
    // egy sor. A worker 2026-08-23 ota minden chat fulet jelent, ezert itt a
    // legfrissebbre (`primary`) kell szurni -- kulonben ugyanaz a mappa
    // haromszor allna a listaban, haromszor felajanlott "Felvetel" gombbal.
    // A tobbi ful a `/api/code/tabs`-on erheto el.
    const candidates = all.filter((c) => c.primary
      // #1042: Marveen's own work folders (and temporary ones) are never offered as the owner's folders -- 140 of the
      // 142 listed rows were such folders, and the owner's own could not be found among them.
      && (known.some((k) => sameWorkspace(k.workspacePath, c.workspacePath)) || !isOwnWorkFolder(c.workspacePath))).map((c) => {
      const registered = known.find((k) => sameWorkspace(k.workspacePath, c.workspacePath))
      const alias = normalizeAlias(aliasFromWorkspacePath(c.workspacePath))
      return {
        workspacePath: c.workspacePath,
        sessionId: c.sessionId,
        mtime: c.mtime,
        host: c.host,
        reportedAt: c.reportedAt,
        alias: registered ? registered.project : alias,
        // NEGY allapot, mert negy kulon teendo. A "levett" (dismissed) eddig
        // "uj"-kent ment ki, holott a felhasznalo TUDATOSAN vette le -- igy a
        // felulet ujra es ujra felajanlotta felvetelre ugyanazt a mappat.
        state: registered
          ? 'registered'
          : isExcludedProject(alias)
            ? 'excluded'
            : isDismissedWorkspace(c.workspacePath)
              ? 'dismissed'
              : 'new',
        // A mappa legfrissebb beszelgetesenek felirata (a VS Code fulcimke), es
        // hogy HANY beszelgetes tartozik a mappahoz -- a tobbi a `/tabs`-on.
        title: c.title,
        tabCount: all.filter((x) => sameWorkspace(x.workspacePath, c.workspacePath)).length,
      }
    })
    // ★ A NULLA KET DOLGOT JELENTHET. Az ures lista lehet "a worker megnezte a
    //   gepet, es tenyleg nincs nyitva Claude Code", vagy "a worker ota nem
    //   jelentkezett, tehat NEM LATOK ODA" -- utobbi tipikusan a vezerlopult
    //   ujrainditasa utan, amikor a jeloltek (memoriaban tartott lista) elszallnak
    //   es a kovetkezo jelentesig ures. A kettot a felulet nem talalhatja ki a
    //   darabszambol, ezert megmondjuk: megkerdezzuk magat a forrast (jelentkezik-e
    //   a worker, es mikor jelentkezett utoljara).
    const health = codeBridgeHealth()
    json(res, {
      candidates,
      /** Latunk-e egyaltalan a Windows-gepre. `false` mellett a nulla NEM jelent
       *  ures gepet -- csak annyit, hogy nincs friss jelentesunk. */
      // #1005: only the shared worker sees the whole machine; a project worker reports its own folder only.
      workerOnline: health.workers.some((w) => !w.project && Date.now() - w.lastSeenAt <= WORKER_STALE_MS),
      lastSeenAt: health.workers.find((w) => !w.project)?.lastSeenAt ?? null,
      /** Erkezett-e mar barmilyen jelentes a vezerlopult indulasa ota. */
      reported: all.length > 0,
    })
    return true
  }

  // Egy VS Code ablakban tobb Claude Code chat ful lehet, es mindegyik KULON
  // beszelgetes ugyanabban a mappaban. Ez a vegpont mondja meg, mi van nyitva --
  // cimmel, nem UUID-vel --, hogy se a tulajnak, se Marvinnak ne kelljen nevet
  // kitalalnia es megjegyeznie: kilistazza a fuleket, es a valasztott ful
  // azonositoja megy a `POST /api/code/tasks` `sessionId` mezojebe.
  if (path === '/api/code/tabs' && method === 'GET') {
    // A csoportositas a store-ban lakik (`listCodeTabs`), hogy a Telegram `/tabs`
    // es ez a vegpont BIZTOSAN ugyanazt a listat mondja.
    json(res, listCodeTabs())
    return true
  }

  // EGY BESZELGETES TARTALMA, olvashatoan.
  //
  // Boss, 2026-08-28: "miert csk mondja hogy megvan de nem mutatja meg?" -- a
  // kartya eddig kiirta a beszelgetes nevet es a kontextus-tokenszamat, de a
  // tartalmahoz nem volt ut. Ez az a vegpont.
  //
  // A NULLA KET DOLGOT JELENTHET, ezert a valasz MINDIG mondja meg, miert
  // ures: `no-session` (ilyet nem jelentett senki), `no-path` (regi worker,
  // meg nem kuldi a napló utjat), vagy maga a rendszer hibauzenete. A
  // felulet ezekbol kulon-kulon mondatot csinal -- tippelt okot egyik sem tud.
  if (path === '/api/code/conversation' && method === 'GET') {
    const sessionId = (url.searchParams.get('session') ?? '').trim()
    if (!sessionId) { json(res, { error: 'session is required', errorKey: 'cb.err.session_required' }, 400); return true }
    const limitRaw = Number(url.searchParams.get('limit'))
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 2000) : 400
    const offsetRaw = Number(url.searchParams.get('offset'))
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0

    // KONNYU MOD (`meta=1`): CSAK az allapot, tartalom nelkul.
    //
    // Ezt kerdezi az elo kovetes 2-3 masodpercenkent. Egy `statSync` fut, a
    // naplo egyetlen bajtja sem olvasodik be -- enelkul a kovetes minden
    // korben vegigolvasna egy akar tobb tiz MB-os naplot (ebben a mappaban
    // 156 MB-os is van), es a "friss chat" funkcio maga tenne
    // hasznalhatatlanna a szervert.
    const metaOnly = url.searchParams.get('meta') === '1'

    // A `project` es a `workerOnline` az UTASITAS-KULDESHEZ kell (a beviteli
    // sor a nezet aljan). Ugyanabbol a bejarasbol jonnek, mint maga a ful,
    // tehat nem kerul egy kerdessel sem tobbe -- es nem is csuszhatnak szet
    // attol, amit a nezet epp mutat.
    const loc = findCodeTabLocation(sessionId)
    // A RUNNING TASK'S FRESH CONVERSATION. The worker cannot report it while
    // the task runs (its loop is inside the task), so without this the
    // "dolgozik" button opened "nem latok oda" for exactly the work in
    // progress (Boss, 2026-09-19). The task row names the conversation; the
    // transcript is looked up on this machine, by exact file name.
    if (!loc) {
      const run = findRunningTaskByRunSession(sessionId)
      const runPath = run ? locateLocalTranscript(sessionId) : null
      if (run && runPath) {
        const base = {
          sessionId, title: null, live: true, contextTokens: null, model: null,
          project: run.project, workerOnline: codeProjectWorkerOnline(run.project),
        }
        if (metaOnly) {
          json(res, { ...base, meta: true, ...statCodeConversation(runPath, sessionId) })
        } else {
          json(res, { ...base, ...readCodeConversation(runPath, sessionId, { limit, offset, lang: reqLang(ctx.req, url) }) })
        }
        return true
      }
    }
    if (!loc) {
      json(res, {
        sessionId, entries: [], total: 0, offset: 0, hasOlder: false,
        title: null, live: null, transcriptPath: null, mtime: null, meta: metaOnly,
        // A `branchCount` a hibas uton is KIMEGY, nem marad hianyzo mezo: a
        // felulet a hianyzot ugyanugy "nulla elagazas"-nak olvasna, mint a
        // valodi nullat -- pedig itt nem tudunk rola, nem azt tudjuk, hogy nincs.
        branchCount: 0,
        // A kuldo sor ebbol tudja, hogy nincs hova kuldeni. A `null` itt nem
        // "nincs bekotve", hanem "ilyen fulrol nem tudunk" -- a ket mondat mas.
        project: null, workerOnline: null,
        // Nem "ures a beszelgetes": ilyen sessiont EGYETLEN worker sem jelentett.
        reason: 'no-session',
      })
      return true
    }
    const tab = loc.tab
    if (metaOnly) {
      json(res, {
        sessionId, title: tab.title, live: tab.live,
        contextTokens: tab.contextTokens, model: tab.model, meta: true,
        project: loc.project, workerOnline: loc.workerOnline,
        ...statCodeConversation(tab.transcriptPath, sessionId),
      })
      return true
    }
    const conv = readCodeConversation(tab.transcriptPath, sessionId, { limit, offset, lang: reqLang(ctx.req, url) })
    json(res, {
      sessionId,
      title: tab.title,
      live: tab.live,
      contextTokens: tab.contextTokens,
      model: tab.model,
      project: loc.project,
      workerOnline: loc.workerOnline,
      ...conv,
    })
    return true
  }

  if (path === '/api/code/projects' && method === 'GET') {
    // A szerepek (tervezo / megvalosito / ellenorzo) ITT mennek ki, nem csak a
    // feluleten: enelkul Marvin nem tudna, mit szabad ennek a vegrehajtonak
    // kiosztani -- a jelolonegyzet magaban csak dekoracio lenne.
    //
    // Az ures tomb ket dolgot jelenthet, ezert nem csak `roles` megy: a
    // `rolesAssigned` mondja meg, hogy egyaltalan van-e barhol kiosztott szerep
    // a flottaban. Ha nincs, akkor a szerep-nelkuliseg nem korlatozas (a
    // kontextus-keszito donti el feladatonkent); ha van, de ezen a kartyan
    // nincs, akkor ez a vegrehajto SZANDEKOSAN nem kap olyan munkat.
    const roleCfg = readBrokerConfig().roles
    const anyAssigned = BROKER_ROLE_IDS.some((id) => roleCfg[id].length > 0)
    // Kontextus-meret (Boss, 2026-08-23: "kiiratni hogy jelenleg mennyi a
    // token amit hasznlal"). A regisztralt beszelgetes SAJAT merese megy ki --
    // ha nem latunk ra (regi worker, meg nincs assistant-valasz), akkor `null`,
    // amit a felulet "nem tudom"-kent mond el, nem nullakent.
    const tabs = listCodeTabs()
    const tokensBySession = new Map<string, number>()
    const modelBySession = new Map<string, string>()
    for (const g of tabs.projects) {
      // closedTabs too: the marked conversation of a FINISHED run is no longer
      // live, but its last measurement is still the right number for the card.
      for (const tb of [...g.tabs, ...g.closedTabs]) {
        if (tb.contextTokens !== null) tokensBySession.set(tb.sessionId, tb.contextTokens)
        if (tb.model !== null) modelBySession.set(tb.sessionId, tb.model)
      }
    }
    // Boss, 2026-08-23: "nem lenne celszeru oda kitenni a elo chateket? es egy
    // jelolonegyzetet eleje tenni? amelyik be van jelolve az az aktualis elo."
    // -- a kartyan is valaszthato legyen, melyik beszelgetesbe megy a munka.
    // Csak azok a fulek mennek ki, amiket a worker NYITOTTKENT mert; a lista
    // uressege ket dolgot jelenthet, ezert megy ki a `tabsReason` is.
    const tabsByWorkspace = new Map<string, typeof tabs.projects[number]>()
    for (const g of tabs.projects) tabsByWorkspace.set(workspaceKey(g.workspacePath), g)
    // Ugyanaz a sor-alak a futo es a nem futo beszelgetesekhez: a felulet
    // ugyanazt tudja roluk megmutatni, csak mas helyen es mas jelolessel.
    const tabRow = (tb: CodeTab, currentSessionId: string): {
      sessionId: string; shortId: string; title: string | null; live: boolean | null
      lastActivity: number | null
      current: boolean; contextTokens: number | null; model: string | null
      pid: number | null; mtime: number | null; hasTranscript: boolean
    } => ({
      sessionId: tb.sessionId,
      shortId: tb.shortId,
      title: tb.title,
      live: tb.live,
      // A naplo VALODI utolso idobelyege. A felulet EZT irja ki es EZ szerint
      // rendez -- nem a `mtime` szerint, ami tomeges fajlmuvelet utan
      // veletlenszeru sorrendet adott (lasd `CodeCandidate.lastActivity`).
      // `null` = nem latunk oda (regi worker) -- olyankor a felulet a `mtime`-ra
      // esik vissza, es meg is mondja, hogy az csak kozelites.
      lastActivity: tb.lastActivity,
      // A JELOLES NEM BEALLITAS, HANEM MERES. Boss, 2026-09-12: "user ne tudjon
      // kattintgatni jelolni ott a kartyan" -- ezert a `currentSessionId` mar
      // nem a kezi valasztas, hanem az agens utolso futasanak beszelgetese
      // (lasd `lastAgentRunSession`), es csak akkor esik vissza a bekotott
      // sorra, ha meg egyetlen feladat sem futott. A kettot a `currentSource`
      // kulonbozteti meg, hogy a felulet se allitson tobbet, mint amit tudunk.
      current: currentSessionId !== '' && tb.sessionId === currentSessionId,
      contextTokens: tb.contextTokens,
      model: tb.model,
      // A bezaras-gombhoz: van-e egyaltalan mit leallitani. `null` = nem
      // latunk oda (regi worker) -- olyankor a gomb sem jelenik meg.
      pid: tb.pid,
      // Mikor irt utoljara a beszelgetes. Ebbol latszik a "fule mar nincs
      // sehol, a folyamat meg el" eset: elo ful, de orak ota nema.
      mtime: tb.mtime,
      // Meg tudjuk-e nyitni a TARTALMAT. Maga az ut nem megy ki a felületre
      // (a bongeszonek semmit nem mondana, es fajlrendszer-reszlet), de azt
      // tudnia kell, hogy van-e ertelme a gombnak: regi worker mellett nincs.
      hasTranscript: typeof tb.transcriptPath === 'string' && tb.transcriptPath.length > 0,
    })
    // #397: queued / running per project -- the card shows ITS project's work,
    // not the bridge-wide total.
    const taskCounts = codeTaskCountsByProject()
    const projects = listCodeSessions().map((p) => {
      // MEG NEM FUTOTT vs NEM LATOK ODA: a `lastAgentRunSession` `null`-ja
      // kizarolag azt jelenti, hogy ehhez a projekthez meg egyszer sem futott
      // feladat (friss telepites). Ilyenkor a bekotott beszelgetest jeloljuk,
      // es a felulet MEGMONDJA, hogy ez meg csak a bekotes, nem futas.
      const run = lastAgentRunSession(p.project)
      const markSessionId = run ? run.sessionId : p.sessionId
      const currentSource: 'agent_run' | 'binding' = run ? 'agent_run' : 'binding'
      // Ugyanabbol a modellbol, amit a kartya kiir: ha ismerjuk a $/M arat, a
      // felulet a "VS Code" jelveny melle teszi. `null` = ismeretlen/ingyenes
      // modell -> nincs ar-jelveny, nem talalunk ki egyet (Boss, 2026-09-14).
      // The card's context row belongs to the conversation the card MARKS
      // (the running/last run), not to the bound one: Boss, 2026-09-19 saw
      // "kontextus: nem latok ra" while the run was measurable. The bound
      // session is only the fallback when the marked one was not measured.
      const modelForCost = modelBySession.get(markSessionId) ?? modelBySession.get(p.sessionId) ?? null
      return {
      ...p,
      currentSource,
      // #550: the executor's limit (the login of this project's VS Code side), null when it can work.
      limit: ((l) => (l ? { resetsAt: l.resetsAt, estimated: l.estimated, since: l.notedAt } : null))(activeCodeBridgeLimit(sessionSide(p.workspacePath))),
      running: taskCounts[p.project]?.running ?? 0,
      queued: taskCounts[p.project]?.queued ?? 0,
      currentRunning: run ? run.running : false,
      currentAt: run ? run.at : null,
      tabs: (tabsByWorkspace.get(workspaceKey(p.workspacePath))?.tabs ?? []).map((tb) => tabRow(tb, markSessionId)),
      // A mappa TOBBI beszelgetese: nyitva lehetnek a VS Code panelen, de a
      // folyamatuk mar nem fut (Boss, 2026-08-28: "a kartyan csak eg chat van
      // megjelenitve, most, de a vscode ban van vagy 3 beszelgetes"). A fo
      // listaba nem valok -- oda a cimezheto, futo beszelgetesek mennek --, de
      // a tartalmuk ugyanugy megnyithato.
      closedTabs: (tabsByWorkspace.get(workspaceKey(p.workspacePath))?.closedTabs ?? []).map((tb) => tabRow(tb, markSessionId)),
      roleHolder: `vscode:${p.project}`,
      roles: BROKER_ROLE_IDS.filter((id) => roleCfg[id].includes(`vscode:${p.project}`)),
      contextTokens: tokensBySession.get(markSessionId) ?? tokensBySession.get(p.sessionId) ?? null,
      // A modell NEM fix: azt mutatjuk, amivel a beszelgetes eppen valaszolt
      // (Boss, 2026-08-23: "ne fix legyen hanem dinamikus attol fuggoen hogy
      // mi van kivalasztva a vscodban"). `null` = nem latunk oda -- kitalalt
      // modellnevet nem irunk ki.
      model: modelForCost,
      costPerMInput: modelForCost ? knownModelCostPerM(modelForCost) : null,
      // #1005: this programmer's own settings and executor (the top-level releaseModel / permissionMode are the shared ones).
      settings: projectSettingsView(p.project),
      }
    })
    // A BEALLITOTT kiadasi-modell (kanban #281): a kartya ezt mutassa AZONNAL,
    // a per-session merestol (`model` fentebb) elkulonitve. Global ertek (nem
    // projektenkenti), ezert a valasz tetejere kerul -- igy a "meg nincs
    // projekt" (friss telepites) kartya is ki tudja irni. Ures = nincs
    // kenyszeritett modell (a Claude Code sajat alapertelmezese) -> `null`,
    // NEM kitalalt nev; a felulet ilyenkor az "alapertelmezett" cimket mutatja.
    // Az ar (token $/M) is a BEALLITOTT modellbol jon (Boss 5635), nem a
    // meresbol: `null` = ismeretlen/ingyenes -> nincs ar-jelveny.
    const releaseModel = effectiveDispatchModel()
    const releaseCostPerMInput = releaseModel ? knownModelCostPerM(releaseModel) : null
    // `tabsReason`: a felulet enelkul nem tudna megkulonboztetni a "nincs
    // tobb nyitott beszelgetes"-t a "nem futott meg a Windows-munkas"-tol.
    json(res, { projects, permissionMode: CODE_PERMISSION_MODE, rolesAssigned: anyAssigned, tabsReason: tabs.reason, releaseModel: releaseModel || null, releaseCostPerMInput })
    return true
  }

  if (path === '/api/code/projects' && method === 'POST') {
    const body = await parseJsonBody<{ project?: string; workspacePath?: string; sessionId?: string; title?: string; pinned?: boolean; newProgrammer?: boolean }>(ctx)
    if (!body) { json(res, { error: 'invalid JSON', errorKey: 'cb.err.invalid_json' }, 400); return true }
    // #1042: "create a new programmer" never takes over an existing one: a used name or an already connected folder
    // stops with a sentence. (Without the flag this route stays the map editor: it may move a name on purpose.)
    if (body.newProgrammer) {
      const alias = normalizeAlias(String(body.project ?? ''))
      if (!alias) { json(res, { error: 'a name is required', errorKey: 'cb.err.new_name_required' }, 400); return true }
      if (getCodeSession(alias)) { json(res, { error: `a programmer named "${alias}" exists`, errorKey: 'cb.err.new_name_taken', errorParams: { project: alias } }, 409); return true }
      const same = listCodeSessions().find((k) => sameWorkspace(k.workspacePath, String(body.workspacePath ?? '').trim()))
      if (same) { json(res, { error: `this folder already has the programmer "${same.project}"`, errorKey: 'cb.err.new_folder_taken', errorParams: { project: same.project } }, 409); return true }
      if (isOwnWorkFolder(String(body.workspacePath ?? '').trim())) { json(res, { error: 'a temporary or work-tree folder cannot be a programmer', errorKey: 'cb.err.new_folder_temp' }, 400); return true }
    }
    // A session-azonositot a worker MAR ISMERI: ha erre a mappara jelentett
    // sessiont, akkor senkinek nem kell UUID-t begepelnie -- sem a feluleten,
    // sem a REST-en at. Ezt kerdezte a Boss: "es mit irjak a UUID hez?
    // kotelezo? nem?" -- a valasz: csak akkor, ha a vegrehajto nem latja a
    // mappat (masik gep, zart VS Code), mert olyankor tenyleg sehonnan nem
    // tudhato.
    const workspacePath = (body.workspacePath ?? '').trim()
    const sessionId =
      (body.sessionId ?? '').trim() ||
      listCodeCandidates().find((c) => sameWorkspace(c.workspacePath, workspacePath))?.sessionId ||
      // #1042: a new programmer needs no earlier conversation -- its first task starts a new one (a task without a
      // chosen tab and without a topic to continue always does), so the id here only fills the row until then.
      (body.newProgrammer && workspacePath ? randomUUID() : '')
    if (!body.project || !workspacePath || !sessionId) {
      json(res, {
        error: !sessionId && body.project && workspacePath
          ? 'sessionId is required: the worker has not reported a session for this workspace'
          : 'project, workspacePath and sessionId are required',
        errorKey: !sessionId && body.project && workspacePath
          ? 'cb.err.session_required_for_workspace'
          : 'cb.err.project_workspace_session_required',
      }, 400)
      return true
    }
    // Mapping an excluded alias would create a row that discovery deletes on its
    // next pass and that no task can use -- say so instead of accepting it.
    if (isExcludedProject(body.project)) {
      json(res, { error: `project "${body.project}" is excluded from the code bridge (CODE_BRIDGE_EXCLUDE)`, errorKey: 'cb.err.project_excluded', errorParams: { project: body.project } }, 400)
      return true
    }
    try {
      // A kezi bekotes VISSZAVONJA a korabbi levetelt -- kulonben a tulaj a
      // sajat feluleterol nem tudna visszahozni, amit egyszer letorolt.
      undismissCodeWorkspace(workspacePath)
      // An explicit map from the owner is a pin by default: it exists precisely
      // to stop discovery from moving the alias somewhere else.
      const session = upsertCodeSession({
        project: body.project,
        workspacePath,
        sessionId,
        title: body.title ?? null,
        // #1043: a NEW programmer is not pinned. The pin says who gets the owner's plain Telegram sentence; with a
        // second pin the bot asked "which one?" and the programmer the owner had been writing to stopped getting it.
        pinned: body.newProgrammer ? false : body.pinned ?? true,
      })
      if (body.newProgrammer) {
        keepCodeSessionForOwner(session.project)
        giveEveryProgrammerOwnSettings()
        // #1043: its own executor is installed with it. The programmer exists even if this fails: its card says so.
        try { await startExecutorInstall(session.project) } catch (err) {
          logger.warn({ err, project: session.project }, 'code-bridge: the executor install could not be prepared')
        }
      }
      json(res, session)
    } catch (err) {
      json(res, { error: err instanceof Error ? err.message : String(err), errorKey: 'cb.err.project_map_failed', errorParams: { detail: err instanceof Error ? err.message : String(err) } }, 400)
    }
    return true
  }

  // #923: pause / resume ONE project. Its queued tasks wait; every other project keeps running.
  const pauseMatch = /^\/api\/code\/projects\/([^/]+)\/pause$/.exec(path)
  if (pauseMatch && method === 'POST') {
    const alias = safeDecode(pauseMatch[1]!)
    const body = await parseJsonBody<{ paused?: boolean }>(ctx)
    if (!body || typeof body.paused !== 'boolean') { json(res, { error: 'paused (boolean) is required', errorKey: 'cb.err.invalid_json' }, 400); return true }
    // #999: every bridge is started on its own. If the bridge as a whole is switched off, starting THIS one must
    // not bring the others along: they are stopped first, then the shared switch goes on.
    if (!body.paused && !codeBridgeEnabled() && getCodeSession(alias)) {
      const mine = getCodeSession(alias)!.project
      for (const s of listCodeSessions()) if (s.project !== mine) setCodeProjectPaused(s.project, true)
      const out = setOverride('CODE_BRIDGE_ENABLED', '1')
      if (!out.ok) { json(res, { error: out.error, errorKey: 'cb.err.config_invalid', errorParams: { key: 'CODE_BRIDGE_ENABLED', detail: out.error } }, 400); return true }
    }
    const ok = setCodeProjectPaused(alias, body.paused)
    json(res, ok ? { project: alias, paused: body.paused } : { error: 'unknown project', errorKey: 'cb.err.unknown_project' }, ok ? 200 : 404)
    return true
  }

  // #1005: the settings of ONE programmer.
  const settingsMatch = /^\/api\/code\/projects\/([^/]+)\/settings$/.exec(path)
  if (settingsMatch && (method === 'GET' || method === 'POST')) {
    const session = getCodeSession(safeDecode(settingsMatch[1]!))
    if (!session) { json(res, { error: 'unknown project', errorKey: 'cb.err.unknown_project', errorParams: { project: safeDecode(settingsMatch[1]!) } }, 404); return true }
    const project = session.project
    if (method === 'POST') {
      const body = await parseJsonBody<Record<string, unknown>>(ctx)
      if (!body) { json(res, { error: 'invalid JSON', errorKey: 'cb.err.invalid_json' }, 400); return true }
      const patch: CodeProjectSettingsPatch = {}
      if (typeof body['ownWorker'] === 'boolean') patch.ownWorker = body['ownWorker']
      for (const key of ['permissionMode', 'model', 'allowedChatIds'] as const) {
        if (typeof body[key] === 'string') patch[key] = body[key]
      }
      // As on the shared form: an untouched secret field posts back empty and keeps the token; null clears it.
      if (body['botToken'] === null) patch.botToken = ''
      else if (typeof body['botToken'] === 'string' && body['botToken'].trim()) patch.botToken = body['botToken']
      if (Object.keys(patch).length === 0) { json(res, { error: 'no known settings in body', errorKey: 'cb.err.no_known_settings' }, 400); return true }
      const out = saveCodeProjectSettings(project, patch)
      if ('error' in out) { json(res, out, 400); return true }
      logger.info({ project, saved: Object.keys(patch) }, 'code-bridge: project settings updated from dashboard')
    }
    const own = getCodeProjectSettings(project)
    json(res, {
      project,
      ...projectSettingsView(project, own),
      // What an empty field falls back to.
      shared: {
        permissionMode: CODE_PERMISSION_MODE,
        model: effectiveDispatchModel(),
        botConfigured: sharedBotToken().length > 0,
        allowedChatIds: CODE_BOT_ALLOWED_CHAT_IDS.join(','),
      },
      // Whose bot it is, asked from Telegram; only for a bot of its own.
      bot: own.botToken ? await resolveCodeBotIdentity(Date.now(), own.botToken) : null,
    })
    return true
  }

  const projectMatch = /^\/api\/code\/projects\/([^/]+)$/.exec(path)
  if (projectMatch && method === 'DELETE') {
    const alias = safeDecode(projectMatch[1]!)
    // A mappa utjat MEG A TORLES ELOTT kell kiolvasni: utana mar nincs honnan.
    const row = listCodeSessions().find((s) => s.project === alias)
    // Csak a torles keves lenne: a felderites egy percen belul ujra bekotne
    // ugyanazt a mappat, es a gomb ugy nezne ki, mintha nem tortent volna semmi.
    // A `forget=0` a regi viselkedes (csak a sor torlese).
    const forget = url.searchParams.get('forget') !== '0'
    if (forget && row) dismissCodeWorkspace(row.workspacePath, alias)
    const ok = deleteCodeSession(alias)
    json(res, { deleted: ok, forgotten: forget && row !== undefined, workspacePath: row?.workspacePath ?? null }, ok ? 200 : 404)
    return true
  }

  // Worker discovery report. Sessions are keyed by workspace; the alias is the
  // folder name unless the owner already mapped one for that workspace.
  if (path === '/api/code/sessions' && method === 'POST') {
    if (!isLoopback(ctx.req.socket.remoteAddress)) { json(res, { error: 'loopback only' }, 403); return true }
    type ReportedSession = {
      workspacePath?: string
      sessionId?: string
      title?: string
      mtime?: number
      project?: string
      /** A mappa legfrissebb beszelgetese. A tobbi ful is BEJON (hogy latszodjon
       *  es cimezheto legyen), de projektkent csak a primary regisztralodik --
       *  kulonben egy mappa 10 fule 10 alias ala akarna beulni ugyanazon a neven. */
      primary?: boolean
      /** FUT-E a beszelgetes folyamata (elo PID a ~/.claude/sessions alapjan).
       *  Regi worker nem kuldi -> ott `undefined`, ami "nem latunk oda". */
      live?: boolean | null
      /** A naplo VALODI utolso idobelyege, unix ms-ben -- NEM a fajl mtime-ja.
       *  Regi worker nem kuldi -> `undefined`, ami "nem latunk oda". */
      lastActivity?: number | null
      contextTokens?: number
      /** Melyik modell felel a beszelgetesben (a transcript utolso soraból). */
      model?: string
      /** A napló TELJES utja a Claude Code gepen. Ebbol tudja a vezerlopult
       *  megnyitni a beszelgetes tartalmat. Regi worker nem kuldi -> nincs
       *  gomb, mert nem lenne mit megnyitni (nem pedig ures beszelgetes). */
      transcriptPath?: string
    }
    const body = await parseJsonBody<{ host?: string; workerVersion?: string; project?: string; sessions?: ReportedSession | ReportedSession[] }>(ctx)
    // A single session may arrive as a bare object rather than a one-element
    // array: PowerShell's ConvertTo-Json flattens `@(x)` to `x`. Rejecting that
    // would break exactly the machines with one project -- the smallest, most
    // likely install.
    const sent: ReportedSession[] | null = Array.isArray(body?.sessions)
      ? body.sessions
      : body?.sessions && typeof body.sessions === 'object'
        ? [body.sessions]
        : null
    if (!body || !sent) { json(res, { error: 'sessions[] required' }, 400); return true }
    // #1005: a worker started for one project reports (and maintains) only that project's folder.
    const workerProject = typeof body.project === 'string' ? normalizeAlias(body.project) : ''
    const mine = workerProject ? getCodeSession(workerProject) : null
    const reported = workerProject
      ? sent.filter((s) => !!mine && !!s.workspacePath && sameWorkspace(mine.workspacePath, s.workspacePath))
      : sent

    // Stamped BEFORE the loop: a worker that reports zero sessions (every
    // workspace filtered out, or none open) is still a LIVE worker, and the
    // difference between "the executor is gone" and "it runs but finds nothing"
    // is the whole diagnosis. Stamping only on success would have reported the
    // running-but-empty worker of 2026-08-20 as dead.
    // A verziot a felderitesi kor hozza. Regi peldany nem kuld semmit -> `null`
    // marad, es a Attekintes onellenorzese pont ezt teszi szova.
    recordCodeWorkerSeen(body.host ?? 'windows', 'discovery', reported.length, Date.now(), body.workerVersion ?? null, workerProject)
    // A NYERS lista is eltevodik, mielott a kizaras vagy a regisztracio szurne:
    // a felulet ebbol tud valaszthato listat kinalni ahelyett, hogy utvonalat
    // es UUID-t kellene begepelni.
    // #1043: a conversation the bridge started opens with Marveen's own preface; that is not its title. The task that
    // ran in it names it, otherwise there is no title ("cannot tell"), never the internal text.
    for (const s of reported) if (s.sessionId && isPrefaceTitle(s.title)) s.title = taskTitleForConversation(s.sessionId) ?? ''
    recordCodeCandidates(body.host ?? 'windows', reported)

    const known = listCodeSessions()
    const registered: string[] = []
    /** Az athelyezett projektek, hogy a naplo megmondja, MI tortent es MIERT. */
    const athelyezve: { project: string; rol: string; ra: string }[] = []

    // MELYIK BESZELGETES VAN TENYLEG NYITVA A VS CODE-BAN.
    //
    // Ket kulon dolgot kell tudni, es a kettot nem szabad osszemosni:
    //  - `nyitottak`: amit a worker ELO PID-del latott (mert);
    //  - `latunkOda`: kuldott-e egyaltalan barmilyen `live` merest. Regi
    //    worker nem kuld, es olyankor `nyitottak` URES lenne -- amibol
    //    "minden ful zarva"-t olvasni sulyos tevedes volna, es minden
    //    kituzott projektet athelyezne. A nulla itt is ket dolgot jelenthet.
    const nyitottak = new Set(
      reported.filter((r) => r.live === true && r.sessionId).map((r) => r.sessionId as string),
    )
    const latunkOda = reported.some((r) => typeof r.live === "boolean")
    // Egy REGI worker egyetlen `primary` mezot sem kuld: olyankor MINDEN sor
    // projektnek szamit, ahogy 2026-08-23 elott. Ha viszont a worker jeloli az
    // elsodleges fulet, csak azt regisztraljuk -- a tobbi ful jeloltkent mar
    // benne van a listaban, cimezni pedig session-azonositoval lehet rajuk.
    const reportsPrimary = reported.some((s) => typeof s.primary === 'boolean')
    for (const s of reported) {
      if (!s.workspacePath || !s.sessionId) continue
      if (reportsPrimary && s.primary !== true) continue
      const explicit = known.find((k) => sameWorkspace(k.workspacePath, s.workspacePath!))
      const alias = workerProject || normalizeAlias(s.project ?? explicit?.project ?? aliasFromWorkspacePath(s.workspacePath))
      if (!alias) continue
      // Fenced off by the owner: don't register it, and clean up a row that was
      // registered before the exclusion was set -- otherwise the alias would
      // stay dispatchable until someone noticed.
      if (isExcludedProject(alias)) {
        deleteCodeSession(alias)
        continue
      }
      // A tulaj levette ezt a mappat a feluletrol. A fulek jeloltkent tovabbra
      // is latszanak (igy vissza tudja hozni), projektkent viszont nem kotjuk
      // be ujra.
      if (isDismissedWorkspace(s.workspacePath)) continue
      // A FLOTTA SAJAT AGENS-MAPPAI NEM FEJLESZTESI PROJEKTEK.
      //
      // Kartya c795a495: a WSL-felderites bekapcsolasa utan MIND A HAT
      // flotta-agens munkakonyvtara (`<PROJECT_ROOT>/agents/<nev>`) bekerult a
      // projektlistaba -- technikailag helyesen (valodi beszelgetesek), de a
      // tulaj feluleten ez csak zaj: "viszont a csomo agent is projektkent van
      // ott" (2026-09-13). A szuro ITT all, nem a workerben: a vegrehajto nem
      // tudja, hol van EZ a telepites gyokere, a szerver viszont igen.
      //
      // Ami NEM tortenik: nem toroljuk a mar bekotott sort, es a mappa
      // JELOLTKENT tovabbra is latszik -- ha valaki egy agens-mappat mégis
      // projektnek akar, a feluletrol kezzel bekotheti.
      const localPath = toLocalWorkspacePath(s.workspacePath)
      if (localPath && isUnderAgentsDir(localPath)) continue
      // REPO-WORKTREE: a telepites `.worktrees/` alatti barmely mappaja ugyanennek
      // a reponak egy munkafaja (kiadott feladat `code-<ref>` build-mappaja VAGY
      // agens-fejlesztoi worktree), nem kulon felhasznaloi projekt. A worker a
      // benne nyitott VS Code ablakot kulon kartyakent jelentene be -- ez a #960-as
      // "3 vscode kartya" zaj. #289 (Boss 2026-09-16, kiegeszitett kovetelmeny):
      // SEMMILYEN javitas ne eredményezhessen 3+ VS Code kartyat, ezert a
      // kizaras FELTETEL NELKULI -- nem regisztraljuk, es a mar bekotott sort
      // toroljuk. (Egy aktiv dispatch a Dispatch/code-tasks nezetben latszik, nem
      // duplikalt projekt-kartyakent, tehat nem tunik el semmi valodi.) Ne lazitsd.
      if (localPath && isRepoWorktreePath(localPath)) {
        deleteCodeSession(alias)
        continue
      }
      // #914: a temporary folder does not become a project by itself (see
      // isTempWorkspacePath). The owner's own connection (pinned) stays; a row that an
      // earlier discovery made of the same folder goes, so it can no longer be picked
      // as the fallback session for somebody else's work.
      if (isTempWorkspacePath(s.workspacePath)) {
        const row = known.find((k) => sameWorkspace(k.workspacePath, s.workspacePath!))
        if (!row?.pinned) {
          if (row) deleteCodeSession(row.project)
          continue
        }
      }
      // ELAVULT-E A BEKOTES?
      //
      // A kituzott sor alapbol erinthetetlen. Egyetlen kivetel van, es azt
      // MERNI kell, nem felteteleznii: a bekotott beszelgetes mar nincs nyitva
      // a VS Code-ban, ES a most jelentett helyette nyitva VAN. Ez pontosan az
      // az eset, amikor a feladat egy bezart beszelgetesbe menne.
      //
      // Mind a harom feltetel kell. Ha nem latunk oda (`latunkOda === false`),
      // a tu MARAD: a "nem tudom" nem ok az atallitasra. Ha egyik ful sem
      // nyitott, szinten marad -- nincs hova atallni, es a talalgatas
      // rosszabb a semminel.
      const meglevo = getCodeSession(alias)
      const elavultBekotes =
        !!meglevo &&
        meglevo.pinned &&
        latunkOda &&
        !nyitottak.has(meglevo.sessionId) &&
        s.live === true &&
        meglevo.sessionId !== s.sessionId
      try {
        const row = upsertCodeSession(
          {
            project: alias,
            workspacePath: s.workspacePath,
            sessionId: s.sessionId,
            title: s.title ?? null,
            // The row stays with the host that registered it: the shared worker's pruning goes by that.
            host: (workerProject ? meglevo?.host : null) ?? body.host ?? null,
            transcriptMtime: s.mtime ?? null,
          },
          { fromDiscovery: true, repointStale: elavultBekotes },
        )
        if (elavultBekotes && meglevo) {
          athelyezve.push({ project: row.project, rol: meglevo.sessionId, ra: row.sessionId })
        }
        registered.push(row.project)
      } catch (err) {
        logger.warn({ err, workspace: s.workspacePath }, 'code-bridge: session report rejected')
      }
    }
    // A jelentes a hitelesek listaja erre a gepre: ami kimaradt belole, annak
    // a workspace-e mar nincs meg (a worker eleve nem jelenti a nem letezot).
    if (athelyezve.length > 0) {
      logger.info(
        { host: body.host, athelyezve },
        'code-bridge: a bekotott beszelgetes mar nem volt nyitva -- atallitva a nyitott fulre',
      )
    }
    // A project worker sees one folder, so its silence says nothing about the others.
    const pruned = workerProject ? [] : pruneUnreportedCodeSessions(body.host ?? 'windows', registered, isTempWorkspacePath)
    if (pruned.length > 0) logger.info({ host: body.host, pruned }, 'code-bridge: dropped sessions no longer reported')
    // A valasz VISZI a bezaras-kereseket: a worker nem tud bejovo hivast
    // fogadni (nincs nyitott portja), a jelentes viszont percenkent megy.
    // Igy a "Bezaras" gomb egy jelentesi korön belul hat.
    json(res, {
      registered,
      pruned,
      projects: listCodeSessions(),
      closeSessions: takeCodeTabCloseRequests(Date.now(), new Set(reported.map((s) => s.sessionId ?? ''))),
      // A TALLOZAS-KERES ugyanezen az uton megy ki: a Marveen a WSL-ben fut, a
      // mappak a Windowson vannak, es a `/mnt/c` bejarasa ezen a gepen EIO-val
      // all le -- a szerver tehat NEM tudja maga felsorolni oket, tippelnie meg
      // tilos. A vegrehajto viszont ott fut, ahol a mappak vannak.
      browseRequests: browseRequestsFor(workerProject),
    })
    return true
  }

  // MAPPA-TALLOZAS INDITASA. Boss, 2026-09-12: "a gyokermappat kivalasztani
  // kitallozva lehessen" -- kezi utgepeles helyett.
  //
  // A valasz NEM a mappa tartalma: a kereses a vegrehajto kovetkezo
  // jelentesevel megy at, ezert itt csak az AZONOSITOT adjuk vissza, amin a
  // felulet erdeklodhet. Igy a felhasznalo "varakozik" allapotot lat, nem egy
  // hazug ures listat.
  // #1042: "a new folder here" in the folder chooser. The server makes it where it reaches that drive; an existing
  // name stops with a sentence (nothing is reused or overwritten silently).
  if (path === '/api/code/browse/new-folder' && method === 'POST') {
    const body = await parseJsonBody<{ parent?: string; name?: string }>(ctx)
    const made = await makeWorkFolder(String(body?.parent ?? ''), String(body?.name ?? ''))
    if (!made.ok) { json(res, { error: made.errorKey, errorKey: made.errorKey, errorParams: made.errorParams }, made.status); return true }
    json(res, { path: made.path })
    return true
  }

  if (path === '/api/code/browse' && method === 'POST') {
    const body = await parseJsonBody<{ path?: string }>(ctx)
    if (!body) { json(res, { error: 'invalid JSON', errorKey: 'cb.err.invalid_json' }, 400); return true }
    // Ures ut = a gep MEGHAJTOI. Ez nem hianyzo adat, hanem ervenyes keres:
    // valahonnan el kell indulni, es a kiindulopontot sem gepelheti be senki.
    const req = requestFolderBrowse(body.path ?? '')
    json(res, { id: req.id, path: req.path, status: req.status })
    return true
  }

  // A TALLOZAS ALLAPOTA. Ot kulonbozo allapot, es egyiket sem mossuk ossze:
  // 'pending' (varunk), 'no_worker' (NEM LATUNK ODA), 'ok' + ures lista (a
  // mappa tenyleg ures), 'error' (a gep sajat uzenetevel), 'expired'.
  if (path.startsWith('/api/code/browse/') && method === 'GET') {
    const id = decodeURIComponent(path.slice('/api/code/browse/'.length))
    const found = id ? getFolderBrowse(id) : null
    if (!found) {
      // Nem ures lista, hanem 404: egy nem letezo kerest nem szabad ugy
      // megmutatni, mintha ures mappa volna.
      json(res, { error: 'unknown browse request', errorKey: 'cb.err.browse_unknown' }, 404)
      return true
    }
    json(res, found)
    return true
  }

  // A VEGREHAJTO VALASZA. A hibauzenetet szo szerint vesszuk at -- a felulet a
  // gep sajat mondatat mutatja meg, nem egy kitalalt okot.
  if (path.startsWith('/api/code/browse-result/') && method === 'POST') {
    const id = decodeURIComponent(path.slice('/api/code/browse-result/'.length))
    const body = await parseJsonBody<{
      ok?: boolean
      entries?: { name?: string; path?: string; isRepo?: boolean | null }[]
      parent?: string | null
      error?: string | null
    }>(ctx)
    if (!body) { json(res, { error: 'invalid JSON', errorKey: 'cb.err.invalid_json' }, 400); return true }
    const entries = (body.entries ?? [])
      .filter((e) => typeof e?.path === 'string' && e.path.trim().length > 0)
      .map((e) => ({
        name: (e.name ?? '').trim() || displayName(e.path as string),
        path: (e.path as string).trim(),
        isRepo: typeof e.isRepo === 'boolean' ? e.isRepo : null,
      }))
    const applied = recordFolderBrowseResult(id, {
      ok: body.ok === true,
      entries,
      parent: body.parent ?? undefined,
      error: body.error ?? null,
    })
    if (!applied) {
      // Elkesett valasz: a keres mar kitakaritodott. Nem hiba a vegrehajto
      // oldalan, de sikert sem allitunk rola.
      json(res, { accepted: false, reason: 'unknown or expired browse request' }, 404)
      return true
    }
    json(res, { accepted: true, id, count: entries.length })
    return true
  }

  // Egy beszelgetes BEZARASA. Nem torol transcriptet: a futo Claude Code
  // folyamatot allitja le, azt, amelyiknek a fulet a VS Code-ban mar nem talalod
  // (Boss, 2026-08-23: "nem tudom bezarni. mert nem latok ott semmit").
  //
  // A leallitast a WORKER vegzi, mert a folyamat a Windows-oldalon fut; ide csak
  // a szandek kerul be, es a worker kovetkezo jelentesenel megy at. Ezert a
  // valasz nem azt allitja, hogy "kesz", hanem azt, hogy atvettuk -- a
  // tenylegesen bezarult ful a kovetkezo jelentesbol tunik el a listarol.
  if (path.startsWith('/api/code/tabs/') && path.endsWith('/close') && method === 'POST') {
    const sessionId = decodeURIComponent(path.slice('/api/code/tabs/'.length, -'/close'.length))
    if (!sessionId) { json(res, { error: 'sessionId required', errorKey: 'cb.err.session_required' }, 400); return true }
    const group = listCodeTabs().projects.find((p) => p.tabs.some((t) => t.sessionId === sessionId))
    const tab = group?.tabs.find((t) => t.sessionId === sessionId)
    if (!tab) { json(res, { error: 'unknown session', errorKey: 'cb.err.unknown_session' }, 404); return true }
    // A NULLA ket dolgot jelenthet: ha nincs PID, akkor NEM azt mondjuk, hogy
    // nincs mit bezarni, hanem hogy nem latunk oda -- kulonben a felhasznalo
    // azt hinne, mar nem fut.
    if (tab.pid === null) { json(res, { error: 'no-pid', errorKey: 'cb.err.tab_no_pid' }, 409); return true }
    const online = group?.project ? codeProjectWorkerOnline(group.project) : codeBridgeHealth().workerOnline
    if (!online) { json(res, { error: 'worker-offline', errorKey: 'cb.err.worker_offline' }, 409); return true }
    requestCodeTabClose(sessionId)
    json(res, { accepted: true, sessionId, pid: tab.pid })
    return true
  }

  // ---- tasks -------------------------------------------------------------

  if (path === '/api/code/tasks' && method === 'POST') {
    const body = await parseJsonBody<{
      project?: string
      prompt?: string
      origin?: string
      requestedBy?: string
      chatId?: string
      /** Opcionalis: EGY konkret chat ful a projekt mappajabol (a `/api/code/tabs`
       *  listajabol). Elhagyva minden a regi marad: a projekt legfrissebb
       *  beszelgetese kapja a feladatot. */
      sessionId?: string
      /** A kartya-utkozes tudatos felulbiralasa (kanban 8382d142). */
      force?: boolean
      /** #1043: the composer's "new conversation" button. */
      newConversation?: boolean
    }>(ctx)
    if (!body) { json(res, { error: 'invalid JSON', errorKey: 'cb.err.invalid_json' }, 400); return true }
    if (!body.project || !body.prompt) { json(res, { error: 'project and prompt are required', errorKey: 'cb.err.project_and_prompt_required' }, 400); return true }
    // 'workbench' is NOT accepted from outside: it silences the Telegram
    // completion ping, and only the in-process Workbench chat delivers the answer.
    const origin = (['telegram', 'agent', 'dashboard', 'api'] as readonly string[]).includes(String(body.origin))
      ? (body.origin as CodeTaskOrigin)
      : 'api'
    const out = enqueueCodeTask({
      project: body.project,
      prompt: body.prompt,
      origin,
      requestedBy: body.requestedBy ?? null,
      chatId: body.chatId ?? null,
      sessionId: body.sessionId ?? null,
      force: body.force === true,
      startFresh: body.newConversation === true,
      lang: reqLang(ctx.req, url),
    })
    if ('error' in out) { json(res, out, 400); return true }
    logger.info({ task: out.task.id, project: out.task.project, origin, cardRef: out.task.cardRef, warning: out.warning?.key }, 'code-bridge: task queued')
    // A figyelmeztetes a TASK MELLE megy, nem helyette: a kiadas megtortent,
    // de a hivonak latnia kell, hogy ezen a kartyan mar tortent valami.
    json(res, out.warning ? { ...out.task, warning: out.warning } : out.task, 201)
    return true
  }

  if (path === '/api/code/tasks' && method === 'GET') {
    const project = url.searchParams.get('project') ?? undefined
    const status = (url.searchParams.get('status') ?? undefined) as CodeTaskStatus | undefined
    const limit = Number(url.searchParams.get('limit') ?? '20')
    json(res, { tasks: listCodeTasks({ project, status, limit: Number.isFinite(limit) ? limit : 20 }) })
    return true
  }

  // History housekeeping. Without this the only way to clear a page full of
  // throwaway test rounds is hand-editing SQLite -- which a fresh install has
  // no business needing.
  if (path === '/api/code/tasks' && method === 'DELETE') {
    json(res, { removed: clearFinishedCodeTasks(url.searchParams.get('project') ?? undefined) })
    return true
  }

  // Claim is a POST: it mutates (running + lease + attempt count).
  if (path === '/api/code/tasks/claim' && method === 'POST') {
    if (!isLoopback(ctx.req.socket.remoteAddress)) { json(res, { error: 'loopback only' }, 403); return true }
    const body = await parseJsonBody<{ host?: string; workerVersion?: string; lane?: string; account?: string; project?: string }>(ctx)
    if (!body) { json(res, { error: 'invalid JSON' }, 400); return true }
    const host = (body.host ?? '').trim() || 'unknown-worker'
    // The Windows login the worker runs `claude.exe` under: a limit note of an earlier login is void.
    noteWorkerLogin('windows', body.account)
    // #433: only the literal 'chat' selects the chat lane; anything else is the main lane.
    const lane = body.lane === 'chat' ? 'chat' as const : undefined
    // #425: a claim MOST viszi a worker sajat verziojat, es igy azonnal frissul
    // a nyilvantartas. Enelkul a verziot csak a felderites irta -- egy epp
    // frissult worker addig "elavultnak" latszott (ezert visszatartva), amig
    // egy teljes felderitesi kort le nem futott (~7,5 perc hidegcache-bol).
    // A regi, verziot nem kuldo worker esetén ez `undefined`, tehat a tarolt
    // verziot nem irja felul -- a viselkedes valtozatlan.
    const claimVersion = typeof body.workerVersion === 'string' && body.workerVersion.trim()
      ? body.workerVersion.trim()
      : undefined
    // #1005: `project` = this worker was started for one programmer only.
    const workerProject = typeof body.project === 'string' ? normalizeAlias(body.project) : ''
    recordCodeWorkerSeen(host, 'claim', undefined, Date.now(), claimVersion, workerProject)
    // #1043: before the claim, so this very claim can already take the programmer's queued task.
    adoptOwnExecutor(workerProject)
    // #425: an OUTDATED worker gets no new task until it has updated itself.
    // It only updates on an empty claim, so with a busy queue a fix never
    // reached it (measured 2026-09-27: 8 queued tasks, the fixed script
    // landed, the running copy kept the old loop that idles 7 min per task).
    // Grace: if it still reports the old version after OUTDATED_GATE_MS (the
    // update failed), tasks flow again -- a stalled queue is worse.
    if (outdatedWorkerHeld(host)) {
      const expectOnly = expectedWorkerVersion()
      json(res, { task: null, ...(expectOnly === null ? {} : { expectedWorkerVersion: expectOnly }) })
      return true
    }
    const task = claimNextCodeTask(host, Date.now(), lane, workerProject)
    // A VART verzio minden valaszban ott van, mert a worker maga nem tudhatja,
    // hogy elavult: a sajat verziojat eddig csak KULDTE. Enelkul a csere
    // egyetlen szereploje a tulajdonos volt -- kezzel, terminalbol (Boss,
    // 2026-08-26: "miert kell ezt a usernek eljatszania?").
    //
    // null = ebben a telepitesben nincs meg a szkript, tehat nem tudjuk, mi
    // a friss. Ilyenkor a mezot KI IS HAGYJUK: egy null vagy egy ures string
    // a worker oldalan "nem egyezik"-nek latszana, es vegtelen
    // frissitesi korbe kergetne. A "nem latok oda" nem "elavult".
    const expect = expectedWorkerVersion()
    const extra: { expectedWorkerVersion?: string; browseRequests?: { id: string; path: string }[]; ownerWaiting?: number } =
      expect === null ? {} : { expectedWorkerVersion: expect }
    // #998: typed messages still waiting -> the worker opens one more lane.
    const waiting = ownerMessagesWaiting(Date.now(), workerProject)
    if (waiting > 0) extra.ownerWaiting = waiting
    // A TALLOZAS-KERES EZEN A CSATORNAN IS KIMEGY.
    //
    // Boss, 2026-09-12, eles meres: a mappa-tallozas 60 masodpercig NEM
    // valaszolt. Az ok nem talalgatas -- a vegrehajto naploja mondta ki
    // (`worker.log`): a "sessions reported" sorok percenkent kovetkeznek, a
    // fo ciklus viszont 3 masodpercenkent ker munkat (`$PollSeconds = 3`).
    // A keres eddig CSAK a percenkenti jelentes valaszan fert fel, tehat egy
    // mappara kattintas utan a felulet akar egy teljes percig pergett.
    //
    // Egy tallozo, ami egy percig gondolkodik, hasznalhatatlan. Ezert a keres
    // mostantol a gyors csatornan is utazik. A ket csatorna nem zavarja
    // egymast: a kereseket kiado `takeFolderBrowseRequests()` nem veszi ki
    // oket a nyilvantartasbol, a valasz pedig `answeredAt`-et allit -- egy
    // ketszer kikuldott keres masodik valasza ugyanazt az eredmenyt irja
    // felul, tehat a duplikatum artalmatlan.
    const browseRequests = browseRequestsFor(workerProject)
    if (browseRequests.length > 0) extra.browseRequests = browseRequests
    if (!task) { json(res, { task: null, ...extra }); return true }
    logger.info({ task: task.id, project: task.project, session: task.sessionId, host }, 'code-bridge: task claimed')
    // Az elohang (#222) CSAK itt keletkezik, es csak a valaszban: a tarolt sor
    // -- amit a tulajdonos a feluleten olvas -- a sajat szovege marad, a worker
    // pedig ugyis ezt a `prompt` mezot irja a CLI stdin-jere. Lasd
    // code-task-preamble.ts (miert claim-idoben, es mit NEM allithat magarol).
    // KARTYA 3837120e (#273): A MARVEEN-FELADAT NEM AZ ELO CHECKOUTBAN FUT.
    //
    // A claim eddig a bekotott session sajat mappajat adta a workernek. Ha az a
    // mappa EZ a telepites (PROJECT_ROOT), a vegrehajto az elo faban szerkesztett
    // es commitolt -- amitol a deploy-live.sh fast-forward MEGTAGADJA a
    // frissitest (nem clobberol kezi munkat), a futo app beragad, es a mar
    // landolt PR-ek sem jutnak ki (merve 2026-09-12). Raadasul a tesztkeszlet
    // elo telepitesen SZANDEKOSAN nem indul el
    // (src/__tests__/setup/assert-not-live-install.ts), tehat a vegrehajto a
    // sajat munkajat sem tudja ellenorizni ott.
    //
    // A korabbi egyetlen vedelem egy TANACSADO mondat volt az elohangban; ez a
    // sor strukturalissa teszi: a worker MAR egy izolalt worktree utjat kapja
    // (`--cd` / `WorkingDirectory`, marvin-code-worker.ps1), tehat nincs mit a
    // vegrehajtonak betartania. Minden mas projekt valtozatlanul a sajat
    // mappajaban fut -- ezt maga a resolver donti el, nem ez a hivo.
    //
    // A `git worktree add` itt fut, a claim-tranzakcion KIVUL (lasd
    // recordCodeTaskDispatchWorkspace kommentjet).
    const wt = await resolveTaskWorkspace(
      task.workspacePath ?? '',
      { id: task.id, cardRef: task.cardRef },
      { liveRoot: PROJECT_ROOT, worktreeRoot: CODE_WORKTREE_ROOT ?? undefined },
    )
    if (wt.wasLiveTree && !wt.redirected) {
      // A NULLA/HIBA NEM MARADHAT CSENDBEN. Ez az EGYETLEN nyoma annak, hogy a
      // futas megis az elo faban indul -- es a `reason` a git sajat mondata,
      // sosem tipp. Az elohang 3. pontja ugyanezt megmondja a vegrehajtonak is.
      logger.warn(
        { task: task.id, project: task.project, reason: wt.reason },
        'code-bridge: nem sikerult izolalt worktree-t nyitni, a feladat az ELO checkoutban indul',
      )
    } else if (wt.redirected) {
      logger.info(
        { task: task.id, project: task.project, branch: wt.branch, workspace: wt.workspacePath },
        'code-bridge: a feladat izolalt worktree-ben indul',
      )
    }

    // EGY FRISSEN NYITOTT WORKTREE-BEN NINCS MIT FOLYTATNI. A beszelgetes-naplo
    // annak a mappanak a `~/.claude/projects/<encoded-cwd>` alkonyvtaraban el,
    // amelyikben rogzult -- egy vadonatuj worktree-ben tehat a `--resume
    // <sessionId>` biztosan nem talalna meg a szalat, es a futas nemasan
    // elhasalna. Ezert olyankor uj, ures beszelgetest inditunk. Egy MAR LETEZO
    // (ugyanahhoz a kartyahoz korabban nyitott) worktree-nel viszont a korabbi
    // futas is ott zajlott, tehat a folytatas ervenyes es megmarad.
    const startFresh = task.startFresh || wt.createdWorktree
    if (wt.redirected && !task.startFresh && wt.createdWorktree) {
      logger.info(
        { task: task.id, project: task.project },
        'code-bridge: uj worktree, ezert uj beszelgetes indul a folytatas helyett',
      )
    }

    const dispatched = {
      ...task,
      workspacePath: wt.workspacePath,
      startFresh,
      prompt: withCodeTaskPreamble(task.prompt, {
        workspacePath: wt.workspacePath,
        hostKind: detectHostKind(),
        origin: task.origin,
        worktree: {
          redirected: wt.redirected,
          branch: wt.branch,
          reason: wt.reason,
          wasLiveTree: wt.wasLiveTree,
        },
      }),
    }
    // A SOR KOVESSE A VALOSAGOT: a felulet es a kesobbi tema-folytatas ebbol
    // olvassa, hol dolgozik a vegrehajto.
    if (wt.workspacePath !== (task.workspacePath ?? '') || startFresh !== task.startFresh) {
      recordCodeTaskDispatchWorkspace(task.id, wt.workspacePath, startFresh)
    }
    // A MODELL ELOBOL JON, nem a boot-ideju konstansbol. Boss, 2026-09-13: a
    // Marvin VS Code kulso programozo REJTETT sessionokben dolgozik, amiket a
    // VS Code-ban nem lat/nem tud atallitani -- tehat a modellt CSAK innen, a
    // dashboardrol lehet allitani. Ha ez a boot-ideju `CODE_MODEL` konstans
    // lenne (mint korabban), a valasztobeli valtozas csak dashboard-restart
    // utan hatna, azaz gyakorlatilag disz volt. Igy a kovetkezo kiadott munka
    // MAR az uj modellel indul, restart nelkul. (A worker `--model`-kent adja
    // tovabb; ures = nincs kapcsolo, a CLI sajat valasztasa marad.)
    // #1005: both may differ per programmer.
    json(res, {
      task: dispatched,
      permissionMode: projectPermissionMode(task.project, CODE_PERMISSION_MODE),
      model: projectDispatchModel(task.project, effectiveDispatchModel()),
      ...extra,
    })
    return true
  }

  const taskMatch = /^\/api\/code\/tasks\/([^/]+)(?:\/(heartbeat|result|cancel|partial))?$/.exec(path)
  if (taskMatch) {
    const rawId = safeDecode(taskMatch[1]!)
    const action = taskMatch[2]
    const task = getCodeTask(rawId) ?? getCodeTaskByPrefix(rawId)
    if (!task) { json(res, { error: 'task not found', errorKey: 'cb.err.task_not_found' }, 404); return true }

    if (!action && method === 'GET') { json(res, task); return true }

    if (action === 'heartbeat' && method === 'POST') {
      if (!isLoopback(ctx.req.socket.remoteAddress)) { json(res, { error: 'loopback only' }, 403); return true }
      const body = await parseJsonBody<{ host?: string; runSessionId?: string }>(ctx)
      const hbHost = (body?.host ?? '').trim() || 'unknown-worker'
      recordCodeWorkerSeen(hbHost, 'heartbeat')
      // Kartya 15e9476a (#276): a worker megmondja, melyik fulben fut a munka.
      const ok = heartbeatCodeTask(task.id, hbHost, Date.now(), body?.runSessionId ?? null)
      // #774: `stop` = the owner took this run back; the worker kills claude.exe and posts what it has.
      const waiting = ownerMessagesWaiting(Date.now(), getCodeWorkerProject(hbHost) ?? '')
      json(res, { ok, ...(ok && task.stopRequestedAt !== null ? { stop: true } : {}), ...(waiting > 0 ? { ownerWaiting: waiting } : {}) }, ok ? 200 : 409)
      return true
    }

    if (action === 'partial' && method === 'POST') {
      if (!isLoopback(ctx.req.socket.remoteAddress)) { json(res, { error: 'loopback only' }, 403); return true }
      const body = await parseJsonBody<{ text?: string }>(ctx)
      if (!body || typeof body.text !== 'string') { json(res, { error: 'invalid JSON' }, 400); return true }
      // Not awaited: the worker's poll loop must not wait on Telegram.
      void notifyCodeTaskPartial(task, body.text)
      json(res, { ok: task.origin === 'telegram' && task.status === 'running' })
      return true
    }

    if (action === 'result' && method === 'POST') {
      if (!isLoopback(ctx.req.socket.remoteAddress)) { json(res, { error: 'loopback only' }, 403); return true }
      const body = await parseJsonBody<{
        ok?: boolean; result?: string; error?: string; costUsd?: number; durationMs?: number; numTurns?: number; host?: string
        /** A futas VEGEN ervenyes beszelgetes-azonosito (a CLI sajat jelentese).
         *  Regi worker nem kuldi -- olyankor nem allitunk at semmit. */
        resultSessionId?: string
      }>(ctx)
      if (!body) { json(res, { error: 'invalid JSON' }, 400); return true }
      // Reporting a result IS a sign of life -- and the one worker call that
      // proves the executor got all the way through a job. Stamped here so the
      // presence table matches what recordCodeWorkerSeen's own contract says.
      const resHost = (body.host ?? '').trim() || null
      if (resHost) recordCodeWorkerSeen(resHost, 'result')
      const { task: updated, outcome, limit: heldBy } = completeCodeTaskDetailed(task.id, {
        ok: body.ok !== false && !body.error,
        result: body.result ?? null,
        error: body.error ?? null,
        costUsd: typeof body.costUsd === 'number' ? body.costUsd : null,
        durationMs: typeof body.durationMs === 'number' ? body.durationMs : null,
        numTurns: typeof body.numTurns === 'number' ? body.numTurns : null,
      }, Date.now(), resHost)
      if (!updated) { json(res, { error: 'task not found' }, 404); return true }
      // #550: the run stopped on the executor's limit: the task went back to the queue and starts by itself
      // when the limit lifts. The sender hears about it once; nobody is told it "finished".
      if (outcome === 'limit-requeued' && heldBy) {
        logger.warn({ task: updated.id, project: updated.project, resetsAt: heldBy.resetsAt, estimated: heldBy.estimated }, 'code-bridge: task sent back to the queue, executor limit')
        void notifyCodeTaskDeferred(updated, heldBy)
        json(res, { ...updated, limitHold: { resetsAt: heldBy.resetsAt, estimated: heldBy.estimated } })
        return true
      }
      let finished = updated
      if (outcome !== 'accepted') {
        // A result for a task that was cancelled, already finished, or handed to
        // another host. It is stored where it can do no harm, but announcing it
        // would tell the owner a decision they made was undone.
        logger.warn({ task: updated.id, outcome, status: updated.status }, 'code-bridge: late result not applied')
        json(res, { ...updated, lateResult: outcome })
        return true
      }
      // A `/clear` UJ, URES BESZELGETEST NYIT -- es eddig senki nem allt at ra.
      //
      // Merve 2026-08-26: a `-p --resume <id> "/clear"` hibatlanul lefutott, uj
      // beszelgetest nyitott, a projekt viszont a REGIN maradt, mert az uj
      // transcript ~1,8 KB, a worker mappa-bejarasa pedig 2 KB alatt mindent
      // kiszur (abortalt futasnak latszik). A kovetkezo feladat igy megint a regi
      // beszelgetesbe ment: a gomb sikert jelentett, es semmit nem ert el.
      //
      // A CLI viszont MEGMONDJA, hol vegzodott a futas. Folytatasnal ez ugyanaz
      // az azonosito (merve), tehat a lenti feltetel csak valodi valtasnal tuzel
      // -- nem talalgatunk, es a rendes feladatok nem mozgatjak a bekotest.
      //
      // A tu (`pinned`) nem serul: ez nem felderites, a mappa nem valtozik, csak
      // a beszelgetes -- ugyanaz, amit a tulaj a gombbal keresen kert.
      const endedIn = (body.resultSessionId ?? '').trim()
      if (endedIn && updated.sessionId && endedIn !== updated.sessionId) {
        const cur = getCodeSession(updated.project)
        if (!cur) {
          // A NULLA KET DOLGOT JELENTHET: nincs bekotott sor -> nincs mit
          // atallitani, es TALALGATNI sem szabad, hol van a mappa.
          logger.warn({ task: updated.id, project: updated.project, endedIn }, 'code-bridge: session switched but the project has no bound row -- not repointed')
        } else {
          upsertCodeSession({
            project: updated.project,
            workspacePath: cur.workspacePath,
            sessionId: endedIn,
            host: cur.host,
            // Kartya 032aa826: a MEGLEVO "Torles" gombos utveszt (fentebbi
            // kommentek) nem valtoztat a marvin_owned jeloleset -- csak a
            // dispatch altal SAJAT MAGATOL inditott friss beszelgetest
            // szabad ujrahasznalando "Marvin sajatja" sorra allitani.
            //
            // KIMONDVA, NEM OROKLESSEL (kartya f0745809, masodik kor): az
            // `upsertCodeSession` mostantol TORLI a jelolest, ha a sor masik
            // beszelgetesre all at -- kulonben a felderites atvinne a jelolest
            // egy olyan fulre, amit a TULAJ nyitott. Ez az EGYETLEN hely, ami
            // tudja, hogy az uj beszelgetes MARVIN SAJAT futasabol szuletett
            // (a CLI ott fejezte be), ezert itt kell kimondani. Ket eset:
            //  - `startFresh`: a futas maga nyitotta a friss fult -> Marvine.
            //  - mar Marvin-sajat sor, amibol a futas kozben uj beszelgetes
            //    lett (pl. a prompt maga volt "/clear") -> tovabbra is Marvine.
            // Ha a sor NEM volt Marvine es nem is startFresh, marad hamis.
            marvinOwned: task.startFresh || cur.marvinOwned,
          })
          logger.info({ task: updated.id, project: updated.project, from: updated.sessionId, to: endedIn }, 'code-bridge: project repointed to the conversation the run ended in')
        }
        // Kartya 2741d289 (#252): a FELADAT sora is alljon at. A `session_id`-t a
        // claim toltotte ki a futas ELOTT, tehat egy `startFresh` feladatnal a
        // projekt AKKORI szalat nevezi meg, nem azt, amit a futas nyitott. Erre a
        // mezore ket dolog epul -- a zaro uzenet (code-session-close-notice.ts) es
        // a tema-folytatas (code-topic-session.ts) --, es mindketto IDEGEN csetbe
        // celzott volna. A projekt sorat fentebb mar atallitottuk; ha a feladate
        // maradna a regin, a ketto mast allitana ugyanarrol a futasrol.
        const withEnded = recordCodeTaskEndedSession(updated.id, endedIn)
        // A VALASZ is a friss sort vigye: kulonben a vegpont meg a futas ELOTTI
        // beszelgetest nevezne meg, egy sorral azutan, hogy az adatbazisban mar
        // atallitottuk. Egy vegpont nem mondhat mast, mint amit ugyanabban a
        // pillanatban kiirt.
        if (withEnded) finished = withEnded
      }
      logger.info({ task: updated.id, status: updated.status }, 'code-bridge: task finished')
      // Not awaited: the worker must be free to pick up the next task even if
      // Telegram is slow or down, and the result is already durable.
      void notifyCodeTaskFinished(finished)
      json(res, finished)
      return true
    }

    if (action === 'cancel' && method === 'POST') {
      // The CLI has no remote stop: `claude.exe` is already mid-run on Windows
      // and nothing here can interrupt it. Flipping the row to 'cancelled'
      // would only make the dashboard lie -- and then the real result would
      // arrive for a task the owner believes was called off. The Telegram bot
      // has always answered this way; the REST surface now says the same thing.
      if (task.status === 'running') {
        json(res, { error: 'task is already running -- the CLI cannot be stopped remotely', errorKey: 'cb.err.task_already_running', task }, 409)
        return true
      }
      const updated = cancelCodeTask(task.id)
      json(res, updated)
      return true
    }
  }

  // Convenience for the dashboard/CLI: the latest task of a project.
  const latestMatch = /^\/api\/code\/latest\/([^/]+)$/.exec(path)
  if (latestMatch && method === 'GET') {
    const project = safeDecode(latestMatch[1]!)
    const session = getCodeSession(project)
    const tasks = listCodeTasks({ project, limit: 1 })
    json(res, { session, task: tasks[0] ?? null })
    return true
  }

  return false
}
