// #1016: who may reach the agent through the coordinator. The same list the
// native channel plugin enforces (its gate() reads access.json), so a stranger
// cannot get in while the native channel is down. Read only: pairing stays with
// the plugin, and this module never writes or moves that file.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { channelStateDir } from '../channel-provider.js'

/** `unknown` = the list could not be consulted: keep the message and ask again. */
export type SenderVerdict =
  | { action: 'allow' }
  | { action: 'deny'; reason: string }
  | { action: 'unknown'; reason: string }

interface Access {
  dmPolicy?: string
  allowFrom?: unknown[]
  groups?: Record<string, { requireMention?: boolean; allowFrom?: unknown[] }>
  mentionPatterns?: string[]
}

export interface GateEvent {
  kind: string
  chat_id: number | null
  user_id: number | null
  content: string
  meta?: Record<string, unknown>
}

const listed = (list: unknown[] | undefined, id: string): boolean =>
  Array.isArray(list) && list.some((v) => String(v) === id)

export function judgeSender(ev: GateEvent, botUsername: string | null): SenderVerdict {
  let access: Access
  try {
    access = JSON.parse(readFileSync(join(channelStateDir('telegram'), 'access.json'), 'utf-8')) as Access
    if (!access || typeof access !== 'object') throw new Error('not an object')
  } catch (err) {
    return { action: 'unknown', reason: `access.json cannot be read: ${(err as Error).message}` }
  }
  const deny = (reason: string): SenderVerdict => ({ action: 'deny', reason })

  if (access.dmPolicy === 'disabled') return deny('the channel is disabled')
  if (ev.user_id == null) return deny('no sender')
  const sender = String(ev.user_id)

  // The plugin takes button presses from allowFrom only, wherever they happen.
  if (ev.kind === 'callback_query') {
    return listed(access.allowFrom, sender) ? { action: 'allow' } : deny('sender not on the allowlist')
  }

  // Events stored before chat_type was recorded: a private chat id equals the user id.
  const chatType = ev.meta?.chat_type ?? (ev.chat_id === ev.user_id ? 'private' : 'group')
  if (chatType === 'private') {
    return listed(access.allowFrom, sender) ? { action: 'allow' } : deny('sender not on the allowlist')
  }
  if (chatType !== 'group' && chatType !== 'supergroup') return deny('chat type not handled')

  const policy = access.groups?.[String(ev.chat_id)]
  if (!policy) return deny('group not on the allowlist')
  if (policy.allowFrom?.length && !listed(policy.allowFrom, sender)) return deny('sender not allowed in this group')
  if (!(policy.requireMention ?? true)) return { action: 'allow' }

  for (const pattern of access.mentionPatterns ?? []) {
    try {
      if (new RegExp(pattern, 'i').test(ev.content)) return { action: 'allow' }
    } catch { /* an invalid user pattern is skipped, as the plugin does */ }
  }
  if (!botUsername) return { action: 'unknown', reason: 'the bot username is not known yet' }
  const me = botUsername.toLowerCase()
  const named = [...((ev.meta?.mentions as string[] | undefined) ?? []), (ev.meta?.reply_to_username as string | undefined) ?? '']
  return named.some((n) => n.toLowerCase() === me) ? { action: 'allow' } : deny('the bot was not mentioned')
}
