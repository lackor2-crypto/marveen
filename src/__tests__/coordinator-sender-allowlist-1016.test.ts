// #1016 (Boss TG 8290): while the native channel is down the coordinator handed
// over every update, whoever wrote it. It now applies the same access.json.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const dir = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs')
  const os = process.getBuiltinModule('node:os')
  return fs.mkdtempSync(os.tmpdir() + '/coord-1016-')
})
vi.mock('../channel-provider.js', async (orig) => ({
  ...(await orig<typeof import('../channel-provider.js')>()),
  channelStateDir: () => dir,
}))

import { initDatabase, getPendingMessages } from '../db.js'
import { initIngestDb, getEventsNeedingHandoff, insertIncomingEvent } from '../channel-coordinator/ingest.js'
import { processBatch, reconcilePending } from '../channel-coordinator.js'
import { judgeSender } from '../channel-coordinator/sender-gate.js'
import { mapUpdate } from '../channel-coordinator/telegram-client.js'
import { MAIN_AGENT_ID } from '../config.js'

const OWNER = 111
const STRANGER = 999
const GROUP = -500
const access = (a: object) => writeFileSync(join(dir, 'access.json'), JSON.stringify(a))
const dm = (id: number, from: number) => ({
  update_id: id,
  message: { message_id: id, date: 1_700_000_000, chat: { id: from, type: 'private' }, from: { id: from }, text: `text ${id}.` },
})
const handed = (id: number) => getPendingMessages(MAIN_AGENT_ID).some((m) => m.content.includes(`text ${id}.`))
const waiting = (id: number) => getEventsNeedingHandoff('telegram').some((e) => e.update_id === id)

describe('the coordinator applies the channel allowlist (#1016)', () => {
  beforeAll(() => {
    initDatabase(join(dir, 'db.sqlite'))
    initIngestDb(join(dir, 'db.sqlite'))
  })
  beforeEach(() => access({ dmPolicy: 'allowlist', allowFrom: [String(OWNER)] }))

  it('hands over the owner and drops a stranger for good', () => {
    processBatch([dm(1, OWNER), dm(2, STRANGER)])
    expect(handed(1)).toBe(true)
    expect(handed(2)).toBe(false)
    expect(waiting(2)).toBe(false)
    reconcilePending()
    expect(handed(2)).toBe(false)
  })

  it('pairing mode lets no unpaired sender through', () => {
    access({ dmPolicy: 'pairing', allowFrom: [] })
    processBatch([dm(3, STRANGER)])
    expect(handed(3)).toBe(false)
  })

  it('the replay path checks too: a stranger stored earlier is not handed over', () => {
    insertIncomingEvent('telegram', mapUpdate(dm(4, STRANGER))!)
    reconcilePending()
    expect(handed(4)).toBe(false)
  })

  it('keeps the message while the list cannot be read, then delivers it', () => {
    rmSync(join(dir, 'access.json'))
    processBatch([dm(5, OWNER)])
    expect(handed(5)).toBe(false)
    expect(waiting(5)).toBe(true)
    access({ allowFrom: [String(OWNER)] })
    reconcilePending()
    expect(handed(5)).toBe(true)
  })

  it('follows the group rules of the plugin', () => {
    const msg = (extra: object, from = OWNER, chat = GROUP) => mapUpdate({
      update_id: 6,
      message: { message_id: 6, chat: { id: chat, type: 'supergroup' }, from: { id: from }, text: '@MyBot hi', ...extra },
    })!
    const mention = { entities: [{ type: 'mention', offset: 0, length: 6 }] }
    const verdict = (ev = msg(mention), bot: string | null = 'mybot') => judgeSender(ev, bot).action
    expect(verdict()).toBe('deny') // group not listed
    access({ groups: { [GROUP]: {} } })
    expect(verdict()).toBe('allow')
    expect(verdict(msg({}))).toBe('deny') // mention required by default
    expect(verdict(msg({ reply_to_message: { from: { id: 1, username: 'MyBot' } } }))).toBe('allow')
    expect(verdict(msg(mention), null)).toBe('unknown')
    access({ groups: { [GROUP]: { requireMention: false, allowFrom: [String(OWNER)] } } })
    expect(verdict(msg({}))).toBe('allow')
    expect(verdict(msg({}, STRANGER))).toBe('deny')
  })

  it('takes button presses and channel posts only from listed people', () => {
    const press = (from: number) => judgeSender(mapUpdate({ update_id: 7, callback_query: { id: 'x', data: 'd', from: { id: from } } })!, null).action
    expect(press(OWNER)).toBe('allow')
    expect(press(STRANGER)).toBe('deny')
    const post = mapUpdate({ update_id: 8, channel_post: { message_id: 8, chat: { id: -9, type: 'channel' }, text: 'x' } })!
    expect(judgeSender(post, null).action).toBe('deny')
    access({ dmPolicy: 'disabled', allowFrom: [String(OWNER)] })
    expect(press(OWNER)).toBe('deny')
  })
})
