// Contract tests for the VS Code Claude Code bridge.
//
// The failure this suite exists to prevent is a task running in the WRONG
// session: a refactor meant for the trading project landing in Marvin's own
// conversation, or a fresh session being spun up that knows nothing about the
// project. Everything else here (leases, summaries, command parsing) protects
// the second failure mode -- a dispatched task that silently never comes back.

import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  initDatabase, getDb, createApproval, createKanbanCard,
  createOrResetApprovalVerification, resolveApprovalVerification, moveKanbanCard,
} from '../db.js'
import {
  resetCodeBridgeTablesForTests,
  normalizeAlias, aliasFromWorkspacePath,
  upsertCodeSession, listCodeSessions, getCodeSession, deleteCodeSession, resolveProject, pickFallbackSession,
  enqueueCodeTask, claimNextCodeTask, completeCodeTask, heartbeatCodeTask,
  getCodeTask, getCodeTaskByPrefix, listCodeTasks, latestCodeTaskForProject, cancelCodeTask,
  reapExpiredCodeLeases, failOrphanedCodeTasks, matchesExcluded, summarizeResult, formatDuration,
  recordCodeTaskDispatchWorkspace, codeTaskQueueAhead, recordCodeWorkerSeen,
  LEASE_MS, MAX_ATTEMPTS, PROMPT_MAX_CHARS, ORPHAN_GRACE_MS,
  openTopicCardForProject, previousChatForProject, markTopicPending, askingTaskForProject, answerTopicQuestion,
} from '../web/code-bridge-store.js'
import { parseTopicVerdict, parseTopicAnswer } from '../web/code-topic-classifier.js'
import { isRepoWorktreePath, tryHandleCode } from '../web/routes/code.js'
import { PROJECT_ROOT } from '../config.js'
import { Readable } from 'node:stream'
import type http from 'node:http'
import { queueNote, parseCommand, splitProjectAndPrompt, isAllowedChat, chunkMessage, handleCodeCommand, replyForInbound, routeByTopic } from '../web/code-bridge-telegram.js'
import { buildCompletionMessage, shortId } from '../web/code-bridge-notify.js'
import { ol } from '../owner-lang.js'

const MARVIN = { project: 'marvin', workspacePath: 'C:\\ws\\marvin', sessionId: 'aaaaaaaa-0000-4000-8000-000000000001' }
const TRADING = { project: 'tradingbot', workspacePath: 'D:\\Tozsde_telepitesi_mappa', sessionId: 'bbbbbbbb-0000-4000-8000-000000000002' }
const FREE = { project: 'freeberischeaper', workspacePath: 'C:\\ws\\freeber', sessionId: 'cccccccc-0000-4000-8000-000000000003' }

function seedThree(): void {
  upsertCodeSession(MARVIN)
  upsertCodeSession(TRADING)
  upsertCodeSession(FREE)
}

beforeEach(() => {
  initDatabase(':memory:')
  resetCodeBridgeTablesForTests()
})

describe('project aliases', () => {
  it('folds what a phone keyboard produces onto one alias', () => {
    expect(normalizeAlias('  TradingBot ')).toBe('tradingbot')
    expect(normalizeAlias('Trading Bot!')).toBe('tradingbot')
    expect(normalizeAlias('my-proj_2')).toBe('my-proj_2')
  })

  it('derives a default alias from the workspace folder name', () => {
    expect(aliasFromWorkspacePath('d:\\Tozsde_telepitesi_mappa')).toBe('tozsde_telepitesi_mappa')
    expect(aliasFromWorkspacePath('/home/boss/marveen/')).toBe('marveen')
  })
})

describe('session map', () => {
  it('addresses several sessions at once -- there is no single current session', () => {
    seedThree()
    expect(listCodeSessions().map((s) => s.project)).toEqual(['freeberischeaper', 'marvin', 'tradingbot'])
    expect(getCodeSession('tradingbot')!.sessionId).toBe(TRADING.sessionId)
    expect(getCodeSession('marvin')!.sessionId).toBe(MARVIN.sessionId)
  })

  it('resolves a unique prefix but refuses an ambiguous one', () => {
    seedThree()
    upsertCodeSession({ project: 'tradingdesk', workspacePath: 'C:\\ws\\desk', sessionId: 'dddd' })
    const ok = resolveProject('freeb')
    expect('session' in ok && ok.session.project).toBe('freeberischeaper')
    const bad = resolveProject('trading')
    expect('error' in bad).toBe(true)
    if ('error' in bad) expect(bad.candidates).toEqual(['tradingbot', 'tradingdesk'])
  })

  // A tu ALAPBOL feltetlen: a felderites nem irhatja felul. Az EGYETLEN kivetel
  // a `repointStale` engedely, amit a route szamol ki merve (lasd lentebb) --
  // ez a teszt szandekosan NEM adja meg, ezert itt a regi viselkedes az igaz.
  it('discovery refreshes a session id but a PIN is never overwritten', () => {
    upsertCodeSession({ ...TRADING, pinned: true })
    upsertCodeSession(
      { project: 'tradingbot', workspacePath: TRADING.workspacePath, sessionId: 'newer-session', transcriptMtime: 999 },
      { fromDiscovery: true },
    )
    expect(getCodeSession('tradingbot')!.sessionId).toBe(TRADING.sessionId)

    upsertCodeSession({ ...MARVIN, pinned: false })
    upsertCodeSession(
      { project: 'marvin', workspacePath: MARVIN.workspacePath, sessionId: 'newer-session', transcriptMtime: 999 },
      { fromDiscovery: true },
    )
    expect(getCodeSession('marvin')!.sessionId).toBe('newer-session')
  })

  it('discovery never moves an alias onto a different workspace', () => {
    upsertCodeSession(TRADING)
    upsertCodeSession(
      { project: 'tradingbot', workspacePath: 'C:\\somewhere\\else', sessionId: 'other', transcriptMtime: 999 },
      { fromDiscovery: true },
    )
    const row = getCodeSession('tradingbot')!
    expect(row.workspacePath).toBe(TRADING.workspacePath)
    expect(row.sessionId).toBe(TRADING.sessionId)
  })

  it('ignores an out-of-order (older) discovery report', () => {
    upsertCodeSession({ ...MARVIN, transcriptMtime: 500 }, { fromDiscovery: true })
    upsertCodeSession({ ...MARVIN, sessionId: 'stale', transcriptMtime: 100 }, { fromDiscovery: true })
    expect(getCodeSession('marvin')!.sessionId).toBe(MARVIN.sessionId)
  })
})

describe('excluded projects', () => {
  it('matches the fenced-off alias however the owner spelled it', () => {
    expect(matchesExcluded('tozsde_telepitesi_mappa', ['Tozsde_Telepitesi_Mappa'])).toBe(true)
    expect(matchesExcluded('TradingBot', [' tradingbot '])).toBe(true)
    expect(matchesExcluded('tradingbot', ['marvin'])).toBe(false)
    // An empty list must not fence off everything -- that would silently kill
    // the whole bridge on a default install.
    expect(matchesExcluded('tradingbot', [])).toBe(false)
    expect(matchesExcluded('', ['tradingbot'])).toBe(false)
  })
})

