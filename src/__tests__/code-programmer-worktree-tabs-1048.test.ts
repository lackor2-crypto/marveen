// #1048 (verification round): a conversation recorded in a work tree belongs to its programmer EVERYWHERE, not only in
// the executor's report: in the tab lists, in the send box of the conversation window, when it is chosen as the target
// of a message, and in the card topic check. And one executor's long report must not wipe another programmer's list.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import type http from 'node:http'
import { join } from 'node:path'
import { initDatabase, getDb } from '../db.js'
import { PROJECT_ROOT } from '../config.js'
import {
  resetCodeBridgeTablesForTests, upsertCodeSession, enqueueCodeTask, claimNextCodeTask, completeCodeTaskDetailed,
  recordCodeCandidates, recordCodeTaskEndedSession, listCodeCandidates, listCodeTabs, findCodeTabLocation, codeBridgeActivity, _resetCodeCandidates,
} from '../web/code-bridge-store.js'
import { tryHandleCode } from '../web/routes/code.js'

// Every work tree "already exists": no test here may run `git worktree add` in the checkout it runs from.
vi.mock('../web/code-live-tree-worktree.js', async (orig) => {
  const real = await orig<typeof import('../web/code-live-tree-worktree.js')>()
  return {
    ...real,
    resolveTaskWorkspace: (...[reported, task, deps]: Parameters<typeof real.resolveTaskWorkspace>) =>
      real.resolveTaskWorkspace(reported, task, { ...deps, exists: () => true, realpath: (p: string) => p }),
  }
})

