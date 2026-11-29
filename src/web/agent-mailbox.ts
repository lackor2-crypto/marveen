import { OWNER_NAME, currentOwnerName } from '../config.js'
import { sanitizeAgentIdent } from '../prompt-safety.js'

/** Pseudo senders: they write notices but own no session, so nothing addressed
 *  to them can ever be delivered (kanban #1015). */
const NO_INBOX_SENDERS = new Set(['system', 'desktop-lock'])

export function hasNoInbox(id: string): boolean {
  return NO_INBOX_SENDERS.has(sanitizeAgentIdent(id))
}

/** The human owner reads the dashboard Messages page; there is no session to
 *  inject into. Both names count: OWNER_NAME is read at start-up,
 *  currentOwnerName() follows a rename. */
export function isOwnerId(id: string): boolean {
  return id.trim() === currentOwnerName() || sanitizeAgentIdent(id) === sanitizeAgentIdent(OWNER_NAME)
}
