// #987 (follow-up): a paused project must read as paused EVERYWHERE, not only on its card. The activity page (and
// the "working" counter), the Telegram receipt, the Workbench chat, the team views and the approval picker all
// claimed work was going on (or about to) for a project whose commands wait until Resume.
import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { initDatabase } from '../db.js'
import { PROJECT_ROOT } from '../config.js'
import * as store from '../web/code-bridge-store.js'
import { replyForInbound } from '../web/code-bridge-telegram.js'
import { runCodeBridgeTurn, type CodeBridgeTurnDeps, type CodeBridgeTaskView } from '../workbench-agent/code-bridge-turn.js'

const {
  resetCodeBridgeTablesForTests, upsertCodeSession, enqueueCodeTask, claimNextCodeTask, setCodeProjectPaused,
  recordCodeWorkerSeen, codeBridgeActivity, codeBridgeDisplayState, codeBridgeProjectDisplayStates,
} = store

const A = { project: 'marvin', workspacePath: 'C:\\ws\\marvin', sessionId: 'aaaaaaaa-0000-4000-8000-000000000001' }
const B = { project: 'tozsde', workspacePath: 'C:\\ws\\tozsde', sessionId: 'bbbbbbbb-0000-4000-8000-000000000002' }

const read = (...p: string[]) => readFileSync(join(PROJECT_ROOT, ...p), 'utf8')
const app = read('web', 'app.js')

beforeEach(() => {
  initDatabase(':memory:')
  resetCodeBridgeTablesForTests()
  upsertCodeSession(A)
  upsertCodeSession(B)
  recordCodeWorkerSeen('DESKTOP-A', 'claim')
})

const queue = (project: string, prompt: string) => {
  const out = enqueueCodeTask({ project, prompt, origin: 'telegram' })
  if ('error' in out) throw new Error(out.error)
  return out.task.id
}

function fnSource(name: string): string {
  const m = new RegExp(`^( *)(?:async )?function ${name}\\(`, 'm').exec(app)
  expect(m, name).toBeTruthy()
  const rest = app.slice(m!.index)
  return rest.slice(0, rest.indexOf(`\n${m![1]}}\n`) + m![1].length + 3)
}

describe('activity page and "working" counter (#987)', () => {
  it('a command that waits only because its project is paused is not work in progress', () => {
    queue('marvin', 'a-task')
    setCodeProjectPaused('marvin', true)
    const act = codeBridgeActivity()
    expect(codeBridgeDisplayState(act, true).state).not.toBe('working')
    expect(act.queuedTasks).toEqual([])
    const marvin = codeBridgeProjectDisplayStates(act, true)['marvin']!
    expect(marvin.state).not.toBe('working')
    expect(marvin.waitReason).toBeNull()
  })

  it('the other project keeps counting, and Resume brings the waiting command back', () => {
    queue('marvin', 'a-task')
    queue('tozsde', 'b-task')
    setCodeProjectPaused('marvin', true)
    let act = codeBridgeActivity()
    expect(act.queued).toBe(1)
    expect(codeBridgeDisplayState(act, true)).toEqual({ state: 'working', queuedOnly: true })
    expect(codeBridgeProjectDisplayStates(act, true)['tozsde']!.state).toBe('working')
    setCodeProjectPaused('marvin', false)
    act = codeBridgeActivity()
    expect(act.queued).toBe(2)
    expect(codeBridgeProjectDisplayStates(act, true)['marvin']!.state).toBe('working')
  })

  it('a command that already runs is still work, paused or not', () => {
    queue('marvin', 'a-task')
    expect(claimNextCodeTask('DESKTOP-A')).toBeTruthy()
    setCodeProjectPaused('marvin', true)
    expect(codeBridgeProjectDisplayStates(codeBridgeActivity(), true)['marvin']!.state).toBe('working')
  })

  it('the paused card counts only the commands that wait, not the one that runs', () => {
    const ctx = vm.createContext({
      t: (k: string, p?: { n?: number }) => `${k}:${p?.n}`,
      codeBridgeCards: { savedEnabled: true, state: 'on', workerOnline: true },
    })
    vm.runInContext(`${fnSource('cbRowTaskCounts')}\n${fnSource('cbCardNote')}`, ctx)
    expect(vm.runInContext('cbCardNote({ paused: true, running: 1, queued: 2 })', ctx)).toBe('cb.card.paused_note:2')
  })
})

