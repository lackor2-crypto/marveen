// Boss TG 4484: a Life-tree file can be linked from the right-click menu of an item's Attachments / Uploads folder
// (as an annex / a material of THAT item). Every other folder (also the box and the item folder) takes a plain file link.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { initDatabase, getDb } from '../db.js'
import { createProject, updateProject, getProject } from '../projects.js'
import { createWorkItem, getWorkItem } from '../workbench.js'
import { addSection } from '../workbench-docmodel.js'
import { createVariant } from '../workbench-doclang.js'
import { ensureWorkItemFolder, listWorkFolders, findWorkItemsBox, itemSubfolderOf } from '../workbench-assets.js'
import { callWorkbench } from './helpers/workbench-route-call.js'

// The file link is kept in <store>/life-mounts.json. Without this the test wrote it into the CHECKOUT's own store/: a second run in the
// same checkout found the first run's link and got 409 instead of 201 (a flake that came only from earlier runs, never in a fresh CI checkout).
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js')
  const { mkdtempSync: mk } = await import('node:fs')
  const { tmpdir: td } = await import('node:os')
  const { join: j } = await import('node:path')
  return { ...actual, STORE_DIR: mk(j(td(), 'wb-flink-item-store-')) }
})
afterAll(() => { rmSync(STORE_DIR, { recursive: true, force: true }) })

let dir = ''
let pid = ''
let itemFolder = ''
let itemId = ''
beforeEach(() => {
  initDatabase(':memory:')
  dir = mkdtempSync(join(tmpdir(), 'wb-flink-item-'))
  process.env['MARVEEN_DEPOT'] = dir
  const p = createProject({ name: 'Nemet' })
  if (!p.ok) throw new Error('projekt')
  pid = p.project.id
  if (!updateProject(pid, { folder_path: 'Projektek/Nemet' }).ok) throw new Error('projektmappa')
  mkdirSync(join(dir, 'Projektek', 'Nemet'), { recursive: true })
  mkdirSync(join(dir, 'Hatosagok'), { recursive: true })
  writeFileSync(join(dir, 'Hatosagok', 'level.pdf'), 'pdf-bytes')
  const w = createWorkItem({ project_id: pid, title: 'Billigkeitsantrag', type: 'document' })
  if (!w.ok) throw new Error('munkadarab')
  const f = ensureWorkItemFolder(w.item)
  if (!f.ok) throw new Error('munkadarab-mappa')
  itemFolder = f.folder
  itemId = w.item.id
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }); delete process.env['MARVEEN_DEPOT'] })

const link = (folder: string) => callWorkbench('/api/workbench/project-file-link', 'POST', { project: pid, folder, rel: 'Hatosagok/level.pdf' })
const folderList = () => listWorkFolders(getProject(pid)!)
const sub = (names: string[]) => folderList().folders.find((f) => f.startsWith(itemFolder + '/') && names.includes(f.slice(itemFolder.length + 1)))

