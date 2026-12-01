// #1043 (Boss TG 11320-11342): each programmer's card shows and holds only its own settings. What used to apply to all
// of them is written into each one once, so nothing changes in how they work and nothing is lost.
import { constants, copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { CODE_BOT_ALLOWED_CHAT_IDS, CODE_BOT_TOKEN, CODE_PERMISSION_MODE, STORE_DIR } from '../config.js'
import { logger } from '../logger.js'
import { getEffectiveSettingValue, getOverrideValue, setOverride } from '../settings-store.js'
import { listCodeSessions } from './code-bridge-store.js'
import {
  codeBotKey, getCodeProjectSettings, saveCodeProjectSettings, PROJECT_MODEL_CLI_DEFAULT,
  type CodeProjectSettingsPatch,
} from './code-bridge-project-settings.js'
import { sharedBotProject } from './code-shared-bot.js'

/** The bot token of the old shared bot, read live: once it has moved to its programmer it is empty at once. */
export function sharedBotToken(): string {
  return (getOverrideValue('CODE_BOT_TOKEN') ?? CODE_BOT_TOKEN).trim()
}

/** Only fills what a programmer does not have yet, so running it again changes nothing. */
export function giveEveryProgrammerOwnSettings(): void {
  for (const { project } of listCodeSessions()) {
    const own = getCodeProjectSettings(project)
    const patch: CodeProjectSettingsPatch = {}
    if (!own.permissionMode) patch.permissionMode = CODE_PERMISSION_MODE
    if (!own.model) patch.model = String(getEffectiveSettingValue('CODE_MODEL') ?? '').trim() || PROJECT_MODEL_CLI_DEFAULT
    if (!Object.keys(patch).length) continue
    // A hand-written value the form would not offer is already what applies: it is kept, not refused.
    const saved = saveCodeProjectSettings(project, patch, () => true)
    if ('error' in saved) logger.warn({ project, error: saved.error }, 'code-bridge: own settings could not be filled in')
  }
  moveSharedBotToItsProgrammer()
}

/** The shared code bot becomes the own bot of the programmer it belonged to. */
function moveSharedBotToItsProgrammer(): void {
  const token = sharedBotToken()
  if (!token) return
  const project = sharedBotProject()
  if (!project) return
  const own = getCodeProjectSettings(project)
  if (own.botToken && own.botToken !== token) return
  // An own bot reads its place in the message stream from its own file. Copied, not moved.
  const from = join(STORE_DIR, 'code-bot-offset')
  const to = join(STORE_DIR, `code-bot-offset-${codeBotKey(token)}`)
  try {
    if (existsSync(from)) copyFileSync(from, to, constants.COPYFILE_EXCL)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      logger.warn({ err, project }, 'code-bridge: the bot stays shared, its read position could not be copied')
      return
    }
  }
  const chats = String(getOverrideValue('CODE_BOT_ALLOWED_CHAT_IDS') ?? CODE_BOT_ALLOWED_CHAT_IDS.join(','))
  const saved = saveCodeProjectSettings(project, { botToken: token, ...(own.allowedChatIds ? {} : { allowedChatIds: chats }) })
  if ('error' in saved) { logger.warn({ project, error: saved.error }, 'code-bridge: the bot stays shared'); return }
  const cleared = setOverride('CODE_BOT_TOKEN', '')
  if (!cleared.ok) { logger.warn({ error: cleared.error }, 'code-bridge: the shared bot setting could not be cleared'); return }
  logger.info({ project }, 'code-bridge: the code bot is now this programmer\'s own bot')
}
