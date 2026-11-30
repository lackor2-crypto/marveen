// #1005: every external programmer has its own settings, may have its own Telegram code bot and its own Windows
// executor. Before this the bridge had one of each for all of them.
import { setOverride } from '../settings-store.js'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import type http from 'node:http'

const SHARED = '111111:shared-bot-token-aaaaaaaaaaaaaaaa'
const OWN = '222222:own-bot-token-bbbbbbbbbbbbbbbbbbbbb'

vi.mock('../config.js', async (orig) => ({
  ...(await orig<object>()),
  CODE_BOT_TOKEN: '111111:shared-bot-token-aaaaaaaaaaaaaaaa',
  TELEGRAM_BOT_TOKEN: '',
}))
vi.mock('../web/code-bridge-switch.js', () => ({ codeBridgeEnabled: () => true }))

import { PROJECT_ROOT } from '../config.js'
import { initDatabase } from '../db.js'
import {
  resetCodeBridgeTablesForTests, upsertCodeSession, enqueueCodeTask, claimNextCodeTask, recordCodeWorkerSeen,
  codeProjectWorkerOnline, listCodeTasks,
} from '../web/code-bridge-store.js'
import {
  listCodeBots, getCodeProjectSettings, projectPermissionMode, projectDispatchModel,
} from '../web/code-bridge-project-settings.js'
import { replyForInbound, offsetFileFor } from '../web/code-bridge-telegram.js'
import { tokensForTask } from '../web/code-bridge-notify.js'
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

const settings = (project: string, body?: unknown) =>
  call(`/api/code/projects/${project}/settings`, body === undefined ? 'GET' : 'POST', body)

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network in tests') }))
  initDatabase(':memory:')
  resetCodeBridgeTablesForTests()
  ;['alpha', 'bravo'].forEach((project, i) =>
    upsertCodeSession({ project, workspacePath: `/ws/${project}`, sessionId: `aaaaaaaa-0000-4000-8000-00000000000${i}` }))
})

function task(project: string, extra: Record<string, unknown> = {}) {
  const made = enqueueCodeTask({ project, prompt: `work on ${project}`, ...extra })
  if (!('task' in made)) throw new Error(`not queued: ${JSON.stringify(made)}`)
  return made.task
}

describe('own settings (#1005)', () => {
  it('a fresh install follows the shared settings', async () => {
    const out = await settings('alpha')
    expect(out.status).toBe(200)
    expect(out.body.ownWorker).toBe(false)
    expect(out.body.own).toEqual({ permissionMode: '', model: '', allowedChatIds: '' })
    expect(out.body.botConfigured).toBe(false)
    expect(projectPermissionMode('alpha', 'acceptEdits')).toBe('acceptEdits')
  })

  it('changing one programmer leaves the other alone, and the token never reaches the browser', async () => {
    const out = await settings('alpha', { permissionMode: 'plan', model: 'cli', botToken: OWN })
    expect(out.status).toBe(200)
    expect(JSON.stringify(out.body)).not.toContain(OWN)
    expect(JSON.stringify((await call('/api/code/projects', 'GET')).body)).not.toContain(OWN)
    expect(projectPermissionMode('alpha', 'acceptEdits')).toBe('plan')
    expect(projectDispatchModel('alpha', 'some-model')).toBe('')
    expect(projectPermissionMode('bravo', 'acceptEdits')).toBe('acceptEdits')
    expect(projectDispatchModel('bravo', 'some-model')).toBe('some-model')
  })

  it('an empty token field keeps the token, null clears it, a half-pasted one is refused', async () => {
    await settings('alpha', { botToken: OWN })
    await settings('alpha', { botToken: '', allowedChatIds: '5, 6' })
    expect(getCodeProjectSettings('alpha').botToken).toBe(OWN)
    const bad = await settings('alpha', { botToken: '222222:short' })
    expect(bad.status).toBe(400)
    expect(bad.body.errorKey).toBe('cb.err.bot_token_shape')
    await settings('alpha', { botToken: null })
    expect(getCodeProjectSettings('alpha').botToken).toBe('')
  })

  it('an unknown programmer is refused', async () => {
    expect((await settings('nobody', { ownWorker: true })).status).toBe(404)
  })
})

