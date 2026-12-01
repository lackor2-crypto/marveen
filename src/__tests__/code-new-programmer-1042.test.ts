// #1042 (Boss TG 11253/11265): a new VS Code programmer could not be created from the dashboard -- a card needed an
// earlier conversation in the folder, there was no create button, the folder list was flooded by Marveen's own work
// folders, and the pre-selected existing programmer got the message meant for the new one.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Readable } from 'node:stream'
import type http from 'node:http'
import { mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDatabase } from '../db.js'
import { resetCodeBridgeTablesForTests, getCodeSession, enqueueCodeTask, claimNextCodeTask, recordCodeCandidates, listCodeSessions } from '../web/code-bridge-store.js'
import { defaultProjectForPlainText } from '../web/code-bridge-telegram.js'
import { tryHandleCode } from '../web/routes/code.js'
import { makeWorkFolder, badFolderName } from '../web/code-new-folder.js'
import { PROJECT_ROOT } from '../config.js'

beforeEach(() => { initDatabase(':memory:'); resetCodeBridgeTablesForTests() })

async function call(path: string, method: string, body?: unknown): Promise<{ status: number; body: any }> {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = {}
  Object.defineProperty(req, 'socket', { value: { remoteAddress: '127.0.0.1' } })
  let status = 200
  let out = ''
  const res = { writeHead(s: number) { status = s; return this }, setHeader() {}, end(c?: unknown) { out = String(c ?? '') } } as unknown as http.ServerResponse
  await tryHandleCode({ req, res, path, method, url: new URL('http://x' + path) } as never)
  return { status, body: out ? JSON.parse(out) : null }
}
const create = (project: string, workspacePath: string) => call('/api/code/projects', 'POST', { project, workspacePath, newProgrammer: true })

