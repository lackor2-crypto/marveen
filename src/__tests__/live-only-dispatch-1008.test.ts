// #1008 (Boss TG 8112): work was handed to an account that was not even signed in
// -- as if the main agent were the only one in the system. Nothing may be given
// to, or queued for, an agent that cannot work right now; a live one does it.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const state = vi.hoisted(() => ({
  signedOut: new Set<string>(),
  running: new Set<string>(),
  main: '',
}))

vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => ['helper', 'second'],
  readAgentModel: () => 'claude-sonnet-5',
  readAgentRemoteHost: () => null,
}))
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  sessionExistsOnHost: (_host: string | null, session: string) =>
    [...state.running].some((a) => session === (a === state.main ? `${a}-channels` : `agent-${a}`) || (a === state.main && session.endsWith('-channels'))),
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

import { initDatabase, createAgentMessage, getPendingMessages, getAgentMessage, setAgentMessageGate, getDb } from '../db.js'
import { NoLiveAgentError } from '../agent-live-gate.js'
import { registerAgentLiveGate, agentNotLiveReason } from '../web/agent-live-gate-runner.js'
import { moveWorkOffDeadAgents } from '../web/message-router.js'
import { pickRequestAgent } from '../project-scope.js'
import { dispatchCommitPush } from '../web/commit-push-job.js'
import { MAIN_AGENT_ID } from '../config.js'

state.main = MAIN_AGENT_ID

describe('work only goes to a live agent (#1008)', () => {
  beforeEach(() => {
    initDatabase(':memory:')
    setAgentMessageGate(null)
    state.running = new Set([MAIN_AGENT_ID, 'helper'])
    state.signedOut = new Set([MAIN_AGENT_ID])
  })

  it('a signed-out main agent counts as not live, even with its session up', () => {
    expect(agentNotLiveReason(MAIN_AGENT_ID)).toBe('signed_out')
    expect(agentNotLiveReason('helper')).toBeNull()
    expect(agentNotLiveReason('second')).toBe('stopped')
  })

  it('a message to the signed-out main agent is queued to a live one instead', () => {
    registerAgentLiveGate()
    const msg = createAgentMessage('second', MAIN_AGENT_ID, 'commit the repo')
    expect(msg.to_agent).toBe('helper')
    expect(msg.content).toContain('commit the repo')
    expect(msg.content).toContain(MAIN_AGENT_ID)
    expect(getPendingMessages(MAIN_AGENT_ID)).toHaveLength(0)
  })

  it('with nobody live nothing is queued at all', () => {
    registerAgentLiveGate()
    state.running = new Set([MAIN_AGENT_ID])
    expect(() => createAgentMessage('second', MAIN_AGENT_ID, 'commit the repo')).toThrow(NoLiveAgentError)
    expect(getPendingMessages()).toHaveLength(0)
  })

  it('a text about the recipient itself is never handed to somebody else', () => {
    registerAgentLiveGate()
    expect(() => createAgentMessage('system', MAIN_AGENT_ID, 'about you', null, null, false, { redirect: false })).toThrow(NoLiveAgentError)
    expect(getPendingMessages()).toHaveLength(0)
  })

  it('work already waiting for a signed-out agent moves to a live one', () => {
    const old = createAgentMessage('second', MAIN_AGENT_ID, 'waiting work')
    registerAgentLiveGate()
    const closed = moveWorkOffDeadAgents(getPendingMessages(), Date.now())
    expect(closed.has(old.id)).toBe(true)
    expect(getPendingMessages(MAIN_AGENT_ID)).toHaveLength(0)
    const moved = getPendingMessages('helper')
    expect(moved).toHaveLength(1)
    expect(moved[0]!.content).toContain('waiting work')
    expect(getAgentMessage(old.id)!.status).toBe('done')
  })

  it('with nobody live the waiting work of a signed-out agent is closed, not kept', () => {
    const old = createAgentMessage('second', MAIN_AGENT_ID, 'waiting work')
    registerAgentLiveGate()
    state.running = new Set()
    moveWorkOffDeadAgents(getPendingMessages(), Date.now())
    expect(getAgentMessage(old.id)!.status).toBe('failed')
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE status = 'pending'").get()).toEqual({ n: 0 })
  })

  it('a project request has no target when nobody is available (no fallback to the main agent)', () => {
    expect(pickRequestAgent([{ agent: MAIN_AGENT_ID, available: false }], MAIN_AGENT_ID)).toBeNull()
  })
})

describe('commit-push refusal speaks the screen language (#1008)', () => {
  const scan = { rootError: '', repos: [{ rel: 'a', abs: '/a', account: '', dirty: 1, ahead: 0, diverged: false, hasUpstream: true }] }

  it('says in English and in Hungarian that nothing was handed out', async () => {
    const en = await dispatchCommitPush({ scan, candidates: [], lang: 'en' })
    const hu = await dispatchCommitPush({ scan, candidates: [], lang: 'hu' })
    expect(en.message).toContain('Nothing was handed out')
    expect(hu.message).toContain('Semmit nem adtam ki')
  })
})

describe('Git repos page: the "no git account" notice (#1008)', () => {
  const app = readFileSync(join(process.cwd(), 'web', 'app.js'), 'utf-8')
  const start = app.indexOf('function _gitreposEmptyState(data)')
  const body = app.slice(start, app.indexOf('\n}\n', start) + 3)
  const emptyState = new Function('t', `${body}; return _gitreposEmptyState`)((k: string) => k) as (d: unknown) => { text: string } | null

  it('is not shown while repositories are listed', () => {
    expect(emptyState({ accounts: [], last: { results: [{ rel: 'a' }] } })).toBeNull()
  })

  it('is shown when there is neither an account nor a repository', () => {
    expect(emptyState({ accounts: [], last: { results: [] } })?.text).toBe('gitrepos.empty.no_accounts')
  })
})
