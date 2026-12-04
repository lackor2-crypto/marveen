// #1005: settings of ONE programmer (a code bridge project). Before this the bridge had a single set of settings,
// a single Telegram code bot and a single Windows executor for every project.
//
// An empty value means "same as the shared setting", so an install that never opens this keeps its behaviour.
// The rows live apart from `code_sessions` on purpose: removing a project from the bridge and adding it back
// must not lose the bot token or the executor choice.
import { createHash } from 'node:crypto'
import { getDb } from '../db.js'
import { getSettingDefinition, validateSettingValue } from '../config-registry.js'
import { setOverride } from '../settings-store.js'
import { logger } from '../logger.js'
import { sharedBotProject, sharedBotToken } from './code-shared-bot.js'
import { normalizeAlias } from './code-bridge-store.js'

/** `model` value for "no --model switch, Claude Code picks" while the shared setting names a model. */
export const PROJECT_MODEL_CLI_DEFAULT = 'cli'

export const PERMISSION_MODES = ['acceptEdits', 'bypassPermissions', 'default', 'plan'] as const

export interface CodeProjectSettings {
  project: string
  /** true = only the executor started for this project takes its tasks. */
  ownWorker: boolean
  permissionMode: string
  model: string
  /** Secret: never sent to the browser. */
  botToken: string
  allowedChatIds: string
}

export type CodeProjectSettingsPatch = Partial<Omit<CodeProjectSettings, 'project'>>

let ensuredFor: unknown = null

