// #956 (Boss TG 7172): the scheduler injected "memoria-heartbeat" into the SIGNED-OUT agent lackor3, and the in-flight
// watchdog alerted 30 minutes later ("lehetseges beakadas"). A signed-out agent cannot run anything: it is skipped like
// one at its usage wall, and nothing is alerted about it.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const mockState = vi.hoisted(() => ({
  running: new Set<string>(),
  agents: [] as string[],
  signedOut: new Set<string>(),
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
vi.mock('../web/agent-availability-watch.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-availability-watch.js')>()
  return { ...actual, isAgentSignedOut: (n: string) => mockState.signedOut.has(n) }
})

import { resolveScheduledTargets } from '../web/schedule-runner.js'
import { signedOutAgents, decideSignedOutInflight } from '../web/agent-availability-watch.js'
import { isAgentUnableToWork } from '../web/agent-able-to-work.js'
import { resolveKanbanDispatchTarget } from '../kanban-dispatch.js'
import { MAIN_AGENT_ID } from '../config.js'

mainId.id = MAIN_AGENT_ID

describe('scheduler and a signed-out agent (#956)', () => {
  beforeEach(() => {
    mockState.running = new Set([MAIN_AGENT_ID, 'lackor3', 'usalackor'])
    mockState.agents = ['lackor3', 'usalackor']
    mockState.signedOut = new Set(['lackor3'])
  })

  it('a task pinned to a signed-out agent goes to a working one', () => {
    expect(resolveScheduledTargets('lackor3')).toEqual(['usalackor'])
  })

  it("'any' skips a signed-out agent, 'all' leaves it out", () => {
    mockState.running = new Set(['lackor3', 'usalackor']) // main agent down
    expect(resolveScheduledTargets('any')).toEqual(['usalackor'])
    mockState.running = new Set([MAIN_AGENT_ID, 'lackor3', 'usalackor'])
    expect(resolveScheduledTargets('all')).toEqual([MAIN_AGENT_ID, 'usalackor'])
  })

  it('nobody signed out: nothing changes', () => {
    mockState.signedOut = new Set()
    expect(resolveScheduledTargets('lackor3')).toEqual(['lackor3'])
  })

  it('signedOutAgents reads only the "signed_out" reason', () => {
    const mk = (reason: string) => ({ available: false, reason, since: 1, resetsAt: null, measuredAt: 1 })
    const set = signedOutAgents({ agents: { a: mk('signed_out'), b: mk('quota'), c: mk('stopped') } as any, notifiedAt: {} })
    expect([...set]).toEqual(['a'])
  })

  it('the in-flight watchdog: signed out + never started = keep, no alert; was running = reclaim', () => {
    expect(decideSignedOutInflight({ signedOut: true, sawBusy: false, paneBusy: false })).toBe('keep')
    expect(decideSignedOutInflight({ signedOut: true, sawBusy: true, paneBusy: false })).toBe('reclaim')
  })

  it('a BUSY pane is working: a stale signed-out flag must not reclaim it (no double run)', () => {
    expect(decideSignedOutInflight({ signedOut: true, sawBusy: true, paneBusy: true })).toBe('none')
  })

  it('not signed out: the watchdog carries on with its normal checks', () => {
    expect(decideSignedOutInflight({ signedOut: false, sawBusy: true, paneBusy: false })).toBe('none')
    expect(decideSignedOutInflight({ signedOut: false, sawBusy: false, paneBusy: false })).toBe('none')
  })

  it('the kanban dispatch also skips a signed-out agent (same capability gate as the scheduler)', () => {
    const base = {
      ownerName: 'Owner', botName: 'Bot', mainAgentId: MAIN_AGENT_ID, agentNames: ['lackor3', 'usalackor'],
      isRunning: () => true,
      isBlocked: (n: string) => isAgentUnableToWork(n),
    }
    // #1008: the route now asks the shared live gate instead of its own check.
    expect(resolveKanbanDispatchTarget('lackor3', base)).toBeNull()
    expect(resolveKanbanDispatchTarget('usalackor', base)).toBe('usalackor')
    const src = readFileSync(join(process.cwd(), 'src', 'web', 'routes', 'kanban.ts'), 'utf8')
    expect(src).toContain('decideLiveRecipient(')
  })
})
