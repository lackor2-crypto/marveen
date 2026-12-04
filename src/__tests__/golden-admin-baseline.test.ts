// GOLDEN (before/after) package for the workspaces work (#1053, phase 1).
// It records what the CURRENT administrative behaviour produces -- work item listing and creation, the trigger
// document rule, Context/To-do side of the item folder, the decision log, the Kanban creation rules and their
// refusal texts, project archive and merge, the assistant context -- on an empty in-memory database and a fresh
// depot, with ids and times normalised (they differ run to run). The recorded file (golden/admin-baseline.json) was
// written on commit f98cc72d2 BEFORE any workspace code existed. If this test goes red, the administrative behaviour
// CHANGED. The last test is the RAW half (#1054): the same data read before and after the model, nothing normalised.
// Re-record only on purpose: GOLDEN_RECORD=1 npx vitest run src/__tests__/golden-admin-baseline.test.ts
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initDatabase, getDb, createKanbanCard, createLabel } from '../db.js'
import { createProject, updateProject, getProject, setProjectArchived, listProjects } from '../projects.js'
import {
  createWorkItem, listWorkItems, listDeletedWorkItems, getWorkItem, setWorkItemPinned, setWorkItemInternal,
  setWorkItemNoTrigger, setWorkItemDeleted, purgeWorkItem, countWorkItems, createWorkItemVersion, listWorkItemVersions,
} from '../workbench.js'
import { addDecision, listDecisions, setDecisionRevoked, updateDecision, decisionsForContext } from '../workbench-decisions.js'
import { triggerStateOf, triggerContextLine, triggerBlocksWork, finalizeNeedsTrigger } from '../workbench-trigger.js'
import { mergeProjectInto, projectContents } from '../project-move.js'
import { createCardWithRules } from '../kanban-create.js'
import { applyCardLabels } from '../web/kanban-labels.js'
import { buildContext, SYSTEM_PROMPT } from '../workbench-agent/context.js'
import { ensureWorkspaceModel } from '../dev-workspaces.js'
import { callWorkbench } from './helpers/workbench-route-call.js'

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), 'golden', 'admin-baseline.json')

/** ids and times differ run to run: map them to stable placeholders, in order of first appearance. */
function normalise(value: unknown, depot: string): string {
  const seen = new Map<string, string>()
  const placeholder = (m: string): string => {
    if (!seen.has(m)) seen.set(m, `<id${seen.size + 1}>`)
    return seen.get(m)!
  }
  const text = JSON.stringify(value, (k, v) => {
    if (typeof v === 'number' && (/_at$/.test(k) || k === 'at' || k === 'ts' || k === 'since')) return '<ts>'
    return v
  }, 2)
  return text
    .split(depot).join('<depot>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, placeholder)
    .replace(/(?<![0-9a-zA-Z])[0-9a-f]{8}(?![0-9a-zA-Z])/g, placeholder)
}

/** The "recent events" lines of one second come in no fixed order, and carry today's date: sort each run, mask the date. */
function stableEvents(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length;) {
    if (/^- \d{4}-\d{2}-\d{2} /.test(lines[i]!)) {
      const run: string[] = []
      while (i < lines.length && /^- \d{4}-\d{2}-\d{2} /.test(lines[i]!)) run.push(lines[i++]!.replace(/^- \d{4}-\d{2}-\d{2} /, '- <date> '))
      out.push(...run.sort())
    } else out.push(lines[i++]!)
  }
  return out.join('\n')
}

function cols(table: string): unknown {
  const rows = getDb().prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[]
  return rows.map((r) => ({ name: r.name, type: r.type, notnull: r.notnull, dflt: r.dflt_value, pk: r.pk }))
}

/** Every administrative read of the data `scenario` left behind, as it comes: no id, time or key is touched. */
async function adminReads(): Promise<string> {
  const db = getDb()
  const out: Record<string, unknown> = {}
  const projects = listProjects({ includeArchived: true })
  out['projects'] = projects
  for (const p of projects) {
    const items = listWorkItems(p.id)
    out[`project_${p.id}`] = {
      items, trash: listDeletedWorkItems(p.id), count: countWorkItems(p.id),
      one_by_one: items.map((x) => ({ item: getWorkItem(x.id), versions: listWorkItemVersions(x.id) })),
      decisions: listDecisions(p.id, { includeRevoked: true }), decision_context: decisionsForContext(p.id),
      route_list: (await callWorkbench(`/api/workbench/items?project=${p.id}`, 'GET')).body,
    }
    for (const lang of ['hu', 'en'] as const) {
      for (const x of items) out[`context_${x.id}_${lang}`] = await buildContext(p, getWorkItem(x.id)!, lang)
    }
  }
  for (const t of ['projects', 'work_items', 'work_item_versions', 'workbench_decisions', 'kanban_cards', 'project_links']) {
    out[`table_${t}`] = { columns: db.prepare(`PRAGMA table_info(${t})`).all(), rows: db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() }
  }
  return JSON.stringify(out, null, 2)
}