describe('project-file-link into an item folder', () => {
  it('finds the item of its Attachments / Uploads subfolder, and nothing for the box or the item folder', () => {
    const project = getProject(pid)!
    const att = sub(['Mellékletek', 'Attachments'])
    const up = sub(['Feltöltések', 'Uploads'])
    expect(att && up).toBeTruthy()
    expect(itemSubfolderOf(project, att!)).toMatchObject({ kind: 'annex', item: { id: itemId } })
    expect(itemSubfolderOf(project, up!)).toMatchObject({ kind: 'uploads', item: { id: itemId } })
    expect(itemSubfolderOf(project, itemFolder)).toBeNull()
    expect(itemSubfolderOf(project, findWorkItemsBox(project)!)).toBeNull()
  })
  it('no folder refuses a link: the work items box, the item folder and any other subfolder take a plain file link', async () => {
    expect((await link(itemFolder)).status).toBe(201)
    expect((await link(findWorkItemsBox(getProject(pid)!)!)).status).toBe(201)
  })
  it('Attachments: the file becomes an annex of the item and shows there as a link, the original stays', async () => {
    const att = sub(['Mellékletek', 'Attachments'])!
    const r = await link(att)
    expect(r.status).toBe(201)
    const f = (r.body.work_folders.files[att] || []).find((x: { name: string }) => x.name === 'level.pdf')
    expect(f).toMatchObject({ linked: true, annex: true, link: { kind: 'annex', item: itemId } })
    // taking the link off: the annex goes, the original is not touched
    const del = await callWorkbench(`/api/workbench/items/${itemId}/outline/annexes/${f.link.id}`, 'DELETE')
    expect(del.status).toBe(200)
    expect((folderList().files[att] || []).some((x) => x.name === 'level.pdf')).toBe(false)
    expect((await callWorkbench('/api/workbench/project-file-link', 'POST', { project: pid, folder: att, rel: 'Hatosagok/level.pdf' })).status).toBe(201)
  })
  it('Uploads: the file becomes a material of the item and shows there as a link', async () => {
    const up = sub(['Feltöltések', 'Uploads'])!
    const r = await link(up)
    expect(r.status).toBe(201)
    const f = (r.body.work_folders.files[up] || []).find((x: { name: string }) => x.name === 'level.pdf')
    expect(f).toMatchObject({ linked: true, annex: true, link: { kind: 'asset', item: itemId } })
    const del = await callWorkbench(`/api/workbench/items/${itemId}/assets/${f.link.id}`, 'DELETE')
    expect(del.status).toBeLessThan(300)
    expect((folderList().files[up] || []).some((x) => x.name === 'level.pdf')).toBe(false)
  })
  it('#990: a folder shared with a language version links the annex to the original, not refused', async () => {
    const original = getWorkItem(itemId)!
    expect(addSection(itemId, 'Antrag').ok).toBe(true)
    const v = createVariant(original, 'de', null)
    if (!v.ok) throw new Error(v.detail)
    expect(v.item.folder).toBe(itemFolder)
    // The version is returned first by an unordered lookup once its row stands before the original's.
    getDb().prepare('UPDATE work_items SET rowid = -1 WHERE id = ?').run(v.item.id)
    const att = sub(['Mellékletek', 'Attachments'])!
    expect(itemSubfolderOf(getProject(pid)!, att)).toMatchObject({ kind: 'annex', item: { id: itemId } })
    const r = await link(att)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body.item).toBe(itemId)
    expect((r.body.work_folders.files[att] || []).find((x: { name: string }) => x.name === 'level.pdf')).toMatchObject({ link: { kind: 'annex', item: itemId } })
    const up = sub(['Feltöltések', 'Uploads'])!
    expect(itemSubfolderOf(getProject(pid)!, up)).toMatchObject({ kind: 'uploads', item: { id: itemId } })
  })
  // The clicked folder must show what was linked into it: a version that keeps its OWN folder has the original's annexes.
  it('#990: a language version with its own folder shows the annex in the folder it was linked into', async () => {
    const o = createWorkItem({ project_id: pid, title: 'Widerspruch', type: 'document' })
    if (!o.ok) throw new Error('munkadarab')
    expect(addSection(o.item.id, 'Antrag').ok).toBe(true)
    const v = createVariant(o.item, 'de', null) // the original has no folder yet: the version gets none either
    if (!v.ok) throw new Error(v.detail)
    const own = ensureWorkItemFolder(v.item)
    if (!own.ok) throw new Error('valtozat-mappa')
    const att = folderList().folders.find((f) => f.startsWith(own.folder + '/') && /\/(Mellékletek|Attachments)$/.test(f))!
    expect(att).toBeTruthy()
    const r = await link(att)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body.item).toBe(o.item.id)
    const shown = (r.body.work_folders.files[att] || []).filter((x: { name: string }) => x.name === 'level.pdf')
    expect(shown).toMatchObject([{ linked: true, annex: true, link: { kind: 'annex', item: o.item.id } }])
    // the original gets its own folder later: the link stands in both, once each, and taking it off clears both
    const later = ensureWorkItemFolder(getWorkItem(o.item.id)!)
    if (!later.ok) throw new Error('eredeti-mappa')
    expect(later.folder).not.toBe(own.folder)
    const both = folderList()
    const linkedIn = Object.keys(both.files).filter((k) => both.files[k]!.some((x) => x.link?.item === o.item.id)).sort()
    expect(linkedIn).toEqual([att, `${later.folder}/${att.slice(own.folder.length + 1)}`].sort())
    expect((await callWorkbench(`/api/workbench/items/${o.item.id}/outline/annexes/${shown[0].link.id}`, 'DELETE')).status).toBe(200)
    expect(Object.values(folderList().files).flat().some((x) => x.link?.item === o.item.id)).toBe(false)
  })
  it('a missing Life file is refused in both folders', async () => {
    for (const names of [['Mellékletek', 'Attachments'], ['Feltöltések', 'Uploads']]) {
      const r = await callWorkbench('/api/workbench/project-file-link', 'POST', { project: pid, folder: sub(names)!, rel: 'Hatosagok/nincs.pdf' })
      expect(r.status).toBe(404)
    }
  })
})
