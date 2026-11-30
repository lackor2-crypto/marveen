// #1032, owner 2026-11-30: "take these limits out too -- a warning may stay, but do not restrict me". A document had
// at most 200 annexes and a chapter title at most 200 characters (and an import silently cut a longer one).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { initDatabase } from '../db.js'
import { createProject } from '../projects.js'
import { createWorkItem } from '../workbench.js'
import { addSection, updateSection, documentOutline, replacePage } from '../workbench-docmodel.js'
import { parseTextToPage } from '../workbench-textdoc.js'
import { addAnnex, annexRefs, listAnnexes } from '../workbench-docannex.js'

describe('no cap on annexes and chapter titles', () => {
  let itemId = ''
  const long = 'Fejezet '.repeat(80).trim()
  beforeEach(() => {
    initDatabase(':memory:')
    const p = createProject({ name: 'Iroda' })
    if (!p.ok) throw new Error('project')
    const w = createWorkItem({ project_id: p.project.id, title: 'Beadvany', type: 'document' })
    if (!w.ok) throw new Error('item')
    itemId = w.item.id
  })
  afterEach(() => { delete process.env['MARVEEN_DEPOT'] })

  it('a long chapter title is accepted whole: add, rename, page save', () => {
    const made = addSection(itemId, long)
    expect(made.ok).toBe(true)
    if (!made.ok) return
    expect(updateSection(itemId, made.section.id, { title: long + ' vege' }).ok).toBe(true)
    expect(documentOutline(itemId).sections.at(-1)!.title).toBe(long + ' vege')
    expect(replacePage(itemId, [{ title: long, blocks: [{ text: 'x' }] }], [], 'owner').ok).toBe(true)
    expect(documentOutline(itemId).sections.some((s) => s.title === long)).toBe(true)
  })

  it('an imported heading is not cut', () => {
    expect(JSON.stringify(parseTextToPage(`# Cim\n\n## ${long}\n\nszoveg\n`, 'Cim'))).toContain(long)
  })

  it('takes a 201st annex and more', () => {
    const resolve = (path: string) => ({ name: path, abs: '/nowhere/' + path, size: 1, mtimeMs: 1 }) as never
    for (let i = 1; i <= 230; i++) {
      const r = addAnnex(itemId, { path: `m${i}.pdf` }, resolve, 'owner')
      expect(r.ok).toBe(true)
    }
    expect(listAnnexes(itemId, resolve)).toHaveLength(230)
  })

  it('a range of more than 200 references is read whole', () => {
    expect(annexRefs('K1–K250', { annex_scheme: 'k', annex_prefix: 'K' })).toHaveLength(250)
  })
})