describe('dispatch routing', () => {
  it('a task claimed for one project carries THAT project session, never another', () => {
    seedThree()
    const queued = enqueueCodeTask({ project: 'tradingbot', prompt: 'fix the SL rounding' })
    expect('task' in queued).toBe(true)
    const claimed = claimNextCodeTask('win-host')!
    expect(claimed.project).toBe('tradingbot')
    expect(claimed.sessionId).toBe(TRADING.sessionId)
    expect(claimed.workspacePath).toBe(TRADING.workspacePath)
    expect(claimed.status).toBe('running')
  })

  it('serves the queue in order, one claim at a time', () => {
    seedThree()
    enqueueCodeTask({ project: 'marvin', prompt: 'first' })
    enqueueCodeTask({ project: 'freeberischeaper', prompt: 'second' })
    expect(claimNextCodeTask('w')!.project).toBe('marvin')
    expect(claimNextCodeTask('w')!.project).toBe('freeberischeaper')
    expect(claimNextCodeTask('w')).toBeNull()
  })

  // Kanban #236: a kod-hid NE utasitsa el a feladatot pusztan azert, mert nincs a
  // cel-repora kituzott VS Code ablak. Ha van elerheto session, arra esik vissza,
  // es a claim-idoben hozzafuzott elohang routolja a munkat -- de a KETERTELMU
  // nevet tovabbra sem talalja ki (az valodi hiba), es ha SEMMI sincs regisztralva,
  // azt megmondja (a nulla ott "nem latok oda", nem "van hova kuldeni").
  describe('unpinned dispatch (#236)', () => {
    it('routes to an available session instead of refusing when nothing is pinned to the target', () => {
      seedThree()
      const out = enqueueCodeTask({ project: 'nosuchthing', prompt: 'do it' })
      expect('error' in out).toBe(false)
      if (!('error' in out)) {
        expect(out.task.status).toBe('queued')
        // A tarolt projekt VALODI, claimelheto sessionre mutat (a claim
        // getCodeSession(task.project)-et var), kulonben a feladat sosem indulna el.
        expect(getCodeSession(out.task.project)).not.toBeNull()
        expect(out.warning?.key).toBe('cb.warn.project_not_pinned')
        expect(out.warning?.params['project']).toBe('nosuchthing')
      }
    })

    it('the fallback task is actually claimable end-to-end (nem csak nem-hiba)', () => {
      seedThree()
      const out = enqueueCodeTask({ project: 'nosuchthing', prompt: 'do it' })
      expect('error' in out).toBe(false)
      const claimed = claimNextCodeTask('worker-1')
      expect(claimed).not.toBeNull()
      expect(claimed!.status).toBe('running')
      expect(claimed!.workspacePath).toBeTruthy()
    })

    it('still refuses when NOTHING is registered -- that is a real error, not a routing choice', () => {
      const out = enqueueCodeTask({ project: 'marvin', prompt: 'do it' })
      expect('error' in out).toBe(true)
      if ('error' in out) expect(out.errorKey).toBe('cb.err.no_sessions_registered')
    })

    it('still refuses an AMBIGUOUS name instead of guessing (#236 does not weaken this)', () => {
      seedThree()
      upsertCodeSession({ project: 'tradingdesk', workspacePath: 'C:\\ws\\desk', sessionId: 'dddddddd-0000-4000-8000-000000000004' })
      const out = enqueueCodeTask({ project: 'trading', prompt: 'do it' })
      expect('error' in out).toBe(true)
      if ('error' in out) expect(out.errorKey).toBe('cb.err.ambiguous_project')
    })

    it('pickFallbackSession returns a real session when any exist, null when none', () => {
      expect(pickFallbackSession()).toBeNull()
      seedThree()
      const s = pickFallbackSession()
      expect(s).not.toBeNull()
      expect(getCodeSession(s!.project)).not.toBeNull()
    })
  })

  describe('side-aware fallback (Boss, 2026-10-02)', () => {
    const WSL = { project: 'marveen', workspacePath: '\\\\wsl.localhost\\Ubuntu\\home\\boss\\marveen', sessionId: 'dddddddd-0000-4000-8000-000000000004' }
    const WIN = { project: 'tozsde', workspacePath: 'f:\\Marveen\\Tozsde', sessionId: 'eeeeeeee-0000-4000-8000-000000000005' }
    const failLimit = (project: string, finishedAt: number): void => {
      getDb().prepare(
        `INSERT INTO code_tasks (id, project, prompt, status, origin, created_at, finished_at, error, result) VALUES (?, ?, 'x', 'error', 'workbench', ?, ?, ?, ?)`,
      ).run(`t-${project}-${finishedAt}`, project, finishedAt - 1000, finishedAt, "Claude Code reported an error: You've hit your weekly limit", "You've hit your weekly limit")
    }

    it('prefers the WSL-side session by default, even when the Windows one was active more recently', () => {
      upsertCodeSession({ ...WSL, transcriptMtime: 1000 })
      upsertCodeSession({ ...WIN, transcriptMtime: 9000 })
      expect(pickFallbackSession()!.project).toBe('marveen')
      expect(pickFallbackSession('windows')!.project).toBe('tozsde')
    })

    it('a session whose newest task hit the usage limit goes behind a working one', () => {
      upsertCodeSession({ ...WSL, transcriptMtime: 1000 })
      upsertCodeSession({ ...WIN, transcriptMtime: 9000 })
      failLimit('marveen', Date.now() - 60_000)
      expect(pickFallbackSession('wsl')!.project).toBe('tozsde')
    })

    it('the chat switch overrides the project\'s own session', () => {
      upsertCodeSession(WSL)
      upsertCodeSession(WIN)
      const out = enqueueCodeTask({ project: 'tozsde', prompt: 'do it', side: 'wsl' })
      expect('error' in out).toBe(false)
      if (!('error' in out)) expect(out.task.project).toBe('marveen')
      const back = enqueueCodeTask({ project: 'marveen', prompt: 'do it', side: 'windows' })
      if (!('error' in back)) expect(back.task.project).toBe('tozsde')
    })
  })

  it('refuses an empty or oversized prompt', () => {
    seedThree()
    expect('error' in enqueueCodeTask({ project: 'marvin', prompt: '   ' })).toBe(true)
    expect('error' in enqueueCodeTask({ project: 'marvin', prompt: 'x'.repeat(PROMPT_MAX_CHARS + 1) })).toBe(true)
  })

  it('stamps the session at CLAIM time, so a repin between queue and start wins', () => {
    seedThree()
    enqueueCodeTask({ project: 'tradingbot', prompt: 'later' })
    upsertCodeSession({ ...TRADING, sessionId: 'repinned-session', pinned: true })
    expect(claimNextCodeTask('w')!.sessionId).toBe('repinned-session')
  })

  it('fails a task loudly when its project lost its mapping -- but only after the grace period', () => {
    seedThree()
    const q = enqueueCodeTask({ project: 'marvin', prompt: 'orphan me' })
    const id = 'task' in q ? q.task.id : ''
    deleteCodeSession('marvin')

    // No worker can run it, but it is not failed on the spot: discovery
    // re-registers sessions every 60s and a restart must not kill the queue.
    expect(claimNextCodeTask('w')).toBeNull()
    expect(getCodeTask(id)!.status).toBe('queued')
    expect(failOrphanedCodeTasks(Date.now())).toHaveLength(0)

    const failed = failOrphanedCodeTasks(Date.now() + ORPHAN_GRACE_MS + 1000)
    expect(failed.map((t) => t.id)).toEqual([id])
    const after = getCodeTask(id)!
    expect(after.status).toBe('error')
    expect(after.error).toMatch(/no registered session/)
  })

  it('never hands out a second task for a session that is already running', () => {
    seedThree()
    enqueueCodeTask({ project: 'marvin', prompt: 'first' })
    enqueueCodeTask({ project: 'marvin', prompt: 'second' })
    enqueueCodeTask({ project: 'tradingbot', prompt: 'other project' })

    const first = claimNextCodeTask('w1')!
    expect(first.prompt).toBe('first')
    // A second worker asking now must NOT get marvin's next task -- two
    // `--resume` runs on one session would interleave in the same transcript.
    expect(claimNextCodeTask('w2')!.project).toBe('tradingbot')
    expect(claimNextCodeTask('w3')).toBeNull()

    completeCodeTask(first.id, { ok: true, result: 'done' })
    expect(claimNextCodeTask('w1')!.prompt).toBe('second')
  })

  it('the Telegram receipt says a task is running ahead (id + age) and how many wait (Boss TG 2409)', () => {
    seedThree()
    const first = enqueueCodeTask({ project: 'marvin', prompt: 'first' })
    const second = enqueueCodeTask({ project: 'marvin', prompt: 'second' })
    const third = enqueueCodeTask({ project: 'marvin', prompt: 'third' })
    const elsewhere = enqueueCodeTask({ project: 'tradingbot', prompt: 'other project' })
    if ('error' in first || 'error' in second || 'error' in third || 'error' in elsewhere) throw new Error('enqueue failed')
    // The head of the queue, nothing running: there is no wait to explain.
    expect(queueNote(first.task.id)).toBe('')
    expect(codeTaskQueueAhead(third.task.id)!.ahead).toBe(2)
    const run = claimNextCodeTask('w1')!
    expect(run.id).toBe(first.task.id)
    expect(queueNote(second.task.id)).toContain(shortId(first.task.id))
    expect(codeTaskQueueAhead(second.task.id)).toMatchObject({ ahead: 0, busyElsewhere: null })
    const thirdNote = queueNote(third.task.id)
    expect(thirdNote).toContain(shortId(first.task.id))
    expect(thirdNote).toContain(ol('Elotted meg 1 varakozik.', '1 more waiting ahead of yours.'))
    // Another project's queue is not this one's, and a claimed task waits for nothing.
    expect(queueNote(elsewhere.task.id)).toBe('')
    expect(queueNote(first.task.id)).toBe('')
  })

  it('tasks enqueued in the same millisecond keep their order: the head is never told one waits ahead of it', () => {
    seedThree()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    try {
      const ids = ['a', 'b', 'c'].map((prompt) => {
        const out = enqueueCodeTask({ project: 'marvin', prompt })
        if ('error' in out) throw new Error(out.error)
        return out.task.id
      })
      expect(new Set(ids.map((id) => getCodeTask(id)!.createdAt)).size).toBe(1)
      expect(queueNote(ids[0]!)).toBe('')
      expect(ids.map((id) => codeTaskQueueAhead(id)!.ahead)).toEqual([0, 1, 2])
      expect(claimNextCodeTask('w1')!.id).toBe(ids[0])
    } finally {
      clock.mockRestore()
    }
  })

  it('names the other project when the only live worker is busy with it, and stays quiet when a worker is free', () => {
    seedThree()
    const now = Date.now()
    const other = enqueueCodeTask({ project: 'tradingbot', prompt: 'long refactor' })
    if ('error' in other) throw new Error(other.error)
    expect(claimNextCodeTask('w1', now)!.id).toBe(other.task.id)
    const mine = enqueueCodeTask({ project: 'marvin', prompt: 'dolgozol?', origin: 'telegram' })
    if ('error' in mine) throw new Error(mine.error)
    // No live worker known: a stopped worker is not "busy with another project".
    expect(queueNote(mine.task.id, now)).toBe('')
    recordCodeWorkerSeen('w1', 'claim', undefined, now)
    const note = queueNote(mine.task.id, now)
    expect(note).toContain('tradingbot')
    expect(note).toContain(shortId(other.task.id))
    // A second live worker takes it at once.
    recordCodeWorkerSeen('w2', 'claim', undefined, now)
    expect(queueNote(mine.task.id, now)).toBe('')
  })

  it('an unmappable task does not block the runnable ones behind it', () => {
    seedThree()
    enqueueCodeTask({ project: 'marvin', prompt: 'orphan me' })
    enqueueCodeTask({ project: 'tradingbot', prompt: 'still runnable' })
    deleteCodeSession('marvin')
    const claimed = claimNextCodeTask('w')
    expect(claimed?.project).toBe('tradingbot')
  })
})

