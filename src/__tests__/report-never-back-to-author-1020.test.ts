// #1020: a completion report written to a delegator that cannot work came back to
// its own author, framed as new work ("this work is yours now").
import { describe, it, expect, beforeEach, vi } from 'vitest'

const state = vi.hoisted(() => ({ signedOut: new Set<string>(), running: new Set<string>() }))

vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => ['helper', 'second'],
  readAgentModel: () => 'claude-sonnet-5',
  readAgentRemoteHost: () => null,
}))
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  sessionExistsOnHost: (_host: string | null, session: string) =>
    [...state.running].some((a) => session === `agent-${a}` || session === `${a}-channels`),
}))
vi.mock('../web/agent-login-missing.js', () => ({ agentLoginMissing: (a: string) => state.signedOut.has(a) }))
vi.mock('../web/agent-availability-watch.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-availability-watch.js')>()),
  isAgentSignedOut: () => false,
}))
vi.mock('../web/agent-availability.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-availability.js')>()),
  isAgentQuotaBlocked: () => false,
}))
vi.mock('../web/rate-limit-status-io.js', async (orig) => ({
  ...(await orig<typeof import('../web/rate-limit-status-io.js')>()),
  readRateLimitSnapshot: () => null,
}))

import { initDatabase, createAgentMessage, getPendingMessages, getAgentMessage, setAgentMessageGate } from '../db.js'
import { NoLiveAgentError } from '../agent-live-gate.js'
import { registerAgentLiveGate } from '../web/agent-live-gate-runner.js'
import { moveWorkOffDeadAgents } from '../web/message-router.js'
import { MAIN_AGENT_ID } from '../config.js'

const report = `[Eredmény] msg_id:1 status:done\n\nok`

describe('a completion report never returns to its author (#1020)', () => {
  beforeEach(() => {
    initDatabase(':memory:')
    setAgentMessageGate(null)
    state.running = new Set([MAIN_AGENT_ID, 'helper'])
    state.signedOut = new Set([MAIN_AGENT_ID])
  })

  it('is not queued when only its author could take it', () => {
    registerAgentLiveGate()
    expect(() => createAgentMessage('helper', MAIN_AGENT_ID, report)).toThrow(NoLiveAgentError)
    expect(getPendingMessages()).toHaveLength(0)
  })

  it('still goes to a third live agent', () => {
    registerAgentLiveGate()
    state.running.add('second')
    expect(createAgentMessage('helper', MAIN_AGENT_ID, report).to_agent).toBe('second')
  })

  it('work (not a report) may still come back to the sender when nobody else is live', () => {
    registerAgentLiveGate()
    expect(createAgentMessage('helper', MAIN_AGENT_ID, 'commit the repo').to_agent).toBe('helper')
  })

  it('a waiting report is closed instead of being moved to its author', () => {
    const old = createAgentMessage('helper', MAIN_AGENT_ID, report)
    registerAgentLiveGate()
    const closed = moveWorkOffDeadAgents(getPendingMessages(), Date.now())
    expect(closed.has(old.id)).toBe(true)
    expect(getAgentMessage(old.id)!.status).toBe('failed')
    expect(getPendingMessages()).toHaveLength(0)
  })
})