describe('own executor (#1005)', () => {
  it('takes only its own programmer, and the shared one leaves that programmer alone', async () => {
    await settings('alpha', { ownWorker: true })
    task('alpha')
    task('bravo')
    expect(claimNextCodeTask('PC')?.project).toBe('bravo')
    expect(claimNextCodeTask('PC')).toBeNull()
    expect(claimNextCodeTask('PC#bravo', Date.now(), undefined, 'bravo')).toBeNull()
    expect(claimNextCodeTask('PC#alpha', Date.now(), undefined, 'alpha')?.project).toBe('alpha')
  })

  it('a running shared executor does not make a separate programmer look online', async () => {
    await settings('alpha', { ownWorker: true })
    recordCodeWorkerSeen('PC', 'claim')
    expect(codeProjectWorkerOnline('bravo')).toBe(true)
    expect(codeProjectWorkerOnline('alpha')).toBe(false)
    expect((await settings('alpha')).body.worker.online).toBe(false)
    recordCodeWorkerSeen('PC#alpha', 'claim', undefined, Date.now(), undefined, 'alpha')
    expect((await settings('alpha')).body.worker.online).toBe(true)
  })
})

describe('own Telegram bot (#1005)', () => {
  const bots = () => {
    const all = listCodeBots(SHARED, [])
    return { shared: all.find((b) => b.shared)!, own: all.find((b) => !b.shared)! }
  }

  it('is a second reader next to the shared bot, with its own update offset', async () => {
    expect(listCodeBots(SHARED, [])).toHaveLength(1)
    await settings('alpha', { botToken: OWN })
    const { shared, own } = bots()
    expect(own.projects).toEqual(['alpha'])
    expect(offsetFileFor(own)).not.toBe(offsetFileFor(shared))
  })

  it('serves only its programmer; a plain sentence needs no project name', async () => {
    setOverride('CODE_BOT_PROJECT', 'bravo') // #1043: the shared bot belongs to one programmer
    await settings('alpha', { botToken: OWN })
    const { shared, own } = bots()
    expect(replyForInbound('/projects', '1', 'o', true, own)).toContain('alpha')
    expect(replyForInbound('/projects', '1', 'o', true, own)).not.toContain('bravo')
    replyForInbound('fix the build', '1', 'o', true, own)
    replyForInbound('write the docs', '1', 'o', true, shared)
    replyForInbound('/code bravo intrude', '1', 'o', true, own)
    const queued = listCodeTasks({ limit: 10 })
    expect(queued.map((t) => t.project).sort()).toEqual(['alpha', 'bravo'])
    expect(queued.find((t) => t.project === 'alpha')?.botKey).toBe(own.key)
  })

  it('the answer comes from the bot that was asked, else only from the bot attached to the programmer', async () => {
    setOverride('CODE_BOT_PROJECT', 'bravo')
    await settings('alpha', { botToken: OWN })
    const { shared, own } = bots()
    expect(tokensForTask(task('alpha', { origin: 'telegram', chatId: '1', botKey: own.key }))).toEqual([OWN])
    expect(tokensForTask(task('alpha', { origin: 'telegram', chatId: '1', botKey: shared.key }))).toEqual([SHARED])
    expect(tokensForTask(task('alpha'))).toEqual([OWN]) // #1043: never through another programmer's bot
    expect(tokensForTask(task('bravo'))).toEqual([SHARED])
  })
})

const app = readFileSync(join(PROJECT_ROOT, 'web', 'app.js'), 'utf8')
function fnSource(name: string): string {
  const m = new RegExp(`^( *)(?:async )?function ${name}\\(`, 'm').exec(app)
  expect(m, name).toBeTruthy()
  const rest = app.slice(m!.index)
  return rest.slice(0, rest.indexOf(`\n${m![1]}}\n`) + m![1].length + 3)
}
function run<T>(names: string[], expression: string, globals: Record<string, unknown> = {}): T {
  const ctx = vm.createContext({ window: { location: { origin: 'http://host:3420' } }, t: () => 'PUT TOKEN', ...globals })
  return vm.runInContext(`${names.map(fnSource).join('\n')}\n${expression}`, ctx) as T
}

