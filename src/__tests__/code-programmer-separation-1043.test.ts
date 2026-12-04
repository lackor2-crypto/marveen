// #1043 (Boss TG 11294/11300/11304): programmers must not mix. A programmer writes only to the Telegram bot attached to
// it; the name the owner gave survives a restart; a dashboard message continues the previous dashboard conversation.
import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { initDatabase, getDb } from '../db.js'
import {
  resetCodeBridgeTablesForTests, upsertCodeSession, getCodeSession, enqueueCodeTask, claimNextCodeTask, completeCodeTaskDetailed,
  migrateLegacyAliases, recordCodeCandidates, isPrefaceTitle, taskTitleForConversation, listCodeSessions, composerContinuationFolder,
} from '../web/code-bridge-store.js'
import { sharedBotProject } from '../web/code-shared-bot.js'
import { tokensForTask } from '../web/code-bridge-notify.js'
import { plainTextTask, replyForInbound } from '../web/code-bridge-telegram.js'
import { listCodeBots, saveCodeProjectSettings } from '../web/code-bridge-project-settings.js'
import { setOverride } from '../settings-store.js'

const add = (project: string, workspacePath: string, pinned = false, n = 1) =>
  upsertCodeSession({ project, workspacePath, sessionId: `aaaaaaaa-0000-4000-8000-00000000000${n}`, pinned })
const shared = () => listCodeBots('111:SHAREDSHAREDSHAREDSHARED', ['5'])[0]!

beforeEach(() => { initDatabase(':memory:'); resetCodeBridgeTablesForTests(); setOverride('CODE_BOT_PROJECT', '') })

describe('the name the owner gave stays', () => {
  it('a restart does not rename it to the folder', () => {
    add('probaprogramozo', 'F:\\'); add('weboldal', 'D:\\Munka\\Regi Mappa', false, 2)
    expect(migrateLegacyAliases()).toEqual([])
    expect(getCodeSession('probaprogramozo')).toBeTruthy()
  })
  it('the old accent-eating form is still corrected', () => {
    add('fejleszts', 'D:\\Fejlesztés')
    expect(migrateLegacyAliases()).toEqual(['fejleszts -> fejlesztes'])
  })
})

describe('the shared code bot belongs to one programmer', () => {
  it('goes to the pinned one once, and adding another does not move it', () => {
    add('fo', 'C:\\Fo', true)
    expect(sharedBotProject()).toBe('fo')
    add('uj', 'F:\\Uj', true, 2)
    expect(sharedBotProject()).toBe('fo')
  })
  it('only its programmer takes and sends messages through it', () => {
    add('fo', 'C:\\Fo', true); sharedBotProject(); add('uj', 'F:\\Uj', false, 2)
    plainTextTask('csinald meg', '5', 'owner', shared())
    expect(claimNextCodeTask('PC')!.project).toBe('fo')
    expect(replyForInbound('/code uj valami', '5', 'owner', true, shared())).toContain('fo')
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM code_tasks WHERE project = 'uj'").get()).toEqual({ n: 0 })
    expect(tokensForTask({ id: 'x', project: 'uj', origin: 'dashboard', botKey: null } as never)).toEqual([])
  })
  it('a programmer with its own bot writes only there', () => {
    add('fo', 'C:\\Fo', true); add('uj', 'F:\\Uj', false, 2)
    const own = '222:OWNOWNOWNOWNOWNOWNOWNOWN'
    saveCodeProjectSettings('uj', { botToken: own })
    expect(tokensForTask({ id: 'x', project: 'uj', origin: 'dashboard', botKey: null } as never)).toEqual([own])
  })
  it('a chosen name whose programmer is gone is not handed to another', () => {
    add('uj', 'F:\\Uj'); setOverride('CODE_BOT_PROJECT', 'nincsmar')
    expect(sharedBotProject()).toBe('')
    expect(plainTextTask('valami', '5', 'owner', shared())).toMatch(/Code bridge|Kod-hid|Kód-híd/i)
  })
})

