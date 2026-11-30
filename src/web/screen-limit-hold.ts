// The availability watch reads each session's own screen; "Stop and wait for limit to reset" there is the one proof of a
// used-up quota that cannot be stale. #1034: only the dashboard's badge used it. Whoever decides whether to give an
// agent work read the rate-limit snapshot alone, which stops refreshing while the agent is held (measured 2026-11-30:
// weekly 99%, hours old, while the screen said the weekly limit was spent), so the agent counted as able to work.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import type { AvailabilityState } from '../availability-transitions.js'

/** The screen has to say it this long without a break: a session that only quotes the sentence moves on. */
export const SCREEN_HOLD_MIN_MS = 2 * 60_000
/** A measurement older than this proves nothing (the watch may have stopped): fail open. */
export const SCREEN_HOLD_MAX_AGE_MS = 5 * 60_000

/** Pure: does the stored measurement prove that this agent sits at the provider's limit screen? */
export function screenHoldsAgent(state: Pick<AvailabilityState, 'agents'>, agent: string, now: number): boolean {
  const a = state.agents?.[agent]
  if (!a || a.available || a.reason !== 'quota' || !a.fromScreen) return false
  return now - a.measuredAt <= SCREEN_HOLD_MAX_AGE_MS && now - a.since >= SCREEN_HOLD_MIN_MS
}

const CACHE_MS = 10_000
let cache: { at: number; state: Pick<AvailabilityState, 'agents'> } | null = null

/** Live. Cached for 10 s: asked per agent and per message, and the file must not be read synchronously in a loop.
 *  No file or an unreadable one = false. */
export function isAgentHeldByLimitScreen(agent: string, now: number = Date.now()): boolean {
  try {
    if (!cache || now - cache.at > CACHE_MS || now < cache.at) {
      const raw = JSON.parse(readFileSync(join(STORE_DIR, 'agent-availability.json'), 'utf-8'))
      cache = { at: now, state: { agents: raw?.agents ?? {} } }
    }
    return screenHoldsAgent(cache.state, agent, now)
  } catch {
    return false
  }
}
