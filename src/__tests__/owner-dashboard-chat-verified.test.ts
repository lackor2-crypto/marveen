import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import { tryHandleMessages } from '../web/routes/messages.js'
import { initDatabase, claimPendingForAgent, getAgentMessage, getPendingMessages } from '../db.js'
import { classifyAgentMessage, wrapAgentMessageForDelivery } from '../web/agent-message-wrap.js'
import { isOwnerTypedMessage } from '../web/message-router.js'
import { currentOwnerName, MAIN_AGENT_ID } from '../config.js'

// This file is about who the sender is; the recipient is taken to be live
// (the liveness gate has its own test, live-only-dispatch-1008).
vi.mock('../web/agent-live-gate-runner.js', () => ({
  decideLiveRecipient: () => ({ action: 'deliver' }),
}))

// #1003: a message the owner typed on the dashboard Messages page arrived at the
// agent as <untrusted> data. Only a browser signed in by name and password
// ('session') may turn it into an owner request; the shared dashboard token,
// which every agent can read, may not.

async function post(payload: unknown, auth: unknown) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]) as any
  const out = { status: 200, body: null as any }
  const res = { writeHead(s: number) { out.status = s }, end(b?: string) { out.body = b ? JSON.parse(b) : null } } as any
  await tryHandleMessages({ req, res, path: '/api/messages', method: 'POST', url: new URL('http://x/api/messages'), auth } as any)
  return out
}

function deliveredFraming(id: number) {
  const m = getAgentMessage(id)!
  const cls = classifyAgentMessage(m.from_agent, m.to_agent, m.owner_verified)!
  return { cls, ...wrapAgentMessageForDelivery(cls.category, cls.safeFrom, m.from_agent, m.content, m.id) }
}

describe('#1003 owner message typed on the dashboard Messages page', () => {
  beforeEach(() => { initDatabase(':memory:') })

  const msg = () => ({ from: currentOwnerName(), to: MAIN_AGENT_ID, content: 'check the board' })

  it('from a signed-in browser it is delivered as an owner request', async () => {
    const r = await post(msg(), { kind: 'session', user: 'someone' })
    expect(r.status).toBe(200)
    expect(r.body.owner_verified).toBe(1)
    const d = deliveredFraming(r.body.id)
    expect(d.cls.category).toBe('owner-request')
    expect(d.wrapped).toMatch(/^<owner-request /)
    expect(d.wrapped).not.toContain('<untrusted')
  })

  it('keeps the owner as sender, so the thread and the done echo work as before', async () => {
    const r = await post(msg(), { kind: 'session', user: 'someone' })
    expect(r.body.from_agent).toBe(currentOwnerName())
  })

  it('survives both delivery reads (router pending list and main-agent drain)', async () => {
    await post(msg(), { kind: 'session', user: 'someone' })
    expect(getPendingMessages(MAIN_AGENT_ID)[0]!.owner_verified).toBe(1)
    expect(claimPendingForAgent(MAIN_AGENT_ID, 5)[0]!.owner_verified).toBe(1)
  })

  for (const auth of [{ kind: 'token' }, { kind: 'device', device: 'phone' }, undefined]) {
    it(`stays untrusted data when sent with ${auth?.kind ?? 'no'} credential`, async () => {
      const r = await post({ ...msg(), owner_verified: 1 }, auth)
      expect(r.body.owner_verified).toBe(0)
      expect(deliveredFraming(r.body.id).cls.category).toBe('untrusted')
    })
  }

  it('a signed-in browser sending under an agent name gets no owner framing', async () => {
    const r = await post({ from: MAIN_AGENT_ID, to: MAIN_AGENT_ID, content: 'x' }, { kind: 'session', user: 'someone' })
    expect(r.body.owner_verified).toBe(0)
  })

  it('counts as typed by the owner for delivery timing', () => {
    expect(isOwnerTypedMessage('Somebody Else', MAIN_AGENT_ID, 1)).toBe(true)
    expect(isOwnerTypedMessage('some-agent', MAIN_AGENT_ID, 0)).toBe(false)
  })
})