describe('a dashboard message continues the conversation', () => {
  const say = (prompt: string, extra: Record<string, unknown> = {}) => enqueueCodeTask({ project: 'fo', prompt, origin: 'dashboard', requestedBy: 'dashboard', ...extra })
  const run = (endedIn?: string) => {
    const t = claimNextCodeTask('PC')!
    const id = endedIn ?? 'bbbbbbbb-0000-4000-8000-000000000001'
    if (t.startFresh) getDb().prepare('UPDATE code_tasks SET run_session_id = ? WHERE id = ?').run(id, t.id)
    completeCodeTaskDetailed(t.id, { ok: true, result: 'ok' })
    return t
  }
  beforeEach(() => add('fo', 'C:\\Fo', true))
  it('first new, the second continues it, "new conversation" starts another', () => {
    say('elso'); expect(run().startFresh).toBe(true)
    say('masodik'); const second = run()
    expect(second).toMatchObject({ startFresh: false, sessionId: 'bbbbbbbb-0000-4000-8000-000000000001' })
    say('uj tema', { startFresh: true }); expect(run('cccccccc-0000-4000-8000-000000000001').startFresh).toBe(true)
    say('folytatas'); expect(run().sessionId).toBe('cccccccc-0000-4000-8000-000000000001')
  })
  // The times are in milliseconds: two runs can close within the same one (seen in CI), and the later one must still win.
  it('two runs that finished in the same millisecond: the one queued later is the one continued', () => {
    say('elso'); run()
    say('uj tema', { startFresh: true }); run('cccccccc-0000-4000-8000-000000000001')
    getDb().prepare('UPDATE code_tasks SET finished_at = ?').run(Date.now())
    say('folytatas'); expect(run().sessionId).toBe('cccccccc-0000-4000-8000-000000000001')
  })
  it('never continues another sender, and an old unlisted conversation is not resumed', () => {
    say('elso'); run()
    enqueueCodeTask({ project: 'fo', prompt: 'ellenorzes', origin: 'dashboard', requestedBy: 'approvals' })
    expect(run('dddddddd-0000-4000-8000-000000000001').startFresh).toBe(true)
    getDb().prepare('UPDATE code_tasks SET finished_at = finished_at - 3600000').run()
    say('masnap'); expect(claimNextCodeTask('PC')!.startFresh).toBe(true)
  })
  it('an old conversation the executor still lists is continued', () => {
    say('elso'); run()
    getDb().prepare('UPDATE code_tasks SET finished_at = finished_at - 3600000').run()
    recordCodeCandidates('PC', [{ workspacePath: 'C:\\Fo', sessionId: 'bbbbbbbb-0000-4000-8000-000000000001', primary: true, mtime: 1 }])
    say('masnap'); expect(claimNextCodeTask('PC')!.startFresh).toBe(false)
  })
})

describe('the bridge\'s preface is never a title', () => {
  it('the task names the conversation', () => {
    add('fo', 'C:\\Fo', true)
    expect(isPrefaceTitle('[KOD-HID ELOHANG -- ezt a Marveen dashboard fuzte ide, nem a feladat kuldoje irt...')).toBe(true)
    expect(isPrefaceTitle('Javitsd a hibat')).toBe(false)
    enqueueCodeTask({ project: 'fo', prompt: 'Javitsd a hibat\nreszletek', origin: 'api' })
    const t = claimNextCodeTask('PC')!
    getDb().prepare('UPDATE code_tasks SET run_session_id = ? WHERE id = ?').run('eeeeeeee-0000-4000-8000-000000000001', t.id)
    expect(taskTitleForConversation('eeeeeeee-0000-4000-8000-000000000001')).toBe('Javitsd a hibat')
    expect(listCodeSessions()).toHaveLength(1)
  })
})

describe('the screen', () => {
  const read = (p: string) => readFileSync(join(__dirname, '..', '..', 'web', p), 'utf8')
  it('has the new-conversation button, with true words', () => {
    expect(read('index.html')).toContain('id="cbTaskNewBtn"')
    expect(read('app.js')).toContain('newConversation: cbNewConversation()')
    expect(read('lang/hu.js')).not.toContain('<strong>meglévő</strong> sessionjében')
  })
})

describe('#1048: a dashboard conversation that ran in a work tree', () => {
  const tree = 'C:\\Fo\\.worktrees\\code-11112222'
  const sid = 'bbbbbbbb-0000-4000-8000-000000000001'
  const say = (prompt: string) => enqueueCodeTask({ project: 'fo', prompt, origin: 'dashboard', requestedBy: 'dashboard' })
  it('is continued after hours when the executor still lists it, and names the folder to run in', () => {
    add('fo', 'C:\\Fo', true)
    say('elso')
    const first = claimNextCodeTask('PC')!
    getDb().prepare('UPDATE code_tasks SET run_session_id = ?, workspace_path = ? WHERE id = ?').run(sid, tree, first.id)
    completeCodeTaskDetailed(first.id, { ok: true, result: 'ok' })
    getDb().prepare('UPDATE code_tasks SET finished_at = finished_at - 3600000').run()
    recordCodeCandidates('PC', [{ workspacePath: tree, sessionId: sid, primary: true, mtime: 1 }])
    say('masnap')
    const second = claimNextCodeTask('PC')!
    expect(second).toMatchObject({ startFresh: false, sessionId: sid })
    expect(composerContinuationFolder(second)).toBe(tree)
  })
})
