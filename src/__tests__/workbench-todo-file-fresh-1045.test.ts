// #1045: the to-do file followed the list only at the hourly full pass: a to-do lives in its own table, so the 3-minute
// pass (which looks at work_items.updated_at) skipped the item. Same class: a material taken off the item.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { initDatabase, getDb } from '../db.js'
import { createProject, updateProject } from '../projects.js'
import { getWorkItem } from '../workbench.js'
import { registerAsset, unlinkAsset } from '../workbench-assets.js'
import { addTodo, updateTodo, deleteTodo } from '../workbench-todos.js'
import { sweepItemContexts, readItemContext, markPlainItem } from '../workbench-item-context.js'
import { todoFileName, isTodoFileName } from '../workbench-item-todos.js'
import { callWorkbench } from './helpers/workbench-route-call.js'

let dir = ''
let pid = ''
let itemId = ''
beforeEach(async () => {
  initDatabase(':memory:')
  dir = mkdtempSync(join(tmpdir(), 'wb-todo-fresh-'))
  process.env['MARVEEN_DEPOT'] = dir
  const p = createProject({ name: 'Nemet' })
  if (!p.ok) throw new Error('project')
  pid = p.project.id
  if (!updateProject(pid, { folder_path: 'Projektek/Nemet' }).ok) throw new Error('project folder')
  mkdirSync(join(dir, 'Projektek', 'Nemet'), { recursive: true })
  const c = await callWorkbench('/api/workbench/items', 'POST', { project_id: pid, type: 'document', title: 'Wohngeld' })
  itemId = c.body.item.id as string
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }); delete process.env['MARVEEN_DEPOT'] })

const item = () => getWorkItem(itemId)!
const abs = (rel: string) => join(dir, ...rel.split('/'))
const todoRel = () => `${dirname(readItemContext(item())!.rel)}/${todoFileName('Wohngeld')}`
const todoText = () => readFileSync(abs(todoRel()), 'utf8')

/** The live situation: everything was swept, and nothing about the ITEM changed for a day. */
async function settled(): Promise<void> {
  await sweepItemContexts({ full: true })
  getDb().prepare('UPDATE work_items SET updated_at = updated_at - 86400 WHERE id = ?').run(itemId)
}

/** Waits for the file to satisfy the check; the 3-minute pass runs too, as on the live system. */
async function soon(check: () => boolean): Promise<boolean> {
  await sweepItemContexts()
  for (let i = 0; i < 60; i++) {
    if (check()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return check()
}

describe('#1045: the to-do file follows the list within seconds', () => {
  it('add, tick, edit and delete through the page routes', async () => {
    await settled()
    const a = await callWorkbench('/api/workbench/todos', 'POST', { item_id: itemId, text: 'Attach the payslips' })
    expect(a.status).toBe(200)
    expect(await soon(() => todoText().includes('- [ ] Attach the payslips'))).toBe(true)
    const id = a.body.todo.id as string
    await callWorkbench(`/api/workbench/todos/${id}`, 'PATCH', { done: true })
    expect(await soon(() => todoText().includes('- [x] Attach the payslips'))).toBe(true)
    await callWorkbench(`/api/workbench/todos/${id}`, 'PATCH', { text: 'Attach three payslips' })
    expect(await soon(() => todoText().includes('- [x] Attach three payslips'))).toBe(true)
    await callWorkbench(`/api/workbench/todos/${id}`, 'DELETE')
    expect(await soon(() => !todoText().includes('payslips'))).toBe(true)
  })

  it('writers that do not go through the page routes (the agent, the checks) are followed too, with no pass at all', async () => {
    await settled()
    for (let i = 1; i <= 20; i++) {
      const r = addTodo({ work_item_id: itemId, text: `Step ${i}`, by: 'agent', source: 'agent' })
      if (!r.ok) throw new Error('addTodo')
      if (i === 1) updateTodo(r.todo.id, { done: true })
      if (i === 2) deleteTodo(r.todo.id)
    }
    let ok = false
    for (let i = 0; i < 60 && !ok; i++) {
      await new Promise((r) => setTimeout(r, 50))
      ok = todoText().includes('- [ ] Step 20') && todoText().includes('- [x] Step 1') && !/\] Step 2$/m.test(todoText())
    }
    expect(ok).toBe(true)
    expect(readdirSync(abs(dirname(todoRel()))).filter(isTodoFileName)).toEqual([todoFileName('Wohngeld')])
  })

  it('a to-do on a brand new item makes the file at once', async () => {
    addTodo({ work_item_id: itemId, text: 'First one' })
    let ok = false
    for (let i = 0; i < 60 && !ok; i++) {
      await new Promise((r) => setTimeout(r, 50))
      const ctx = readItemContext(item())
      ok = !!ctx && existsSync(abs(todoRel())) && todoText().includes('- [ ] First one')
    }
    expect(ok).toBe(true)
  })

  it('a plain item still gets no generated file', async () => {
    markPlainItem(itemId)
    addTodo({ work_item_id: itemId, text: 'No file for me' })
    await new Promise((r) => setTimeout(r, 1500))
    expect(readItemContext(item())).toBeNull()
  })

  it('same class: a material taken off the item leaves the context file at the next 3-minute pass', async () => {
    writeFileSync(abs('Projektek/Nemet/linked-note.txt'), 'hello')
    const a = registerAsset(itemId, 'Projektek/Nemet/linked-note.txt', 'linked-note.txt', 'x'.repeat(64), 5, null)
    await settled()
    getDb().prepare('UPDATE work_item_assets SET created_at = created_at - 86400 WHERE work_item_id = ?').run(itemId)
    expect(readItemContext(item())!.text).toContain('linked-note.txt')
    expect(unlinkAsset(itemId, a.id)).toBe(true)
    await sweepItemContexts()
    expect(readItemContext(item())!.text).not.toContain('linked-note.txt')
  })
})
