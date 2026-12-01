// #1048: a programmer's own executor must report the conversations of its work trees, and a dashboard message must
// continue a conversation that ran in a work tree: in the same folder, without starting a new one.
import { describe, it, expect } from 'vitest'
import { Readable } from 'node:stream'
import type http from 'node:http'
import { initDatabase } from '../db.js'
import { resetCodeBridgeTablesForTests, upsertCodeSession, getCodeSession, listCodeCandidates, _resetCodeCandidates } from '../web/code-bridge-store.js'
import { isProgrammersFolder, tryHandleCode } from '../web/routes/code.js'
import { resolveTaskWorkspace, worktreeNameOfFolder } from '../web/code-live-tree-worktree.js'

const root = '\\\\wsl.localhost\\Ubuntu\\home\\u\\app'

describe('whose folder it is', () => {
  it('the own folder and its work trees, nothing else', () => {
    expect(isProgrammersFolder(root, root)).toBe(true)
    expect(isProgrammersFolder(root, `${root}\\.worktrees\\code-abc`)).toBe(true)
    expect(isProgrammersFolder(root, `${root}\\agents\\helper`)).toBe(false)
    expect(isProgrammersFolder(root, `${root}-other\\.worktrees\\code-abc`)).toBe(false)
    expect(isProgrammersFolder('C:\\A', 'C:\\B\\.worktrees\\code-abc')).toBe(false)
  })
})

describe('a continued conversation stays in its work tree', () => {
  const deps = (there: boolean) => ({
    liveRoot: '/home/u/app', realpath: (p: string) => p, exists: () => there,
    run: async () => ({ ok: true, stdout: '', stderr: '' }),
  })
  const prev = '/home/u/app/.worktrees/code-11112222'
  it('reads the work tree name', () => {
    expect(worktreeNameOfFolder(prev)).toBe('code-11112222')
    expect(worktreeNameOfFolder(`${root}\\.worktrees\\code-abc`)).toBe('code-abc')
    expect(worktreeNameOfFolder('/home/u/app')).toBeNull()
    expect(worktreeNameOfFolder('/home/u/app/.worktrees/..')).toBeNull()
  })
  it('the next task gets the same folder, not one named after itself', async () => {
    const wt = await resolveTaskWorkspace('/home/u/app', { id: '99998888-x', cardRef: null, reuseName: worktreeNameOfFolder(prev) }, deps(true))
    expect(wt).toMatchObject({ workspacePath: prev, createdWorktree: false, redirected: true })
  })
})

describe('the report of a programmer\'s own executor', () => {
  it('lists the work tree conversation and leaves the programmer in its folder', async () => {
    initDatabase(':memory:'); resetCodeBridgeTablesForTests(); _resetCodeCandidates()
    upsertCodeSession({ project: 'fo', workspacePath: 'C:\\Fo', sessionId: 'aaaaaaaa-0000-4000-8000-000000000001' })
    const row = (workspacePath: string, n: number) => ({ workspacePath, sessionId: `bbbbbbbb-0000-4000-8000-00000000000${n}`, primary: true, live: true, mtime: n })
    const req = Readable.from([Buffer.from(JSON.stringify({ host: 'PC#fo', project: 'fo', sessions: [row('C:\\Fo\\.worktrees\\code-1', 1), row('C:\\Masik', 2)] }))]) as unknown as http.IncomingMessage
    req.headers = {}
    Object.defineProperty(req, 'socket', { value: { remoteAddress: '127.0.0.1' } })
    const res = { writeHead() { return this }, setHeader() {}, end() {} } as unknown as http.ServerResponse
    await tryHandleCode({ req, res, path: '/api/code/sessions', method: 'POST', url: new URL('http://x/api/code/sessions') } as never)
    expect(listCodeCandidates().map((c) => c.workspacePath)).toEqual(['C:\\Fo\\.worktrees\\code-1'])
    expect(getCodeSession('fo')).toMatchObject({ workspacePath: 'C:\\Fo', sessionId: 'aaaaaaaa-0000-4000-8000-000000000001' })
  })
})