describe('what the owner is told when he sends work to a paused project (#987)', () => {
  it('Telegram does not say "working on it": it says the project is paused', () => {
    setCodeProjectPaused('marvin', true)
    const reply = replyForInbound('/code marvin do the thing', '1', 'owner', true) ?? ''
    expect(reply).toMatch(/le van állítva|is stopped/i)
    expect(reply).not.toMatch(/dolgozom rajta|working on it/i)
    const other = replyForInbound('/code tozsde do the other thing', '1', 'owner', true) ?? ''
    expect(other).not.toMatch(/le van állítva|is stopped/i)
  })

  it('the rule: only a still-queued command of a paused project is held by the pause', () => {
    const idA = queue('marvin', 'a-task')
    const idB = queue('tozsde', 'b-task')
    setCodeProjectPaused('marvin', true)
    expect(store.codeTaskHeldByPause(idA)).toBe(true)
    expect(store.codeTaskHeldByPause(idB)).toBe(false)
    setCodeProjectPaused('marvin', false)
    expect(store.codeTaskHeldByPause(idA)).toBe(false)
  })

  async function chatNotices(paused: (waitedPolls: number) => boolean): Promise<string[]> {
    let t = 0
    let polls = 0
    const states: CodeBridgeTaskView['status'][] = ['queued', 'queued', 'cancelled']
    const deps: CodeBridgeTurnDeps = {
      enqueue: () => ({ ok: true, id: 'task-1' }),
      getTask: () => ({ status: states[Math.min(polls++, states.length - 1)]!, result: null, summary: null, error: null }),
      heldByPause: () => paused(polls),
      now: () => t,
      sleep: async () => { t += 60_000 },
    }
    const out: string[] = []
    const input = { projectRef: 'marvin', message: 'x', lang: 'hu' as const, requestedBy: null }
    for await (const ev of runCodeBridgeTurn(input, deps)) if (ev.type === 'notice') out.push(ev.code)
    return out
  }

  it('the Workbench chat says "paused" instead of "it is working on it" / "busy with another task"', async () => {
    const codes = await chatNotices(() => true)
    expect(codes.filter((c) => c === 'code_bridge_paused')).toHaveLength(1)
    expect(codes).not.toContain('code_bridge_handed_off')
    expect(codes).not.toContain('code_bridge_queued')
  })

  it('a pause pressed while the message already waits is said too', async () => {
    const codes = await chatNotices((polls) => polls > 0)
    expect(codes).toContain('code_bridge_handed_off')
    expect(codes).toContain('code_bridge_paused')
    expect(codes).not.toContain('code_bridge_queued')
  })

  it('the Workbench route wires the rule in, and tells a returning browser too', () => {
    const route = read('src', 'web', 'routes', 'workbench-agent.ts')
    expect(route).toContain('heldByPause: (id) => codeTaskHeldByPause(id)')
    expect(route.match(/paused: bridgeHeldByPause\(session\.id\)/g)).toHaveLength(2)
  })

  it('no "running" row while the task waits for Resume; it appears once the task really runs', async () => {
    const run = async (states: CodeBridgeTaskView['status'][], paused: boolean) => {
      let t = 0
      let polls = 0
      const out: string[] = []
      const messages: string[] = []
      const deps: CodeBridgeTurnDeps = {
        enqueue: () => ({ ok: true, id: 'task-1' }),
        getTask: () => ({ status: states[Math.min(polls++, states.length - 1)]!, result: null, summary: null, error: null }),
        heldByPause: () => paused,
        now: () => t,
        sleep: async () => { t += 60_000 },
        timeoutMs: 100_000,
      }
      for await (const ev of runCodeBridgeTurn({ projectRef: 'marvin', message: 'x', lang: 'hu', requestedBy: null }, deps)) {
        if (ev.type === 'tool') out.push(ev.status)
        if (ev.type === 'notice' && ev.code === 'code_bridge_timeout_queued') messages.push(ev.message ?? '')
        if (messages.length) break
      }
      return { out, messages }
    }
    const waiting = await run(['queued'], true)
    expect(waiting.out).toEqual([])
    // the long wait does not end with "the full agent is still working"
    expect(waiting.messages[0]).toMatch(/le van állítva/)
    expect(waiting.messages[0]).not.toMatch(/még dolgozik/)
    expect((await run(['queued', 'running'], false)).out[0]).toBe('running')
    let first = true
    const resumed: string[] = []
    let t = 0
    let polls = 0
    const states: CodeBridgeTaskView['status'][] = ['queued', 'running', 'cancelled']
    for await (const ev of runCodeBridgeTurn({ projectRef: 'marvin', message: 'x', lang: 'hu', requestedBy: null }, {
      enqueue: () => ({ ok: true, id: 'task-1' }),
      getTask: () => ({ status: states[Math.min(polls++, states.length - 1)]!, result: null, summary: null, error: null }),
      heldByPause: () => { const was = first; first = false; return was },
      now: () => t,
      sleep: async () => { t += 1000 },
    })) if (ev.type === 'tool') resumed.push(ev.status)
    expect(resumed[0]).toBe('running')
  })
})