const sid = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, '0')}`
const FO = 'C:\\Fo'
const TREE = 'C:\\Fo\\.worktrees\\code-11112222'
const row = (workspacePath: string, n: number, extra: Record<string, unknown> = {}) =>
  ({ workspacePath, sessionId: sid(n), primary: true, live: false, mtime: n, ...extra })

beforeEach(() => {
  initDatabase(':memory:'); resetCodeBridgeTablesForTests(); _resetCodeCandidates()
  upsertCodeSession({ project: 'fo', workspacePath: FO, sessionId: 'aaaaaaaa-0000-4000-8000-000000000001' })
})

const claimOverHttp = async (): Promise<{ workspacePath: string; startFresh: boolean; sessionId: string }> => {
  const req = Readable.from([Buffer.from(JSON.stringify({ host: 'PC' }))]) as unknown as http.IncomingMessage
  req.headers = {}
  Object.defineProperty(req, 'socket', { value: { remoteAddress: '127.0.0.1' } })
  let out = ''
  const res = { writeHead() { return this }, setHeader() {}, end(b: unknown) { out = String(b ?? '') } } as unknown as http.ServerResponse
  await tryHandleCode({ req, res, path: '/api/code/tasks/claim', method: 'POST', url: new URL('http://x/api/code/tasks/claim') } as never)
  return JSON.parse(out).task
}

describe('a work tree conversation belongs to its programmer', () => {
  it('is listed in the programmer group, not as an unconnected folder', () => {
    recordCodeCandidates('PC', [row(FO, 1), row(TREE, 2)])
    const groups = listCodeTabs().projects
    expect(groups.map((g) => [g.project, g.workspacePath])).toEqual([['fo', FO]])
    expect([...groups[0]!.tabs, ...groups[0]!.closedTabs].map((t) => t.sessionId).sort()).toEqual([sid(1), sid(2)])
  })

  it('the conversation window can send to it, and the activity list names the programmer', () => {
    recordCodeCandidates('PC', [row(TREE, 2, { live: true })])
    expect(findCodeTabLocation(sid(2))).toMatchObject({ project: 'fo' })
    expect(codeBridgeActivity().liveSessions.map((s) => s.project)).toEqual(['fo'])
  })

  it('can be chosen as the target of a message, also when the folder has its own conversation', () => {
    recordCodeCandidates('PC', [row(FO, 1), row(TREE, 2)])
    const out = enqueueCodeTask({ project: 'fo', prompt: 'folytasd', origin: 'dashboard', requestedBy: 'dashboard', sessionId: sid(2) })
    expect('error' in out ? out.errorKey : out.task.targetSessionId).toBe(sid(2))
  })

  it('a folder outside the programmer is still refused as a target', () => {
    recordCodeCandidates('PC', [row(FO, 1), row('C:\\Masik\\.worktrees\\code-1', 3)])
    const out = enqueueCodeTask({ project: 'fo', prompt: 'folytasd', origin: 'dashboard', requestedBy: 'dashboard', sessionId: sid(3) })
    expect('error' in out && out.errorKey).toBe('cb.err.tab_not_found')
  })

  it('a message to a chosen conversation runs in its folder and resumes it', async () => {
    recordCodeCandidates('PC', [row(FO, 1), row(TREE, 2)])
    enqueueCodeTask({ project: 'fo', prompt: 'folytasd', origin: 'dashboard', requestedBy: 'dashboard', sessionId: sid(2) })
    expect(await claimOverHttp()).toMatchObject({ workspacePath: TREE, startFresh: false, sessionId: sid(2) })
  })

  it('the follow-up of a card continues its work tree conversation, in that folder', async () => {
    const first = enqueueCodeTask({ project: 'fo', prompt: 'KANBAN KARTYA #7 elso', origin: 'dashboard', requestedBy: 'x' })
    if ('error' in first) throw new Error(first.error)
    getDb().prepare("UPDATE code_tasks SET card_ref = '7' WHERE id = ?").run(first.task.id)
    const run = claimNextCodeTask('PC')!
    getDb().prepare('UPDATE code_tasks SET run_session_id = ?, workspace_path = ? WHERE id = ?').run(sid(2), TREE, run.id)
    recordCodeTaskEndedSession(run.id, sid(2))
    completeCodeTaskDetailed(run.id, { ok: true, result: 'ok' })
    recordCodeCandidates('PC', [row(FO, 1), row(TREE, 2)])
    const next = enqueueCodeTask({ project: 'fo', prompt: 'masodik', origin: 'dashboard', requestedBy: 'x' })
    if ('error' in next) throw new Error(next.error)
    getDb().prepare("UPDATE code_tasks SET card_ref = '7' WHERE id = ?").run(next.task.id)
    expect(await claimOverHttp()).toMatchObject({ workspacePath: TREE, startFresh: false, sessionId: sid(2) })
  })

  it('a conversation recorded in the live checkout is not resumed from a work tree: a new one starts', async () => {
    resetCodeBridgeTablesForTests()
    upsertCodeSession({ project: 'm', workspacePath: PROJECT_ROOT, sessionId: 'aaaaaaaa-0000-4000-8000-000000000009' })
    recordCodeCandidates('PC', [row(PROJECT_ROOT, 6)])
    enqueueCodeTask({ project: 'm', prompt: 'folytasd', origin: 'dashboard', requestedBy: 'dashboard', sessionId: sid(6) })
    // The card work tree already exists, so only the folder of the conversation says it cannot be resumed there.
    expect(await claimOverHttp()).toMatchObject({ startFresh: true })
  })

  it("this install's work tree belongs to the programmer of the install", () => {
    resetCodeBridgeTablesForTests()
    upsertCodeSession({ project: 'm', workspacePath: PROJECT_ROOT, sessionId: 'aaaaaaaa-0000-4000-8000-000000000009' })
    const there = join(PROJECT_ROOT, '.worktrees', 'agent-x')
    recordCodeCandidates('PC', [row(there, 4)])
    expect(listCodeTabs().projects.map((g) => g.project)).toEqual(['m'])
  })
})

describe("one executor's long report", () => {
  const many = (count: number) => Array.from({ length: count }, (_, i) => row(`C:\\Fo\\.worktrees\\code-${i}`, 1000 + i, { mtime: 1000 + i }))

  it('does not wipe the list another executor sent', () => {
    recordCodeCandidates('PC#masik', [row('D:\\Masik', 1)])
    recordCodeCandidates('PC#fo', many(200))
    expect(listCodeCandidates().filter((c) => c.host === 'PC#masik')).toHaveLength(1)
  })

  it('over the cap drops the oldest, never the running or the newest one', () => {
    recordCodeCandidates('PC#fo', [...many(205), row(`${TREE}`, 1, { mtime: 5, live: true })])
    const kept = new Set(listCodeCandidates().map((c) => c.sessionId))
    expect(kept.has(sid(1))).toBe(true)
    expect(kept.has(sid(1204))).toBe(true)
    expect(kept.has(sid(1000))).toBe(false)
  })
})
