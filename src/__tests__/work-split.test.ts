// #1057 / #1070 (owner's law, TG 9941): the issuing agent's split is carried out BY THE SYSTEM. The pure planner
// hands one part to every live, available agent (implementers first), keeps the first part for the dispatcher and
// keeps leftovers with it. This file covers the PURE planner; the endpoint (authenticated caller, durable request row,
// claims, triggers) is covered against a real database in split-dispatch-db.test.ts.
import { describe, expect, it } from 'vitest'
import { emptyRoles } from '../context-broker.js'
import { cardComment, partMessage, planSplit, rankRecipients } from '../work-split.js'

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
  it('an identifier with a slash (a sub-agent path, not a fleet agent) never receives a part', () => {
    expect(rankRecipients('issuer', [A('issuer/sub'), A('ok')], emptyRoles())).toEqual(['ok'])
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