// Kartya 032aa826: a Marvin VS Code dispatch ne az AKTUALIS (felderites altal
// talalt, akar a tulaj altal eppen kezzel hasznalt) fulbe irjon cimzes nelkul --
// csak egy bizonyitottan Marvin-sajat beszelgetest hasznaljon ujra.
describe('friss beszelgetes cimzes nelkuli dispatchnal (kartya 032aa826)', () => {
  it('cimzes nelkuli feladat friss beszelgetest kap, ha a projektnek nincs meg Marvin-sajat sora', () => {
    seedThree()
    enqueueCodeTask({ project: 'marvin', prompt: 'valami' })
    const claimed = claimNextCodeTask('w')!
    expect(claimed.startFresh).toBe(true)
    // A runIn meg mindig a felderites altal latott sessiont hordozza -- ezt a
    // workernek kell figyelmen kivul hagynia, ha startFresh igaz (lasd
    // marvin-code-worker.ps1 Invoke-CodeTask).
    expect(claimed.sessionId).toBe(MARVIN.sessionId)
  })

  it('a cimzett (target) ful ERŐSEBB -- explicit cimzesnel sose friss', () => {
    seedThree()
    const uuid = 'eeeeeeee-0000-4000-8000-000000000099'
    const out = enqueueCodeTask({ project: 'marvin', prompt: 'valami', sessionId: uuid })
    expect('task' in out).toBe(true)
    const claimed = claimNextCodeTask('w')!
    expect(claimed.targetSessionId).toBe(uuid)
    expect(claimed.startFresh).toBe(false)
    expect(claimed.sessionId).toBe(uuid)
  })

  // ATIRVA (kartya 2741d289, #252, 2026-09-11): ez a teszt eddig azt rogzitette,
  // hogy a `marvinOwned` jeloles ONMAGABAN eleg az ujrahasznalashoz. Boss ezt
  // felulirta (Telegram, uzenet 821): az ujrahasznalas hatarat a KANBAN KARTYA
  // AZONOSITOJA adja, es ha a feladat egyetlen kartyat sem nevez meg, akkor
  // MINDIG uj beszelgetes indul. A jeloles tovabbra is szamit -- csak mar nem
  // helyettesiti a temat.
  it('kartya NELKUL a Marvin-sajat sor SEM hasznalodik ujra: friss szal indul (#252)', () => {
    seedThree()
    upsertCodeSession({ ...MARVIN, marvinOwned: true })
    expect(getCodeSession('marvin')!.marvinOwned).toBe(true)
    enqueueCodeTask({ project: 'marvin', prompt: 'valami' })
    const claimed = claimNextCodeTask('w')!
    expect(claimed.cardRef).toBe(null)
    expect(claimed.startFresh).toBe(true)
    // A runIn tovabbra is a projekt sorat hordozza -- startFresh mellett a
    // worker figyelmen kivul hagyja (marvin-code-worker.ps1 Invoke-CodeTask).
    expect(claimed.sessionId).toBe(MARVIN.sessionId)
  })

  // ATIRVA (kartya f0745809, 2026-09-10): ez a teszt eddig azt rogzitette, hogy
  // a jeloles egy MASIK beszelgetesre atallo upsertet is tulel -- "ugyanaz a
  // mintazat mint a pinned-nel". A `pinned` viszont a MAPPARA vonatkozik, a
  // `marvinOwned` pedig EGY BESZELGETESRE ("ezt a fult Marvin maga nyitotta"),
  // ezert a ket mintazat nem ugyanaz. Az oroklodes ket valodi hibat okozott:
  // a felderites atvitte a jelolest a tulaj sajat kezzel hasznalt fulere, amitol
  // (a) a "dolgozik" zold jelzes kigyulladt ra, es (b) a `claimNextCodeTask`
  // RESUME-elt volna bele friss szal helyett -- pont amit a 032aa826 kizart.
  it('a marvinOwned jelzes NEM megy at egy masik beszelgetesre allo upsertre', () => {
    seedThree()
    upsertCodeSession({ ...MARVIN, marvinOwned: true })
    upsertCodeSession({ project: 'marvin', workspacePath: MARVIN.workspacePath, sessionId: 'later-session' })
    expect(getCodeSession('marvin')!.sessionId).toBe('later-session')
    expect(getCodeSession('marvin')!.marvinOwned).toBe(false)
  })

  it('a marvinOwned jelzes UGYANARRA a beszelgetesre viszont megmarad', () => {
    seedThree()
    upsertCodeSession({ ...MARVIN, marvinOwned: true })
    upsertCodeSession({ project: 'marvin', workspacePath: MARVIN.workspacePath, sessionId: MARVIN.sessionId })
    expect(getCodeSession('marvin')!.marvinOwned).toBe(true)
  })

  // #427 (Boss, 2026-09-27): a Jovahagyasokbol kiadott ellenorzes/javitas
  // (startFresh:true) MINDIG uj beszelgetest kap -- a kartya-alapu
  // tema-folytatast is felulirja, hogy az ellenor ne lassa a fejleszto korabbi
  // chatjet.
  it('#427: startFresh:true a kartya-alapu tema-folytatast is FELULIRJA -> friss szal', () => {
    seedThree()
    createKanbanCard({ id: 'deadbeef', title: 'Ellenorizendo munka', status: 'waiting' })
    // Korabbi feladat ezen a kartyan, a projekt bekotott (latszo) sessionjeben,
    // lezarva -> ez lenne a tema-folytatas alanya.
    const prior = enqueueCodeTask({ project: 'marvin', prompt: 'munka a deadbeef kartyan', sessionId: MARVIN.sessionId })
    expect('task' in prior).toBe(true)
    const pc = claimNextCodeTask('w')!
    completeCodeTask(pc.id, { ok: true, result: 'kesz' })

    // BASELINE: ugyanaz a kartya, startFresh NELKUL -> tema-folytatas (nem friss).
    enqueueCodeTask({ project: 'marvin', prompt: 'ellenorzes a deadbeef kartyan' })
    const base = claimNextCodeTask('w')!
    expect(base.startFresh).toBe(false)
    expect(base.sessionId).toBe(MARVIN.sessionId)
    completeCodeTask(base.id, { ok: true, result: 'x' })

    // #427: ugyanaz a kartya, DE startFresh:true -> a folytatast felulirja.
    enqueueCodeTask({ project: 'marvin', prompt: 'ellenorzes a deadbeef kartyan', startFresh: true })
    const fresh = claimNextCodeTask('w')!
    expect(fresh.startFresh).toBe(true)
  })

  // #598 (Boss TG 3272): a plain Telegram "folytasd" names no card, so it used to open a fresh chat that lost the context.
  describe('#598: kartya nelkuli Telegram uzenet a nyitott munka chatjeben folytatodik', () => {
    function priorRun(status: 'in_progress' | 'waiting'): void {
      seedThree()
      createKanbanCard({ id: 'cafe1234', title: 'Nyitott munka', status })
      enqueueCodeTask({ project: 'marvin', prompt: 'munka a cafe1234 kartyan', sessionId: MARVIN.sessionId })
      const pc = claimNextCodeTask('w')!
      completeCodeTask(pc.id, { ok: true, result: 'resz kesz' })
    }

    it('nyitott (in_progress) kartya: a "folytasd" ugyanabba a szalba megy, es orokli a kartyat', () => {
      priorRun('in_progress')
      enqueueCodeTask({ project: 'marvin', prompt: 'folytasd a munkat', origin: 'telegram' })
      const c = claimNextCodeTask('w')!
      expect(c.startFresh).toBe(false)
      expect(c.sessionId).toBe(MARVIN.sessionId)
      expect(c.cardRef).toBe('cafe1234')
    })

    it('kesz (waiting) kartya: nincs mit folytatni -> friss szal', () => {
      priorRun('waiting')
      enqueueCodeTask({ project: 'marvin', prompt: 'folytasd a munkat', origin: 'telegram' })
      const c = claimNextCodeTask('w')!
      expect(c.startFresh).toBe(true)
      expect(c.cardRef).toBe(null)
    })

    it('nem Telegram eredetu, kartya nelkuli feladat tovabbra is friss szal', () => {
      priorRun('in_progress')
      enqueueCodeTask({ project: 'marvin', prompt: 'valami mas', origin: 'api' })
      const c = claimNextCodeTask('w')!
      expect(c.startFresh).toBe(true)
    })

    // Boss TG 3278 (C): the AI classifies the message first.
    async function pendingTask(): Promise<{ id: string; card: NonNullable<ReturnType<typeof openTopicCardForProject>> }> {
      priorRun('in_progress')
      const out = enqueueCodeTask({ project: 'marvin', prompt: 'masik dolog', origin: 'telegram' })
      const id = ('task' in out ? out.task : null)!.id
      const card = openTopicCardForProject('marvin', id)!
      markTopicPending(id)
      return { id, card }
    }

    it('pending: a claim kihagyja, amig az osztalyozo nem dontott', async () => {
      await pendingTask()
      expect(claimNextCodeTask('w')).toBe(null)
    })

    it('related: a nyitott kartya chatjeben folytatodik', async () => {
      const { id, card } = await pendingTask()
      const v = await routeByTopic(id, 'folytasd', 'c1', card, async () => 'related', async () => {})
      expect(v).toBe('related')
      const c = claimNextCodeTask('w')!
      expect(c.cardRef).toBe('cafe1234')
      expect(c.startFresh).toBe(false)
      expect(c.sessionId).toBe(MARVIN.sessionId)
    })

    it('osztalyozo hiba: biztonsagos alapertek, related', async () => {
      const { id, card } = await pendingTask()
      const v = await routeByTopic(id, 'x', 'c1', card, async () => { throw new Error('boom') }, async () => {})
      expect(v).toBe('related')
      expect(claimNextCodeTask('w')!.cardRef).toBe('cafe1234')
    })

    it('unrelated: held es Bossnak szol; a kartya kesz utan friss chatben indul', async () => {
      const { id, card } = await pendingTask()
      const sent: string[] = []
      await routeByTopic(id, 'masik dolog', 'c1', card, async () => 'unrelated', async (_c, t) => { sent.push(t) })
      expect(sent.length).toBe(1)
      expect(claimNextCodeTask('w')).toBe(null)
      moveKanbanCard('cafe1234', 'waiting', 0)
      const c = claimNextCodeTask('w')!
      expect(c.id).toBe(id)
      expect(c.cardRef).toBe(null)
      expect(c.startFresh).toBe(true)
    })

    it('elakadt pending: 5 perc utan a regi viselkedes (folytatas)', async () => {
      await pendingTask()
      const c = claimNextCodeTask('w', Date.now() + 6 * 60 * 1000)!
      expect(c.cardRef).toBe('cafe1234')
    })

    // #602: no open card, but the project just had a finished Telegram chat.
    function finishedTelegramChat(): string {
      seedThree()
      createKanbanCard({ id: 'cafe1234', title: 'Kesz munka', status: 'waiting' })
      const o = enqueueCodeTask({ project: 'marvin', prompt: 'javasolj fazisokat', origin: 'telegram', sessionId: MARVIN.sessionId })
      const t = claimNextCodeTask('w')!
      completeCodeTask(t.id, { ok: true, result: 'A) a tovabbi fazisok' })
      return ('task' in o ? o.task : t).id
    }

    it('#602: kartya nelkul, de friss elozo chat van -> jelolt, a related ugyanabban a sessionben folytatodik', async () => {
      finishedTelegramChat()
      const out = enqueueCodeTask({ project: 'marvin', prompt: 'Jo, csinald meg mindet', origin: 'telegram' })
      const id = ('task' in out ? out.task : null)!.id
      expect(openTopicCardForProject('marvin', id)).toBe(null)
      const prev = previousChatForProject('marvin', id)!
      expect(prev.chatSessionId).toBeTruthy()
      markTopicPending(id)
      expect(claimNextCodeTask('w')).toBe(null)
      expect(await routeByTopic(id, 'Jo', 'c1', prev, async () => 'related', async () => {})).toBe('related')
      const c = claimNextCodeTask('w')!
      expect(c.id).toBe(id)
      expect(c.sessionId).toBe(prev.chatSessionId)
      expect(c.startFresh).toBe(false)
    })

    it('#602: unrelated -> friss chat, nincs ertesites', async () => {
      finishedTelegramChat()
      const out = enqueueCodeTask({ project: 'marvin', prompt: 'egeszen mas', origin: 'telegram' })
      const id = ('task' in out ? out.task : null)!.id
      const prev = previousChatForProject('marvin', id)!
      markTopicPending(id)
      const sent: string[] = []
      await routeByTopic(id, 'x', 'c1', prev, async () => 'unrelated', async (_c, t) => { sent.push(t) })
      expect(sent.length).toBe(0)
      const c = claimNextCodeTask('w')!
      expect(c.startFresh).toBe(true)
    })

    it('#602: bizonytalan -> megkerdezi Bosst, a valasz (1) a regi sessionben folytatja', async () => {
      finishedTelegramChat()
      const out = enqueueCodeTask({ project: 'marvin', prompt: 'hmm', origin: 'telegram' })
      const id = ('task' in out ? out.task : null)!.id
      const prev = previousChatForProject('marvin', id)!
      markTopicPending(id)
      const sent: string[] = []
      expect(await routeByTopic(id, 'hmm', 'c1', prev, async () => 'unsure', async (_c, t) => { sent.push(t) })).toBe('unsure')
      expect(sent.length).toBe(1)
      expect(sent[0]).toContain('1 =')
      expect(claimNextCodeTask('w')).toBe(null)
      expect(askingTaskForProject('marvin')).toBe(id)
      expect(parseTopicAnswer('1')).toBe('related')
      expect(parseTopicAnswer('Új téma')).toBe('unrelated')
      expect(parseTopicAnswer('talan')).toBe(null)
      expect(answerTopicQuestion(id, 'related')).toBe(true)
      const c = claimNextCodeTask('w')!
      expect(c.sessionId).toBe(prev.chatSessionId)
    })

    it('#602: valasz nelkul 15 perc utan a biztonsagos alapertek', async () => {
      finishedTelegramChat()
      const out = enqueueCodeTask({ project: 'marvin', prompt: 'hmm', origin: 'telegram' })
      const id = ('task' in out ? out.task : null)!.id
      markTopicPending(id)
      await routeByTopic(id, 'hmm', 'c1', previousChatForProject('marvin', id)!, async () => 'unsure', async () => {})
      const c = claimNextCodeTask('w', Date.now() + 16 * 60 * 1000)!
      expect(c.id).toBe(id)
      // The safe default is "continue": the previous chat, not a fresh empty one.
      expect(c.sessionId).toBe(previousChatForProject('marvin', id)!.chatSessionId)
      expect(c.startFresh).toBe(false)
    })

    it('#602: elakadt pending (nincs nyitott kartya) 5 perc utan az elozo chatben folytatodik', () => {
      finishedTelegramChat()
      const out = enqueueCodeTask({ project: 'marvin', prompt: 'Jo, csinald meg mindet', origin: 'telegram' })
      const id = ('task' in out ? out.task : null)!.id
      const prev = previousChatForProject('marvin', id)!
      markTopicPending(id)
      const c = claimNextCodeTask('w', Date.now() + 6 * 60 * 1000)!
      expect(c.id).toBe(id)
      expect(c.sessionId).toBe(prev.chatSessionId)
      expect(c.startFresh).toBe(false)
    })

    it('#602: 6 oran tuli elozo chat nem jelolt', () => {
      finishedTelegramChat()
      const out = enqueueCodeTask({ project: 'marvin', prompt: 'x', origin: 'telegram' })
      const id = ('task' in out ? out.task : null)!.id
      expect(previousChatForProject('marvin', id, Date.now() + 7 * 3600 * 1000)).toBe(null)
    })

    it('az osztalyozo valasz-parsere tolerans, de szigoru', () => {
      expect(parseTopicVerdict('{"related":true}')).toBe('related')
      expect(parseTopicVerdict('```json\n{"related": false}\n```')).toBe('unrelated')
      expect(parseTopicVerdict('talan')).toBe(null)
      expect(parseTopicVerdict(null)).toBe(null)
    })
  })

  it('#427: startFresh cimzett (target) fulnel NEM ertelmezett -- a cimzes eros', () => {
    seedThree()
    const out = enqueueCodeTask({ project: 'marvin', prompt: 'valami', sessionId: MARVIN.sessionId, startFresh: true })
    expect('task' in out).toBe(true)
    const claimed = claimNextCodeTask('w')!
    expect(claimed.targetSessionId).toBe(MARVIN.sessionId)
    expect(claimed.startFresh).toBe(false)
  })
})

