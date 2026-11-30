// 2026-11-30: usalackor sat at "Stop and wait for limit to reset". The dashboard badge said so, but the message router
// and the scheduler asked the rate-limit snapshot only (weekly 99%, hours old) and treated the agent as able to work:
// the stuck alert told the main agent to restart it, every 10 minutes.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { isAgentQuotaBlocked } from '../web/agent-availability.js'
import { applyPaneEvidence } from '../web/agent-availability-watch.js'

const AGENT = 'probe-held-agent'
const now = Date.parse('2026-11-30T14:19:15Z')
const path = join(STORE_DIR, 'agent-availability.json')
const pane = 'What do you want to do?\n  1. Stop and wait for limit to reset\n  Enter to confirm'

// Exactly what the watch stores when the screen overrides numbers that read "ok".
const held = (over: Record<string, unknown> = {}) => ({
  ...applyPaneEvidence({ agent: AGENT, available: true, reason: 'ok', since: 0, resetsAt: null, measuredAt: now - 30_000 }, pane),
  since: now - 3 * 60 * 60_000, ...over,
})

describe('the limit screen counts for work decisions, not only for the badge', () => {
  let before: string | null = null
  beforeEach(() => { mkdirSync(STORE_DIR, { recursive: true }); before = existsSync(path) ? readFileSync(path, 'utf-8') : null })
  afterEach(() => { if (before === null) rmSync(path, { force: true }); else writeFileSync(path, before) })

  // The reader caches for 10 s: every case asks at its own moment.
  const blocked = (entry: Record<string, unknown>, at: number) => {
    writeFileSync(path, JSON.stringify({ agents: { [AGENT]: entry }, notifiedAt: {} }))
    return isAgentQuotaBlocked(AGENT, at)
  }

  it('an agent held by its screen is quota blocked', () => {
    expect(blocked(held(), now)).toBe(true)
  })

  it('not on a first glance, not on an old measurement, not once it works again', () => {
    const t = now + 60_000
    expect(blocked(held({ since: t - 30_000, measuredAt: t }), t)).toBe(false)
    expect(blocked(held({ measuredAt: now - 60 * 60_000 }), now + 120_000)).toBe(false)
    expect(blocked(held({ available: true, reason: 'ok', measuredAt: now + 180_000 }), now + 180_000)).toBe(false)
  })

  it('a "quota" computed from numbers keeps the old rule (only the 100% wall stops delivery)', () => {
    expect(blocked(held({ fromScreen: undefined, measuredAt: now + 240_000 }), now + 240_000)).toBe(false)
  })
})
