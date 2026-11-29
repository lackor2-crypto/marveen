// #1022 (owner TG 8393): only folders showed where they are backed up. A file
// shows it too; the mark is the assignment, as for folders (TG 7166).
// The logic is run from the real app.js source.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mediaMime } from '../photos-upload.js'
import { splitAccountFor } from '../backup-rules.js'

const app = readFileSync(join(process.cwd(), 'web', 'app.js'), 'utf8')
const block = app.slice(app.indexOf('// BACKUP-BADGE-BEGIN'), app.indexOf('// BACKUP-BADGE-END'))
const effective = app.slice(app.indexOf('function _bkEffective('), app.indexOf('function _bkTargetText('))

const photoRule = { path: 'Fotok', target: { kind: 'photos', account: 'own' }, split: [{ account: 'second', from: 'm' }] }
const rules = [
  { path: '', target: { kind: 'drive', account: 'root' } },
  { path: 'Csalad', target: { kind: 'drive', account: 'lackor2' }, exclude: ['Regi', '*.fxt'] },
  { path: 'Titok', target: null },
  photoRule,
]

function badge(e: { rel: string; isDir: boolean }, list: unknown[] | null = rules): string {
  const t = (k: string) => k
  const _bkNorm = (p: string) => String(p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const _bkTargetText = (tg: { kind: string; account: string } | null) => (tg ? tg.kind + ':' + tg.account : 'backup.none')
  const _bkFromText = (f: string) => f
  const escapeHtml = (s: string) => s
  // eslint-disable-next-line no-new-func
  return new Function('t', '_bkNorm', '_bkTargetText', '_bkFromText', 'escapeHtml', '_bkRules',
    effective + block + '\nreturn _bkBadge')(t, _bkNorm, _bkTargetText, _bkFromText, escapeHtml, list)(e)
}
const file = (rel: string) => ({ rel, isDir: false })

describe('Intezo backup mark on files (#1022)', () => {
  it('a file shows the cloud of its folder', () => {
    const html = badge(file('Csalad/Kutatas/linkek.odt'))
    expect(html).toContain('☁ drive:lackor2')
    expect(html).toContain('backup.tip_file')
    expect(badge(file('Csalad.txt'))).toContain('☁ drive:root')
  })

  it('"not backed up" and "no rule" stay what they are', () => {
    expect(badge(file('Titok/a.txt'))).toContain('⊘ backup.none')
    expect(badge(file('Csalad/a.txt'), [])).toBe('')
    expect(badge(file('Csalad/a.txt'), null)).toBe('')
  })

  it('a leave-out list does not change the mark (TG 7166)', () => {
    expect(badge(file('Csalad/Regi/a.txt'))).toContain('☁ drive:lackor2')
  })

  it('Google Photos: a non-media file is told so, a split folder names the right account', () => {
    expect(badge(file('Fotok/leltar.pdf'))).toContain('backup.tip_photos_type')
    for (const name of ['anna.jpg', 'Peter.JPG']) {
      const html = badge(file('Fotok/' + name))
      expect(html).toContain('☁ photos:' + splitAccountFor(photoRule as any, name))
      expect(html).not.toContain('backup.tip_photos_type')
    }
    // sub-folders are not split
    expect(badge(file('Fotok/al/peter.jpg'))).toContain('photos:own')
  })

  it('the media list is the uploader\'s own list', () => {
    const list = /_BK_PHOTO_EXT = new Set\(\[([^\]]*)\]\)/.exec(block)![1].split(',').map((x) => x.trim().replace(/'/g, ''))
    for (const ext of list) expect(mediaMime('a.' + ext), ext).not.toBeNull()
    const src = readFileSync(join(process.cwd(), 'src', 'photos-upload.ts'), 'utf8')
    const mime = src.slice(src.indexOf('const MIME'), src.indexOf('export function mediaMime'))
    expect([...mime.matchAll(/'\.([a-z0-9]+)':/g)].map((m) => m[1]).sort()).toEqual([...list].sort())
  })

  it('the icon view shows the mark too', () => {
    expect(app).toContain('\'<div class="intezo-tile-backup">\' + _bkBadge(e) + \'</div>\'')
  })
})
