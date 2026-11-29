/**
 * #1019: the last two versions of a phone backup live in one Life-tree folder. The owner's rule: a new version comes
 * in, the previous one is renamed to "old", the one before that is deleted.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  belongsTo, cleanNames, copyAcross, markMovedRows, oldName, runPhoneBackup, type PhoneBackupConfig,
} from '../drive-phone-backup.js'
import { collectSkip, planVerifiedTrash } from '../web/routes/drive-sync.js'

let root = ''
let storage = ''
let target = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'phone-1019-'))
  storage = join(root, 'storage')
  target = join(root, 'target')
  mkdirSync(storage)
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const cfg = (written = {}): PhoneBackupConfig => ({ folder: 'x', names: ['sms.xml', 'calls.xml'], oldWord: 'régi', written })
const at = (day: number, hour = 10, minute = 0): Date => new Date(Date.UTC(2026, 10, day, hour, minute, 0))
function put(dir: string, name: string, text: string, when: Date): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), text)
  utimesSync(join(dir, name), when, when)
}
const read = (dir: string, name: string): string => readFileSync(join(dir, name), 'utf8')
const list = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : [])
const run = (c: PhoneBackupConfig, dryRun = false) => runPhoneBackup({ storageAbs: storage, targetAbs: target, cfg: c, dryRun })

describe('names', () => {
  it('knows which file belongs to which backup', () => {
    for (const f of ['sms.xml', 'SMS.XML', 'sms (2026-11-25).xml', 'sms-20261117110110.xml', 'sms_2.xml']) expect(belongsTo(f, 'sms.xml'), f).toBe(true)
    for (const f of ['smsfoo.xml', 'sms.txt', 'calls.xml', 'my sms.xml', 'sms']) expect(belongsTo(f, 'sms.xml'), f).toBe(false)
    expect(oldName('sms.xml', 'régi')).toBe('sms régi.xml')
  })
  it('refuses paths, missing extensions and names that claim each other', () => {
    expect(cleanNames('sms.xml, calls.xml'.split(','))).toEqual(['sms.xml', 'calls.xml'])
    for (const bad of [['a/b.xml'], ['sms'], ['.x'], ['sms.xml', 'sms-2.xml'], [], ['']]) expect(cleanNames(bad), String(bad)).toBeNull()
  })
})

describe('rotation', () => {
  it('first run: newest under its name, the one before as old, same-minute twins become one, storage is emptied', async () => {
    put(storage, 'calls.xml', 'calls-21', at(21))
    put(storage, 'sms.xml', 'sms-21', at(21))
    put(storage, 'sms (2026-11-25).xml', 'sms-25-a', at(25))
    put(storage, 'sms-20261117110110.xml', 'sms-25-bbb', at(25))
    put(storage, 'photo.jpg', 'not ours', at(25))
    const r = await run(cfg())
    expect(list(target)).toEqual(['calls.xml', 'sms régi.xml', 'sms.xml'])
    expect(read(target, 'sms.xml')).toBe('sms-25-a')
    expect(read(target, 'sms régi.xml')).toBe('sms-21')
    expect(list(storage)).toEqual(['photo.jpg'])
    expect(r.result.problems).toEqual([])
    expect(Object.keys(r.written).sort()).toEqual(['calls.xml', 'sms régi.xml', 'sms.xml'])
    expect(statSync(join(target, 'sms.xml')).mtime.toISOString()).toBe(at(25).toISOString())
    expect(Object.fromEntries(r.result.removed.map((x) => [x.rel, x.into]))).toEqual({
      'calls.xml': 'calls.xml', 'sms.xml': 'sms régi.xml', 'sms (2026-11-25).xml': 'sms.xml', 'sms-20261117110110.xml': '',
    })
  })

  it('next version: old is deleted, newest becomes old, the new one takes the name', async () => {
    put(storage, 'sms.xml', 'v1', at(1))
    let r = await run(cfg())
    put(storage, 'sms.xml', 'v2', at(2))
    r = await run(cfg(r.written))
    put(storage, 'sms.xml', 'v3', at(3))
    r = await run(cfg(r.written))
    expect(list(target)).toEqual(['sms régi.xml', 'sms.xml'])
    expect(read(target, 'sms.xml')).toBe('v3')
    expect(read(target, 'sms régi.xml')).toBe('v2')
    expect(r.result.dropped).toEqual(['sms régi.xml'])
  })

  it('the same content again does not rotate: only the storage copy goes', async () => {
    put(storage, 'sms.xml', 'v1', at(1))
    let r = await run(cfg())
    put(storage, 'sms.xml', 'v2', at(2))
    r = await run(cfg(r.written))
    put(storage, 'sms (2026-11-03).xml', 'v2', at(3))
    r = await run(cfg(r.written))
    expect(read(target, 'sms régi.xml')).toBe('v1')
    expect(read(target, 'sms.xml')).toBe('v2')
    expect(list(storage)).toEqual([])
    expect(r.result.stored).toEqual([])
  })

  it('a preview changes nothing', async () => {
    put(storage, 'sms.xml', 'v1', at(1))
    put(storage, 'sms (2026-11-02).xml', 'v2', at(2))
    const r = await run(cfg(), true)
    expect(list(storage)).toEqual(['sms (2026-11-02).xml', 'sms.xml'])
    expect(existsSync(target)).toBe(false)
    expect(r.written).toEqual({})
    expect(r.result.stored.map((s) => s.name)).toEqual(['sms.xml', 'sms.xml'])
    expect(r.result.rotated).toEqual([{ from: 'sms.xml', to: 'sms régi.xml', fresh: true }])
  })

  it('a file it did not put there is never touched, and the other backup still goes on', async () => {
    put(target, 'sms.xml', 'the owner put this here', at(1))
    put(storage, 'sms.xml', 'v2', at(2))
    put(storage, 'calls.xml', 'c2', at(2))
    const r = await run(cfg())
    expect(read(target, 'sms.xml')).toBe('the owner put this here')
    expect(read(storage, 'sms.xml')).toBe('v2')
    expect(read(target, 'calls.xml')).toBe('c2')
    expect(r.result.problems).toEqual([{ code: 'foreign', name: 'sms.xml', detail: 'sms.xml' }])
  })

  it('our own file edited by hand counts as foreign', async () => {
    put(storage, 'sms.xml', 'v1', at(1))
    let r = await run(cfg())
    put(target, 'sms.xml', 'edited by hand', at(5))
    put(storage, 'sms.xml', 'v2', at(6))
    r = await run(cfg(r.written))
    expect(read(target, 'sms.xml')).toBe('edited by hand')
    expect(r.result.problems[0]?.code).toBe('foreign')
  })

  it('files of one backup in two storage folders stop that backup', async () => {
    put(join(storage, 'a'), 'sms.xml', 'v1', at(1))
    put(join(storage, 'b'), 'sms.xml', 'v2', at(2))
    const r = await run(cfg())
    expect(r.result.problems[0]?.code).toBe('two_folders')
    expect(list(join(storage, 'a'))).toEqual(['sms.xml'])
    expect(list(join(storage, 'b'))).toEqual(['sms.xml'])
  })

  it('older than both kept versions stays in the storage folder', async () => {
    put(storage, 'sms.xml', 'v5', at(5))
    let r = await run(cfg())
    put(storage, 'sms.xml', 'v6', at(6))
    r = await run(cfg(r.written))
    put(storage, 'sms (2026-11-01).xml', 'v1', at(1))
    r = await run(cfg(r.written))
    expect(r.result.problems[0]?.code).toBe('older')
    expect(list(storage)).toEqual(['sms (2026-11-01).xml'])
    expect(read(target, 'sms régi.xml')).toBe('v5')
  })

  it('across disks the copy is verified before the source goes', async () => {
    put(storage, 'sms.xml', 'v1', at(1))
    await runPhoneBackup({ storageAbs: storage, targetAbs: target, cfg: cfg(), dryRun: false, move: copyAcross })
    expect(list(storage)).toEqual([])
    expect(list(target)).toEqual(['sms.xml'])
    expect(statSync(join(target, 'sms.xml')).mtime.toISOString()).toBe(at(1).toISOString())
  })

  it('a storage folder that is not there (emptied folders are removed) means nothing to do', async () => {
    rmSync(storage, { recursive: true })
    const r = await run(cfg())
    expect(r.result).toMatchObject({ stored: [], removed: [], problems: [] })
  })

  it('reports every change in the folder, so an interrupted run knows its own files', async () => {
    put(storage, 'sms.xml', 'v1', at(1))
    put(storage, 'sms (2026-11-02).xml', 'v2', at(2))
    const seen: string[][] = []
    await runPhoneBackup({ storageAbs: storage, targetAbs: target, cfg: cfg(), dryRun: false, save: (w) => seen.push(Object.keys(w).sort()) })
    expect(seen.length).toBeGreaterThan(1)
    expect(seen.at(-1)).toEqual(['sms régi.xml', 'sms.xml'])
  })
})

describe('the collection records', () => {
  const row = (path: string, size: number) => ({ path, size, modifiedTime: 'T1', moved: false as boolean, movedTo: undefined as string | undefined })

  it('follow the file through later rotations', async () => {
    const rows = { id1: row('sms.xml', 2) }
    put(storage, 'sms.xml', 'v1', at(1))
    let r = await run(cfg())
    markMovedRows(rows, r.result)
    expect(rows.id1).toMatchObject({ moved: true, movedTo: 'sms.xml' })
    put(storage, 'sms.xml', 'v2', at(2))
    r = await run(cfg(r.written))
    markMovedRows(rows, r.result)
    expect(rows.id1.movedTo).toBe('sms régi.xml')
    put(storage, 'sms.xml', 'v3', at(3))
    r = await run(cfg(r.written))
    markMovedRows(rows, r.result)
    expect(rows.id1.movedTo).toBe('')
  })

  it('a moved, unchanged Drive file is not downloaded again; a changed one is', () => {
    const skip = collectSkip('x', () => undefined, { id1: { path: 'sms.xml', size: 2, modifiedTime: 'T1', moved: true, movedTo: 'sms.xml' } })
    const f = { id: 'id1', name: 'sms.xml', mimeType: 'text/xml', size: '2', modifiedTime: 'T1', md5Checksum: 'm' }
    expect(skip(f, 'sms.xml', false)).toBe('in-life')
    expect(skip({ ...f, modifiedTime: 'T2' }, 'sms.xml', false)).toBe('')
    expect(skip({ ...f, id: 'other' }, 'sms.xml', false)).toBe('')
  })

  it('the Drive-trash step checks the moved copy, and keeps superseded versions on the Drive', () => {
    const plan = planVerifiedTrash({
      a: { path: 'sms.xml', size: 5, modifiedTime: '', moved: true, movedTo: 'sms régi.xml' },
      b: { path: 'sms2.xml', size: 5, modifiedTime: '', moved: true, movedTo: '' },
    }, () => null, (name) => (name === 'sms régi.xml' ? 5 : null))
    expect(plan.ok.map((x) => x.driveId)).toEqual(['a'])
    expect(plan.kept.map((x) => x.path)).toEqual(['sms2.xml'])
  })
})