describe('lease / liveness', () => {
  it('re-queues a task whose worker stopped heartbeating', () => {
    seedThree()
    enqueueCodeTask({ project: 'marvin', prompt: 'long one' })
    const claimed = claimNextCodeTask('w', 1000)!
    const { requeued, failed } = reapExpiredCodeLeases(1000 + LEASE_MS + 1)
    expect(requeued).toEqual([claimed.id])
    expect(failed).toHaveLength(0)
    expect(getCodeTask(claimed.id)!.status).toBe('queued')
  })

  it('a heartbeat keeps the lease alive', () => {
    seedThree()
    enqueueCodeTask({ project: 'marvin', prompt: 'long one' })
    const claimed = claimNextCodeTask('w', 1000)!
    expect(heartbeatCodeTask(claimed.id, 'w', 1000 + LEASE_MS - 10)).toBe(true)
    expect(reapExpiredCodeLeases(1000 + LEASE_MS + 1).requeued).toEqual([])
  })

  it('a heartbeat from a DIFFERENT host is refused', () => {
    seedThree()
    enqueueCodeTask({ project: 'marvin', prompt: 'x' })
    const claimed = claimNextCodeTask('host-a')!
    expect(heartbeatCodeTask(claimed.id, 'host-b')).toBe(false)
  })

  it('gives up after MAX_ATTEMPTS instead of looping forever', () => {
    seedThree()
    enqueueCodeTask({ project: 'marvin', prompt: 'poison' })
    let t = 1000
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      claimNextCodeTask('w', t)
      const reaped = reapExpiredCodeLeases(t + LEASE_MS + 1)
      t += LEASE_MS + 2
      if (i === MAX_ATTEMPTS - 1) {
        expect(reaped.failed).toHaveLength(1)
        expect(reaped.failed[0]!.status).toBe('error')
      }
    }
  })
})

