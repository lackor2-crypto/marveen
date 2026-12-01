// A work item's TO-DO FILE (Boss TG 3462): "Teendő - <item name>.md" ("To do - ..." on an English install), next to the
// item's context file ("Kontextus - <item name>.md"). The to-dos themselves live in the database (workbench-todos.ts:
// the owner and the agent's workItem.addTodo write them, with due dates and ticks); this file is the READABLE COPY of
// that list, rebuilt from it, so the list sits beside the document like the context file does:
//    - [ ] something still to do (due 2026-10-20)
//    - [x] something done
// Like the context file there is ONE per work item whatever the language (a language version uses its original's), it
// carries the item's NAME and follows a rename. Nothing is read back from the file: edits belong in the Workbench.
// #1045: the file follows the list within a second -- every write of the list queues a refresh (bottom of this module).

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { getDb } from './db.js'
import { logger } from './logger.js'
import { ol } from './owner-lang.js'
import { getProject, type ProjectRow } from './projects.js'
import { getWorkItem, type WorkItemRow } from './workbench.js'
import { listItemTodos, type TodoRow } from './workbench-todos.js'
import { contextOwner, ensureItemContext } from './workbench-item-context.js'
import { isDebateReportTitle } from './debate-report-title.js'
import { followDepotFolderMove, isPlainItem, syncAssetNamesToFile } from './workbench-assets.js'
import { onTodosChanged } from './workbench-todo-events.js'
import { safeFileName } from './project-files.js'
import { writeBlockReason } from './git-guard.js'
import { resolveLifePath } from './life-explorer.js'

import { TODO_PREFIX_HU, TODO_PREFIX_EN, isTodoFileName } from './workbench-note-names.js'
export { TODO_PREFIX_HU, TODO_PREFIX_EN, isTodoFileName }

function ensureTable(): void {
  getDb().exec('CREATE TABLE IF NOT EXISTS work_item_todo_file (item_id TEXT PRIMARY KEY, rel TEXT NOT NULL)')
}

/** "Teendő - <name>.md": the name of the to-do file for an item title. */
export function todoFileName(title: string): string {
  const prefix = ol(TODO_PREFIX_HU, TODO_PREFIX_EN)
  const clean = (safeFileName(title) || 'munkadarab').replace(/\.md$/i, '').slice(0, 150)
  return `${prefix} - ${clean}.md`
}

/** The file's text for a title and its to-dos (open ones first, then the done ones, each in the order they were added). */
export function todoFileText(title: string, todos: Pick<TodoRow, 'text' | 'due_date' | 'done_at'>[]): string {
  const line = (t: Pick<TodoRow, 'text' | 'due_date' | 'done_at'>): string =>
    `- [${t.done_at != null ? 'x' : ' '}] ${t.text.replace(/\s+/g, ' ').trim()}${t.due_date ? ` (${ol('határidő', 'due')} ${t.due_date})` : ''}`
  const open = todos.filter((t) => t.done_at == null)
  const done = todos.filter((t) => t.done_at != null)
  return [
    `# ${ol('Teendők', 'To do')}: ${title}`,
    '',
    ol(
      '> Ezt a fájlt a Munkapad építi a munkadarab teendő-listájából. Szerkeszteni a Munkapadon kell: a fájlba írt változtatás felülíródik.',
      '> The Workbench builds this file from the work item\'s to-do list. Edit the list in the Workbench: changes made to this file are overwritten.',
    ),
    '',
    ...(todos.length ? [...open, ...done].map(line) : [ol('(még nincs teendő)', '(no to-do yet)')]),
    '',
  ].join('\n')
}

/**
 * Makes sure the to-do file exists next to the context file, carries the item's current name and shows the current
 * list. Returns its depot-relative path, or null when the item has no usable folder.
 */
