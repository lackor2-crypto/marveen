import { describe, expect, it, beforeEach, vi } from 'vitest'

// "Any awake agent runs it" -- the fix for scheduled tasks being stranded when
// one specific agent (historically the main agent, Marvin) is down.
//
// Root cause (Boss, 2026-08-25): every scheduled task defaulted its `agent` to
// MAIN_AGENT_ID and the dispatcher only ever woke that one agent, so a task was
// bound to Marvin and did nothing when Marvin was down even though other agents
// were awake. The fix adds an 'any' target mode. Because the scheduler is a
// single centralized loop, choosing ONE target in resolveScheduledTargets IS
// the de-dup: no two agents are dispatched the same occurrence.

const mockState = vi.hoisted(() => ({
  running: new Set<string>(),
  agents: [] as string[],
  blocked: new Set<string>(),
}))

// #1008: the main agent's session has its own name, and "signed out" is also read from disk.
vi.mock('../web/agent-login-missing.js', () => ({ agentLoginMissing: () => false }))
const mainId = vi.hoisted(() => ({ id: '' }))
vi.mock('../web/agent-process.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-process.js')>()
  return {
    ...actual,
    isAgentRunning: (n: string) => mockState.running.has(n),
    mainChannelsRunState: () => (mockState.running.has(mainId.id) ? 'running' : 'stopped'),
  }
})

vi.mock('../web/agent-config.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-config.js')>()
  return { ...actual, listAgentNames: () => mockState.agents }
})

// isAgentQuotaBlocked is the capability gate added after the 2026-09-14 loss:
// 'any' must skip an agent that is awake but at its usage wall. Override just
// that predicate; the pure pickAnyTarget/firstWorkingAgent stay real.
vi.mock('../web/agent-availability.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-availability.js')>()
  return { ...actual, isAgentQuotaBlocked: (n: string) => mockState.blocked.has(n) }
})

import { resolveScheduledTargets } from '../web/schedule-runner.js'
import { MAIN_AGENT_ID } from '../config.js'

mainId.id = MAIN_AGENT_ID

describe('resolveScheduledTargets', () => {
  beforeEach(() => {
    mockState.running = new Set<string>()
    mockState.agents = ['lackor3', 'usalackor', 'lagunas']
    mockState.blocked = new Set<string>()
  })

  it('a live pinned agent keeps its task', () => {
    mockState.running = new Set(['lackor3', 'usalackor'])
    expect(resolveScheduledTargets('usalackor')).toEqual(['usalackor'])
  })

  it('#1008: a stopped pinned agent hands the task to a live one at once', () => {
    mockState.running = new Set(['lackor3'])
    expect(resolveScheduledTargets('usalackor')).toEqual(['lackor3'])
  })

  it('#1008: with nobody live, a signed-in pinned agent keeps its task (it is started)', () => {
    expect(resolveScheduledTargets('usalackor')).toEqual(['usalackor'])
  })

  it("'all' broadcasts to every RUNNING agent, the main one included", () => {
    mockState.running = new Set([MAIN_AGENT_ID, 'lackor3', 'lagunas'])
    expect(resolveScheduledTargets('all')).toEqual([MAIN_AGENT_ID, 'lackor3', 'lagunas'])
  })

  it("#1008: 'any' does not favour the main agent: a live sub-agent takes it", () => {
    mockState.running = new Set([MAIN_AGENT_ID, 'lackor3'])
    expect(resolveScheduledTargets('any')).toEqual(['lackor3'])
  })

  it("'any' goes to the main agent when it is the only live one", () => {
    mockState.running = new Set([MAIN_AGENT_ID])
    expect(resolveScheduledTargets('any')).toEqual([MAIN_AGENT_ID])
  })

  it("'any' falls over to a running sub-agent when the main agent is DOWN", () => {
    // This is the exact scenario Boss hit: Marvin down, lackor3 awake -> lackor3
    // runs it, and it is the ONLY target (no duplicate send).
    mockState.running = new Set(['lackor3', 'lagunas'])
    const targets = resolveScheduledTargets('any')
    expect(targets).toEqual(['lackor3'])
    expect(targets).toHaveLength(1)
  })

  it("'any' picks sub-agents in listAgentNames() order (deterministic)", () => {
    mockState.running = new Set(['lagunas', 'usalackor']) // lackor3 down
    expect(resolveScheduledTargets('any')).toEqual(['usalackor'])
  })

  it("'any' with NOBODY awake falls back to the main agent (cold-start, late beats never)", () => {
    mockState.running = new Set<string>()
    expect(resolveScheduledTargets('any')).toEqual([MAIN_AGENT_ID])
  })

  it('an empty/undefined agent is treated as "any", NOT pinned to the main agent', () => {
    mockState.running = new Set(['lackor3'])
    expect(resolveScheduledTargets(undefined)).toEqual(['lackor3'])
    expect(resolveScheduledTargets('')).toEqual(['lackor3'])
  })

  // --- capability-aware selection (the 2026-09-14 fix) ---

  it("'any' skips an awake but quota-blocked agent and picks a working one", () => {
    // The exact loss: main down, lackor3 awake but at its weekly wall. Old code
    // picked lackor3 (awake) and the prompt fired into a session that could
    // never run it. Now it rolls to the next agent that can actually work.
    mockState.running = new Set(['lackor3', 'usalackor'])
    mockState.blocked = new Set(['lackor3'])
    expect(resolveScheduledTargets('any')).toEqual(['usalackor'])
  })

  it("'any' skips the main agent when IT is quota-blocked, preferring a working sub", () => {
    mockState.running = new Set([MAIN_AGENT_ID, 'lackor3'])
    mockState.blocked = new Set([MAIN_AGENT_ID])
    expect(resolveScheduledTargets('any')).toEqual(['lackor3'])
  })

  it("'any' with EVERY awake agent quota-blocked falls back to the first awake one (queue re-routes when one frees)", () => {
    // No agent can work right now: rather than drop the task, pin it to an awake
    // agent so the never-abandon retry queue keeps trying and re-routes the
    // moment any agent's quota resets. Late beats never.
    mockState.running = new Set(['lackor3', 'usalackor'])
    mockState.blocked = new Set(['lackor3', 'usalackor'])
    expect(resolveScheduledTargets('any')).toEqual(['lackor3'])
  })

  it('#702: a pinned agent at its usage wall hands the task to a working agent', () => {
    mockState.running = new Set([MAIN_AGENT_ID, 'lackor3'])
    mockState.blocked = new Set(['lackor3'])
    expect(resolveScheduledTargets('lackor3')).toEqual([MAIN_AGENT_ID])
  })

  it('#702: a pinned blocked agent with nobody else working stays pinned (the retry queue holds it)', () => {
    mockState.running = new Set(['lackor3'])
    mockState.blocked = new Set(['lackor3', MAIN_AGENT_ID])
    expect(resolveScheduledTargets('lackor3')).toEqual(['lackor3'])
  })

  it("#702: 'all' skips a quota-blocked sub-agent", () => {
    mockState.running = new Set(['lackor3', 'lagunas'])
    mockState.blocked = new Set(['lackor3'])
    expect(resolveScheduledTargets('all')).toEqual(['lagunas'])
  })
})