describe('a new programmer needs no earlier conversation', () => {
  it('the card is made at once, and its first task starts a new conversation', async () => {
    const r = await create('weboldal', 'F:\\Munka\\Weboldal')
    expect(r.status).toBe(200)
    const row = getCodeSession('weboldal')!
    expect(row.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    await call('/api/code/sessions', 'POST', { host: 'PC', sessions: [] })
    expect(getCodeSession('weboldal')).toBeTruthy() // a report without the folder does not remove it
    enqueueCodeTask({ project: 'weboldal', prompt: 'hi', origin: 'dashboard' })
    const task = claimNextCodeTask('PC')!
    expect(task).toMatchObject({ project: 'weboldal', startFresh: true })
  })
  it('does not take the owner\'s plain Telegram sentence from the pinned programmer (#1043)', async () => {
    await call('/api/code/projects', 'POST', { project: 'fo', workspacePath: 'C:\\Fo', sessionId: 'aaaaaaaa-0000-4000-8000-000000000009' })
    await create('uj', 'F:\\Uj')
    expect(getCodeSession('uj')!.pinned).toBe(false)
    expect(defaultProjectForPlainText(listCodeSessions())).toEqual({ project: 'fo' })
    await call('/api/code/sessions', 'POST', { host: 'windows', sessions: [] })
    expect(getCodeSession('uj')).toBeTruthy()
  })
  it('a single new programmer gets the plain sentence', async () => {
    await create('egyetlen', 'F:\\Egy')
    expect(defaultProjectForPlainText(listCodeSessions())).toEqual({ project: 'egyetlen' })
  })
  it('without the flag the old refusal stays', async () => {
    const r = await call('/api/code/projects', 'POST', { project: 'x', workspacePath: 'F:\\X' })
    expect(r.body.errorKey).toBe('cb.err.session_required_for_workspace')
  })
  it('never takes over an existing programmer', async () => {
    await create('weboldal', 'F:\\Munka\\Weboldal')
    expect((await create('weboldal', 'F:\\Masik')).body.errorKey).toBe('cb.err.new_name_taken')
    expect((await create('masik', 'F:\\Munka\\Weboldal')).body.errorKey).toBe('cb.err.new_folder_taken')
    expect(getCodeSession('weboldal')!.workspacePath).toBe('F:\\Munka\\Weboldal')
  })
})

describe('Marveen\'s own work folders are not offered', () => {
  it('the discovered list shows only folders the owner made', async () => {
    const at = (workspacePath: string, n: number) => ({ workspacePath, sessionId: `aaaaaaaa-0000-4000-8000-00000000000${n}`, primary: true, mtime: n })
    recordCodeCandidates('PC', [at('F:\\Munka\\Sajat', 1), at(join(PROJECT_ROOT, '.worktrees', 'code-abc123'), 2), at(join(tmpdir(), 'proba'), 3)])
    const r = await call('/api/code/candidates', 'GET')
    expect(r.body.candidates.map((c: any) => c.workspacePath)).toEqual(['F:\\Munka\\Sajat'])
  })
})

describe('a new folder from the chooser', () => {
  let dir = ''
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'newf-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const here = () => dir
  it('makes it, and stops on an existing name without touching it', async () => {
    expect(await makeWorkFolder('F:\\Munka', 'Uj', here)).toEqual({ ok: true, path: 'F:\\Munka\\Uj' })
    expect(existsSync(join(dir, 'Uj'))).toBe(true)
    mkdirSync(join(dir, 'Van')); writeFileSync(join(dir, 'Van', 'a.txt'), 'x')
    expect(await makeWorkFolder('F:\\Munka', 'Van', here)).toMatchObject({ ok: false, errorKey: 'cb.err.folder_exists' })
    expect(readFileSync(join(dir, 'Van', 'a.txt'), 'utf8')).toBe('x')
  })
  it('refuses names Windows cannot hold, and a disk it cannot see', async () => {
    for (const n of ['', '..', 'a/b', 'a\\b', 'x:', 'CON', 'veg.']) expect(badFolderName(n), n).toBe(true)
    expect(badFolderName('Tőzsde 2')).toBe(false)
    expect(await makeWorkFolder('Z:\\nincs', 'Uj', () => join(dir, 'nincs'))).toMatchObject({ errorKey: 'cb.err.folder_unreachable' })
  })
})

describe('the screen', () => {
  const read = (p: string) => readFileSync(join(__dirname, '..', '..', 'web', p), 'utf8')
  const script = read('vscode-setup.js')
  it('offers creating in the setup window and in the bridge window, and says who gets a message', () => {
    expect(script).toContain("send('/api/code/projects', { project: c.name, workspacePath: c.path, newProgrammer: true })")
    expect(read('index.html')).toContain('id="cbNewProgrammerBtn"')
    expect(read('app.js')).toContain("t('cb.send.to', { project: wanted })")
  })
  it('suggests a name from the folder', () => {
    const win: any = {}
    new Function('window', 'document', script)(win, { getElementById: () => null })
    expect(win.MarvinVsCode._nameFromFolder('F:\\Munka\\Új Weboldal')).toBe('uj-weboldal')
    expect(win.MarvinVsCode._nameFromFolder('F:\\')).toBe('')
  })
  it('every new text exists in both languages', () => {
    const route = readFileSync(join(__dirname, '..', 'web', 'routes', 'code.ts'), 'utf8') + readFileSync(join(__dirname, '..', 'web', 'code-new-folder.ts'), 'utf8')
    const keys = [...new Set([...(route + script).matchAll(/'(cb\.err\.(?:new|folder)_[a-z_]+|vsc\.create\.[a-z_]+[a-z]|cb\.send\.to)'/g)].map((m) => m[1]!))]
    expect(keys.length).toBeGreaterThan(14)
    for (const lang of ['lang/hu.js', 'lang/en.js']) expect(keys.filter((k) => !read(lang).includes(`'${k}':`)), lang).toEqual([])
  })
})
