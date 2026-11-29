// #1022 (owner TG 8405/8443): Marveen's own backups go to the cloud by the backup
// run, not by a backup rule, yet the explorer listed them under "not uploaded".
// The browser logic is run from the real app.js source.
import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cachedInventory, cloudInventory } from '../backup/cloud-inventory.js'
import { defaultConfig, type DestinationDeps } from '../backup/destinations.js'

const app = readFileSync(join(process.cwd(), 'web', 'app.js'), 'utf8')
const cut = (from: string, to: string) => app.slice(app.indexOf(from), app.indexOf(to))
const filter = cut('// CLOUD-FILTER-BEGIN', '// CLOUD-FILTER-END')
const badges = cut('function _bkEffective(', 'function _bkTargetText(') + cut('// BACKUP-BADGE-BEGIN', '// BACKUP-BADGE-END')

const root = mkdtempSync(join(tmpdir(), 'cloud-1022-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const DIR = 'Rendszer/Marveen/Mentesek'
const name = (day: string) => `marveen-backup-${day}-033447-host.mbk`
const up = name('20261129'), pruned = name('20260930'), halved = name('20261128')
mkdirSync(join(root, 'Regi'))
for (const n of [up, pruned, halved]) writeFileSync(join(root, n), 'abcd')
writeFileSync(join(root, 'Regi', 'jegyzet.txt'), 'x')

function deps(list: () => Promise<{ name: string; size: number; ref: string }[]>): DestinationDeps {
  return {
    storeDir: root, depotRoot: () => root, depotBackupDir: () => root,
    gdrive: { list, upload: async () => {}, remove: async () => {} },
  }
}
const cfg = { ...defaultConfig(), cloud: { kind: 'gdrive' as const, account: 'acc', folderName: 'F' } }
const cloudHas = async () => [{ name: up, size: 4, ref: '1' }, { name: halved, size: 2, ref: '2' }]

describe('cloud inventory of the backup folder (#1022)', () => {
  it('a file counts only with the same name and size on the cloud', async () => {
    const inv = await cloudInventory(cfg, deps(cloudHas), DIR)
    expect(inv.onCloud).toEqual([`${DIR}/${up}`])
    expect(inv.notOnCloud.sort()).toEqual([`${DIR}/${pruned}`, `${DIR}/${halved}`])
    expect(inv).toMatchObject({ configured: true, ok: true, kind: 'drive', account: 'acc' })
  })

  it('"could not ask" is not "not there"; nothing set up or nothing to judge asks nothing', async () => {
    const failed = await cloudInventory(cfg, deps(async () => { throw new Error('invalid_grant') }), DIR)
    expect(failed).toMatchObject({ ok: false, reason: 'cloud_auth', onCloud: [], notOnCloud: [] })
    let asked = 0
    const count = async () => { asked++; return [] }
    expect((await cloudInventory(defaultConfig(), deps(count), DIR)).configured).toBe(false)
    expect((await cloudInventory(cfg, { ...deps(count), depotBackupDir: () => join(root, 'none') }, DIR)).configured).toBe(false)
    expect(asked).toBe(0)
  })

  it('remembers the answer until told to forget it', async () => {
    let asked = 0
    const c = cachedInventory(async () => { asked++; return cloudInventory(cfg, deps(cloudHas), DIR) })
    await Promise.all([c.get(), c.get()])
    await c.get()
    expect(asked).toBe(1)
    c.forget()
    await c.get()
    expect(asked).toBe(2)
  })
})

function ui(cloud: unknown) {
  const t = (k: string) => k
  const _bkNorm = (p: string) => String(p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const _bkTargetText = (tg: { kind: string; account: string }) => tg.kind + ':' + tg.account
  // eslint-disable-next-line no-new-func
  return new Function('t', '_bkNorm', '_bkTargetText', '_bkFromText', 'escapeHtml', '_bkRules', '_bkCloud', 'localStorage',
    badges + filter + '\nreturn { badge: _bkBadge, filter: _cfFilter }')(t, _bkNorm, _bkTargetText, (f: string) => f, (s: string) => s, [], cloud, {})
}
const known = { configured: true, ok: true, kind: 'drive', account: 'acc', folderName: 'F', dirRel: DIR, onCloud: [`${DIR}/${up}`], notOnCloud: [`${DIR}/${pruned}`], checkedAt: 0 }
const file = (n: string) => ({ rel: `${DIR}/${n}`, isDir: false })
const folder = (rel: string, files: number) => ({ rel, isDir: true, content: { state: 'has', files, folders: 0, deep: 'has' } })

describe('explorer mark and filter of the backup files (#1022)', () => {
  it('an uploaded backup is marked and leaves "not uploaded"; the others stay', () => {
    const u = ui(known)
    expect(u.badge(file(up))).toContain('☁ drive:acc')
    expect(u.badge(file(pruned))).toBe('')
    const names = (mode: string) => u.filter([file(up), file(pruned)], mode, []).map((e: { rel: string }) => e.rel)
    expect(names('down')).toEqual([`${DIR}/${pruned}`])
    expect(names('up')).toEqual([`${DIR}/${up}`])
  })

  it('a folder holding only uploaded backups is not listed as "not uploaded"', () => {
    const u = ui(known)
    expect(u.filter([folder(DIR, 1)], 'down', [], () => [])).toEqual([])
    expect(u.filter([folder(DIR, 2)], 'down', [], () => [])).toHaveLength(1)
    expect(u.filter([folder('Rendszer', 0)], 'up', [])).toHaveLength(1)
    expect(u.filter([folder('Egyeb', 1)], 'up', [])).toHaveLength(0)
  })

  it('an unanswered cloud shows a question mark and hides nothing', () => {
    const u = ui({ ...known, ok: false, reason: 'cloud_auth', onCloud: [], notOnCloud: [] })
    expect(u.badge(file(up))).toContain('☁ ?')
    expect(u.filter([file(up)], 'down', [])).toHaveLength(1)
    expect(ui(null).badge(file(up))).toBe('')
  })
})
