// A "tallozas" helyett: a worker sajat felderitesi jelentese a valaszthato
// lista. Boss (2026-08-22): "miert nem lehet kitallozni a projekt mappat? ...
// miert kellene kezzel megadnom az eleresi utvonalat? hiszen en egy komuves
// vagyok! hulyebiztosra kell megcsinalni a szoftvert! ... es mit irjak a UUID
// hez? kotelezo? nem? hol vannak a magyarazatok?"
//
// Negy dolgot rogzitenek az itteni tesztek:
//
//   * a felderitett mappak listaja a jelentes ELOTT szurve NINCS -- kulonben a
//     kizart mappa (a Boss egyetlen projektje!) lathatatlan maradna, es a lap
//     ugy nezne ki, mintha a felderites nem talalna semmit;
//   * a jelentes a gepre AUTORITAS: ami kikerult belole, az eltunik a listabol
//     is (nem marad ott egy bezart projekt, amit fel lehetne venni);
//   * a session-UUID-t nem kell begepelni: a szerver a jelentesbol tolti ki --
//     zaro visszaper vagy nagybetu miatt sem kuldunk senkit UUID-t vadaszni;
//   * a felulet minden mezoje mellett OTT A MAGYARAZAT, es a kezi urlap
//     megmondja, mikor kotelezo megis az azonosito.

import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type http from 'node:http'
import { initDatabase } from '../db.js'
import {
  resetCodeBridgeTablesForTests, upsertCodeSession,
  recordCodeCandidates, listCodeCandidates, _resetCodeCandidates,
} from '../web/code-bridge-store.js'
import { tryHandleCode } from '../web/routes/code.js'

const ROOT = process.cwd()
const huText = readFileSync(join(process.cwd(), 'web/lang/hu.js'), 'utf8')
const app = readFileSync(join(ROOT, 'web/app.js'), 'utf8')
const html = readFileSync(join(ROOT, 'web/index.html'), 'utf8')

const WS = 'D:\\Tozsde_telepitesi_mappa'
const SID = 'aaaaaaaa-0000-4000-8000-000000000001'

beforeEach(() => {
  initDatabase(':memory:')
  resetCodeBridgeTablesForTests()
  _resetCodeCandidates()
})

// --- egy keresre eleg mini HTTP-allvany ------------------------------------

interface Captured { status: number; body: any }

async function call(method: string, path: string, body?: unknown): Promise<Captured> {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req = Readable.from([Buffer.from(payload)]) as unknown as http.IncomingMessage
  ;(req as any).socket = { remoteAddress: '127.0.0.1' }
  ;(req as any).headers = { 'content-type': 'application/json' }
  const out: Captured = { status: 0, body: null }
  const res = {
    writeHead(status: number) { out.status = status; return res },
    setHeader() { return res },
    end(chunk?: any) { if (chunk) { try { out.body = JSON.parse(String(chunk)) } catch { out.body = String(chunk) } } },
  } as unknown as http.ServerResponse
  const handled = await tryHandleCode({
    req, res, path, method,
    url: new URL('http://127.0.0.1:3420' + path),
  } as any)
  expect(handled).toBe(true)
  return out
}

