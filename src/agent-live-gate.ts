// #1008: work is never handed to, or queued for, an account that cannot do it
// right now -- signed out, not running, or at its usage wall. The main agent is
// no exception. This module is the pure decision; src/web/agent-live-gate-runner.ts
// reads the live fleet and registers it in front of the message queue.

export type NotLiveReason = 'signed_out' | 'stopped' | 'quota'

export type RecipientDecision =
  /** The recipient can work: deliver as asked. */
  | { action: 'deliver' }
  /** The recipient cannot: this live agent does the work instead. */
  | { action: 'redirect'; to: string; reason: NotLiveReason }
  /** Nobody else can: nothing is queued. */
  | { action: 'refuse'; reason: NotLiveReason }

export interface LiveGateDeps {
  /** Why this local fleet agent cannot work right now, or null when it can. */
  notLive: (agent: string) => NotLiveReason | null
  /** The best live agent that is none of `exclude`, or null. */
  standIn: (exclude: string[]) => string | null
}

/** The sender stands in only when nobody else is live: the dashboard writes in
 *  the main agent's name, so excluding it outright would lose the work. */
export function decideRecipient(from: string, to: string, deps: LiveGateDeps): RecipientDecision {
  const reason = deps.notLive(to)
  if (!reason) return { action: 'deliver' }
  const standIn = deps.standIn([to, from]) ?? (from !== to ? deps.standIn([to]) : null)
  return standIn ? { action: 'redirect', to: standIn, reason } : { action: 'refuse', reason }
}

const REASON_TEXT: Record<NotLiveReason, { hu: string; en: string }> = {
  signed_out: { hu: 'nincs bejelentkezve', en: 'is signed out' },
  stopped: { hu: 'nem fut', en: 'is not running' },
  quota: { hu: 'elfogyott a kerete', en: 'is out of quota' },
}

export function notLiveText(reason: NotLiveReason, lang: 'hu' | 'en'): string {
  return REASON_TEXT[reason][lang]
}

/** The first line of a redirected message, so the stand-in knows the work is now
 *  its own. Agent-facing text. */
export function redirectedContent(original: string, reason: NotLiveReason, content: string): string {
  return `[ATIRANYITVA / REDIRECTED: eredeti cimzett ${original} (${REASON_TEXT[reason].hu}); ez a munka most a tied, te vegezd el. / Originally for ${original}, which ${REASON_TEXT[reason].en}; this work is yours now.]\n${content}`
}

/** The first words of the report a closed task sends back to its delegator. */
export const COMPLETION_REPORT_PREFIX = '[Eredmény]'

/** #1020: a report tells the delegator what happened. Handed back to the agent
 *  that wrote it, it would read as new work, so it stays unsent instead. */
export function returnsReportToAuthor(from: string, content: string, verdict: RecipientDecision): boolean {
  return verdict.action === 'redirect' && verdict.to === from && content.startsWith(COMPLETION_REPORT_PREFIX)
}

export class NoLiveAgentError extends Error {
  constructor(readonly recipient: string, readonly reason: NotLiveReason) {
    super(`not queued: agent '${recipient}' ${REASON_TEXT[reason].en} and nobody can take this over`)
    this.name = 'NoLiveAgentError'
  }
}