async function scenario(depot: string, withWorkspaceModel = false): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  initDatabase(':memory:')
  if (withWorkspaceModel) ensureWorkspaceModel()
  mkdirSync(join(depot, 'Projektek', 'Iroda'), { recursive: true })
  process.env['MARVEEN_DEPOT'] = depot

  const p = createProject({ name: 'Iroda fejlesztese' })
  if (!p.ok) throw new Error('project')
  const pid = p.project.id
  if (!updateProject(pid, { folder_path: 'Projektek/Iroda' }).ok) throw new Error('folder')
  const q = createProject({ name: 'Masik projekt' })
  if (!q.ok) throw new Error('project2')
  const qid = q.project.id
  out['projects_created'] = [getProject(pid), getProject(qid)]

  // A. work items at database level
  const mk = (input: Record<string, unknown>) => { const r = createWorkItem({ project_id: pid, ...input } as never); return r.ok ? { ok: true, item: r.item, version: r.version } : r }
  const a = mk({ title: 'Jegyzet alap' })
  const b = mk({ title: 'Level', type: 'document', status: 'in_progress', created_by: 'teszt', prompt: 'Kerem a levelet' })
  const c = mk({ title: 'Belso', type: 'internal' })
  const d = mk({ title: 'Kep', type: 'image' })
  out['create'] = [a, b, c, d,
    mk({ title: '' }), mk({ title: 'x'.repeat(201) }), mk({ title: 'Rossz tipus', type: 'bogus' }),
    mk({ title: 'Rossz allapot', status: 'bogus' })]
  const ida = (a as { item: { id: string } }).item.id
  const idb = (b as { item: { id: string } }).item.id
  const idd = (d as { item: { id: string } }).item.id
  setWorkItemPinned(idd, true, 1_900_000_000_000)
  setWorkItemPinned(idb, true, 1_900_000_001_000)
  setWorkItemInternal(ida, true)
  setWorkItemNoTrigger(idb, true)
  out['list_after_marks'] = listWorkItems(pid)
  out['list_other_project'] = listWorkItems(qid)
  out['by_visible_number'] = [getWorkItem('1M'), getWorkItem('#2M'), getWorkItem('99M'), getWorkItem('')]
  setWorkItemDeleted(idd, true, 1_900_000_002_000)
  out['after_trash'] = { live: listWorkItems(pid), trash: listDeletedWorkItems(pid), count: countWorkItems(pid) }
  out['purge_live'] = purgeWorkItem(ida)
  out['purge_trashed'] = purgeWorkItem(idd)
  out['purge_missing'] = purgeWorkItem('nincs')
  const v2 = createWorkItemVersion(idb, { prompt: 'Masodik valtozat' } as never)
  out['version_2'] = v2
  out['versions'] = listWorkItemVersions(idb)

  // B. creation through the real route, the item folder, the trigger document rule
  const made = await callWorkbench('/api/workbench/items', 'POST', JSON.stringify({ project_id: pid, type: 'document', title: 'Valasz' }), { 'content-type': 'application/json' })
  out['route_create'] = { status: made.status, body: made.body }
  const it = getWorkItem(made.body.item.id)!
  const proj = getProject(pid)!
  const st0 = triggerStateOf(proj, it)
  out['trigger_empty'] = { st: st0, line: triggerContextLine(st0), blocks: triggerBlocksWork(st0), finalize: finalizeNeedsTrigger(st0, false) }
  writeFileSync(join(depot, 'Projektek', 'Iroda', it.folder!, 'Kiváltó irat', 'Hianypotlas.pdf'), 'x')
  const st1 = triggerStateOf(proj, getWorkItem(it.id)!)
  out['trigger_file'] = { st: st1, line: triggerContextLine(st1), blocks: triggerBlocksWork(st1) }
  const nt = await callWorkbench(`/api/workbench/items/${it.id}/no-trigger`, 'POST', JSON.stringify({ no_trigger: true }), { 'content-type': 'application/json' })
  out['route_no_trigger'] = { status: nt.status, body: nt.body }
  const second = await callWorkbench('/api/workbench/items', 'POST', JSON.stringify({ project_id: pid, type: 'note', title: 'Masodik', folder: it.folder }), { 'content-type': 'application/json' })
  out['route_create_in_folder'] = { status: second.status, body: second.body }
  out['route_create_bad'] = [
    (await callWorkbench('/api/workbench/items', 'POST', JSON.stringify({ project_id: pid, title: '' }), { 'content-type': 'application/json' })).body,
    (await callWorkbench('/api/workbench/items', 'POST', JSON.stringify({ project_id: 'nincs', title: 'X' }), { 'content-type': 'application/json' })).body,
  ]
  const listed = await callWorkbench(`/api/workbench/items?project=${pid}`, 'GET')
  // A recorded error answer proves nothing about the list (#1054: `project_id=` recorded "project_required").
  if (listed.status !== 200 || !listed.body.items?.length) throw new Error(`route_list is not a real list: ${listed.status}`)
  // The marks map is keyed by random ids (an all-digit id even jumps to the front of an object): record it as pairs,
  // in the order of the list itself.
  const marks = listed.body.item_marks as Record<string, unknown>
  out['route_list'] = { ...listed.body, item_marks: (listed.body.items as { id: string }[]).map((x) => [x.id, marks[x.id]]) }
  const ctxFile = join(depot, 'Projektek', 'Iroda', it.folder!)
  out['item_folder_files'] = [existsSync(ctxFile)]

  // C. decision log
  const d1 = addDecision({ project_id: pid, text: 'Mindig magyarul', by: 'Boss' })
  const d2 = addDecision({ project_id: pid, text: 'Valasz alairasa', work_item_id: it.id, source: 'agent' })
  out['decisions'] = [d1, d2, addDecision({ project_id: pid, text: '  ' }), addDecision({ project_id: pid, text: 'y'.repeat(501) }),
    addDecision({ project_id: pid, text: 'masik projekt elem', work_item_id: idb.length ? 'nincs' : '' })]
  if (d1.ok) { out['decision_edit'] = updateDecision(d1.decision.id, 'Mindig magyarul, tomören'); out['decision_revoke'] = setDecisionRevoked(d1.decision.id, true) }
  out['decisions_list'] = { active: listDecisions(pid), all: listDecisions(pid, { includeRevoked: true }), context: decisionsForContext(pid) }

  // D. kanban creation rules and refusal texts
  createLabel({ id: 'aaaa1111', name: 'marveen_fejlesztese', color: '#3b82f6' })
  createKanbanCard({ id: 'e0e0e001', title: 'AI Munkapad', status: 'in_progress' } as never)
  applyCardLabels('e0e0e001', ['aaaa1111'])
  createKanbanCard({ id: 'f0f0f001', title: 'Varakozo', status: 'waiting' } as never)
  createKanbanCard({ id: 'd0d0d001', title: 'Regi lezart', status: 'done' } as never)
  const base = { labels: ['marveen_fejlesztese'], status: 'planned', project: pid }
  const attempt = (data: Record<string, unknown>) => { try { return createCardWithRules(data as never) } catch (e) { return { threw: String(e) } } }
  out['kanban'] = [
    attempt({ ...base, title: 'Uj kartya', related: [] }),
    attempt({ ...base, title: 'Kapcsolodo nyitotthoz', related: ['e0e0e001'] }),
    attempt({ ...base, title: 'Kapcsolodo nyitotthoz indokkal', related: ['e0e0e001'], separate_project: 'x' }),
    attempt({ ...base, title: 'Kapcsolodo nyitotthoz indokkal 2', related: ['e0e0e001'], separate_project: 'Ez egy onallo, mas projekt' }),
    attempt({ ...base, title: 'Kapcsolodo varakozohoz', related: ['f0f0f001'] }),
    attempt({ ...base, title: 'Kapcsolodo lezarthoz', related: ['d0d0d001'] }),
    attempt({ ...base, title: 'Kapcsolat nelkul' }),
    attempt({ title: 'Projekt nelkul', labels: ['marveen_fejlesztese'], related: [] }),
    attempt({ title: 'Projekt nelkul indokkal', labels: ['marveen_fejlesztese'], related: [], no_project_reason: 'A tulajdonos igy dontott' }),
    attempt({ ...base, title: 'Rossz prioritas', priority: 'nagyon', related: [] }),
    attempt({ ...base, title: 'Rossz allapot', status: 'bogus', related: [] }),
    attempt({ ...base, title: 'Alfeladat', parent_id: 'e0e0e001', related: [] }),
  ]

  // E. project archive and merge
  out['archive'] = [setProjectArchived(qid, true), getProject(qid), listProjects().map((x) => x.name), listProjects({ includeArchived: true }).map((x) => x.name)]
  out['archived_card'] = attempt({ ...base, project: qid, title: 'Archivaltba', related: [] })
  setProjectArchived(qid, false)
  out['contents_before_merge'] = projectContents(pid)
  const r3 = createProject({ name: 'Forras projekt' })
  if (!r3.ok) throw new Error('project3')
  const sid = r3.project.id
  updateProject(sid, { folder_path: 'Projektek/Forras' })
  mkdirSync(join(depot, 'Projektek', 'Forras'), { recursive: true })
  const srcItem = await callWorkbench('/api/workbench/items', 'POST', JSON.stringify({ project_id: sid, type: 'document', title: 'Osszevont level' }), { 'content-type': 'application/json' })
  out['merge_source_item'] = { status: srcItem.status, body: srcItem.body }
  out['merge_same'] = mergeProjectInto(sid, sid)
  out['merge_missing'] = [mergeProjectInto('nincs', pid), mergeProjectInto(sid, 'nincs')]
  out['merge'] = mergeProjectInto(sid, pid)
  out['after_merge'] = { source: getProject(sid) ?? null, target_items: listWorkItems(pid).map((x) => ({ title: x.title, folder: x.folder, project_id: x.project_id, source_path: x.source_path })) }

  // F. the assistant context and the system prompt
  out['agent_system_prompt'] = SYSTEM_PROMPT
  for (const lang of ['hu', 'en'] as const) {
    const bc = await buildContext(getProject(pid)!, getWorkItem(it.id)!, lang)
    out[`agent_context_${lang}`] = { parts: bc.parts, truncated: bc.truncated, system: bc.system, text: stableEvents(bc.contextText) }
  }

  // G. the database columns of the tables the workspaces work touches
  out['schema'] = Object.fromEntries(['projects', 'work_items', 'work_item_versions', 'workbench_decisions', 'kanban_cards', 'project_links'].map((t) => [t, cols(t)]))
  return out
}