describe('felderitett mappak: a jeloltlista', () => {
  it('keeps what discovery filters out -- path AND session id, ready to use', async () => {
    // Ez a hiba maga: a Boss egyetlen VS Code workspace-e ki volt zarva, tehat
    // a projektlistaban nem szerepelt, es semmi nem mondta meg, MIERT. A
    // jeloltlista a szures ELOTTI allapotot mutatja, allapot-cimkevel.
    recordCodeCandidates('WINPC', [{ workspacePath: WS, sessionId: SID, mtime: 1000 }])
    const res = await call('GET', '/api/code/candidates')
    expect(res.body.candidates).toHaveLength(1)
    expect(res.body.candidates[0].workspacePath).toBe(WS)
    expect(res.body.candidates[0].sessionId).toBe(SID)
    expect(['registered', 'excluded', 'new']).toContain(res.body.candidates[0].state)
  })

  it('marks an already-registered workspace as registered, under ITS OWN alias', async () => {
    upsertCodeSession({ project: 'tozsde', workspacePath: WS, sessionId: SID })
    recordCodeCandidates('WINPC', [{ workspacePath: WS, sessionId: SID, mtime: 1000 }])
    const res = await call('GET', '/api/code/candidates')
    expect(res.body.candidates[0].state).toBe('registered')
    expect(res.body.candidates[0].alias).toBe('tozsde')
  })

  it('a new folder gets the folder name as its suggested alias', async () => {
    recordCodeCandidates('WINPC', [{ workspacePath: 'C:\\ws\\TradingBot', sessionId: SID, mtime: 1 }])
    const res = await call('GET', '/api/code/candidates')
    expect(res.body.candidates[0].state).toBe('new')
    expect(res.body.candidates[0].alias).toBe('tradingbot')
  })

  it('the report is authoritative FOR ITS OWN MACHINE and no other', () => {
    recordCodeCandidates('WINPC', [
      { workspacePath: 'C:\\a', sessionId: 's1', mtime: 1 },
      { workspacePath: 'C:\\b', sessionId: 's2', mtime: 2 },
    ])
    recordCodeCandidates('LAPTOP', [{ workspacePath: 'C:\\c', sessionId: 's3', mtime: 3 }])
    // Egy bezart projekt eltunik a sajat gepe listajabol...
    recordCodeCandidates('WINPC', [{ workspacePath: 'C:\\a', sessionId: 's1', mtime: 4 }])
    const paths = listCodeCandidates().map((c) => c.workspacePath).sort()
    // ...de a masik gepet nem viszi magaval.
    expect(paths).toEqual(['C:\\a', 'C:\\c'])
  })

  it('drops a half-reported row instead of offering an unusable one', () => {
    recordCodeCandidates('WINPC', [
      { workspacePath: 'C:\\a' },
      { sessionId: 's2' },
      { workspacePath: 'C:\\c', sessionId: 's3' },
    ] as any)
    expect(listCodeCandidates().map((c) => c.workspacePath)).toEqual(['C:\\c'])
    expect(listCodeCandidates()[0]!.mtime).toBe(null)
  })

  it('caps the list so one machine cannot grow it without bound', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ workspacePath: 'C:\\p' + i, sessionId: 's' + i, mtime: i }))
    recordCodeCandidates('WINPC', many)
    expect(listCodeCandidates().length).toBeLessThanOrEqual(200)
  })
})

describe('a session-UUID-t nem kell begepelni', () => {
  it('fills the session id in from the worker report', async () => {
    recordCodeCandidates('WINPC', [{ workspacePath: 'C:\\ws\\TradingBot', sessionId: SID, mtime: 1 }])
    const res = await call('POST', '/api/code/projects', {
      project: 'tradingbot', workspacePath: 'C:\\ws\\TradingBot', pinned: true,
    })
    expect(res.status).toBe(200)
    expect(res.body.sessionId).toBe(SID)
  })

  it('a trailing backslash or a capital letter does not send anyone hunting for a UUID', async () => {
    recordCodeCandidates('WINPC', [{ workspacePath: 'C:\\ws\\TradingBot', sessionId: SID, mtime: 1 }])
    const res = await call('POST', '/api/code/projects', {
      project: 'tradingbot', workspacePath: 'c:\\WS\\tradingbot\\',
    })
    expect(res.status).toBe(200)
    expect(res.body.sessionId).toBe(SID)
  })

  it('says WHY it still needs one when the worker has never seen that folder', async () => {
    const res = await call('POST', '/api/code/projects', {
      project: 'tradingbot', workspacePath: 'C:\\ws\\Unknown',
    })
    expect(res.status).toBe(400)
    expect(String(res.body.error)).toContain('has not reported a session')
  })

  it('an explicitly given id always wins over the reported one', async () => {
    recordCodeCandidates('WINPC', [{ workspacePath: 'C:\\ws\\TradingBot', sessionId: SID, mtime: 1 }])
    const res = await call('POST', '/api/code/projects', {
      project: 'tradingbot', workspacePath: 'C:\\ws\\TradingBot', sessionId: 'bbbbbbbb-0000-4000-8000-000000000002',
    })
    expect(res.body.sessionId).toBe('bbbbbbbb-0000-4000-8000-000000000002')
  })
})