export function ensureItemTodoFile(item: WorkItemRow, project: ProjectRow): string | null {
  ensureTable()
  if (isDebateReportTitle(item.title)) return null // #656: a finished report gets no to-do file
  const owner = contextOwner(item)
  if (owner.id !== item.id) return ensureItemTodoFile(owner, project)
  const ctx = ensureItemContext(item, project)
  if (!ctx.rel) return null
  const folder = dirname(ctx.rel)
  const expected = todoFileName(item.title)
  const db = getDb()
  const row = db.prepare('SELECT rel FROM work_item_todo_file WHERE item_id = ?').get(item.id) as { rel: string } | undefined
  let rel: string | null = null
  if (row && row.rel) {
    const abs = resolveLifePath(row.rel)
    if (abs && existsSync(abs)) rel = row.rel
  }
  // #794 (Boss TG 3512): after a folder rename / move the old file sits in the new folder under its old name: follow it.
  if (!rel && row && row.rel) {
    const abs = resolveLifePath(`${folder}/${basename(row.rel)}`)
    if (abs && existsSync(abs)) rel = `${folder}/${basename(row.rel)}`
  }
  if (!rel) {
    const abs = resolveLifePath(`${folder}/${expected}`)
    if (abs && existsSync(abs)) rel = `${folder}/${expected}`
  }
  if (rel && basename(rel) !== expected) {
    const oldAbs = resolveLifePath(rel)
    const newAbs = oldAbs ? join(dirname(oldAbs), expected) : null
    if (oldAbs && newAbs && !existsSync(newAbs) && !writeBlockReason(`${dirname(rel)}/${expected}`)) {
      try {
        renameSync(oldAbs, newAbs)
        const newRel = `${dirname(rel)}/${expected}`
        followDepotFolderMove(rel, newRel)
        rel = newRel
      } catch (err: any) {
        logger.warn({ item: item.id, err: String(err?.message || err) }, '[item-todos] the to-do file could not follow the new item name')
      }
    }
  }
  const text = todoFileText(item.title, listItemTodos(item.id))
  if (!rel) {
    const relNew = `${folder}/${expected}`
    if (writeBlockReason(relNew)) return null
    const ctxAbs = resolveLifePath(ctx.rel)
    if (!ctxAbs) return null
    try {
      writeFileSync(join(dirname(ctxAbs), expected), text, { flag: 'wx' })
      rel = relNew
    } catch (err: any) {
      if (err?.code === 'EEXIST') rel = relNew
      else {
        logger.warn({ item: item.id, err: String(err?.message || err) }, '[item-todos] the to-do file could not be created')
        return null
      }
    }
  }
  const abs = resolveLifePath(rel)
  if (abs) {
    let cur: string | null = null
    try { cur = readFileSync(abs, 'utf8') } catch { cur = null }
    if (cur !== text && !writeBlockReason(rel)) {
      try { writeFileSync(abs, text) } catch { /* locked or read-only: the next pass tries again */ }
    }
  }
  db.prepare('INSERT INTO work_item_todo_file (item_id, rel) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET rel = excluded.rel').run(item.id, rel)
  try { syncAssetNamesToFile(rel) } catch { /* the materials table may not exist yet */ }
  return rel
}

// ---- #1045: the file follows the list ------------------------------------------------------------------------

/** Changes arriving within this window (the agent adds twenty to-dos at once) become one write per item. */
const REFRESH_DELAY_MS = 300
const pending = new Set<string>()
/** Items whose file could not be written (locked, drive away): the 3-minute pass queues them again. */
const failed = new Set<string>()
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let refreshing = false

export function queueTodoFileRefresh(itemId: string): void {
  pending.add(itemId)
  if (refreshTimer || refreshing) return
  refreshTimer = setTimeout(() => { refreshTimer = null; void drainTodoFileRefreshes() }, REFRESH_DELAY_MS)
  refreshTimer.unref?.()
}

export function retryFailedTodoFiles(): void {
  for (const id of failed) queueTodoFileRefresh(id)
  failed.clear()
}

async function drainTodoFileRefreshes(): Promise<void> {
  if (refreshing) return
  refreshing = true
  try {
    for (const id of pending) { // a Set walk also meets what is added while it runs
      pending.delete(id)
      try { await refreshTodoFile(id) } catch (err: any) {
        failed.add(id)
        logger.warn({ item: id, err: String(err?.message || err) }, '[item-todos] the to-do file could not be refreshed')
      }
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  } finally { refreshing = false }
}

/**
 * One item's file after a change of its list. The usual case (the file is where we left it, under the right name) is
 * an asynchronous read and write, so a slow drive does not hold the server up; only a missing or renamed file takes
 * the full ensureItemTodoFile() way, the same single step the periodic pass takes.
 */
async function refreshTodoFile(itemId: string): Promise<void> {
  const changed = getWorkItem(itemId)
  if (!changed || changed.deleted_at != null) return
  const item = contextOwner(changed)
  if (isDebateReportTitle(item.title) || isPlainItem(item.id)) return
  const project = getProject(item.project_id)
  if (!project || !project.folder_path) return
  ensureTable()
  const row = getDb().prepare('SELECT rel FROM work_item_todo_file WHERE item_id = ?').get(item.id) as { rel: string } | undefined
  if (row && row.rel && basename(row.rel) === todoFileName(item.title)) {
    const abs = resolveLifePath(row.rel)
    if (abs) {
      let cur: string | null = null
      try { cur = await readFile(abs, 'utf8') } catch (err: any) { if (err?.code !== 'ENOENT') throw err }
      if (cur !== null) {
        const text = todoFileText(item.title, listItemTodos(item.id)) // read after the await: the newest list
        if (cur === text || writeBlockReason(row.rel)) return
        // 'r+' never creates: a file renamed away in the meantime does not come back under its old name.
        const bytes = Buffer.from(text, 'utf8')
        const fh = await open(abs, 'r+')
        try {
          await fh.writeFile(bytes)
          await fh.truncate(bytes.length)
        } finally { await fh.close() }
        try { syncAssetNamesToFile(row.rel) } catch { /* the materials table may not exist yet */ }
        return
      }
    }
  }
  ensureItemTodoFile(item, project)
}

onTodosChanged(queueTodoFileRefresh)
