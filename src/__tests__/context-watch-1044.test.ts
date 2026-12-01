// #1044: the context watcher counts what went up to the cloud and names the waste in plain words.
import { describe, it, expect } from 'vitest'
// @ts-expect-error plain script without types
import { analyzeSession, findings, parseJsonl } from '../../scripts/context-watch.mjs'

const asst = (ts: string, i: number, cc: number, cr: number) => ({ type: 'assistant', timestamp: ts, message: { usage: { input_tokens: i, cache_creation_input_tokens: cc, cache_read_input_tokens: cr, output_tokens: 5 } } })
const hook = (text: string) => ({ type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'UserPromptSubmit', hookName: 'UserPromptSubmit', stdout: text } })
const toolResult = (n: number) => ({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(n) }] } })

describe('analyzeSession', () => {
  it('sums request sizes and keeps the peak', () => {
    const s = analyzeSession([asst('2026-12-01T10:00:00Z', 2, 100, 900), asst('2026-12-01T10:01:00Z', 3, 50, 1200)])
    expect(s.requests).toBe(2)
    expect(s.maxContext).toBe(1253)
    expect(s.cacheCreated).toBe(150)
    expect(s.lastContext).toBe(1253)
  })
  it('counts a hook text that went up again unchanged as repeated', () => {
    const rule = 'R'.repeat(1000)
    const s = analyzeSession([hook(rule), hook(rule), hook(rule), hook('other')])
    const h = s.hooks['UserPromptSubmit:UserPromptSubmit']
    expect(h).toMatchObject({ runs: 4, distinct: 2 })
    expect(s.repeatedHooks).toBe(2)
    expect(s.repeatedHookChars).toBe(2000)
  })
  it('flags tool results over 20 000 characters', () => {
    const s = analyzeSession([toolResult(30000), toolResult(100)])
    expect(s.toolResults).toBe(2)
    expect(s.bigToolResults).toEqual([30002])
  })
  it('ignores the part before --since', () => {
    const s = analyzeSession([asst('2026-11-01T10:00:00Z', 1, 1, 1), asst('2026-12-01T10:00:00Z', 1, 1, 1)], { since: '2026-12-01' })
    expect(s.requests).toBe(1)
  })
})

describe('findings', () => {
  it('says in words what is too much', () => {
    const rule = 'R'.repeat(5000)
    const s = analyzeSession([asst('2026-12-01T10:00:00Z', 1, 1, 250000), ...Array.from({ length: 8 }, () => hook(rule))])
    const lines = findings(s, 'ágens')
    expect(lines.some((l: string) => l.includes('200 000'))).toBe(true)
    expect(lines.some((l: string) => l.includes('8-szor ment fel, de csak 1 különböző'))).toBe(true)
  })
  it('says nothing about a lean session', () => {
    expect(findings(analyzeSession([asst('2026-12-01T10:00:00Z', 1, 1, 5000)]))).toEqual([])
  })
})

describe('parseJsonl', () => {
  it('skips a half-written last line', () => {
    expect(parseJsonl('{"a":1}\n{"b":').length).toBe(1)
  })
})
