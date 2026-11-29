// #993, follow-up of the live switch: the places that could still silently stop the bridge, consume a message
// while it is off, or read the disk on the dashboard's main thread every couple of seconds.
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { Readable } from 'node:stream'
import type http from 'node:http'
import { readFileSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const STORE = vi.hoisted(() => `${process.env['TMPDIR'] || '/tmp'}/bridge-followup-993-${process.pid}-${Date.now()}`)
const env = vi.hoisted(() => ({ value: undefined as string | undefined, syncReads: 0 }))
const sent = vi.hoisted(() => ({ texts: [] as string[], onSend: null as null | (() => void) }))

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  STORE_DIR: STORE, CODE_BOT_TOKEN: 'test-token', CODE_BOT_ALLOWED_CHAT_IDS: ['1'],
}))
vi.mock('../env.js', async (importOriginal) => {
  const read = () => (env.value === undefined ? {} : { CODE_BRIDGE_ENABLED: env.value })
  return {
    ...(await importOriginal<typeof import('../env.js')>()),
    readEnvFile: (keys?: string[]) => {
      if (keys?.includes('CODE_BRIDGE_ENABLED')) env.syncReads++
      return read()
    },
    readEnvFileAsync: async () => read(),
  }
})
vi.mock('../web/telegram.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/telegram.js')>()),
  sendTelegramMessage: async (_token: string, _chat: string, text: string) => { sent.texts.push(text); sent.onSend?.() },
}))

import { initDatabase } from '../db.js'
import { resetCodeBridgeTablesForTests } from '../web/code-bridge-store.js'
import { tryHandleCode } from '../web/routes/code.js'
import { codeBridgeEnabled } from '../web/code-bridge-switch.js'
import { startCodeBotPoller, stopCodeBotPoller } from '../web/code-bridge-telegram.js'
import { setOverride } from '../settings-store.js'

async function getConfig(): Promise<any> {
  const req = Readable.from([]) as unknown as http.IncomingMessage
  ;(req as any).socket = { remoteAddress: '127.0.0.1' }
  ;(req as any).headers = {}
  let body: any = null
  const res = {
    writeHead() { return res },
    setHeader() { return res },
    end(b?: string) { body = b ? JSON.parse(b) : null },
  } as unknown as http.ServerResponse
  const path = '/api/code/config'
  await tryHandleCode({ req, res, path, method: 'GET', url: new URL(`http://127.0.0.1:3420${path}`) } as any)
  return body
}

beforeAll(() => {
  mkdirSync(STORE, { recursive: true })
  initDatabase(':memory:')
  resetCodeBridgeTablesForTests()
})
afterAll(() => {
  stopCodeBotPoller()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  rmSync(STORE, { recursive: true, force: true })
})

// No override is written before the last block: these run on a fresh install, where the value comes from .env.
describe('the switch on an install that never flipped it (#993)', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('does not read .env synchronously on every question', async () => {
    env.value = undefined
    for (let i = 0; i < 200; i++) {
      await vi.advanceTimersByTimeAsync(500)
      codeBridgeEnabled()
    }
    expect(env.syncReads).toBeLessThanOrEqual(1)
  })

  it('still follows a hand edit of .env within seconds', async () => {
    env.value = '0'
    await vi.advanceTimersByTimeAsync(5000)
    codeBridgeEnabled() // asks for a fresh value in the background
    await vi.advanceTimersByTimeAsync(1)
    expect(codeBridgeEnabled()).toBe(false)
    env.value = 'true'
    await vi.advanceTimersByTimeAsync(5000)
    codeBridgeEnabled()
    await vi.advanceTimersByTimeAsync(1)
    expect(codeBridgeEnabled()).toBe(true)
  })

  it('reports the value to the page as 1/0, however .env spells it', async () => {
    // "true" used to reach the page verbatim: the box showed unticked and the next save switched the bridge off.
    const config = await getConfig()
    expect(config.live.enabled).toBe(true)
    expect(config.CODE_BRIDGE_ENABLED).toBe('1')
  })
})

describe('switched off while a batch of messages is being answered (#993)', () => {
  it('leaves the rest of the batch at Telegram', async () => {
    vi.useRealTimers()
    setOverride('CODE_BRIDGE_ENABLED', '1')
    const message = (id: number) => ({ update_id: id, message: { chat: { id: 1, type: 'private' }, text: '/help' } })
    let polls = 0
    vi.stubGlobal('fetch', vi.fn(() => {
      if (polls++ > 0) return new Promise(() => {})
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, result: [message(10), message(11)] }) })
    }))
    sent.onSend = () => { setOverride('CODE_BRIDGE_ENABLED', '0'); stopCodeBotPoller() }
    expect(startCodeBotPoller()).toBe(true)
    await vi.waitFor(() => expect(sent.texts.length).toBeGreaterThan(0))
    await new Promise((r) => setTimeout(r, 50))
    // Offset 11 confirms the first message only; Telegram hands message 11 over again after the next start.
    expect(readFileSync(join(STORE, 'code-bot-offset'), 'utf8').trim()).toBe('11')
    expect(sent.texts).toHaveLength(1)
  })
})

// The "enabled" box of the Operation card, lifted out of web/app.js and run.
const app = readFileSync(join(process.cwd(), 'web', 'app.js'), 'utf8')
function extractFn(name: string): string {
  const start = app.search(new RegExp(`function ${name}\\(`))
  if (start < 0) throw new Error(`${name}() is missing from web/app.js`)
  let depth = 0
  for (let i = app.indexOf('{', start); i < app.length; i++) {
    if (app[i] === '{') depth++
    else if (app[i] === '}' && --depth === 0) return app.slice(start, i + 1)
  }
  throw new Error(`${name}() braces do not balance`)
}

type Box = { checked: boolean; dataset: Record<string, string> }
function boxApi() {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(`
    ${extractFn('cbShowEnabled')}
    ${extractFn('cbEnabledChange')}
    return { show: cbShowEnabled, change: cbEnabledChange }
  `)() as { show: (b: Box, on: boolean, force?: boolean) => void; change: (b: Box) => string | undefined }
}

describe('saving the Operation card never flips the bridge by itself (#993)', () => {
  it('an untouched box sends nothing, even if the bridge was started after the form was filled', () => {
    const { show, change } = boxApi()
    const box: Box = { checked: false, dataset: {} }
    show(box, false, true) // the window opens while the bridge is off
    expect(change(box)).toBeUndefined()
    show(box, true) // "Start" was pressed: the periodic redraw carries the new state into the box
    expect(box.checked).toBe(true)
    expect(change(box)).toBeUndefined()
  })

  it('a box the user changed is sent, and a redraw does not undo the change', () => {
    const { show, change } = boxApi()
    const box: Box = { checked: false, dataset: {} }
    show(box, true, true)
    box.checked = false
    show(box, true)
    expect(box.checked).toBe(false)
    expect(change(box)).toBe('0')
    show(box, true, true) // reloading the form drops the unsaved change, like every other field
    expect(box.checked).toBe(true)
    expect(change(box)).toBeUndefined()
  })

  it('a box that was never filled in sends nothing', () => {
    expect(boxApi().change({ checked: false, dataset: {} })).toBeUndefined()
  })

  it('the form uses these: load, redraw and save', () => {
    expect(extractFn('cbLoadConfig')).toContain('cbShowEnabled(')
    expect(extractFn('cbRefresh')).toContain('cbShowEnabled(')
    expect(app).toContain('cbEnabledChange(')
    expect(app).not.toContain("CODE_BRIDGE_ENABLED: enabled && enabled.checked ? '1' : '0'")
  })
})
