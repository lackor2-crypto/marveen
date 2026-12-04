// #1049, second round: the first fix only compared the programmers' OWN bots. The shared code bot also belongs to one
// programmer (CODE_BOT_PROJECT), and the shared setting is a save path of its own: both let two programmers end up on
// one bot.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import type http from 'node:http'

vi.mock('../config.js', async (orig) => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path')
  return {
    ...(await orig<object>()),
    STORE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'bot-1049-')),
    CODE_BOT_TOKEN: '',
    CODE_BOT_ALLOWED_CHAT_IDS: [],
    TELEGRAM_BOT_TOKEN: '',
  }
})
vi.mock('../env.js', async (orig) => ({ ...(await orig<object>()), readEnvFile: () => ({}) }))
vi.mock('../web/code-bridge-switch.js', () => ({ codeBridgeEnabled: () => true }))

import { initDatabase } from '../db.js'
import { getOverrideValue, setOverride } from '../settings-store.js'
import { resetCodeBridgeTablesForTests, upsertCodeSession } from '../web/code-bridge-store.js'
import { getCodeProjectSettings, saveCodeProjectSettings } from '../web/code-bridge-project-settings.js'
import { tryHandleCode } from '../web/routes/code.js'
import { tryHandleSettings } from '../web/routes/settings.js'

const BOT = `123456789:${'A'.repeat(35)}`
const OTHER = `987654321:${'B'.repeat(35)}`

const config = (body: unknown) => post('/api/code/config', tryHandleCode, body)
const setting = (key: string, value: string) => post('/api/settings', tryHandleSettings, { key, value })

async function post(path: string, handle: typeof tryHandleCode, body: unknown): Promise<{ status: number; body: any }> {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  ;(req as any).socket = { remoteAddress: '127.0.0.1' }
  ;(req as any).headers = { 'content-type': 'application/json' }
  const out = { status: 0, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s; return res },
    setHeader() { return res },
    end(b?: string) { out.body = b ? JSON.parse(b) : null },
  } as unknown as http.ServerResponse
  await handle({ req, res, path, method: 'POST', url: new URL(`http://127.0.0.1:3420${path}`) } as any)
  return out
}

const add = (project: string, n: number, pinned = false) =>
  upsertCodeSession({ project, workspacePath: `C:\\${project}`, sessionId: `aaaaaaaa-0000-4000-8000-00000000000${n}`, pinned })

beforeEach(() => {
  initDatabase(':memory:')
  resetCodeBridgeTablesForTests()
  setOverride('CODE_BOT_TOKEN', '')
  setOverride('CODE_BOT_PROJECT', '')
  add('elso', 1)
  add('masodik', 2)
})

describe('the shared code bot is already somebody\'s bot', () => {
  beforeEach(() => { setOverride('CODE_BOT_TOKEN', BOT); setOverride('CODE_BOT_PROJECT', 'elso') })

  it('cannot be saved as another programmer\'s own bot, and the owner is named', () => {
    const out = saveCodeProjectSettings('masodik', { botToken: BOT })
    expect(out).toMatchObject({ errorKey: 'cb.err.bot_token_in_use', errorParams: { project: 'elso' } })
    expect(getCodeProjectSettings('masodik').botToken).toBe('')
  })

  it('can be saved as the own bot of the programmer it belongs to', () => {
    expect('error' in saveCodeProjectSettings('elso', { botToken: BOT })).toBe(false)
  })

  it('cannot be handed to another programmer while the first one holds it as its own', async () => {
    saveCodeProjectSettings('elso', { botToken: BOT })
    const out = await config({ CODE_BOT_PROJECT: 'masodik' })
    expect(out.status).toBe(400)
    expect(out.body).toMatchObject({ errorKey: 'cb.err.bot_token_in_use', errorParams: { project: 'elso' } })
    expect(getOverrideValue('CODE_BOT_PROJECT')).toBe('elso')
  })
})

describe('the shared setting is a save path too', () => {
  beforeEach(() => { saveCodeProjectSettings('elso', { botToken: BOT }); setOverride('CODE_BOT_PROJECT', 'masodik') })

  it('refuses a bot a programmer already has, and saves nothing of that form', async () => {
    const out = await config({ CODE_BOT_ALLOWED_CHAT_IDS: '7', CODE_BOT_TOKEN: BOT })
    expect(out.status).toBe(400)
    expect(out.body).toMatchObject({ errorKey: 'cb.err.bot_token_in_use', errorParams: { project: 'elso' } })
    expect(getOverrideValue('CODE_BOT_TOKEN')).toBe('')
    expect(getOverrideValue('CODE_BOT_ALLOWED_CHAT_IDS')).not.toBe('7')
  })

  it('still takes a free bot, and other fields', async () => {
    expect((await config({ CODE_BOT_TOKEN: OTHER })).status).toBe(200)
    expect((await config({ CODE_BOT_ALLOWED_CHAT_IDS: '7' })).status).toBe(200)
  })
})

describe('a shared bot nobody owned', () => {
  it('goes to the programmer whose card it is pasted into, which therefore listens to it', () => {
    setOverride('CODE_BOT_TOKEN', BOT)
    expect('error' in saveCodeProjectSettings('masodik', { botToken: BOT })).toBe(false)
    expect(getOverrideValue('CODE_BOT_PROJECT')).toBe('masodik')
    expect(saveCodeProjectSettings('elso', { botToken: BOT })).toMatchObject({ errorParams: { project: 'masodik' } })
  })
})

describe('the generic settings endpoint is a save path too', () => {
  beforeEach(() => { saveCodeProjectSettings('elso', { botToken: BOT }); setOverride('CODE_BOT_TOKEN', BOT); setOverride('CODE_BOT_PROJECT', 'elso') })

  it('cannot hand the shared bot to another programmer', async () => {
    const out = await setting('CODE_BOT_PROJECT', 'masodik')
    expect(out.status).toBe(400)
    expect(out.body).toMatchObject({ errorKey: 'cb.err.bot_token_in_use', errorParams: { project: 'elso' } })
    expect(getOverrideValue('CODE_BOT_PROJECT')).toBe('elso')
  })

  it('still takes the programmer that already has the bot', async () => {
    expect((await setting('CODE_BOT_PROJECT', 'elso')).status).toBe(200)
  })
})
