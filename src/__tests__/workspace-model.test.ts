// #1053 phase 1: the workspace data model -- registry, idempotent creation, old databases, the NULL branch.
import { describe, it, expect, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import { initDatabase, getDb } from '../db.js'
import { createProject } from '../projects.js'
import { createWorkItem, getWorkItem, listWorkItems } from '../workbench.js'
import { ensureWorkspaceModel, ensureWorkspaceTablesOn, createWorkspace, listWorkspaces } from '../dev-workspaces.js'
import { WORKSPACE_TYPES, WORKSPACE_REGISTRY, isWorkspaceType, itemFileAllowed, workspaceTypeDef } from '../workspace-types.js'

const tables = () => (getDb().prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name)
const NEW_TABLES = ['project_workspaces', 'spec_versions', 'spec_events', 'dev_item_state', 'card_specs', 'spec_link_log', 'owner_eligible', 'system_owner', 'owner_transfers', 'owner_log', 'owner_codes', 'user_origin', 'owner_meta']

describe('workspace type registry', () => {
  it('knows administrative and development, both with screen text in both languages', () => {
    expect([...WORKSPACE_TYPES]).toEqual(['administrative', 'development'])
    for (const t of WORKSPACE_TYPES) {
      const d = WORKSPACE_REGISTRY[t]
      expect(d.label.hu && d.label.en && d.hint.hu && d.hint.en).toBeTruthy()
    }
    expect(isWorkspaceType('development')).toBe(true)
    expect(isWorkspaceType('bogus')).toBe(false)
    expect(workspaceTypeDef('bogus')).toBeNull()
  })
  it('administrative keeps today\'s two files; development has the wider list and the control files', () => {
    expect(itemFileAllowed('administrative', 'Kontextus - Level.md')).toBe(true)
    expect(itemFileAllowed('administrative', 'Teendő - Level.md')).toBe(true)
    expect(itemFileAllowed('administrative', 'Specifikáció - Level.md')).toBe(false)
    expect(itemFileAllowed('development', 'Specifikáció - Funkció.md')).toBe(true)
    expect(itemFileAllowed('development', 'Jogi kontextus.md')).toBe(false)
    expect(itemFileAllowed('bogus', 'Kontextus - X.md')).toBe(false)
    expect(WORKSPACE_REGISTRY.administrative.controlFiles).toEqual([])
    expect(WORKSPACE_REGISTRY.development.controlFiles).toContain('PROJECT_CONTROL/MASTER_CONTEXT.md')
  })
})

describe('the model is created idempotently and changes nothing that exists', () => {
  beforeEach(() => { initDatabase(':memory:') })

  it('creates every table once; a second and a third call change nothing', () => {
    ensureWorkspaceModel()
    for (const t of NEW_TABLES) expect(tables()).toContain(t)
    const snap = () => JSON.stringify(getDb().prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all())
    const first = snap()
    ensureWorkspaceModel(); ensureWorkspaceModel()
    expect(snap()).toBe(first)
  })

  it('an OLD database (work items without the column) gets exactly one new nullable column, rows keep NULL', () => {
    const p = createProject({ name: 'Regi' }); if (!p.ok) throw new Error('p')
    const r = createWorkItem({ project_id: p.project.id, title: 'Regi munkadarab', type: 'document' }); if (!r.ok) throw new Error('i')
    const before = (getDb().prepare('PRAGMA table_info(work_items)').all() as { name: string }[]).map((c) => c.name)
    expect(before).not.toContain('workspace_id')
    ensureWorkspaceModel()
    const after = getDb().prepare('PRAGMA table_info(work_items)').all() as { name: string; notnull: number; dflt_value: unknown }[]
    expect(after.map((c) => c.name)).toEqual([...before, 'workspace_id'])
    const col = after.find((c) => c.name === 'workspace_id')!
    expect(col.notnull).toBe(0); expect(col.dflt_value).toBeNull()
    expect((getWorkItem(r.item.id) as { workspace_id?: string | null }).workspace_id).toBeNull()
    // the existing listing is untouched: same rows, same order, the item is there
    expect(listWorkItems(p.project.id).map((x) => x.title)).toEqual(['Regi munkadarab'])
  })

  it('works on a database that has no work_items table at all (fresh instance order)', () => {
    const bare = new Database(':memory:')
    bare.exec('CREATE TABLE dashboard_users (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, created_at INTEGER, updated_at INTEGER, disabled INTEGER DEFAULT 0)')
    ensureWorkspaceTablesOn(bare)
    ensureWorkspaceTablesOn(bare)
    expect((bare.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='project_workspaces'").get() as { n: number }).n).toBe(1)
    bare.close()
  })

  it('a workspace needs a known type and a unique name inside its project; nothing writes work_items.workspace_id', () => {
    ensureWorkspaceModel()
    const p = createProject({ name: 'Freebird proba' }); if (!p.ok) throw new Error('p')
    const w = createWorkspace({ id: 'w1', projectId: p.project.id, type: 'development', name: 'Fejlesztes' })
    expect(w.type).toBe('development')
    expect(() => createWorkspace({ id: 'w2', projectId: p.project.id, type: 'bogus', name: 'X' })).toThrow()
    expect(() => createWorkspace({ id: 'w3', projectId: p.project.id, type: 'development', name: 'Fejlesztes' })).toThrow()
    expect(listWorkspaces(p.project.id).map((x) => x.id)).toEqual(['w1'])
    const r = createWorkItem({ project_id: p.project.id, title: 'Uj', type: 'note' }); if (!r.ok) throw new Error('i')
    expect((getWorkItem(r.item.id) as { workspace_id?: string | null }).workspace_id).toBeNull()
  })
})