describe('results', () => {
  it('records the result and derives a summary without calling a model', () => {
    seedThree()
    enqueueCodeTask({ project: 'tradingbot', prompt: 'what is the codeword' })
    const claimed = claimNextCodeTask('w')!
    const done = completeCodeTask(claimed.id, { ok: true, result: 'TRADING-BRAVO-42', durationMs: 8099, numTurns: 1, costUsd: 0.0034 })!
    expect(done.status).toBe('done')
    expect(done.summary).toBe('TRADING-BRAVO-42')
    expect(latestCodeTaskForProject('tradingbot')!.id).toBe(claimed.id)
  })

  it('an error result keeps the message and marks the task failed', () => {
    seedThree()
    enqueueCodeTask({ project: 'marvin', prompt: 'boom' })
    const claimed = claimNextCodeTask('w')!
    const failed = completeCodeTask(claimed.id, { ok: false, error: 'claude.exe produced no output (exit 1)' })!
    expect(failed.status).toBe('error')
    expect(failed.error).toMatch(/exit 1/)
  })

  it('finds a task by the short id the notification shows', () => {
    seedThree()
    const q = enqueueCodeTask({ project: 'marvin', prompt: 'x' })
    const id = 'task' in q ? q.task.id : ''
    expect(getCodeTaskByPrefix(id.slice(0, 8))!.id).toBe(id)
    expect(getCodeTaskByPrefix('zzzz')).toBeNull()
  })

  it('cancels a queued task but never claims a cancelled one', () => {
    seedThree()
    const q = enqueueCodeTask({ project: 'marvin', prompt: 'nevermind' })
    const id = 'task' in q ? q.task.id : ''
    expect(cancelCodeTask(id)!.status).toBe('cancelled')
    expect(claimNextCodeTask('w')).toBeNull()
  })

  it('lists per project', () => {
    seedThree()
    enqueueCodeTask({ project: 'marvin', prompt: 'a' })
    enqueueCodeTask({ project: 'tradingbot', prompt: 'b' })
    expect(listCodeTasks({ project: 'tradingbot' })).toHaveLength(1)
    expect(listCodeTasks({})).toHaveLength(2)
  })
})

