// 2026-11-30: an agent whose weekly quota was used up sat at the provider's "wait or pay" menu, and every 10 minutes the
// main agent got "[session-stuck] ... restart the agent if it is wedged". A restart cannot bring quota back, and each of
// those alerts cost the main agent a turn. The router already knows why such an agent cannot work.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type Verdict = { action: 'deliver' } | { action: 'refuse'; reason: 'quota' | 'stopped' }
let verdict: Verdict = { action: 'deliver' }
const mockCreate = vi.fn((..._a: unknown[]) => ({ id: 999 }))

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'orin',
  SUBAGENT_TELEGRAM_WAKE_ENABLED: false,
}))

vi.mock('../db.js', () => ({
  getPendingMessages: (toAgent?: string) => (toAgent ? [] : [
    // A system note is personal: it is never handed to somebody else, so it stays queued for the blocked agent.
    { id: 1, from_agent: 'system', to_agent: 'sonny', content: 'ping', created_at: Math.floor(Date.now() / 1000) - 60 },
  ]),
  judgeAgentMessage: () => verdict,
  markMessageDelivered: () => true,
  getMessageStatus: () => 'pending',
  markMessageFailed: () => true,
  markMessageDone: () => true,
  markPendingFederatedFailed: () => true,
  setMessageResult: () => true,
  createAgentMessage: (...a: unknown[]) => mockCreate(...a),
  onAgentMessageCreated: () => undefined,
  stampMessageTrace: () => false,
  upsertOtelSpan: () => undefined,
  closeOtelSpan: () => false,
}))

vi.mock('../web/voice-directive.js', () => ({ resolveAgentChannelStateDir: () => '/tmp/none' }))
vi.mock('../web/agent-config.js', () => ({
  readAgentRemoteHost: () => null,
  readAgentVoiceConfig: () => ({ responseMode: 'text' }),
  readAgentModel: () => 'claude-sonnet-5',
}))
vi.mock('../web/agent-process.js', () => ({
  agentSessionName: (name: string) => `agent-${name}`,
  isSessionReadyForPrompt: async () => false,
  clearStaleParkedInput: async () => false,
  sendPromptToSession: async () => undefined,
  sessionExistsOnHost: () => true,
  sessionExistsOnHostAsync: async () => true,
  capturePaneStrippedAsync: async () => 'What do you want to do?\n 1. Stop and wait for limit to reset',
}))
vi.mock('../web/voice-modality.js', () => ({ setLastInboundModality: vi.fn() }))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'orin-channels' }))
vi.mock('../web/agent-message-wrap.js', () => ({
  classifyAgentMessage: (from: string) => ({ category: 'trusted-peer', safeFrom: from }),
  wrapAgentMessageForDelivery: () => ({ prefix: '', wrapped: 'x' }),
}))

import { runMessageRouterTick } from '../web/message-router.js'

const MIN = 60_000
const stuckAlerts = () => mockCreate.mock.calls.filter((c) => String(c[2]).startsWith('[session-stuck]'))

describe('no "restart it" alert for an agent that is only out of quota', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T12:00:00Z')); mockCreate.mockClear() })
  afterEach(() => { vi.useRealTimers() })

  const tickAfter = async (ms: number) => { vi.advanceTimersByTime(ms); await runMessageRouterTick() }

  it('stays silent while the quota is used up, and watches again once it is back', async () => {
    verdict = { action: 'refuse', reason: 'quota' }
    await tickAfter(0)
    for (let i = 0; i < 6; i++) await tickAfter(11 * MIN)
    expect(stuckAlerts()).toHaveLength(0)

    // The quota is back but the pane is still not ready: now it IS worth a look, after a fresh full window.
    verdict = { action: 'deliver' }
    await tickAfter(5 * MIN)
    expect(stuckAlerts()).toHaveLength(0)
    await tickAfter(6 * MIN)
    expect(stuckAlerts()).toHaveLength(1)
  })
})
