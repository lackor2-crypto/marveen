// #1011 (Boss TG 8185): the channel coordinator inserts its handoff straight into
// agent_messages, past the #1008 gate, so a signed-out main agent still got the
// owner's message queued. It must go to a live agent, or wait as a stored event.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const state = vi.hoisted(() => ({ dead: new Map<string, 'signed_out' | 'stopped'>(), live: 'helper' as string | null }))

// #1016: the coordinator hands over only senders on the channel's allowlist.
vi.mock('../channel-provider.js', async (orig) => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'coord-access-'))
  writeFileSync(join(dir, 'access.json'), JSON.stringify({ allowFrom: ['5'] }))
  return { ...(await orig<typeof import('../channel-provider.js')>()), channelStateDir: () => dir }
})

import { initDatabase, getAgentMessage, getPendingMessages, setAgentMessageGate, createAgentMessage } from '../db.js'
import { decideRecipient } from '../agent-live-gate.js'
import { initIngestDb, insertIncomingEvent, getEventsNeedingHandoff, COORDINATOR_AGENT_ID, VOICE_CHANNEL_AGENT_ID } from '../channel-coordinator/ingest.js'
import { processBatch } from '../channel-coordinator.js'
import { moveWorkOffDeadAgents } from '../web/message-router.js'
import { MAIN_AGENT_ID } from '../config.js'

const update = (id: number) => ({
  update_id: id,
  message: { message_id: id, date: 1_700_000_000, chat: { id: 5 }, from: { id: 5, username: 'o' }, text: `hello ${id}` },
})

describe('the coordinator handoff only goes to a live agent (#1011)', () => {
  beforeAll(() => {
    const path = join(mkdtempSync(join(tmpdir(), 'coord-1011-')), 'db.sqlite')
    initDatabase(path)
    initIngestDb(path)
  })
  beforeEach(() => {
    state.dead = new Map([[MAIN_AGENT_ID, 'signed_out']])
    state.live = 'helper'
    setAgentMessageGate((from, to) => decideRecipient(from, to, {
      notLive: (a) => state.dead.get(a) ?? null,
      standIn: () => state.live,
    }))
  })

  const rows = () => getPendingMessages().filter((m) => m.from_agent === COORDINATOR_AGENT_ID)

  it('a signed-out main agent gets nothing: the live agent receives the message', () => {
    processBatch([update(1)])
    expect(getPendingMessages(MAIN_AGENT_ID)).toHaveLength(0)
    const [msg] = getPendingMessages('helper')
    expect(msg!.from_agent).toBe(COORDINATOR_AGENT_ID)
    expect(msg!.content).toContain('<channel ')
    expect(msg!.content).toContain('hello 1')
    expect(msg!.content).toContain('YOUR OWN channel')
  })

  it('with nobody live nothing is queued, and the message is kept for later', () => {
    state.live = null
    const before = rows().length
    processBatch([update(2)])
    expect(rows()).toHaveLength(before)
    expect(getEventsNeedingHandoff('telegram').map((e) => e.update_id)).toContain(2)
  })

  it('a live main agent still receives it unchanged', () => {
    state.dead = new Map()
    processBatch([update(3)])
    const [msg] = getPendingMessages(MAIN_AGENT_ID)
    expect(msg!.content.startsWith('<channel ')).toBe(true)
  })

  it('a handoff already waiting for an agent that died is closed and offered for replay', () => {
    state.dead = new Map()
    processBatch([update(4)])
    const msg = getPendingMessages(MAIN_AGENT_ID).find((m) => m.content.includes('hello 4'))!
    state.dead = new Map([[MAIN_AGENT_ID, 'signed_out']])
    moveWorkOffDeadAgents([msg], Date.now())
    expect(getAgentMessage(msg.id)!.status).toBe('failed')
    expect(getEventsNeedingHandoff('telegram').map((e) => e.update_id)).toContain(4)
  })

  it('a voice-channel owner message moves to a live agent too, and is never dropped', () => {
    state.dead = new Map()
    const msg = createAgentMessage(VOICE_CHANNEL_AGENT_ID, MAIN_AGENT_ID, '<channel source="voice">hi</channel>')
    state.dead = new Map([[MAIN_AGENT_ID, 'signed_out']])
    state.live = null
    moveWorkOffDeadAgents([msg], Date.now())
    expect(getAgentMessage(msg.id)!.status).toBe('pending')
    state.live = 'helper'
    moveWorkOffDeadAgents([msg], Date.now())
    expect(getAgentMessage(msg.id)!.status).toBe('done')
    expect(getPendingMessages('helper').some((m) => m.from_agent === VOICE_CHANNEL_AGENT_ID)).toBe(true)
  })
})