describe('golden: the administrative behaviour of the Workbench and the Kanban', () => {
  it('matches the recording made before any workspace code existed', async () => {
    const depot = mkdtempSync(join(tmpdir(), 'marveen-golden-'))
    // Frozen clock: rows made in one second would otherwise sort differently when the second turns mid-run.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T10:00:00Z') })
    try {
      const got = normalise(await scenario(depot), depot)
      if (process.env['GOLDEN_RECORD'] === '1') { writeFileSync(GOLDEN, got + '\n'); return }
      expect(existsSync(GOLDEN)).toBe(true)
      expect(got + '\n').toBe(readFileSync(GOLDEN, 'utf-8'))
    } finally {
      vi.useRealTimers()
      rmSync(depot, { recursive: true, force: true })
      delete process.env['MARVEEN_DEPOT']
    }
  }, 60_000)

  // The AFTER half: the same scenario with the whole workspace model created (tables, triggers). The output must
  // equal the recording with the same id/time placeholders as above and NO key filtered out.
  it('matches the same recording with the workspace model in place (no key filtered)', async () => {
    const depot = mkdtempSync(join(tmpdir(), 'marveen-golden-after-'))
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T10:00:00Z') })
    try {
      const got = normalise(await scenario(depot, true), depot)
      expect(got + '\n').toBe(readFileSync(GOLDEN, 'utf-8'))
    } finally {
      vi.useRealTimers()
      rmSync(depot, { recursive: true, force: true })
      delete process.env['MARVEEN_DEPOT']
    }
  }, 60_000)

  // RAW before/after (#1054, the owner's condition): one database, one depot, the model is created in between, and
  // the two readings are compared character by character -- no placeholder, no mask, no sorting.
  it('raw: the same data reads byte-for-byte the same before and after the workspace model', async () => {
    const depot = mkdtempSync(join(tmpdir(), 'marveen-golden-raw-'))
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T10:00:00Z') })
    try {
      await scenario(depot)
      await adminReads() // a first reading may create things lazily; it must not count as a difference
      const before = await adminReads()
      expect(await adminReads()).toBe(before) // the reading itself is stable, so a difference below is the model's
      expect(before).toContain('Osszevont level') // not an empty comparison
      expect(before).not.toContain('"error": "project_required"') // the list route answered with the list
      ensureWorkspaceModel()
      expect(await adminReads()).toBe(before)
    } finally {
      vi.useRealTimers()
      rmSync(depot, { recursive: true, force: true })
      delete process.env['MARVEEN_DEPOT']
    }
  }, 60_000)
})