describe('summarizeResult', () => {
  it('prefers the closing lines -- a run ends with its conclusion', () => {
    const text = ['Let me look at the file.', 'Reading src/app.ts...', 'Fixed the off-by-one in the loop bound.'].join('\n')
    expect(summarizeResult(text)).toContain('off-by-one')
  })

  it('strips markdown scaffolding so the line reads as a sentence', () => {
    expect(summarizeResult('## Done\n- fixed it')).not.toContain('#')
    expect(summarizeResult('## Done\n- fixed it')).not.toContain('- ')
  })

  it('never returns an empty string', () => {
    expect(summarizeResult('   \n\n  ')).toBe('(empty result)')
  })

  it('caps the length', () => {
    expect(summarizeResult('y'.repeat(5000)).length).toBeLessThanOrEqual(280)
  })
})

describe('telegram command surface', () => {
  it('parses a group-suffixed command', () => {
    expect(parseCommand('/code@MarvinCodeBot tradingbot fix it')).toEqual({ command: 'code', args: 'tradingbot fix it' })
    expect(parseCommand('hello')).toBeNull()
  })

  it('splits project from prompt and passes the prompt through verbatim', () => {
    const split = splitProjectAndPrompt('tradingbot  fix   the   SL  rounding')
    expect(split).toEqual({ project: 'tradingbot', tab: null, prompt: 'fix   the   SL  rounding' })
    expect(splitProjectAndPrompt('tradingbot')).toBeNull()
  })

  // A ful-cimzes a projekt UTAN all. A ket hatareset szandekos:
  //  - `#152 kartya` egy VALODI feladat kezdete, nem cimzes (nem hexa/rovid),
  //  - ful-azonosito UTAN kell feladat is, kulonben nincs mit vegrehajtani.
  it('reads an optional #tab id after the project, and only when it looks like one', () => {
    expect(splitProjectAndPrompt('tradingbot #3cfe9212 nezd meg a stopot')).toEqual({
      project: 'tradingbot', tab: '3cfe9212', prompt: 'nezd meg a stopot',
    })
    expect(splitProjectAndPrompt('tradingbot #152 kartya lezarasa')).toEqual({
      project: 'tradingbot', tab: null, prompt: '#152 kartya lezarasa',
    })
    expect(splitProjectAndPrompt('tradingbot #3cfe9212')).toBeNull()
  })

  it('only the allowlisted chat may command a bot that can run code', () => {
    expect(isAllowedChat('123', ['123', '456'], null)).toBe(true)
    expect(isAllowedChat('999', ['123'], '999')).toBe(false)
    expect(isAllowedChat('999', [], '999')).toBe(true)
    expect(isAllowedChat('999', [], null)).toBe(false)
  })

  it('splits a long result instead of truncating it', () => {
    const parts = chunkMessage('x'.repeat(9000), 3800)
    expect(parts.length).toBe(3)
    expect(parts.join('').length).toBe(9000)
  })

  it('never reports a finished task as cancelled', () => {
    seedThree()
    const q = enqueueCodeTask({ project: 'tradingbot', prompt: 'x' })
    const id = 'task' in q ? q.task.id : ''
    const claimed = claimNextCodeTask('w')!
    completeCodeTask(claimed.id, { ok: true, result: 'ready' })

    const answer = handleCodeCommand({ command: 'cancel', args: shortId(id) }, '1', 'owner')!
    expect(answer).not.toMatch(/Torolve/)
    expect(answer).toMatch(/lezarult/)
    expect(getCodeTask(id)!.status).toBe('done')
  })

  it('finds a project in /status however it was typed', () => {
    seedThree()
    enqueueCodeTask({ project: 'tradingbot', prompt: 'running long' })
    claimNextCodeTask('w')
    expect(handleCodeCommand({ command: 'status', args: 'TradingBot' }, '1', 'owner')).toMatch(/tradingbot/)
    expect(handleCodeCommand({ command: 'status', args: 'trading' }, '1', 'owner')).toMatch(/tradingbot/)
  })

  it('says nothing at all to a command that is not ours', () => {
    expect(handleCodeCommand({ command: 'kanban', args: '' }, '1', 'owner')).toBeNull()
  })

  // Boss, 2026-09-18 ("a vscode nal telegramot hasznalok. Telegrammon irjon
  // vissza..."): in its OWN private chat the bot must never sit silent on
  // something it cannot act on; in a group it must, or it doubles Marvin's bot.
  describe('replyForInbound', () => {
    // Boss, 2026-09-24 ("kiadtam neki egy parancsot, es nem csinalja"): a plain
    // sentence in the bot's own chat is a TASK, not a reason to print the help.
    it('a plain message with no project yet says so, never silently drops it', () => {
      const r = replyForInbound('szia', '1', 'owner', true)
      expect(r).toMatch(/nincs regisztralt projekt/)
      expect(listCodeTasks({}).length).toBe(0)
    })

    it('a plain message goes to the single PINNED project as a task', () => {
      seedThree()
      upsertCodeSession({ ...TRADING, pinned: true })
      // Boss (TG 3172/3176): an accepted message draws NO "Atadva" hand-over talk. #942: it does draw a
      // short "Megkaptam" receipt, so the owner can see the message arrived.
      expect(replyForInbound('javitsd a kerekitest', '1', 'owner', true)).toMatch(/Megkaptam/)
      const tasks = listCodeTasks({})
      expect(tasks).toHaveLength(1)
      expect(tasks[0]!.project).toBe('tradingbot')
      expect(tasks[0]!.prompt).toBe('javitsd a kerekitest')
    })

    it('a plain message with one project and no pin goes to that project', () => {
      upsertCodeSession(MARVIN)
      expect(replyForInbound('nezd at', '1', 'owner', true)).toMatch(/Megkaptam/)
      expect(listCodeTasks({})).toHaveLength(1)
    })

    // #942 (Boss, Telegram, 2026-11-20: "nem mutatod hogy vetted az infot. ez hiba"): an accepted message
    // used to draw no reply at all. It now draws a short receipt -- but still never the hand-over talk
    // Boss rejected in TG 3172/3176 ("Atadva: <projekt> (id)", queue counts).
    it('answers an accepted message with a short receipt, never with hand-over or queue talk', () => {
      upsertCodeSession(MARVIN)
      const first = replyForInbound('elso feladat', '1', 'owner', true)
      expect(first).toMatch(/Megkaptam, dolgozom rajta/)
      claimNextCodeTask('test-host')
      // A task is running now: the receipt turns honest ("queued") but carries no counts or ids.
      const second = replyForInbound('dolgozol?', '1', 'owner', true)
      expect(second).toMatch(/Megkaptam, sorban/)
      const third = replyForInbound('harmadik', '1', 'owner', true)
      for (const r of [first, second, third]) {
        expect(r).not.toMatch(/Atadva|\(\w{8}\)|ota\)|varakozik|waiting ahead/i)
        expect(r).not.toMatch(/marvin|marveen/i)
      }
      expect(listCodeTasks({})).toHaveLength(3)
    })

    it('a "/code <project> <prompt>" command is acknowledged too, not just a plain sentence', () => {
      upsertCodeSession(MARVIN)
      const r = replyForInbound('/code marvin nezd at a naplot', '1', 'owner', true)
      expect(r).toMatch(/Megkaptam/)
      expect(listCodeTasks({})).toHaveLength(1)
    })

    it('a lone "1" with no pending topic question is an ordinary message and is acknowledged', () => {
      upsertCodeSession(MARVIN)
      expect(replyForInbound('1', '1', 'owner', true)).toMatch(/Megkaptam/)
    })

    it('ambiguous (several projects, no single pin): asks with the list, enqueues nothing', () => {
      seedThree()
      const r = replyForInbound('nezd at', '1', 'owner', true)!
      expect(r).toMatch(/Melyik projektnek/)
      expect(r).toMatch(/tradingbot/)
      expect(listCodeTasks({}).length).toBe(0)
    })

    it('the poller transcribes a voice note instead of dropping it, and answers any other media', async () => {
      const { readFileSync } = await import('node:fs')
      const src = readFileSync(new URL('../web/code-bridge-telegram.ts', import.meta.url), 'utf8')
      expect(src).toContain('transcribeWithBotToken(voiceId, bot.token, bot.shared ? undefined : bot.key)')
      expect(src).toMatch(/not_installed/)
      expect(src).toMatch(/Csak szoveget vagy hang/)
      const voice = readFileSync(new URL('../web/routes/voice.ts', import.meta.url), 'utf8')
      expect(voice).toMatch(/resolved === CODE_BOT_STT_DIR\) return true/)
    })

    it('a "#hex"-looking sentence is not misparsed as a tab address', () => {
      upsertCodeSession(MARVIN)
      replyForInbound('#abcdef12 legyen piros', '1', 'owner', true)
      expect(listCodeTasks({})[0]!.prompt).toBe('#abcdef12 legyen piros')
    })

    it('stays silent on a plain message in a group chat (would double Marvin)', () => {
      expect(replyForInbound('szia', '1', 'owner', false)).toBeNull()
    })

    it('answers an UNKNOWN slash-command in a private chat, silent in a group', () => {
      expect(replyForInbound('/kanban', '1', 'owner', true)).toMatch(/\/code/)
      expect(replyForInbound('/kanban', '1', 'owner', false)).toBeNull()
    })

    it('a recognized command still returns its own answer, in either chat type', () => {
      expect(replyForInbound('/help', '1', 'owner', true)).toMatch(/Kod-hid/)
      expect(replyForInbound('/help', '1', 'owner', false)).toMatch(/Kod-hid/)
    })
  })
})

