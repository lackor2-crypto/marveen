import { describe, it, expect } from 'vitest'
import { detectReauthNeeded } from '../web/reauth-detect.js'
import { applyPaneEvidence } from '../web/agent-availability-watch.js'

// An agent whose organisation switched subscription access off answers no
// request, yet it was listed as available and could be handed work.
// Screen captured from a live session on 2026-12-11.
const REFUSAL = [
  '∷ Your organization has disabled Claude subscription access for Claude',
  '  Code · Use an Anthropic API key instead, or ask your admin to enable',
  '  access',
]
const BOX = [
  '─'.repeat(60),
  '❯ Once fixed, resend your message',
  '─'.repeat(60),
  '  Sonnet 5.5 | 5h 0% | 7d 100%',
  '  bypass permissions on (shift+tab to cycle)',
]
const PANE = [...REFUSAL, ...Array<string>(16).fill(''), ...BOX].join('\n')
const ok = { agent: 'x', available: true, reason: 'ok' as const, since: 1, resetsAt: null, measuredAt: 2 }

describe('subscription access disabled by the organisation', () => {
  it('is a rejected request, with its own bilingual reason', () => {
    const r = detectReauthNeeded(PANE)
    expect(r.needsReauth).toBe(true)
    expect(r.reasonKey).toBe('agents.reauth.m_subscription_disabled')
    // 'status-line' would let a valid credential file clear it.
    expect(r.source).toBe('transcript')
  })

  it('is detected when the refusal sits directly above the input box', () => {
    expect(detectReauthNeeded([...REFUSAL, ...BOX].join('\n')).needsReauth).toBe(true)
  })

  it('makes the agent unavailable', () => {
    const a = applyPaneEvidence({ ...ok }, PANE)
    expect(a.available).toBe(false)
    expect(a.reason).toBe('signed_out')
  })

  it('is over once the model answers again', () => {
    const pane = [...REFUSAL, '❯ again', '● Done.', ...BOX].join('\n')
    expect(detectReauthNeeded(pane).needsReauth).toBe(false)
  })

  it('does not fire on prose that quotes the sentence', () => {
    const pane = ['● The screen said "Your organization has disabled Claude subscription access".', ...BOX].join('\n')
    expect(detectReauthNeeded(pane).needsReauth).toBe(false)
  })
})
