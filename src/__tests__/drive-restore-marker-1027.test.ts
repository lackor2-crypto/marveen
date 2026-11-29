// #1027: restoring a backup somewhere else must not give a second folder the
// identity of one that still exists (.marveen-id is how a moved folder is found).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { restoreWalk, type RestoreEntry } from '../web/routes/drive-sync.js'
import { isTakenMarker } from '../drive-restore-marker.js'

const ID = 'c9d39511-aa8f-4c9f-89fe-8876eb4062c0'
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'marker-')); mkdirSync(join(root, 'original')); mkdirSync(join(root, 'restored')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const entries: RestoreEntry[] = [{ id: 'm', name: '.marveen-id', size: '37' }, { id: 'f', name: 'a.txt', size: '1' }]
const run = (base: string, known: { id: string; dir: string }[]) => restoreWalk({
  rootId: 'r', base, dryRun: false,
  list: async () => entries,
  download: async (f, dest) => { writeFileSync(dest, f.id === 'm' ? ID + '\n' : 'x'); return 1 },
  dropAfterDownload: (f, dest) => (isTakenMarker(dest, known) ? 'taken' : ''),
})

describe('#1027 -- a folder identity is never duplicated by a restore', () => {
  it('the marker stays out when its folder still exists elsewhere', async () => {
    writeFileSync(join(root, 'original', '.marveen-id'), ID + '\n')
    const r = await run(join(root, 'restored'), [{ id: ID, dir: join(root, 'original') }])
    expect(existsSync(join(root, 'restored', '.marveen-id'))).toBe(false)
    expect(existsSync(join(root, 'restored', 'a.txt'))).toBe(true)
    expect(readFileSync(join(root, 'original', '.marveen-id'), 'utf-8').trim()).toBe(ID)
    expect(r.downloaded).toBe(1)
    expect(r.skipped).toEqual([{ path: '.marveen-id', reason: 'taken' }])
  })

  it('it comes back when no other folder carries it (fresh install, original gone)', async () => {
    await run(join(root, 'restored'), [{ id: ID, dir: join(root, 'original') }])
    expect(existsSync(join(root, 'restored', '.marveen-id'))).toBe(true)
  })

  it('it comes back into the folder it belongs to, and other files are never judged', () => {
    writeFileSync(join(root, 'original', '.marveen-id'), ID + '\n')
    expect(isTakenMarker(join(root, 'original', '.marveen-id'), [{ id: ID, dir: join(root, 'original') }])).toBe(false)
    writeFileSync(join(root, 'restored', 'a.txt'), ID)
    expect(isTakenMarker(join(root, 'restored', 'a.txt'), [{ id: ID, dir: join(root, 'original') }])).toBe(false)
  })

  it('the live restore asks the registries', () => {
    const route = readFileSync(join(__dirname, '../web/routes/drive-sync.ts'), 'utf8')
    const fn = route.slice(route.indexOf('async function runRestore'), route.indexOf('export function collectSkip'))
    expect(fn).toContain('knownFolderIds()')
    expect(fn).toContain('dropAfterDownload')
  })
})