describe('completion notification', () => {
  it('is programmatic, carries the id needed for /result, and opens with the subject', () => {
    seedThree()
    enqueueCodeTask({ project: 'tradingbot', prompt: 'x' })
    const claimed = claimNextCodeTask('w')!
    const done = completeCodeTask(claimed.id, { ok: true, result: 'Fixed the rounding.', durationMs: 72_000, numTurns: 3 })!
    const msg = buildCompletionMessage(done)
    expect(msg.split('\n')[0]).toContain('Feladat: x')
    expect(msg).toContain('tradingbot')
    expect(msg).toContain('1m 12s')
    expect(msg).toContain('Fixed the rounding.')
    expect(msg).toContain(`/result ${shortId(done.id)}`)
    expect(msg.split('\n').length).toBeLessThanOrEqual(5)
  })

  it('shows the error instead of a summary when the task failed', () => {
    seedThree()
    enqueueCodeTask({ project: 'marvin', prompt: 'x' })
    const claimed = claimNextCodeTask('w')!
    const failed = completeCodeTask(claimed.id, { ok: false, error: 'workspace not found' })!
    expect(buildCompletionMessage(failed)).toContain('workspace not found')
  })

  it('does not print a bare checkmark when the linked approval verification failed', () => {
    seedThree()
    createKanbanCard({ id: 'deadbeef', title: 'Valami javitasa', status: 'waiting' })
    const approvalId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    createApproval({
      id: approvalId,
      agent_id: 'code:tradingbot',
      category: 'kanban_done',
      action_description: 'Kartya: Valami javitasa',
      action_payload: JSON.stringify({ kanban_card_id: 'deadbeef' }),
    })
    createOrResetApprovalVerification(approvalId, 'code:tradingbot', 'verify')
    resolveApprovalVerification(approvalId, 'code:tradingbot', 'fail', 'nem jo')

    const prompt = `report back with:\ncurl -s -X POST http://localhost:3420/api/approvals/${approvalId}/verify-result`
    enqueueCodeTask({ project: 'tradingbot', prompt, requestedBy: 'code:tradingbot' })
    const claimed = claimNextCodeTask('w')!
    const done = completeCodeTask(claimed.id, { ok: true, result: 'Megneztem, hibas.' })!
    const msg = buildCompletionMessage(done)
    expect(msg.split('\n')[0]).toContain('Kartya #')
    expect(msg.split('\n')[0]).toContain('Valami javitasa')
    expect(msg).not.toMatch(/^✅/m)
    expect(msg).toContain('FAIL')
  })
})

describe('formatDuration', () => {
  it('reads like a human wrote it', () => {
    expect(formatDuration(8_099)).toBe('8s')
    expect(formatDuration(72_000)).toBe('1m 12s')
    expect(formatDuration(null)).toBe('?')
  })
})

/**
 * ELAVULT BEKOTES: a tu tullelte a beszelgetest.
 *
 * A MERT ESET (2026-08-26). A `fejlesztes` projekt a
 * `d34fac5b-523b-4d3e-8c8d-0e4df9ab0ea1` beszelgeteshez volt szogezve; a sora 31
 * oraja nem frissult, mikozben a VS Code-ban ket EGESZEN MAS ful volt nyitva.
 * Minden odakuldott feladat egy bezart beszelgetesbe ment volna. Boss: "a
 * marveen ba beallitott chat fulek nem azonosak a vscode ban levo chat
 * fulekkel. az gaz."
 *
 * A tulaj dontese: atalljon, DE csak ha a bekotott ful tenyleg bezarult. A
 * harom teszt a harom hatart rogziti -- ha barmelyik eldol, vagy a feladat megy
 * megint halott fulbe, vagy a rendszer elhuzza a tulajt a sajat valasztasarol.
 */