// #998 starts a message elsewhere when no worker takes it. A paused project's worker never will, so there the
// chat must not first claim that the message waits for Resume and then run it somewhere else.
describe('a paused project while another way to run the message exists (#987 + #998)', () => {
  async function turn(pausedFrom: number) {
    let t = 0
    let polls = 0
    const cancelled: string[] = []
    const out: Array<{ type: string; code?: string; status?: string; at: number }> = []
    const deps: CodeBridgeTurnDeps = {
      enqueue: () => ({ ok: true, id: 'task-1' }),
      getTask: () => { polls++; return { status: cancelled.length ? 'cancelled' : 'queued', result: null, summary: null, error: null } },
      heldByPause: () => polls >= pausedFrom,
      canContinueElsewhere: () => true,
      cancel: (id) => { cancelled.push(id) },
      startElsewhereAfterMs: 20_000,
      now: () => t,
      sleep: async () => { t += 2000 },
    }
    for await (const ev of runCodeBridgeTurn({ projectRef: 'marvin', message: 'x', lang: 'hu', requestedBy: null }, deps)) {
      out.push({ type: ev.type, code: 'code' in ev ? ev.code : undefined, status: 'status' in ev ? ev.status : undefined, at: t })
    }
    return { out, cancelled }
  }

  it('starts elsewhere at once and gives the pause as the reason', async () => {
    const { out, cancelled } = await turn(0)
    expect(cancelled).toEqual(['task-1'])
    expect(out).toEqual([{ type: 'error', code: 'code_bridge_paused_elsewhere', status: undefined, at: 0 }])
  })

  it('a pause pressed while the message waits does not leave it waiting either', async () => {
    const { out, cancelled } = await turn(3)
    expect(cancelled).toEqual(['task-1'])
    const last = out[out.length - 1]!
    expect(last.code).toBe('code_bridge_paused_elsewhere')
    expect(last.at).toBeLessThan(20_000)
    expect(out.map((e) => e.code)).not.toContain('code_bridge_paused')
  })
})

describe('team views and the approval picker (#987)', () => {
  it('a paused project is not "running"', () => {
    expect(store.codeSessionRunning({ paused: true }, true)).toBe(false)
    expect(store.codeSessionRunning({ paused: false }, true)).toBe(true)
    expect(store.codeSessionRunning({ paused: false }, false)).toBe(false)
  })

  it('the org chart and the overview use that rule', () => {
    // #1005: each programmer is judged by the executor that serves it.
    expect(read('src', 'web', 'routes', 'agents.ts')).toContain('running: codeSessionRunning(s, codeProjectWorkerOnline(s.project))')
    const overview = read('src', 'web', 'routes', 'overview.ts')
    expect(overview).toContain('running: codeSessionRunning(s, codeProjectWorkerOnline(s.project))')
    expect(overview).toContain('.filter(s => codeSessionRunning(s, codeProjectWorkerOnline(s.project))).length')
  })

  it('the verification picker marks the paused project', async () => {
    const answers: Record<string, unknown> = {
      '/api/code/health': { enabled: true, workerOnline: true },
      '/api/code/projects': { projects: [{ project: 'marvin', paused: true }, { project: 'tozsde', paused: false }] },
    }
    const ctx = vm.createContext({
      t: (k: string, p?: { project?: string }) => `${k}:${p?.project ?? ''}`,
      fetch: async (url: string) => ({ ok: true, json: async () => answers[url] }),
    })
    const out = await vm.runInContext(`${fnSource('cbRowWorkerOnline')}\n${fnSource('_loadVerifyCodeAgents')}\n_loadVerifyCodeAgents()`, ctx) as {
      projects: Array<{ alias: string; label: string }>
    }
    expect(out.projects.map((p) => p.label)).toEqual(['approvals.verify.code_project_paused:marvin', 'tozsde'])
  })

  // #999 renamed the per-programmer buttons to Stop / Start: no text may send the owner to a button that is gone.
  it('no text points at the old Pause / Resume buttons', async () => {
    const { MESSAGES } = await import('../workbench-agent/messages.js')
    const keys = ['code_bridge_paused', 'code_bridge_paused_elsewhere', 'code_bridge_paused_fallback'] as const
    const texts = keys.flatMap((k) => [MESSAGES[k].hu, MESSAGES[k].en])
    for (const lang of ['hu.js', 'en.js']) {
      for (const line of read('web', 'lang', lang).split('\n')) {
        if (/['"](approvals\.verify\.code_project_paused|workbench\.chat\.(act|resumed)_paused|cb\.card\.paused_note)['"]:/.test(line)) texts.push(line)
      }
    }
    expect(texts).toHaveLength(14)
    setCodeProjectPaused('marvin', true)
    texts.push(replyForInbound('/code marvin do the thing', '1', 'owner', true) ?? '')
    for (const text of texts) expect(text).not.toMatch(/Folytatás|szünetel|Resume|\bpaused:|is paused/)
  })

  it('the new texts exist in both languages', () => {
    for (const lang of ['hu.js', 'en.js']) {
      const src = read('web', 'lang', lang)
      for (const key of ['approvals.verify.code_project_paused', 'workbench.chat.act_paused', 'workbench.chat.resumed_paused']) {
        expect(src.includes(`'${key}':`) || src.includes(`"${key}":`), `${lang} ${key}`).toBe(true)
      }
    }
  })

  it('a long picker label wraps beside its checkbox, not under it (phone)', () => {
    expect(read('web', 'style.css')).toContain('.verify-picker-code .verify-picker-item { flex-wrap: nowrap; }')
  })
})
