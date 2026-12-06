// #1057 / #1070 (owner's law, TG 9941): the issuing agent's split is carried out BY THE SYSTEM. The pure planner
// hands one part to every live, available agent (implementers first), keeps the first part for the dispatcher and
// keeps leftovers with it; the route sends each part with the report-back instruction and writes the split on the
// card. Nothing here touches tmux or the real database: the effects are mocked and recorded.
import { Readable } from 'node:stream'
import type http from 'node:http'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyRoles } from '../context-broker.js'
import { cardComment, partMessage, planSplit, rankRecipients } from '../work-split.js'

const rec = vi.hoisted(() => ({
  sent: [] as Array<{ from: string; to: string; content: string }>,
  comments: [] as Array<{ cardId: string; author: string; content: string }>,
  dead: new Set<string>(),
  avail: [] as Array<{ agent: string; available: boolean }>,
}))

vi.mock('../db.js', async (orig) => {
  const real = await orig<typeof import('../db.js')>()
  return {
    ...real,
    createAgentMessage: (from: string, to: string, content: string) => {
      if (rec.dead.has(to)) throw new Error(`${to} nem el`)
      rec.sent.push({ from, to, content })
      return { id: rec.sent.length }
    },
    addKanbanComment: (cardId: string, author: string, content: string) => { rec.comments.push({ cardId, author, content }); return { id: 1 } },
  }
})
vi.mock('../web/agent-availability-watch.js', () => ({ currentAvailability: async () => rec.avail }))
vi.mock('../web/card-work-guard.js', () => ({ resolveCardRefs: (t: string) => (t === '#1057' ? [{ cardId: 'abc12345', seq: 1057, title: 't', status: 'planned', token: t }] : []) }))
vi.mock('../web/context-broker-store.js', async (orig) => {
  const real = await orig<typeof import('../web/context-broker-store.js')>()
  return { ...real, readBrokerConfig: () => ({ designated: 'issuer', updatedAt: null, cleanStart: false, handBackAfterSeconds: 0, roles: { ...emptyRoles(), implementer: ['coder'], checker: ['rev'] } }) }
})

import { tryHandleSettings } from '../web/routes/settings.js'

const A = (agent: string, available = true) => ({ agent, available })
const parts = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `resz ${i + 1}`, brief: `leiras ${i + 1}` }))

describe('planSplit: parallel hand-out', () => {
  it('splits into as many parts as there are available agents, implementers first, dispatcher keeps part 1', () => {
    const roles = { ...emptyRoles(), implementer: ['coder'], checker: ['rev'] }
    const plan = planSplit(parts(3), 'issuer', [A('rev'), A('plain'), A('coder'), A('issuer')], roles)
    expect(plan.assignments.map((a) => [a.to, a.kind])).toEqual([['issuer', 'self'], ['coder', 'handed'], ['plain', 'handed']])
  })
  it('never hands work to an agent that cannot work now or to the dispatcher itself', () => {
    expect(rankRecipients('issuer', [A('issuer'), A('down', false), A('ok')], emptyRoles())).toEqual(['ok'])
  })
  it('parts beyond the available agents stay with the dispatcher and are marked so', () => {
    const plan = planSplit(parts(4), 'issuer', [A('only')], emptyRoles())
    expect(plan.assignments.map((a) => a.kind)).toEqual(['self', 'handed', 'kept', 'kept'])
    expect(plan.assignments[3]!.to).toBe('issuer')
  })
  it('with nobody available the whole job stays with the dispatcher', () => {
    const plan = planSplit(parts(2), 'issuer', [A('down', false)], emptyRoles())
    expect(plan.assignments.every((a) => a.to === 'issuer')).toBe(true)
  })
  it('the message names the dispatcher to report back to and what the report must contain', () => {
    const plan = planSplit(parts(2), 'issuer', [A('coder')], emptyRoles())
    const m = partMessage('issuer', 2, plan.assignments[1]!, '#1057')
    expect(m).toContain('2/2')
    expect(m).toContain('#1057')
    expect(m).toContain('jelezz vissza issuer-nek')
    expect(m).toContain('mit csinaltal')
    expect(cardComment('issuer', plan, {})).toContain('2. resz 2 -> coder')
  })
})

async function call(body: unknown): Promise<{ status: number; body: any }> {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  ;(req as any).socket = { remoteAddress: '127.0.0.1' }
  ;(req as any).headers = { 'content-type': 'application/json' }
  const out = { status: 0, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s; return res }, setHeader() { return res },
    end(c?: any) { if (c) out.body = JSON.parse(String(c)) },
  } as unknown as http.ServerResponse
  const path = '/api/context-broker/split-dispatch'
  expect(await tryHandleSettings({ req, res, path, method: 'POST', url: new URL('http://127.0.0.1:3420' + path) } as any)).toBe(true)
  return out
}

describe('POST /api/context-broker/split-dispatch', () => {
  beforeEach(() => { rec.sent = []; rec.comments = []; rec.dead = new Set(); rec.avail = [A('issuer'), A('coder'), A('rev'), A('down', false)] })

  it('hands the parts out to the live agents, sends each its brief and writes the split on the card', async () => {
    const out = await call({ dispatcher: 'issuer', card: 1057, parts: parts(3) })
    expect(out.status).toBe(200)
    expect(out.body.assignments.map((a: any) => [a.to, a.kind])).toEqual([['issuer', 'self'], ['coder', 'handed'], ['rev', 'handed']])
    expect(rec.sent.map((m) => m.to)).toEqual(['coder', 'rev'])
    expect(rec.sent.every((m) => m.from === 'issuer' && m.content.includes('jelezz vissza issuer-nek'))).toBe(true)
    expect(rec.comments).toHaveLength(1)
    expect(rec.comments[0]!.cardId).toBe('abc12345')
    expect(rec.comments[0]!.content).toContain('resz 2 -> coder')
  })
  it('a part that cannot be delivered stays with the dispatcher and the answer says so', async () => {
    rec.dead.add('coder')
    const out = await call({ dispatcher: 'issuer', parts: parts(2) })
    expect(Object.keys(out.body.failed)).toEqual(['1'])
    expect(out.body.assignments[1].kind).toBe('kept')
    expect(rec.sent).toHaveLength(0)
  })
  it('rejects a request without a dispatcher or with an empty part, in a human sentence', async () => {
    const a = await call({ parts: parts(2) })
    const b = await call({ dispatcher: 'issuer', parts: [{ title: 'x', brief: '' }] })
    expect(a.status).toBe(400)
    expect(b.status).toBe(400)
    expect(a.body.message).toContain('kiado agenst')
    expect(rec.sent).toHaveLength(0)
  })
})
