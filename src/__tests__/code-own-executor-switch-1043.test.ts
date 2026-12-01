// #1043 (Boss TG 11320-11342): every programmer has its own executor and its own settings; nothing is shared. The
// existing ones are moved over without losing a value, and none waits on an executor that never checked in.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type http from 'node:http'

const SHARED = '111111:shared-bot-token-aaaaaaaaaaaaaaaa'

vi.mock('../config.js', async (orig) => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path')
  return {
    ...(await orig<object>()),
    STORE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'own-1043-')),
    CODE_BOT_TOKEN: '111111:shared-bot-token-aaaaaaaaaaaaaaaa',
    CODE_BOT_ALLOWED_CHAT_IDS: ['42'],
    CODE_PERMISSION_MODE: 'bypassPermissions',
    TELEGRAM_BOT_TOKEN: '',
  }
})
vi.mock('../web/code-bridge-switch.js', () => ({ codeBridgeEnabled: () => true }))

import { STORE_DIR } from '../config.js'
import { initDatabase } from '../db.js'
import { setOverride } from '../settings-store.js'
import { resetCodeBridgeTablesForTests, upsertCodeSession, enqueueCodeTask } from '../web/code-bridge-store.js'
import { codeBotKey, getCodeProjectSettings, listCodeBots, saveCodeProjectSettings } from '../web/code-bridge-project-settings.js'
import { giveEveryProgrammerOwnSettings, sharedBotToken } from '../web/code-own-settings.js'
import { provisionOwnExecutors, type OwnExecutorStart } from '../web/code-own-executor.js'
import { executorJobFor } from '../windows-programs-install.js'
import { tryHandleCode } from '../web/routes/code.js'

async function call(path: string, method: string, body?: unknown): Promise<{ status: number; body: any }> {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  ;(req as any).socket = { remoteAddress: '127.0.0.1' }
  ;(req as any).headers = { 'content-type': 'application/json' }
  const out = { status: 0, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s; return res },
    setHeader() { return res },
    end(b?: string) { out.body = b ? JSON.parse(b) : null },
  } as unknown as http.ServerResponse
  const url = new URL(`http://127.0.0.1:3420${path}`)
  await tryHandleCode({ req, res, path: url.pathname, method, url } as any)
  return out
}
const claim = (project?: string) => call('/api/code/tasks/claim', 'POST', { host: project ? `PC#${project}` : 'PC', ...(project ? { project } : {}) })

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network in tests') }))
  initDatabase(':memory:')
  resetCodeBridgeTablesForTests()
  setOverride('CODE_BOT_PROJECT', 'alpha')
  ;['alpha', 'bravo'].forEach((project, i) =>
    upsertCodeSession({ project, workspacePath: `C:\\ws\\${project}`, sessionId: `aaaaaaaa-0000-4000-8000-00000000000${i}` }))
})

describe('the own executor', () => {
  it('a programmer stays with the one serving it until its own executor checks in, then only that one serves it', async () => {
    const made = enqueueCodeTask({ project: 'alpha', prompt: 'a', origin: 'dashboard' })
    if ('error' in made) throw new Error(made.error)
    expect(getCodeProjectSettings('alpha').ownWorker).toBe(false)
    const own = await claim('alpha')
    expect(getCodeProjectSettings('alpha').ownWorker).toBe(true)
    // The very first claim of its own executor takes the waiting message.
    expect(own.body.task.id).toBe(made.task.id)
    enqueueCodeTask({ project: 'alpha', prompt: 'b', origin: 'dashboard' })
    expect((await claim()).body.task).toBeNull()
    expect(getCodeProjectSettings('bravo').ownWorker).toBe(false)
  })

  it('an executor installed before its programmer exists creates nothing', async () => {
    await claim('later')
    expect(getCodeProjectSettings('later').ownWorker).toBe(false)
  })

  it('every programmer without its own gets one installed, the switched one not, and an unsupported host stops it', async () => {
    saveCodeProjectSettings('alpha', { ownWorker: true })
    const asked: string[] = []
    const start = async (p: string): Promise<OwnExecutorStart> => { asked.push(p); return 'started' }
    expect(await provisionOwnExecutors(start, 1)).toEqual(['bravo'])
    expect(asked).toEqual(['bravo'])
    expect(await provisionOwnExecutors(async () => 'not_supported', 1)).toEqual([])
  })

  it('each programmer has its own install job', () => {
    expect(executorJobFor('alpha')).toBe(executorJobFor('alpha'))
    expect(executorJobFor('alpha')).not.toBe(executorJobFor('bravo'))
    executorJobFor('alpha').start('x', () => ({ onData() {}, onEnd() {}, kill() {} }))
    expect(executorJobFor('alpha').state().running).toBe(true)
    expect(executorJobFor('bravo').state().running).toBe(false)
    executorJobFor('alpha').reset()
  })
})

describe('the own settings', () => {
  it('what applied to all is written into each one, and an own value is left alone', () => {
    setOverride('CODE_MODEL', 'claude-sonnet-5-5')
    saveCodeProjectSettings('bravo', { permissionMode: 'plan', model: 'cli' })
    giveEveryProgrammerOwnSettings()
    expect(getCodeProjectSettings('alpha')).toMatchObject({ permissionMode: 'bypassPermissions', model: 'claude-sonnet-5-5' })
    expect(getCodeProjectSettings('bravo')).toMatchObject({ permissionMode: 'plan', model: 'cli' })
  })

  it('the shared bot becomes its programmer\'s own bot, with its chats and its read position', () => {
    writeFileSync(join(STORE_DIR, 'code-bot-offset'), '1234')
    setOverride('CODE_BOT_TOKEN', SHARED)
    giveEveryProgrammerOwnSettings()
    expect(getCodeProjectSettings('alpha')).toMatchObject({ botToken: SHARED, allowedChatIds: '42' })
    expect(getCodeProjectSettings('bravo').botToken).toBe('')
    expect(sharedBotToken()).toBe('')
    expect(listCodeBots(sharedBotToken(), [])).toEqual([expect.objectContaining({ shared: false, projects: ['alpha'] })])
    const own = join(STORE_DIR, `code-bot-offset-${codeBotKey(SHARED)}`)
    expect(readFileSync(own, 'utf8')).toBe('1234')
    expect(existsSync(join(STORE_DIR, 'code-bot-offset'))).toBe(true)
  })
})
