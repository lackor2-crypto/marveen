// #1024: cloud-side changes come down into a backed-up folder, and the cloud can
// never destroy anything on the computer.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pullCloudChanges, conflictCopies, type CloudEntry, type PullState } from '../drive-backup-pull.js'

let base = ''
let bin = ''
let cloud: Record<string, string> = {}
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pull-'))
  bin = mkdtempSync(join(tmpdir(), 'pull-bin-'))
  cloud = {}
})
afterEach(() => { rmSync(base, { recursive: true, force: true }); rmSync(bin, { recursive: true, force: true }) })

const md5 = (s: string) => createHash('md5').update(s).digest('hex')
function entry(id: string, rel: string, content: string, modifiedTime = 't2'): CloudEntry {
  cloud[id] = content
  return { id, rel, md5: md5(content), size: content.length, modifiedTime, mimeType: 'text/plain' }
}
const deps = {
  download: async (e: CloudEntry, dest: string) => { writeFileSync(dest, cloud[e.id]!) },
  trash: (abs: string) => { renameSync(abs, join(bin, `${readdirSync(bin).length}`)); return true },
  excluded: (rel: string) => rel.startsWith('kihagyott/'),
}
const read = (rel: string) => readFileSync(join(base, rel), 'utf-8')
/** A file as it stands right after it was last synced. */
function synced(id: string, rel: string, content: string): Record<string, PullState> {
  mkdirSync(join(base, rel, '..'), { recursive: true })
  writeFileSync(join(base, rel), content)
  const st = statSync(join(base, rel))
  return { [id]: { path: rel, modifiedTime: 't1', size: st.size, localMtimeMs: st.mtimeMs } }
}
const edit = (rel: string, content: string) => {
  writeFileSync(join(base, rel), content)
  utimesSync(join(base, rel), new Date(), new Date(Date.now() + 5000))
}

describe('#1024 -- new files', () => {
  it('a new cloud file comes down into its folder and is tracked', async () => {
    const state: Record<string, PullState> = {}
    const r = await pullCloudChanges(base, [entry('a', 'almappa/új.txt', 'felhő')], state, deps)
    expect(read('almappa/új.txt')).toBe('felhő')
    expect(r.downloaded).toBe(1)
    expect(state.a?.path).toBe('almappa/új.txt')
  })

  it('a file deleted or moved on the computer is not brought back', async () => {
    const state = synced('a', 'x.txt', 'egy')
    rmSync(join(base, 'x.txt'))
    await pullCloudChanges(base, [entry('a', 'x.txt', 'egy')], state, deps)
    expect(existsSync(join(base, 'x.txt'))).toBe(false)
  })

  it('left-out paths, system files, Google documents and unsafe names stay in the cloud', async () => {
    const native = { id: 'g', rel: 'Dokumentum', modifiedTime: 't', mimeType: 'application/vnd.google-apps.document' }
    const r = await pullCloudChanges(base, [
      entry('a', 'kihagyott/a.txt', '1'), entry('b', 'mappa/marveen-item.json', '2'), entry('c', '.marveen-id', '3'), native,
      entry('d', '../kint.txt', '4'), entry('e', 'rossz:nev.txt', '5'),
    ], {}, deps)
    expect(readdirSync(base)).toEqual([])
    expect(existsSync(join(base, '..', 'kint.txt'))).toBe(false)
    expect(r.notices.map((n) => n.kind)).toEqual(['bad_name', 'bad_name'])
  })
})

