// #990: a file linked from the folder tree into the shared Attachments folder becomes an annex of the ORIGINAL. An open
// language version shows that same list, so its page has to be read again -- it used to stay stale until a reload.
import { describe, it, expect, vi } from 'vitest'
import { workbenchHarness, itemsBody, PROJECT, type WorkbenchHarness } from './helpers/workbench-harness.js'

const ORIGINAL = { id: 'orig', title: 'Antrag', type: 'note', status: 'draft', current_version_id: 'v1' }
const VERSION = { id: 'vers', title: 'DE - Antrag', type: 'note', status: 'draft', current_version_id: 'v2' }
const OTHER = { id: 'other', title: 'Más', type: 'note', status: 'draft', current_version_id: 'v3' }

/** Just enough DOM for the "link a file" pop-up; returns a click on the one file it lists. */
function fakePicker(h: WorkbenchHarness): () => Promise<void> {
  const rows: { textContent: string; click: () => void }[] = []
  const element = () => {
    const parts: Record<string, any> = {}
    let onClick = () => {}
    const el: any = {
      innerHTML: '', textContent: '', parentNode: null,
      addEventListener: (type: string, fn: () => void) => { if (type === 'click') onClick = fn },
      appendChild: (child: any) => { rows.push(child) },
      querySelector: (sel: string) => (sel === '#wbLifeFilePickHereBtn' ? null : (parts[sel] = parts[sel] || element())),
      click: () => onClick(),
    }
    return el
  }
  h.doc.createElement = element
  h.doc.removeEventListener = () => {}
  h.doc.body = { appendChild: (el: any) => { el.parentNode = { removeChild: () => { el.parentNode = null } } } }
  return async () => {
    await vi.waitFor(() => expect(rows.some((r) => r.textContent.includes('level.pdf'))).toBe(true))
    rows.find((r) => r.textContent.includes('level.pdf'))!.click()
  }
}

async function linkWhileOpen(open: typeof VERSION): Promise<number> {
  const h = workbenchHarness()
  h.respond((url) => {
    if (url.includes('/preview')) return { status: 200, body: { available: false, reason: 'no_source', message: '-' } }
    if (url.includes('/api/life/list')) return { status: 200, body: { folders: [], files: [{ name: 'level.pdf', rel: 'Hatosagok/level.pdf' }], parent: null } }
    if (url.includes('/project-file-link')) return { status: 201, body: { ok: true, item: ORIGINAL.id, name: 'level.pdf' } }
    const m = url.match(/\/api\/workbench\/items\/(orig|vers|other)(\?[^/]*)?$/)
    if (m) {
      const item = [ORIGINAL, VERSION, OTHER].find((i) => i.id === m[1])!
      const variant = item.id === VERSION.id ? { source_item_id: ORIGINAL.id, lang: 'de', sections: [], new_in_source: [] } : null
      return { status: 200, body: { item, versions: [], parts: [], project: PROJECT, outline: { sections: [], variant } } }
    }
    return { status: 200, body: itemsBody([ORIGINAL, VERSION, OTHER]) }
  })
  h.win.MarvinWorkbench.open('p1', PROJECT.name)
  await vi.waitFor(() => expect(h.html()).toMatch(/wb-items/))
  h.click({ 'data-wb-item': open.id })
  await vi.waitFor(() => expect(h.html()).toContain('wb-editor-head'))
  const pickTheFile = fakePicker(h)
  const reads = () => h.fetchCalls.filter((c) => c.url.split('?')[0]!.endsWith('/api/workbench/items/' + open.id) && (c.init?.method || 'GET') === 'GET').length
  const before = reads()
  h.click({ 'data-wb-act': 'folder-link-file', 'data-wb-folder': 'Munkadarabok/Antrag/Mellékletek' })
  await pickTheFile()
  await vi.waitFor(() => expect(h.toasts.join(' ')).toContain('workbench.filelink.done'))
  await new Promise((r) => setTimeout(r, 20))
  return reads() - before
}

describe('#990: linking an annex from the folder tree refreshes the open document', () => {
  it('the open original is read again', async () => { expect(await linkWhileOpen(ORIGINAL)).toBe(1) })
  it('an open language version of it is read again too', async () => { expect(await linkWhileOpen(VERSION)).toBe(1) })
  it('an unrelated open work item is left alone', async () => { expect(await linkWhileOpen(OTHER)).toBe(0) })
})
