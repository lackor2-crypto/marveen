// #1030, Boss 2026-11-29: "mindegy mekkora, akkor is le kell tudni kezelni" -- a document has no size limit (the 2000-block,
// 200-section, 20 000-character and 20 MB page-save caps are gone, and no import silently cuts a long file), and a big
// document stays usable: a page save used to renumber every block once per block (1900 blocks froze the dashboard 46 s).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDatabase, getDb } from '../db.js'
import { createProject } from '../projects.js'
import { createWorkItem } from '../workbench.js'
import { addBlock, addBlocks, addSection, documentOutline, listBlocks, replacePage } from '../workbench-docmodel.js'
import { fileToBlocks } from '../workbench-docembed.js'
import { parseTextToPage } from '../workbench-textdoc.js'
import { callWorkbench } from './helpers/workbench-route-call.js'

describe('a document has no size limit', () => {
  let depot = ''
  let itemId = ''
  const texts = () => listBlocks(itemId).map((b) => b.text)
  const knownIds = () => documentOutline(itemId).sections.flatMap((s) => [s.id, ...s.blocks.map((b) => b.id)])
  const pageNow = () => documentOutline(itemId).sections.map((s) => ({ id: s.id, title: s.title, blocks: s.blocks.map((b) => ({ id: b.id, kind: b.kind, text: b.text })) }))

  beforeEach(() => {
    initDatabase(':memory:')
    depot = mkdtempSync(join(tmpdir(), 'marveen-nolimit-'))
    process.env['MARVEEN_DEPOT'] = depot
    const p = createProject({ name: 'Iroda' })
    if (!p.ok) throw new Error('project')
    const w = createWorkItem({ project_id: p.project.id, title: 'Book', type: 'document' })
    if (!w.ok) throw new Error('item')
    itemId = w.item.id
  })
  afterEach(() => {
    rmSync(depot, { recursive: true, force: true })
    delete process.env['MARVEEN_DEPOT']
  })

  it('takes more than 2000 blocks and 200 sections, and one block more after that', () => {
    const sections = Array.from({ length: 250 }, (_, i) => ({ title: `S${i}`, blocks: Array.from({ length: 10 }, (_, j) => ({ text: `p ${i}.${j}` })) }))
    expect(replacePage(itemId, sections, [], 'owner').ok).toBe(true)
    expect(listBlocks(itemId)).toHaveLength(2500)
    const last = documentOutline(itemId).sections.at(-1)!
    expect(addBlock(itemId, last.id, { text: 'one more', author: 'owner' }).ok).toBe(true)
    expect(addSection(itemId, 'one more section').ok).toBe(true)
    expect(texts().at(-1)).toBe('one more')
  })

  it('takes a paragraph of any length, uncut', () => {
    const long = 'word '.repeat(20_000).trim()
    const r = replacePage(itemId, [{ title: 'A', blocks: [{ text: long }] }], [], 'owner')
    expect(r.ok).toBe(true)
    expect(texts()).toEqual([long])
    expect(parseTextToPage(long, 'Book').flatMap((s) => s.blocks as { text: string }[]).map((b) => b.text)).toEqual([long])
  })

  it('builds a long file into the page whole (no 300-block / 200-row cut)', () => {
    const doc = fileToBlocks(Buffer.from(Array.from({ length: 900 }, (_, i) => `paragraph ${i}`).join('\n\n')), 'book.txt')
    expect(doc.ok && doc.blocks).toHaveLength(900)
    const csv = fileToBlocks(Buffer.from(Array.from({ length: 700 }, (_, i) => `row;${i}`).join('\n')), 'long.csv')
    expect(csv.ok && csv.blocks[0]!.text.split('\n')).toHaveLength(700)
  })

  it('saves a page whose request is bigger than the general 20 MB body cap', async () => {
    const blocks = Array.from({ length: 22 }, (_, i) => ({ text: `${i} ` + 'x'.repeat(1_000_000) }))
    const r = await callWorkbench(`/api/workbench/items/${itemId}/outline/page`, 'POST', { sections: [{ title: 'A', blocks }], known: [] })
    expect(r.status).toBe(200)
    expect(listBlocks(itemId)).toHaveLength(22)
  }, 60_000)

  it('keeps the order on a page save: moved, new, removed, and what the page never knew', () => {
    replacePage(itemId, [{ title: 'A', blocks: ['a', 'b', 'c', 'd'].map((text) => ({ text })) }], [], 'owner')
    const page = pageNow()
    const known = knownIds()
    // the agent adds one the open page does not know about
    addBlock(itemId, page[0]!.id, { text: 'agent', position: 1, author: 'agent' })
    const [a, , c, d] = page[0]!.blocks
    page[0]!.blocks = [d!, { text: 'new' } as never, a!, c!]
    expect(replacePage(itemId, page, known, 'owner').ok).toBe(true)
    expect(texts()).toEqual(['d', 'new', 'a', 'c', 'agent'])
    expect(listBlocks(itemId).map((b) => b.position)).toEqual([0, 1, 2, 3, 4])
  })

  it('inserts a whole file in the middle in order', () => {
    replacePage(itemId, [{ title: 'A', blocks: [{ text: 'first' }, { text: 'last' }] }], [], 'owner')
    const sec = documentOutline(itemId).sections[0]!.id
    const r = addBlocks(itemId, sec, [{ text: 'one' }, { text: 'two' }], { position: 1, author: 'owner' })
    expect(r).toEqual({ added: 2, failed: null })
    expect(texts()).toEqual(['first', 'one', 'two', 'last'])
    expect(listBlocks(itemId).map((b) => b.position)).toEqual([0, 1, 2, 3])
  })

  it('a page save writes each block a fixed number of times, however long the page is', () => {
    const rowWrites = (n: number): number => {
      replacePage(itemId, [{ title: 'A', blocks: Array.from({ length: n }, (_, i) => ({ text: `p${i}` })) }], knownIds(), 'owner')
      const page = pageNow()
      const total = () => (getDb().prepare('SELECT total_changes() AS n').get() as { n: number }).n
      const before = total()
      expect(replacePage(itemId, page, knownIds(), 'owner').ok).toBe(true)
      return (total() - before) / n
    }
    // before the fix this grew with the page (about n writes per block); now it is a small constant
    expect(rowWrites(400)).toBeLessThan(8)
    expect(rowWrites(1600)).toBeLessThan(8)
  }, 120_000)

  it('reads the block list once while nothing changes, and never serves a stale one', () => {
    replacePage(itemId, [{ title: 'A', blocks: [{ text: 'a' }] }], [], 'owner')
    const sec = documentOutline(itemId).sections[0]!.id
    texts()
    const spy = vi.spyOn(getDb(), 'prepare')
    const listReads = () => spy.mock.calls.filter(([sql]) => String(sql).startsWith('SELECT b.* FROM wb_doc_blocks')).length
    for (let i = 0; i < 10; i++) expect(texts()).toEqual(['a'])
    expect(listReads()).toBe(0)
    spy.mockRestore()
    // what a caller does to its copy stays its own
    listBlocks(itemId)[0]!.text = 'changed by a caller'
    expect(texts()).toEqual(['a'])
    addBlock(itemId, sec, { text: 'b', author: 'owner' })
    expect(texts()).toEqual(['a', 'b'])
    // a rolled back write must not stay in the list
    expect(() => getDb().transaction(() => {
      addBlock(itemId, sec, { text: 'ghost', author: 'owner' })
      expect(texts()).toEqual(['a', 'b', 'ghost'])
      throw new Error('rollback')
    })()).toThrow('rollback')
    expect(texts()).toEqual(['a', 'b'])
  })
})
