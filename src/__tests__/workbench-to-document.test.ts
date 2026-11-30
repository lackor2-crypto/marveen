// Owner (Workbench chat, 83M): a "mixed" work item with nothing in it showed a social-post preview and a canvas offer,
// and there was no way to turn it into a document. It can now be converted: from the page, the item menu and the chat.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { initDatabase } from '../db.js'
import { createProject } from '../projects.js'
import { createWorkItem, addWorkItemPart, updateWorkItemPart, listWorkItemParts, convertWorkItemToDocument, setWorkItemDeleted } from '../workbench.js'
import { listBlocks, listSections } from '../workbench-docmodel.js'
import { getDb } from '../db.js'

const root = join(__dirname, '..', '..')
const read = (...p: string[]) => readFileSync(join(root, ...p), 'utf8')

function make(type: string, name: string) {
  const p = createProject({ name }); if (!p.ok) throw new Error('project')
  const r = createWorkItem({ project_id: p.project.id, type, title: 'Vallalatiranyitas' })
  if (!r.ok) throw new Error('item ' + r.code)
  return r.item
}

describe('a mixed or note work item can become a document', () => {
  it('an empty mixed item becomes a document with one section to write into', () => {
    initDatabase(':memory:')
    const item = make('composite', 'Atalakitas ures')
    const r = convertWorkItemToDocument(item.id)
    if (!r.ok) throw new Error(r.code)
    expect(r.item.type).toBe('document')
    expect(r.item.editor_type).toBe('document')
    expect(listSections(item.id).map((s) => s.title)).toEqual(['Vallalatiranyitas'])
  })
  it('the texts of the item appear on the document page, and the parts stay', () => {
    initDatabase(':memory:')
    const item = make('composite', 'Atalakitas szoveggel')
    const a = addWorkItemPart({ work_item_id: item.id, kind: 'text', text: 'Elso bekezdes' })
    const b = addWorkItemPart({ work_item_id: item.id, kind: 'text', text: 'Masodik bekezdes' })
    if (!a.ok || !b.ok) throw new Error('part')
    const r = convertWorkItemToDocument(item.id)
    if (!r.ok) throw new Error(r.code)
    expect(listBlocks(item.id).map((x) => x.text)).toEqual(['Elso bekezdes', 'Masodik bekezdes'])
    expect(listWorkItemParts(item.id)).toHaveLength(2)
  })
  it('a very long text comes over as one uncut paragraph (#1030)', () => {
    initDatabase(':memory:')
    const item = make('note', 'Hosszu szoveg')
    const long = 'szo '.repeat(10_000).trim()
    const a = addWorkItemPart({ work_item_id: item.id, kind: 'text', text: long })
    if (!a.ok) throw new Error('part ' + a.code)
    // editing a long text part is not capped either
    expect(updateWorkItemPart(a.part.id, { text: `${long} vege` }).ok).toBe(true)
    expect(convertWorkItemToDocument(item.id).ok).toBe(true)
    expect(listBlocks(item.id).map((x) => x.text)).toEqual([`${long} vege`])
  })
  it('refuses what it would hide or what is closed, and changes nothing then', () => {
    initDatabase(':memory:')
    const video = make('video', 'Video marad')
    expect(convertWorkItemToDocument(video.id)).toEqual({ ok: false, code: 'convert_unsupported' })
    const withFile = make('composite', 'Sajat fajl')
    getDb().prepare("UPDATE work_items SET source_path = 'x.canvas.json' WHERE id = ?").run(withFile.id)
    expect(convertWorkItemToDocument(withFile.id)).toEqual({ ok: false, code: 'convert_unsupported' })
    const done = make('composite', 'Kesz darab')
    getDb().prepare("UPDATE work_items SET status = 'done' WHERE id = ?").run(done.id)
    expect(convertWorkItemToDocument(done.id)).toEqual({ ok: false, code: 'convert_item_done' })
    const trashed = make('composite', 'Lomtarban')
    setWorkItemDeleted(trashed.id, true)
    expect(convertWorkItemToDocument(trashed.id)).toEqual({ ok: false, code: 'item_not_found' })
    expect(listSections(done.id)).toHaveLength(0)
  })
  it('reachable from the page, the item menu and the chat, in both languages', () => {
    const js = read('web', 'workbench.js')
    expect(js).toContain('data-wb-act="item-to-document"')
    expect(js).toContain('toDocumentOfferHtml(it) + postToCanvasOfferHtml(it)')
    expect(js).toContain("'/to-document'")
    expect(read('src', 'web', 'routes', 'workbench.ts')).toContain("segs[1] === 'to-document'")
    expect(read('src', 'workbench-agent', 'execute.ts')).toContain('convertWorkItemToDocument')
    for (const l of ['hu', 'en']) {
      const s = read('web', 'lang', `${l}.js`)
      for (const k of ['title', 'hint', 'go', 'menu', 'done']) expect(s).toContain(`"workbench.todoc.${k}"`)
    }
  })
})
