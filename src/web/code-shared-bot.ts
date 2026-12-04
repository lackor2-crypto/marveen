// #1043 (Boss TG 11294 / 11300): a programmer writes to, and takes messages from, only the Telegram bot attached to it.
// The shared code bot used to serve every programmer without a bot of its own, so a new programmer's answers landed in
// the chat the owner used for another one. Now the shared bot belongs to ONE programmer (CODE_BOT_PROJECT).
import { CODE_BOT_TOKEN } from '../config.js'
import { getEffectiveSettingValue, getOverrideValue, setOverride } from '../settings-store.js'
import { listCodeSessions, normalizeAlias } from './code-bridge-store.js'
import { logger } from '../logger.js'

/** The bot token of the old shared bot, read live: once it has moved to its programmer it is empty at once. */
export function sharedBotToken(): string {
  return (getOverrideValue('CODE_BOT_TOKEN') ?? CODE_BOT_TOKEN).trim()
}

/** The programmer the shared code bot belongs to; '' = nobody (the owner chooses on the bot card). */
export function sharedBotProject(): string {
  const sessions = listCodeSessions()
  const saved = normalizeAlias(String(getEffectiveSettingValue('CODE_BOT_PROJECT') ?? ''))
  // A saved name whose programmer is gone is not silently handed to another one.
  if (saved) return sessions.some((s) => s.project === saved) ? saved : ''
  // Never chosen: the one the owner pinned (where the plain sentence went so far), or the only one there is. It is
  // written down at once, so adding another programmer later cannot move the bot.
  const pinned = sessions.filter((s) => s.pinned)
  const pick = pinned.length === 1 ? pinned[0]!.project : sessions.length === 1 ? sessions[0]!.project : ''
  if (pick) {
    const saved2 = setOverride('CODE_BOT_PROJECT', pick)
    if (!saved2.ok) logger.warn({ error: saved2.error }, 'code-bot: the shared bot\'s programmer could not be saved')
  }
  return pick
}
