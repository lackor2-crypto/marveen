// #1012 (Boss TG 8194): the model field of a programmer's window. The dropdown offers the Claude models the installed
// program was measured to know (the "new models" group), and a saved id stays selectable even when the list no longer
// has it. The shared form accepts exactly those; the programmer's own save refused them with "unknown model", so
// choosing one -- or changing only the permission while such a model was saved -- failed on Save.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import type http from 'node:http'

vi.mock('../config.js', async (orig) => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path')
  return {
    ...(await orig<object>()),
    STORE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'own-model-1012-')),
    TELEGRAM_BOT_TOKEN: '',
  }
})
vi.mock('../web/code-bridge-switch.js', () => ({ codeBridgeEnabled: () => true }))

import { initDatabase } from '../db.js'
import { registerDiscoveredClaudeModels } from '../config-registry.js'
import { resetCodeBridgeTablesForTests, upsertCodeSession } from '../web/code-bridge-store.js'
import { getCodeProjectSettings, saveCodeProjectSettings } from '../web/code-bridge-project-settings.js'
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
const saveOwn = (body: unknown) => call('/api/code/projects/alpha/settings', 'POST', body)

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network in tests') }))
  initDatabase(':memory:')
  resetCodeBridgeTablesForTests()
  upsertCodeSession({ project: 'alpha', workspacePath: 'C:\\ws\\alpha', sessionId: 'aaaaaaaa-0000-4000-8000-000000000000' })
})
afterEach(() => registerDiscoveredClaudeModels([]))

describe('the programmer\'s own model save takes the ids the dropdown offers (#1012)', () => {
  it('a model measured from the installed Claude can be chosen and is kept', async () => {
    registerDiscoveredClaudeModels(['claude-sonnet-5-6'])
    // The shared form takes it ...
    expect((await call('/api/code/config', 'POST', { CODE_MODEL: 'claude-sonnet-5-6' })).status).toBe(200)
    // ... and so must the programmer's own.
    const saved = await saveOwn({ permissionMode: 'plan', model: 'claude-sonnet-5-6' })
    expect(saved.status).toBe(200)
    expect(saved.body.own.model).toBe('claude-sonnet-5-6')
    expect(getCodeProjectSettings('alpha').model).toBe('claude-sonnet-5-6')
  })

  it('a saved id the list no longer offers does not block saving the permission', async () => {
    saveCodeProjectSettings('alpha', { model: 'claude-retired-4-1' }, () => true)
    const saved = await saveOwn({ permissionMode: 'plan', model: 'claude-retired-4-1' })
    expect(saved.status).toBe(200)
    expect(saved.body.own.model).toBe('claude-retired-4-1')
    expect(getCodeProjectSettings('alpha').permissionMode).toBe('plan')
  })

  it('a listed model and "cli" still save, and a mistyped id is still refused', async () => {
    expect((await saveOwn({ model: 'claude-sonnet-5-5' })).status).toBe(200)
    expect((await saveOwn({ model: 'cli' })).status).toBe(200)
    const typo = await saveOwn({ model: 'claude-sonnet-9-9' })
    expect(typo.status).toBe(400)
    expect(getCodeProjectSettings('alpha').model).toBe('cli')
  })
})
