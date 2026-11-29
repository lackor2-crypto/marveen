import { describe, it, expect, beforeAll, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { initDatabase, createAgentMessage, listAgentMessages, getAgentMessage } from '../db.js'
import { MAIN_AGENT_ID, currentOwnerName } from '../config.js'
import { tryHandleMessages } from '../web/routes/messages.js'
import { notifyOrchestratorOfFailedHandoff } from '../web/message-router.js'
import type { RouteContext } from '../web/routes/types.js'

// #1015: closing a message sent by `system` queued an "[Eredmény]" report to
// `system`. It could never be delivered, so it raised a handoff-failure notice
// for the main agent; closing that notice queued the next report.

vi.mock('../web/agent-live-gate-runner.js', () => ({ decideLiveRecipient: () => ({ action: 'deliver' }) }))

async function close(id: number): Promise<void> {
  const req = new EventEmitter() as unknown as RouteContext['req']
  ;(req as unknown as { headers: Record<string, string> }).headers = {}
  const res = { writeHead() { return res }, end() {}, setHeader() {} } as unknown as RouteContext['res']
  process.nextTick(() => {
    ;(req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify({ status: 'done', result: 'ok' })))
    ;(req as unknown as EventEmitter).emit('end')
  })
  const path = `/api/messages/${id}`
  expect(await tryHandleMessages({ req, res, path, method: 'PUT', url: new URL(`http://localhost${path}`), fedPeer: null })).toBe(true)
}

const reportsFor = (id: number) => listAgentMessages(500).filter((m) => m.content.startsWith(`[Eredmény] msg_id:${id} `))

beforeAll(() => { initDatabase(':memory:') })

describe('completion report to a sender without a session (#1015)', () => {
  it.each(['system', 'desktop-lock'])('queues nothing back to %s', async (sender) => {
    const msg = createAgentMessage(sender, 'dex', 'notice')
    await close(msg.id)
    expect(getAgentMessage(msg.id)!.result).toBe('ok')
    expect(reportsFor(msg.id)).toHaveLength(0)
  })

  it('keeps the report to the owner on record, but never pending', async () => {
    const msg = createAgentMessage(currentOwnerName(), 'dex', 'please look')
    await close(msg.id)
    expect(reportsFor(msg.id).map((m) => m.status)).toEqual(['done'])
  })

  it('still queues the report to an agent', async () => {
    const msg = createAgentMessage(MAIN_AGENT_ID, 'dex', 'research')
    await close(msg.id)
    expect(reportsFor(msg.id).map((m) => m.status)).toEqual(['pending'])
  })

  it('raises no handoff-failure notice for an undeliverable message to system, but does for an agent', () => {
    const notices = () => listAgentMessages(500).filter((m) => m.content.startsWith('[handoff-failure]')).length
    const before = notices()
    notifyOrchestratorOfFailedHandoff(createAgentMessage('dex', 'system', 'reply'), 'absent')
    expect(notices()).toBe(before)
    notifyOrchestratorOfFailedHandoff(createAgentMessage('dex', 'rex', 'work'), 'absent')
    expect(notices()).toBe(before + 1)
  })
})
