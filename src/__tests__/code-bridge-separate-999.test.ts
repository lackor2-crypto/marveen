// #999: every external programmer has its own bridge. In a card's window only that one is started or stopped --
// there is no "all of them" button, and starting one never starts another.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import type http from 'node:http'

const state = vi.hoisted(() => ({ enabled: false, writes: [] as Array<[string, unknown]> }))
vi.mock('../web/code-bridge-switch.js', () => ({ codeBridgeEnabled: () => state.enabled }))
vi.mock('../settings-store.js', async (orig) => ({
  ...(await orig<object>()),
  setOverride: (key: string, value: unknown) => {
    state.writes.push([key, value])
    if (key === 'CODE_BRIDGE_ENABLED') state.enabled = value === '1'
    return { ok: true }
  },
}))

import { PROJECT_ROOT } from '../config.js'
import { initDatabase } from '../db.js'
import {
  resetCodeBridgeTablesForTests, upsertCodeSession, getCodeSession, setCodeProjectPaused,
  enqueueCodeTask, cancelCodeTask, listCodeTasks,
} from '../web/code-bridge-store.js'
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

const NAMES = ['alpha', 'bravo', 'charlie']

beforeEach(() => {
  initDatabase(':memory:')
  resetCodeBridgeTablesForTests()
  state.enabled = false
  state.writes = []
  NAMES.forEach((project, i) => upsertCodeSession({ project, workspacePath: `/ws/${project}`, sessionId: `aaaaaaaa-0000-4000-8000-00000000000${i}` }))
})

const stopped = () => NAMES.filter((n) => getCodeSession(n)?.paused)

describe('starting one bridge never starts another (#999)', () => {
  it('with everything off, Start on one switches that one on and leaves the others stopped', async () => {
    const out = await call('/api/code/projects/bravo/pause', 'POST', { paused: false })
    expect(out.status).toBe(200)
    expect(state.enabled).toBe(true)
    expect(stopped()).toEqual(['alpha', 'charlie'])
  })

  it('Stop and Start on a running bridge touch only that one', async () => {
    state.enabled = true
    await call('/api/code/projects/alpha/pause', 'POST', { paused: true })
    expect(stopped()).toEqual(['alpha'])
    setCodeProjectPaused('charlie', true)
    await call('/api/code/projects/alpha/pause', 'POST', { paused: false })
    expect(stopped()).toEqual(['charlie'])
    expect(state.writes).toEqual([])
  })

  it('an unknown name changes nothing', async () => {
    const out = await call('/api/code/projects/nobody/pause', 'POST', { paused: false })
    expect(out.status).toBe(404)
    expect(state.enabled).toBe(false)
    expect(stopped()).toEqual([])
  })

  it('clearing the history in one window keeps the other programmers history', async () => {
    state.enabled = true
    for (const project of ['alpha', 'bravo']) {
      const made = enqueueCodeTask({ project, prompt: 'x' })
      if (!('task' in made)) throw new Error(`not queued: ${JSON.stringify(made)}`)
      cancelCodeTask(made.task.id)
    }
    const out = await call('/api/code/tasks?project=alpha', 'DELETE')
    expect(out.body).toEqual({ removed: 1 })
    expect(listCodeTasks({ limit: 10 }).map((t) => t.project)).toEqual(['bravo'])
    const empty = await call('/api/code/tasks?project=', 'DELETE')
    expect(empty.body).toEqual({ removed: 0 })
  })
})

const app = readFileSync(join(PROJECT_ROOT, 'web', 'app.js'), 'utf8')
function fnSource(name: string): string {
  const m = new RegExp(`^( *)(?:async )?function ${name}\\(`, 'm').exec(app)
  expect(m, name).toBeTruthy()
  const rest = app.slice(m!.index)
  return rest.slice(0, rest.indexOf(`\n${m![1]}}\n`) + m![1].length + 3)
}

function renderService(health: unknown, mine: unknown) {
  const el = () => ({ hidden: false, textContent: '', className: '', dataset: {} as Record<string, string> })
  const els: Record<string, ReturnType<typeof el>> = {}
  const ctx = vm.createContext({
    document: { getElementById: (id: string) => (els[id] ??= el()) },
    t: (k: string) => k,
    cbAgo: () => '',
  })
  vm.runInContext(`${fnSource('cbRenderService')}\ncbRenderService(${JSON.stringify(health)}, ${JSON.stringify(mine)})`, ctx)
  return { label: els['cbServiceLabel']!, start: els['cbServiceStartBtn']!, stop: els['cbServiceStopBtn']! }
}

describe("a card's window speaks about its own programmer only (#999)", () => {
  const on = { enabled: true, savedEnabled: true, sessions: 2 }

  it('a running one offers Stop for itself', () => {
    const r = renderService(on, { project: 'bravo', paused: false })
    expect(r.label.textContent).toBe('agents.status.running')
    expect(r.stop).toMatchObject({ hidden: false, textContent: 'cb.card.pause', dataset: { cbProject: 'bravo' } })
    expect(r.start.hidden).toBe(true)
  })

  it('a stopped one offers Start for itself, also while everything is off', () => {
    for (const health of [on, { enabled: false, savedEnabled: false, sessions: 2 }]) {
      const r = renderService(health, { project: 'bravo', paused: health.enabled })
      expect(r.label.textContent).toBe('agents.status.stopped')
      expect(r.start).toMatchObject({ hidden: false, textContent: 'cb.card.resume', dataset: { cbProject: 'bravo' } })
      expect(r.stop.hidden).toBe(true)
    }
  })

  it('the general view has no button for all of them once there is a programmer', () => {
    for (const enabled of [true, false]) {
      const r = renderService({ enabled, savedEnabled: enabled, sessions: 2 }, null)
      expect([r.start.hidden, r.stop.hidden]).toEqual([true, true])
    }
  })

  it('a fresh install can still switch the bridge on', () => {
    const r = renderService({ enabled: false, savedEnabled: false, sessions: 0 }, null)
    expect(r.start).toMatchObject({ hidden: false, textContent: 'cb.service.start' })
  })

  it('the hidden projects tile is really invisible, not only marked hidden', () => {
    const css = readFileSync(join(PROJECT_ROOT, 'web', 'style.css'), 'utf8')
    expect(css).toMatch(/\.agent-overview-item\[hidden\] \{ display: none; \}/)
  })

  it('no screen text offers to start or stop all of them', () => {
    for (const lang of ['hu.js', 'en.js']) {
      const src = readFileSync(join(PROJECT_ROOT, 'web', 'lang', lang), 'utf8')
      expect(src, lang).not.toMatch(/Mind (indítása|leállítása)|Start all|Stop all/)
    }
    expect(readFileSync(join(PROJECT_ROOT, 'web', 'index.html'), 'utf8')).not.toMatch(/Mind (indítása|leállítása)/)
  })
})