describe('#1024 -- changed files', () => {
  it('changed only in the cloud: new version here, old one in the Trash', async () => {
    const state = synced('a', 'x.txt', 'régi')
    const r = await pullCloudChanges(base, [entry('a', 'x.txt', 'új a felhőből')], state, deps)
    expect(read('x.txt')).toBe('új a felhőből')
    expect(readFileSync(join(bin, '0'), 'utf-8')).toBe('régi')
    expect(r.downloaded).toBe(1)
  })

  it('if the old version cannot go to the Trash, nothing is replaced', async () => {
    const state = synced('a', 'x.txt', 'régi')
    await pullCloudChanges(base, [entry('a', 'x.txt', 'új')], state, { ...deps, trash: () => false })
    expect(read('x.txt')).toBe('régi')
    expect(readdirSync(base)).toEqual(['x.txt'])
  })

  it('changed only on the computer: nothing comes down', async () => {
    const state = synced('a', 'x.txt', 'régi')
    edit('x.txt', 'helyi módosítás')
    await pullCloudChanges(base, [entry('a', 'x.txt', 'régi', 't1')], state, deps)
    expect(read('x.txt')).toBe('helyi módosítás')
    expect(readdirSync(base)).toEqual(['x.txt'])
  })

  it('changed on both sides: both versions stay, and the upload of the file waits', async () => {
    const state = synced('a', 'x.txt', 'régi')
    edit('x.txt', 'helyi')
    const r = await pullCloudChanges(base, [entry('a', 'x.txt', 'felhő')], state, deps)
    expect(read('x.txt')).toBe('helyi')
    expect(read('x (felhőből).txt')).toBe('felhő')
    expect(readdirSync(bin)).toEqual([])
    expect(r.conflicts).toBe(1)
    expect(state.a?.conflict).toEqual({ copy: 'x (felhőből).txt', modifiedTime: 't2' })
    expect([...conflictCopies(state)]).toEqual(['x (felhőből).txt'])
    // the next run neither multiplies the copy nor releases the file
    await pullCloudChanges(base, [entry('a', 'x.txt', 'felhő')], state, deps)
    expect(readdirSync(base).sort()).toEqual(['x (felhőből).txt', 'x.txt'])
    expect(state.a?.conflict).toBeDefined()
  })

  it('removing the cloud copy releases the file so the computer version goes up', async () => {
    const state = synced('a', 'x.txt', 'régi')
    edit('x.txt', 'helyi')
    await pullCloudChanges(base, [entry('a', 'x.txt', 'felhő')], state, deps)
    rmSync(join(base, 'x (felhőből).txt'))
    await pullCloudChanges(base, [entry('a', 'x.txt', 'felhő')], state, deps)
    expect(state.a?.conflict).toBeUndefined()
    expect(state.a?.localMtimeMs).toBe(-1)
    expect(read('x.txt')).toBe('helyi')
  })

  it('an untracked local file with other content is never overwritten', async () => {
    writeFileSync(join(base, 'x.txt'), 'helyi')
    await pullCloudChanges(base, [entry('a', 'x.txt', 'felhő')], {}, deps)
    expect(read('x.txt')).toBe('helyi')
    expect(read('x (felhőből).txt')).toBe('felhő')
  })

  it('same content is only recorded', async () => {
    writeFileSync(join(base, 'x.txt'), 'ugyanaz')
    const state: Record<string, PullState> = {}
    const r = await pullCloudChanges(base, [entry('a', 'x.txt', 'ugyanaz')], state, deps)
    expect(r.downloaded + r.conflicts).toBe(0)
    expect(state.a?.modifiedTime).toBe('t2')
  })

  it('a broken download changes nothing', async () => {
    const state = synced('a', 'x.txt', 'régi')
    const r = await pullCloudChanges(base, [entry('a', 'x.txt', 'új')], state, { ...deps, download: async (_e, d) => { writeFileSync(d, 'fél') } })
    expect(read('x.txt')).toBe('régi')
    expect(readdirSync(base)).toEqual(['x.txt'])
    expect(r.notices[0]?.kind).toBe('failed')
  })

  it('a rename in the cloud moves nothing here and is reported', async () => {
    const state = synced('a', 'x.txt', 'egy')
    const r = await pullCloudChanges(base, [entry('a', 'átnevezve.txt', 'egy', 't1')], state, deps)
    expect(readdirSync(base)).toEqual(['x.txt'])
    expect(r.notices).toEqual([{ kind: 'renamed', rel: 'x.txt', driveId: 'a', detail: 'átnevezve.txt' }])
  })
})
