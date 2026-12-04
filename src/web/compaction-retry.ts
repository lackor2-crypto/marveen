// The dashboard half of the ONE automatic re-compaction (#1055). The rule (one
// per compaction event) lives in scripts/hooks/compaction_retry.py; this only
// sends the /compact once the agent is idle, and reports when it cannot.
import { logger } from '../logger.js'
import { ownerLang, type OwnerLang } from '../owner-lang.js'

export const RETRY_POLL_MS = 15_000
export const RETRY_DEADLINE_MS = 30 * 60_000

export interface RetryDeps {
  /** Send /compact. False when the agent was busy. */
  send: () => Promise<boolean>
  alert: (text: string) => void
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

// One open request per agent. A newer report (any PostCompact result) replaces
// or cancels it, so a queued /compact can never outlive its reason.
const open = new Map<string, symbol>()

export type RetryProblem = 'gave-up' | 'not-sent' | 'failed-before-send'

export function retryAlertText(agent: string, problem: RetryProblem, failed: string[], lang: OwnerLang = ownerLang()): string {
  const ids = failed.length ? ` (${failed.join(', ')})` : ''
  if (problem === 'failed-before-send') {
    return lang === 'hu'
      ? `🔴 ${agent}: egy közben lefutott tömörítés is hiányos lett${ids}; a saját ismétlés még nem indult el, és már nem is fog. A követelmények szó szerinti szövege visszatöltődött.`
      : `🔴 ${agent}: another compaction ran meanwhile and is incomplete too${ids}; the queued repeat had not started and will not. The verbatim requirements were reloaded.`
  }
  if (lang === 'hu') {
    return problem === 'gave-up'
      ? `🔴 ${agent}: a beszélgetés tömörítése az újrapróbálkozás után is hiányos${ids}. Erre a tömörítésre több automatikus próbálkozás nem lesz. A követelmények szó szerinti szövege visszatöltődött.`
      : `🔴 ${agent}: a hiányos tömörítés megismétlését nem sikerült elindítani${ids}. A követelmények szó szerinti szövege visszatöltődött.`
  }
  return problem === 'gave-up'
    ? `🔴 ${agent}: the conversation summary is still incomplete after the retry${ids}. There will be no further automatic attempt for this compaction. The verbatim requirements were reloaded.`
    : `🔴 ${agent}: the repeat of the incomplete compaction could not be started${ids}. The verbatim requirements were reloaded.`
}

/** True when a repeat was still waiting to be sent. */
export function cancelCompactionRetry(agent: string): boolean { return open.delete(agent) }

export async function queueCompactionRetry(agent: string, failed: string[], deps: RetryDeps): Promise<void> {
  const mine = Symbol(agent)
  open.set(agent, mine)
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = deps.now ?? Date.now
  const deadline = now() + RETRY_DEADLINE_MS
  while (open.get(agent) === mine && now() < deadline) {
    await sleep(RETRY_POLL_MS)
    if (open.get(agent) !== mine) return
    try {
      if (await deps.send()) {
        open.delete(agent)
        logger.info({ agent, failed }, 'compaction-retry: /compact sent')
        return
      }
    } catch (err) {
      logger.warn({ err, agent }, 'compaction-retry: send failed')
    }
  }
  if (open.get(agent) !== mine) return
  open.delete(agent)
  logger.warn({ agent, failed }, 'compaction-retry: not sent before the deadline')
  deps.alert(retryAlertText(agent, 'not-sent', failed))
}