describe('the dashboard (#1005)', () => {
  it('a project install command passes -Project, has its own task, and creates the task before the endless run', () => {
    const own = run<string>(['cbInstallCommand'], "cbInstallCommand({ tokenPath: '/t' }, 'alpha')")
    expect(own).toContain('/tn "MarvinCodeWorker-alpha"')
    expect(own).toContain(`marvin-code-worker.cmd" + '\\" -Project alpha'`)
    expect(own.trimEnd().endsWith('-TokenPath "/t" -Project alpha')).toBe(true)
    expect(own.indexOf('schtasks')).toBeLessThan(own.indexOf('powershell'))
    const shared = run<string>(['cbInstallCommand'], "cbInstallCommand({ tokenPath: '/t' }, '')")
    expect(shared).toContain('/tn "MarvinCodeWorker" ')
    expect(shared).not.toContain('-Project')
    expect(shared.indexOf('schtasks')).toBeLessThan(shared.indexOf('powershell'))
  })

  it('a card says its own executor state, not the shared one', () => {
    const out = run<boolean[]>(['cbRowWorkerOnline'], `[
      cbRowWorkerOnline({ settings: { worker: { online: false } } }, true),
      cbRowWorkerOnline({ settings: { worker: { online: true } } }, false),
      cbRowWorkerOnline({}, true)]`)
    expect(out).toEqual([false, true, true])
  })

  it('the window of one programmer shows that programmer executor and bot', () => {
    const view = run<any>(['cbScopedHealth'], `cbScopedHealth(
      { workerOnline: true, workers: [{ host: 'PC' }, { host: 'PC#alpha', project: 'alpha' }], botConfigured: false, codeBot: null },
      { project: 'alpha' },
      { ownWorker: true, worker: { online: false, lastSeenAt: 5 }, botConfigured: true, bot: { reason: 'ok' } })`)
    expect(view.workerOnline).toBe(false)
    expect(view.workers.map((w: any) => w.host)).toEqual(['PC#alpha'])
    expect(view.allWorkers).toHaveLength(2)
    expect(view.botConfigured).toBe(true)
    expect(view.codeBot).toEqual({ reason: 'ok' })
  })

  it('the worker files are downloaded with the token, not by navigating the page to them', () => {
    expect(app).not.toMatch(/location(\.href)?\s*=\s*['"`]\/api\//)
    expect(app).toContain("window._apiNavigate('/api/code/worker-script?file=' + dl, true, 'marvin-code-worker.' + dl)")
  })

  it('the copied model groups carry no id, so reloading the model list cannot reset the own choice', () => {
    const body = fnSource('cbOwnFillSelects')
    expect(body).toContain("copy.removeAttribute('id')")
    expect(body).not.toContain('appendChild(g.cloneNode(true))')
  })

  it('the note under the model list is told in the viewer language, not in the server one', () => {
    const scan = readFileSync(join(PROJECT_ROOT, 'src', 'claude-model-discovery.ts'), 'utf8')
    const keys = [...scan.matchAll(/reasonKey: '([a-z_]+)'/g)].map((m) => m[1])
    expect(keys).toEqual(['not_found', 'unreadable'])
    expect(app).toContain("t('agents.model.cli_reason.' + data.claudeCliReasonKey")
    for (const lang of ['hu', 'en']) {
      const text = readFileSync(join(PROJECT_ROOT, 'web', 'lang', `${lang}.js`), 'utf8')
      for (const key of keys) expect(text, `${lang} ${key}`).toContain(`'agents.model.cli_reason.${key}':`)
    }
  })

  it('every new text exists in both languages', () => {
    const html = readFileSync(join(PROJECT_ROOT, 'web', 'index.html'), 'utf8')
    const used = new Set([...(app + html).matchAll(/cb\.(?:own\.[a-z0-9_]+|err\.bot_token_shape)/g)].map((m) => m[0]))
    expect(used.size).toBeGreaterThan(20)
    for (const lang of ['hu', 'en']) {
      const text = readFileSync(join(PROJECT_ROOT, 'web', 'lang', `${lang}.js`), 'utf8')
      expect([...used].filter((k) => !text.includes(`'${k}':`)), lang).toEqual([])
    }
  })
})