describe('elavult bekotes: a tu tulelte a beszelgetest', () => {
  const WS = 'C:\\ws\\TradingBot'

  it('a bezart fulrol ATALL a nyitottra -- ez a javitas lenyege', () => {
    upsertCodeSession({ project: 'p', workspacePath: WS, sessionId: 'bezart', pinned: true })
    upsertCodeSession(
      { project: 'p', workspacePath: WS, sessionId: 'nyitott' },
      { fromDiscovery: true, repointStale: true },
    )
    expect(getCodeSession('p')!.sessionId).toBe('nyitott')
  })

  it('a TU MEGMARAD az atallas utan is -- nem szedjuk le nemaan', () => {
    // Ha az atallas mellekesen leszedne a tut, a kovetkezo felderites mar
    // szabadon rangatna a projektet. Az atallas EGY dontes, nem a zar vege.
    upsertCodeSession({ project: 'p', workspacePath: WS, sessionId: 'bezart', pinned: true })
    upsertCodeSession(
      { project: 'p', workspacePath: WS, sessionId: 'nyitott' },
      { fromDiscovery: true, repointStale: true },
    )
    expect(getCodeSession('p')!.pinned).toBe(true)
  })

  it('MASIK MAPPARA meg engedellyel sem all at -- a mappa-zar erosebb', () => {
    // Az engedely arrol szol, hogy a BESZELGETES halott, nem arrol, hogy a
    // mappa rossz. Egy alias-utkozest tovabbra is a tulaj rendez el.
    upsertCodeSession({ project: 'p', workspacePath: WS, sessionId: 'bezart', pinned: true })
    upsertCodeSession(
      { project: 'p', workspacePath: 'C:\\ws\\Masik', sessionId: 'idegen' },
      { fromDiscovery: true, repointStale: true },
    )
    expect(getCodeSession('p')!.sessionId).toBe('bezart')
    expect(getCodeSession('p')!.workspacePath).toBe(WS)
  })
})

// #289 (Boss #960 + kiegeszites 2026-09-16): a telepites `.worktrees/` alatti
// barmely mappa ugyanennek a reponak egy munkafaja (kiadott feladat `code-<ref>`
// build-mappaja VAGY agens-fejlesztoi worktree). A worker felderiti a benne
// nyitott VS Code ablakot, es kulon projekt-kartyakent jelentene be -- innen
// keletkezett a "3 (vagy 6) Marvin VS Code kartya". Boss kovetelmenye: SEMMILYEN
// javitas/agens keze nyoman ne keletkezhessen ujra 3+ ilyen kartya, ezert a
// kizaras FELTETEL NELKULI. Ez a blokk mind az egysegnyi predikatumot, mind a
// TELJES discovery-ingestiont (POST /api/code/sessions) meghajtja -- ha egy
// jovobeli valtoztatas megis kartyava tenne egy worktree-ablakot, itt elbukik.
describe('#289 repo-worktree windows never become project cards', () => {
  const WT = `${PROJECT_ROOT}/.worktrees/code-273`
  const DEVWT = `${PROJECT_ROOT}/.worktrees/l3-something`

  it('isRepoWorktreePath matches EVERY worktree under the repo root, nothing outside', () => {
    // dispatch build-mappa
    expect(isRepoWorktreePath(`${PROJECT_ROOT}/.worktrees/code-273`)).toBe(true)
    expect(isRepoWorktreePath(`${PROJECT_ROOT}/.worktrees/code-3837120e/src/x.ts`)).toBe(true)
    // agens-fejlesztoi worktree is worktree -> szinten kizarva (a szigoritas lenyege)
    expect(isRepoWorktreePath(DEVWT)).toBe(true)
    // a worktree-gyoker maga is
    expect(isRepoWorktreePath(`${PROJECT_ROOT}/.worktrees`)).toBe(true)
    // az ELO checkout gyokere a VALODI projekt, nem worktree
    expect(isRepoWorktreePath(PROJECT_ROOT)).toBe(false)
    // teljesen mas mappa
    expect(isRepoWorktreePath('/home/x/other')).toBe(false)
    // hamis pozitiv csapda: azonos prefix, de nem a .worktrees mappa alatt
    expect(isRepoWorktreePath(`${PROJECT_ROOT}-backup/.worktrees/code-1`)).toBe(false)
  })

  // Egy Windows-worker POST /api/code/sessions hivasat utanozza (loopback).
  async function report(sessions: unknown[]): Promise<number> {
    const req = Readable.from([Buffer.from(JSON.stringify({ host: 'w', sessions }))]) as unknown as http.IncomingMessage
    ;(req as any).socket = { remoteAddress: '127.0.0.1' }
    ;(req as any).headers = { 'content-type': 'application/json' }
    let status = 0
    const res = {
      writeHead(s: number) { status = s; return res },
      setHeader() { return res },
      end() {},
    } as unknown as http.ServerResponse
    const handled = await tryHandleCode({
      req, res, path: '/api/code/sessions', method: 'POST',
      url: new URL('http://127.0.0.1:3420/api/code/sessions'),
    } as any)
    expect(handled).toBe(true)
    return status
  }

  it('end-to-end: reporting a worktree window registers NO project card', async () => {
    await report([{ workspacePath: WT, sessionId: 'dddddddd-0000-4000-8000-000000000010' }])
    expect(listCodeSessions().some((s) => s.workspacePath === WT)).toBe(false)
    // agens-fejlesztoi worktree ugyanugy nem lesz kartya
    await report([{ workspacePath: DEVWT, sessionId: 'dddddddd-0000-4000-8000-000000000011' }])
    expect(listCodeSessions().some((s) => s.workspacePath === DEVWT)).toBe(false)
  })

  it('end-to-end: a stuck worktree card is removed on the next report', async () => {
    upsertCodeSession({ project: 'code-273', workspacePath: WT, sessionId: 'dddddddd-0000-4000-8000-000000000012' })
    expect(getCodeSession('code-273')).toBeTruthy()
    await report([{ workspacePath: WT, sessionId: 'dddddddd-0000-4000-8000-000000000012' }])
    expect(getCodeSession('code-273')).toBeFalsy()
  })

  it('end-to-end: even an IN-FLIGHT dispatch worktree is excluded (Boss: never 3+)', async () => {
    // egy epp futo dispatch a code_tasks-ben latszik, NEM duplikalt projekt-kartyakent
    upsertCodeSession(MARVIN)
    const r = enqueueCodeTask({ project: 'marvin', prompt: 'do it' })
    const task = (r as { task: { id: string } }).task
    recordCodeTaskDispatchWorkspace(task.id, WT, false)
    await report([{ workspacePath: WT, sessionId: 'dddddddd-0000-4000-8000-000000000013' }])
    expect(listCodeSessions().some((s) => s.workspacePath === WT)).toBe(false)
    cancelCodeTask(task.id)
  })

  it('end-to-end: the REAL live checkout still registers normally', async () => {
    await report([{ workspacePath: PROJECT_ROOT, sessionId: 'dddddddd-0000-4000-8000-000000000014' }])
    expect(listCodeSessions().some((s) => s.workspacePath === PROJECT_ROOT)).toBe(true)
  })
})