export function ensureCodeProjectSettingsTable(): void {
  const db = getDb()
  if (ensuredFor === db) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS code_project_settings (
      project TEXT PRIMARY KEY,
      own_worker INTEGER NOT NULL DEFAULT 0,
      permission_mode TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      bot_token TEXT NOT NULL DEFAULT '',
      allowed_chat_ids TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    )
  `)
  ensuredFor = db
}

function rowToSettings(r: Record<string, unknown>): CodeProjectSettings {
  return {
    project: String(r['project']),
    ownWorker: Number(r['own_worker']) === 1,
    permissionMode: String(r['permission_mode'] ?? ''),
    model: String(r['model'] ?? ''),
    botToken: String(r['bot_token'] ?? ''),
    allowedChatIds: String(r['allowed_chat_ids'] ?? ''),
  }
}

export function getCodeProjectSettings(project: string): CodeProjectSettings {
  ensureCodeProjectSettingsTable()
  const row = getDb().prepare('SELECT * FROM code_project_settings WHERE project = ?').get(project) as Record<string, unknown> | undefined
  return row ? rowToSettings(row) : { project, ownWorker: false, permissionMode: '', model: '', botToken: '', allowedChatIds: '' }
}

export function listCodeProjectSettings(): CodeProjectSettings[] {
  ensureCodeProjectSettingsTable()
  return (getDb().prepare('SELECT * FROM code_project_settings ORDER BY project').all() as Record<string, unknown>[]).map(rowToSettings)
}

export function projectHasOwnWorker(project: string): boolean {
  return getCodeProjectSettings(project).ownWorker
}

export interface CodeProjectSettingsError {
  error: string
  errorKey: string
  errorParams?: Record<string, string>
}

/** #1049: one bot, one programmer -- two of them reading the same bot would take each other's messages. Every save
 *  path asks here. Answers the refusal when a programmer other than `project` has `token` as its own bot. */
export function botTakenError(token: string, project: string): CodeProjectSettingsError | null {
  const holder = token ? listCodeProjectSettings().find((o) => o.project !== project && o.botToken === token) : undefined
  return holder ? botBelongsTo(holder.project) : null
}

/** The same question for the shared setting: `change` holds what a save is about to write (undefined = not touched).
 *  Only a change is asked about, so posting a form back unchanged is never refused. */
export function sharedBotSaveError(change: { token?: string; project?: string }): CodeProjectSettingsError | null {
  if (change.token === undefined && change.project === undefined) return null
  const before = { token: sharedBotToken(), project: sharedBotProject() }
  const token = change.token ?? before.token
  const project = change.project === undefined ? before.project : normalizeAlias(change.project)
  return token !== before.token || project !== before.project ? botTakenError(token, project) : null
}

function botBelongsTo(project: string): CodeProjectSettingsError {
  return { error: `that bot already belongs to "${project}"`, errorKey: 'cb.err.bot_token_in_use', errorParams: { project } }
}

/** What the shared CODE_MODEL setting accepts: the curated list plus the models measured from the installed Claude
 *  (#1012). The dropdown offers both, so the save of one programmer must take both. */
export function isSharedCodeModel(model: string): boolean {
  const def = getSettingDefinition('CODE_MODEL')
  return !!def && validateSettingValue(def, model).ok
}

/** `isModelAllowed` is the shared CODE_MODEL validator, so both settings accept the same ids. An id that is already
 *  saved stays valid when it is posted back unchanged: the form offers it, and a list that moved on must not make
 *  every other field of this programmer unsavable. */
export function saveCodeProjectSettings(
  project: string,
  patch: CodeProjectSettingsPatch,
  isModelAllowed: (model: string) => boolean = isSharedCodeModel,
  now = Date.now(),
): CodeProjectSettings | CodeProjectSettingsError {
  const next = { ...getCodeProjectSettings(project) }
  if (patch.ownWorker !== undefined) next.ownWorker = patch.ownWorker === true
  if (patch.permissionMode !== undefined) {
    const v = String(patch.permissionMode).trim()
    if (v && !(PERMISSION_MODES as readonly string[]).includes(v)) {
      return { error: `unknown permission mode "${v}"`, errorKey: 'cb.err.config_invalid', errorParams: { key: 'CODE_PERMISSION_MODE', detail: v } }
    }
    next.permissionMode = v
  }
  if (patch.model !== undefined) {
    const v = String(patch.model).trim()
    if (v && v !== PROJECT_MODEL_CLI_DEFAULT && v !== next.model && !isModelAllowed(v)) {
      return { error: `unknown model "${v}"`, errorKey: 'cb.err.config_invalid', errorParams: { key: 'CODE_MODEL', detail: v } }
    }
    next.model = v
  }
  if (patch.botToken !== undefined) {
    const v = String(patch.botToken).trim()
    // The shape BotFather hands out. Caught here, because a half-pasted token only shows up later as a silent bot.
    if (v && !/^\d+:[A-Za-z0-9_-]{20,}$/.test(v)) {
      return { error: 'that does not look like a Telegram bot token', errorKey: 'cb.err.bot_token_shape' }
    }
    if (v) {
      const taken = botTakenError(v, project)
      if (taken) return taken
      // The shared code bot is somebody's bot too.
      const sharedOwner = v === sharedBotToken() ? sharedBotProject() : ''
      if (sharedOwner && sharedOwner !== project) return botBelongsTo(sharedOwner)
    }
    next.botToken = v
  }
  if (patch.allowedChatIds !== undefined) next.allowedChatIds = splitChatIds(String(patch.allowedChatIds)).join(',')
  getDb().prepare(
    `INSERT INTO code_project_settings (project, own_worker, permission_mode, model, bot_token, allowed_chat_ids, updated_at)
     VALUES (@project, @own, @mode, @model, @token, @chats, @now)
     ON CONFLICT(project) DO UPDATE SET own_worker = @own, permission_mode = @mode, model = @model,
       bot_token = @token, allowed_chat_ids = @chats, updated_at = @now`,
  ).run({
    project, own: next.ownWorker ? 1 : 0, mode: next.permissionMode, model: next.model,
    token: next.botToken, chats: next.allowedChatIds, now,
  })
  // A shared bot nobody owned goes to the programmer it was pasted into; otherwise that one would not hear it.
  if (patch.botToken !== undefined && next.botToken && next.botToken === sharedBotToken() && !sharedBotProject()) {
    const given = setOverride('CODE_BOT_PROJECT', project)
    if (!given.ok) logger.warn({ error: given.error, project }, 'code-bot: the shared bot\'s programmer could not be saved')
  }
  return next
}

export function splitChatIds(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
}

export function projectPermissionMode(project: string, shared: string): string {
  return getCodeProjectSettings(project).permissionMode || shared
}

/** '' = no --model switch. */
export function projectDispatchModel(project: string, shared: string): string {
  const own = getCodeProjectSettings(project).model
  if (own === PROJECT_MODEL_CLI_DEFAULT) return ''
  return own || shared
}

/** A stable, non-secret name of a bot token: stored on the task and used in file names. */
export function codeBotKey(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16)
}

/** One Telegram bot of the code bridge and what it may reach. */
export interface CodeBot {
  token: string
  key: string
  shared: boolean
  /** The projects that name this bot as their own; empty for the shared bot. */
  projects: string[]
  /** Chat ids that may command it; empty = the owner's chat. */
  allowedChatIds: string[]
}

/** Every distinct bot: the shared one (when set) and one per different project token. A project token equal to
 *  the shared one IS the shared bot (one token allows one reader only). */
export function listCodeBots(sharedToken: string, sharedChatIds: string[]): CodeBot[] {
  const bots = new Map<string, CodeBot>()
  if (sharedToken) bots.set(sharedToken, { token: sharedToken, key: codeBotKey(sharedToken), shared: true, projects: [], allowedChatIds: sharedChatIds })
  for (const s of listCodeProjectSettings()) {
    if (!s.botToken || s.botToken === sharedToken) continue
    const chats = splitChatIds(s.allowedChatIds)
    const found = bots.get(s.botToken)
    if (!found) {
      bots.set(s.botToken, { token: s.botToken, key: codeBotKey(s.botToken), shared: false, projects: [s.project], allowedChatIds: chats.length ? chats : sharedChatIds })
    } else {
      found.projects.push(s.project)
      if (chats.length) found.allowedChatIds = [...new Set([...found.allowedChatIds, ...chats])]
    }
  }
  return [...bots.values()]
}
