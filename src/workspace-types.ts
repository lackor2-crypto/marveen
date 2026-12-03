// Workspace type registry (#1053, phase 1). PURE data and pure functions: nothing here reads the database, the
// disk or the clock, and no live code reads this file yet (the workspace tabs and the Development workspace
// come in later phases, each with its own approval). One project can hold several workspaces; every workspace
// has a type, and the type decides which files and rules belong to it. The registry is open for more types.

export const WORKSPACE_TYPES = ['administrative', 'development'] as const
export type WorkspaceType = typeof WORKSPACE_TYPES[number]

export interface WorkspaceTypeDef {
  type: WorkspaceType
  /** Screen names, both languages (nothing reaches a screen in one language only). */
  label: { hu: string; en: string }
  hint: { hu: string; en: string }
  /** Files a work item folder may hold in this workspace type (name patterns, `*` = any text). */
  itemFiles: readonly string[]
  /** Control files of the workspace itself (relative to the workspace folder); empty = none. */
  controlFiles: readonly string[]
  /** Folder SUGGESTIONS for a new workspace of this type: a general pattern, nobody has to create them all. */
  suggestedFolders: readonly string[]
}

export const WORKSPACE_REGISTRY: Readonly<Record<WorkspaceType, WorkspaceTypeDef>> = {
  // The existing behaviour of every project today: a work item folder holds only its Context and To-do file.
  administrative: {
    type: 'administrative',
    label: { hu: 'Ügyintézés', en: 'Administration' },
    hint: {
      hu: 'Levelek, beadványok, hivatalos ügyek: a mai működés, változatlanul.',
      en: 'Letters, filings, official matters: how projects work today, unchanged.',
    },
    itemFiles: ['Kontextus - *.md', 'Teendő - *.md'],
    controlFiles: [],
    suggestedFolders: [],
  },
  development: {
    type: 'development',
    label: { hu: 'Fejlesztés', en: 'Development' },
    hint: {
      hu: 'Szoftverfejlesztés: követelmények, specifikáció, döntések, feladatok.',
      en: 'Software development: requirements, specification, decisions, tasks.',
    },
    itemFiles: ['Kontextus - *.md', 'Teendő - *.md', 'Specifikáció - *.md'],
    controlFiles: [
      'PROJECT_CONTROL/MASTER_CONTEXT.md',
      'PROJECT_CONTROL/MASTER_DECISIONS.md',
      'PROJECT_CONTROL/MASTER_TASKS.md',
      'PROJECT_CONTROL/OPEN_QUESTIONS.md',
      'PROJECT_CONTROL/CHANGELOG.md',
      'PROJECT_CONTROL/PROJECT_RULES.md',
    ],
    suggestedFolders: [
      'PROJECT_CONTROL', 'MODULES', 'FEATURES', 'RESEARCH', 'TECHNICAL_DOCUMENTATION', 'DESIGN_AND_UX',
      'DATABASE_AND_ARCHITECTURE', 'INTEGRATIONS', 'TESTING_AND_QA', 'RELEASES', 'ATTACHMENTS', 'ARCHIVE',
    ],
  },
}

export function isWorkspaceType(v: unknown): v is WorkspaceType {
  return typeof v === 'string' && (WORKSPACE_TYPES as readonly string[]).includes(v)
}

export function workspaceTypeDef(type: unknown): WorkspaceTypeDef | null {
  return isWorkspaceType(type) ? WORKSPACE_REGISTRY[type] : null
}

/** A file name against the item file patterns of a type (`*` matches any characters). */
export function itemFileAllowed(type: unknown, name: string): boolean {
  const def = workspaceTypeDef(type)
  if (!def) return false
  return def.itemFiles.some((p) => new RegExp('^' + p.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(name))
}
