/**
 * MUNKADARAB SAJAT MAPPAJA ES ANYAGAI (kanban #441, v4 spec 0. fazis,
 * K-0.9 ... K-0.18).
 *
 * Boss (2026-09-28): "hogy lehet azt az MD-fajt feltoltenem ebbe az
 * implementacios tervbe, hogy itt olvasd. Szoval, hogy ne egy masik
 * munkadarabot nyisson." Es: "irodan belul letre kellett volna hozni egy
 * mappat hogy xy munkadarab ... es az ala tenni." Eddig minden feltoltott
 * fajlbol UJ munkadarab lett, a fajl pedig omlesztve a projekt mappajaba ment.
 *
 * Harom dolog all itt, egy helyen (a felulet vegpontja ES az agent toolja is
 * ezt hasznalja -- ket ut nem csuszhat szet):
 *
 *   1. SAJAT MAPPA. Minden munkadarab kaphat egy almappat a projekt mappajaban,
 *      a neve a munkadarab neve (`work_items.folder`, projekt-relativ). Foglalt
 *      nevnel `nev (2)` lesz -- egy MASIK munkadarab mappajaba nem irunk.
 *   2. ANYAGOK. Egy MEGLEVO munkadarabhoz barmennyi fajl csatolhato
 *      (`work_item_assets`): a fajl a munkadarab mappajaba kerul, a sor
 *      megjegyzi a tartalom ujjlenyomatat (sha256), a meretet es a TAMOGATASI
 *      ALLAPOTOT (K-0.15): olvashato / felhasznalhato / feldolgozo kell /
 *      nem tamogatott -- hogy az agent ne higgye, minden fajlt el tud olvasni.
 *   3. RENDRAKAS (K-0.12). A regi, a projekt fomappajaban omlesztve allo
 *      forrasfajl atkerulhet a munkadarab mappajaba; a munkadarab ES a
 *      verzioi utvonala egy tranzakcioban frissul, igy a kapcsolat nem szakad.
 *      Mas munkadarab altal is hasznalt fajlhoz nem nyulunk.
 *
 * A regi fajl SOSE VESZ EL: a Marveen tovabbra sem ir felul semmit
 * (`writeProjectFile` szabad nevet keres), es az athelyezes is szabad nevre megy.
 */
import { annexOwnerId } from './workbench-docannex.js'
import { isOwnOutputPath, isSpeechKind, recogniserInstalled, transcriptInfo, type TranscriptInfo } from './workbench-media-state.js'
import { drainSteps, drainStepsYielding, type Steps } from './yielding.js'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, sep } from 'node:path'
import { getDb } from './db.js'
import { APP_LANG } from './config.js'
import { getProject, listProjects, cleanFolderRel, type ProjectRow } from './projects.js'
import { resolveLifePath, toLifeRel, trashLife, copyLife } from './life-explorer.js'
import { mountsInside, fileMountsInside, isFileMount, removeMount, listMounts, moveFileMount } from './life-mounts.js'
import { safeLifeName, lifeName } from './life-tree.js'
import { fileKind } from './file-kind.js'
import { isCanvasFile } from './workbench-graphic.js'
import { captureFileRefs, recordFileTrash } from './workbench-file-trash.js'
import { OFFICE_CONVERTIBLE } from './office-convert.js'
import { writeBlockReason } from './git-guard.js'
import { ol } from './owner-lang.js'
import { SNAPSHOT_FILE, SNAPSHOT_FALLBACK_DIR } from './workbench-snapshot.js'
import { annotateMisplaced, adviseUpload, type Misplaced, type UploadAdvice } from './workbench-misplaced.js'
import { folderWasMade, noteFolderMade, noteOneStandardFolder, standardFolderListing, itemStandardFolderNames, projectFileTarget, makeProjectFolder, writeProjectFile, safeFileName, type WriteOutcome, freeFileName, attachmentsFolderFor, finishedFolderFor, FINISHED_FOLDER_NAMES, FINISHED_FOLDER_OLD_NAMES, uploadsFolderFor, agentRefsFolderFor, DEBATE_FOLDER_NAMES, DEBATE_FOLDER_OLD_NAMES, ensureItemStandardFolders, ensureLetterFolders, itemStandardFolderMakers, letterFolderMakers, AGENT_REFS_FOLDER_NAMES, AGENT_REFS_FOLDER_OLD_NAMES, TRIGGER_FOLDER_NAMES, triggerFolderFor, ensureProjectHasFolder, versionsFolderFor, receiptFolderFor, type FileErrorCode } from './project-files.js'
import { ensureWorkbenchTables, setWorkItemDeleted, getWorkItem, getWorkItemVersion, listWorkItemParts, TITLE_MAX, type WorkItemRow } from './workbench.js'
import { dataBytes, dataSha256, fileEqualsData, fileSha256, type UploadData } from './upload-stream.js'
import { listFolderLinks } from './workbench-folder-links.js'
import { isContextFileName, isTodoFileName } from './workbench-note-names.js'
import { docKind, docReadSummary, startDocRead, type DocReadSummary } from './workbench-docread.js'

/** #479: the create form's "directly in the project folder" place (not a group of the work items box). Stored in container_folder. */
export const PROJECT_ROOT_PLACE = '@project'

/** Egy mappanev hossza (a Windows teljes-ut korlatja miatt rovidebb, mint a fajlnev). */
export const FOLDER_NAME_MAX = 80
/** Egy munkadarab legfeljebb ennyi anyagot tarthat (egy vegtelen lista nem anyag, hanem hiba). */
export const ASSETS_MAX_PER_ITEM = 500

// ---------------------------------------------------------------------------
// Tablak
// ---------------------------------------------------------------------------

let tablesDb: unknown = null

/** A `work_items.folder` oszlop es a `work_item_assets` tabla. Idempotens. */
export function ensureAssetTables(): void {
  ensureWorkbenchTables()
  const db = getDb()
  if (tablesDb === db) return
  const iCols = new Set((db.prepare('PRAGMA table_info(work_items)').all() as { name: string }[]).map((c) => c.name))
  if (!iCols.has('folder')) db.exec('ALTER TABLE work_items ADD COLUMN folder TEXT')
  // #481: a stable hidden id per folder (the .marveen-id file inside it), so a folder renamed or moved outside
  // Marvin is found again by id and not only by path.
  db.exec('CREATE TABLE IF NOT EXISTS work_folder_ids (project_id TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (project_id, id))')
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_item_assets (
      id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      support TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT
    )
  `)
  // Levett anyag (a fajl a mappaban marad): a sor megmarad `removed_at`-tel,
  // kulonben a mappa-szinkron a kovetkezo listazasnal visszavenne a listara.
  const aCols = new Set((db.prepare('PRAGMA table_info(work_item_assets)').all() as { name: string }[]).map((c) => c.name))
  if (!aCols.has('removed_at')) db.exec('ALTER TABLE work_item_assets ADD COLUMN removed_at INTEGER')
  // #681: the standard folders are provisioned ONCE per item. After that a folder the user deleted is never made again,
  // and the items that existed when this table first appeared that already have a folder count as provisioned (nothing is re-created for them).
  const hadStdTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work_item_std_folders'").get()
  db.exec('CREATE TABLE IF NOT EXISTS work_item_std_folders (work_item_id TEXT PRIMARY KEY, done_at INTEGER NOT NULL)')
  if (!hadStdTable) db.exec('INSERT OR IGNORE INTO work_item_std_folders (work_item_id, done_at) SELECT id, CAST(strftime(\'%s\', \'now\') AS INTEGER) * 1000 FROM work_items WHERE folder IS NOT NULL AND folder != \'\'')
  db.exec('CREATE INDEX IF NOT EXISTS idx_work_item_assets_item ON work_item_assets(work_item_id, created_at)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_work_item_assets_sha ON work_item_assets(work_item_id, sha256)')
  tablesDb = db
}

// ---------------------------------------------------------------------------
// Tamogatasi allapot (K-0.15)
// ---------------------------------------------------------------------------

/**
 *  - `readable`         az agent el tudja olvasni a tartalmat (szoveg, jegyzet)
 *  - `usable`           a tartalmat nem olvassa, de felhasznalhato (kep a vasznon,
 *                       video a lejatszoban, PDF/office az elonezetben)
 *  - `needs_processor`  feltoltheto, de a tartalom ertelmezesehez kulon
 *                       feldolgozo kell, ami ezen a gepen nincs (hang: #986 ota a
 *                       helyi beszedfelismero irja at, ha telepitve van)
 *  - `unsupported`      nem toltjuk fel (futtathato fajl)
 */
export type AssetSupport = 'readable' | 'usable' | 'needs_processor' | 'unsupported'
export const ASSET_SUPPORTS: AssetSupport[] = ['readable', 'usable', 'needs_processor', 'unsupported']

/** Futtathato / telepito fajlok: egy munkadarab anyaga nem lehet program. */
const BLOCKED_EXT = new Set(['exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'ps1', 'vbs', 'jar', 'dll', 'sys', 'lnk', 'reg', 'app', 'dmg', 'apk'])

export function assetSupport(name: string): AssetSupport {
  const ext = extname(String(name || '')).slice(1).toLowerCase()
  if (BLOCKED_EXT.has(ext)) return 'unsupported'
  if (isCanvasFile(name)) return 'usable'
  const k = fileKind(name).kind
  if (k === 'text') return 'readable'
  // 1/A (K-1.1): a PDF, az irodai fajl es az e-mail oldalankent olvashato
  // (szovegreteg, szukseg eseten szovegfelismeres -- workbench-docread.ts).
  if (k === 'pdf' || ext === 'eml' || OFFICE_CONVERTIBLE[ext]) return 'readable'
  if (k === 'image' || k === 'video') return 'usable'
  if (k === 'audio') return 'needs_processor'
  if (['wav', 'mp3', 'm4a', 'ogg', 'oga', 'flac', 'aac', 'opus'].includes(ext)) return 'needs_processor'
  if (['heic', 'heif', 'tif', 'tiff', 'bmp', 'svg'].includes(ext)) return 'usable'
  if (ext === 'msg') return 'needs_processor'
  return 'usable'
}

// ---------------------------------------------------------------------------
// Sajat mappa (K-0.9, K-0.10, K-0.16)
// ---------------------------------------------------------------------------

/** A munkadarab nevebol biztonsagos mappanev (Windows-tiltott jelek nelkul). */
export function folderNameFromTitle(title: string): string {
  let n = safeLifeName(String(title || '')).slice(0, FOLDER_NAME_MAX).trim()
  // Windowson a ponttal vagy szokozzel vegzodo mappa nem nyithato meg.
  n = n.replace(/[. ]+$/, '')
  if (!n || n === '_' || n.startsWith('.')) n = 'Munkadarab'
  return n
}

export type FolderOutcome =
  | { ok: true; folder: string; created: boolean; plain?: boolean }
  | { ok: false; code: FileErrorCode | 'folder_name' | 'folder_taken' | 'not_found'; message?: string }

function setItemFolder(itemId: string, folder: string): void {
  getDb().prepare('UPDATE work_items SET folder = ?, updated_at = ? WHERE id = ?')
    .run(folder, Math.floor(Date.now() / 1000), itemId)
}

/** A munkadarab mappaja (projekt-relativ). NULL = meg nincs. */
export function workItemFolder(itemId: string): string | null {
  ensureAssetTables()
  const row = getDb().prepare('SELECT folder FROM work_items WHERE id = ?').get(itemId) as { folder: string | null } | undefined
  return row?.folder || null
}

/**
 * The project's "Munkadarabok" (Work items) folder: every work item's own
 * folder lives under it, so the project root keeps its few permanent folders.
 * An existing folder of either language name is taken over (unless it is a
 * work item's own folder); otherwise it is created.
 */
export function projectWorkItemsFolder(project: ProjectRow, opts?: { remake?: boolean }): SharedFolderOutcome {
  return projectNamedFolder(project, 'workItems', opts)
}

/**
 * Where a work item's own JSON file (.canvas.json, .deck.json, document JSON) is written: NEXT TO THE ITEM, never in
 * the project root (Boss TG 2927/2929, a rule: "a jsonoknak a munkadarab mellett a helyuk"). Own folder -> that folder
 * (its versions subfolder once the item has a saved file); no own folder -> the folder the item is listed in; else the
 * folder of its current file (an item made from an existing file); none of these (or the root) -> the work-items box.
 * Never the project root (#679), not even for an item placed directly in the project folder. Null: no usable folder at all.
 */
export function itemJsonFolder(project: ProjectRow, item: Pick<WorkItemRow, 'folder' | 'container_folder' | 'source_path'>): string | null {
  const own = String(item.folder ?? '').trim()
  if (own && projectFileTarget(project, own).ok) return versionsFolderFor(project, own, !!item.source_path)
  const c = String(item.container_folder ?? '').trim()
  // #679: even an item the owner put directly in the project folder keeps its JSON OUT of the root (Boss TG 9425/9427:
  // JSON lives only in a work item folder); it falls through to the work-items box below.
  if (c && c !== PROJECT_ROOT_PLACE && projectFileTarget(project, c).ok) return c
  // An item made from an existing file (e.g. a .pptx in "Tovabbi anyagok") lives where that file is: its next
  // versions stay beside the first one instead of splitting into the box. Not the root, though (the rule above).
  const dir = folderOfFile(project, item.source_path)
  if (dir) return dir
  const box = projectWorkItemsFolder(project)
  return box.ok ? box.folder : null
}

/**
 * #496: where a file MADE FROM a work item goes (the rendered video of a timeline, a deck export, a post picture):
 * the item's own folder -- the finished file sits with the item, not among its older versions (Verziok). No own
 * folder: beside the item's current file, else where itemJsonFolder puts the item's files. The project root only
 * when the item itself lives there (PROJECT_ROOT_PLACE). Null: no usable folder at all.
 */
export function itemOutputFolder(
  project: ProjectRow, item: Pick<WorkItemRow, 'folder' | 'container_folder' | 'source_path'>, currentRel?: string | null,
): string | null {
  const own = String(item.folder ?? '').trim()
  if (own && projectFileTarget(project, own).ok) return own
  return folderOfFile(project, currentRel ?? item.source_path) ?? itemJsonFolder(project, item)
}

/** The project-relative folder of a file inside the project (life-relative path); '' / root or outside -> null. */
function folderOfFile(project: ProjectRow, rel: string | null | undefined): string | null {
  const base = String(project.folder_path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const src = String(rel ?? '').replace(/\\/g, '/')
  if (!base || !src.startsWith(base + '/')) return null
  const dir = src.slice(base.length + 1).replace(/\/?[^/]*$/, '')
  return dir && projectFileTarget(project, dir).ok ? dir : null
}

/**
 * #491: the project's raw-material folder ("Tovabbi anyagok" / "More material", part of the project
 * skeleton). An upload lands here as a plain file: no work item, no folder named after the file. The
 * owner turns a file into a work item later and picks its folder then.
 */
export function projectMaterialsFolder(project: ProjectRow): SharedFolderOutcome {
  return projectNamedFolder(project, 'moreMaterial')
}

function projectNamedFolder(project: ProjectRow, key: 'workItems' | 'moreMaterial' | 'knowledgeBase', opts?: { remake?: boolean }): SharedFolderOutcome {
  ensureAssetTables()
  const root = projectFileTarget(project, '')
  if (!root.ok) return root
  const names = [lifeName(key), lifeName(key, APP_LANG === 'hu' ? 'en' : 'hu')]
  for (const n of names) {
    const abs = join(root.dirAbs, n)
    let isDir = false
    try { isDir = existsSync(abs) && statSync(abs).isDirectory() } catch { isDir = false }
    if (!isDir || folderIsItems(project.id, n)) continue
    const t = projectFileTarget(project, n)
    if (t.ok) { noteFolderMade(project, n); return { ok: true, folder: n, dirAbs: t.dirAbs, dirRel: t.dirRel, created: false } }
  }
  // #681: a box the owner deleted is not made again (it was made once, with the project).
  // `remake`: only the owner's explicit project merge asks for it (the moved items need a home).
  if (!opts?.remake && names.some((n) => folderWasMade(project, n))) return { ok: false, code: 'no_shared_folder' }
  const name = freeFileName(root.dirAbs, names[0] as string)
  const r = makeProjectFolder(project, '', name)
  if (!r.ok) return r
  noteFolderMade(project, r.sub)
  const t = projectFileTarget(project, r.sub)
  if (!t.ok) return t
  return { ok: true, folder: r.sub, dirAbs: t.dirAbs, dirRel: t.dirRel, created: r.created }
}

/**
 * A fresh work item folder under the project's "Munkadarabok" folder; a taken
 * name becomes `name (2)` -- an existing folder (maybe another item's, maybe
 * the user's own) is never taken over silently.
 */
export function makeFreshFolder(project: ProjectRow, wanted: string, parentFolder?: string | null): FolderOutcome {
  ensureProjectHasFolder(project)
  // #448: a sub work item's folder is created INSIDE its main item's folder.
  if (parentFolder) {
    const pt = projectFileTarget(project, parentFolder)
    if (!pt.ok) return pt
    const subName = freeFileName(pt.dirAbs, folderNameFromTitle(wanted))
    const sr = makeProjectFolder(project, parentFolder, subName)
    if (!sr.ok) return sr
    return { ok: true, folder: sr.sub, created: sr.created }
  }
  const box = projectWorkItemsFolder(project)
  if (!box.ok) return { ok: false, code: box.code === 'no_shared_folder' ? 'not_found' : box.code, ...(box.message ? { message: box.message } : {}) }
  const name = freeFileName(box.dirAbs, folderNameFromTitle(wanted))
  const r = makeProjectFolder(project, box.folder, name)
  if (!r.ok) return r
  return { ok: true, folder: r.sub, created: r.created }
}

// ---------------------------------------------------------------------------
// #454: folders instead of main / sub work items
// ---------------------------------------------------------------------------

/** The project's work items box WITHOUT creating it (null = none yet). */
export function findWorkItemsBox(project: ProjectRow): string | null {
  ensureAssetTables()
  const root = projectFileTarget(project, '')
  if (!root.ok) return null
  const names = [lifeName('workItems'), lifeName('workItems', APP_LANG === 'hu' ? 'en' : 'hu')]
  for (const n of names) {
    const abs = join(root.dirAbs, n)
    let isDir = false
    try { isDir = existsSync(abs) && statSync(abs).isDirectory() } catch { isDir = false }
    if (isDir && !folderIsItems(project.id, n)) return n
  }
  return null
}

/** A folder for a new work item may only be the box itself or a folder inside it. */
export type WorkFolderError = FileErrorCode | 'no_box' | 'folder_versions_protected'

export function workFolderTarget(project: ProjectRow, folder: unknown): { ok: true; folder: string } | { ok: false; code: WorkFolderError } {
  const box = findWorkItemsBox(project)
  if (!box) return { ok: false, code: 'no_box' }
  let raw = String(folder ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  // A loose file's `rel` is a path from the library root ('Family/Owner/Projects/X/Box/sub/file.pptx'), so the
  // folder the page derives from it carries the project's own path in front. Take that prefix off (TG 2480):
  // without it "make a work item from this file" answered "the sub-folder cannot be used" for a folder that exists.
  const own = String(project.folder_path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (own && raw.startsWith(own + '/')) raw = raw.slice(own.length + 1)
  if (!raw) return { ok: true, folder: box }
  if (raw !== box && !raw.startsWith(box + '/')) return { ok: false, code: 'bad_folder' }
  const t = projectFileTarget(project, raw)
  if (!t.ok) return t
  return { ok: true, folder: raw }
}

export const WORK_FOLDER_MAX_DEPTH = 64
export const WORK_FOLDER_MAX = 600

/** A plain file lying in a work folder (not a work item): shown in the list with a preview link.
 *  `item`: the file lies directly in a live work item's own folder, so it belongs to that item (#492: copy only). */
export type WorkFolderFile = { name: string; size: number; /** #706: when the file came into being (ms): birth time, else the last change. */ at?: number; rel: string; item?: true; linked?: true; annex?: true; version?: true; misplaced?: Misplaced; link?: { kind: 'annex' | 'asset'; item: string; id: string } }
/** #706: the time a file shows in the tree -- when it came into being (birth time), the last change where the disk has no birth time. */
export function fileStamp(st: { birthtimeMs: number; mtimeMs: number }): number {
  return Math.round(st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs)
}
/** Same name as SNAPSHOT_FILE in workbench-snapshot.ts (not imported: that module imports this area). */
const ITEM_SNAPSHOT_NAME = 'marveen-item.json'
export const WORK_FOLDER_FILES_MAX = 200
export const WORK_FILES_TOTAL_MAX = 3000

/** The own folders (project-relative) of the project's live work items: a file directly in one belongs to that item. */
function liveItemFolders(project: ProjectRow): Set<string> {
  try {
    const rows = getDb().prepare("SELECT folder FROM work_items WHERE project_id = ? AND deleted_at IS NULL AND folder IS NOT NULL AND folder != ''").all(project.id) as { folder: string }[]
    return new Set(rows.map((r) => r.folder))
  } catch { return new Set() }
}

/** #691 (Boss TG 9607/9610): the saved versions of a work item live in a "Verziók"/"Versions" folder inside the item's
 *  own folder. It is system-managed: the owner sees it and restores from it, but its files and the folder itself are
 *  never deleted, renamed or moved by hand (a restore would break), and nothing is dropped into it. */
const VERSIONS_FOLDER_NAMES = ['Verzi\u00f3k', 'Versions']

/** Is the project-relative folder key `key` the versions folder of a live work item's own folder? */
export function isVersionsFolderKey(key: string, itemFolders: Set<string>): boolean {
  const clean = String(key ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const i = clean.lastIndexOf('/')
  return i > 0 && VERSIONS_FOLDER_NAMES.includes(clean.slice(i + 1)) && itemFolders.has(clean.slice(0, i))
}

/** Is `folder` (anything workFolderTarget accepts) a work item's versions folder? */
export function isVersionsFolder(project: ProjectRow, folder: unknown): boolean {
  const c = workFolderTarget(project, folder)
  return c.ok && isVersionsFolderKey(c.folder, liveItemFolders(project))
}

/**
 * #691: the same protection for the Explorer tree (Életfa / Intéző), which has its own move / rename / trash / copy /
 * new-folder routes working on library paths. True when `rel` is the versions folder of a live work item or lies
 * inside one. (The work item's own folder, or a folder above it, is not protected: only the versions are.)
 */
export function isVersionsLifePath(rel: unknown): boolean {
  const clean = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!clean) return false
  const segs = clean.split('/')
  if (!segs.some((s) => VERSIONS_FOLDER_NAMES.includes(s))) return false
  try {
    const rows = getDb().prepare("SELECT p.id AS pid, w.folder AS folder FROM work_items w JOIN projects p ON p.id = w.project_id WHERE w.deleted_at IS NULL AND w.folder IS NOT NULL AND w.folder != '' AND p.folder_path IS NOT NULL AND p.folder_path != ''").all() as { pid: string; folder: string }[]
    const low = clean.toLowerCase()
    for (const r of rows) {
      const project = getProject(r.pid)
      if (!project?.folder_path) continue
      const itemRel = `${project.folder_path}/${r.folder}`.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()
      for (const n of VERSIONS_FOLDER_NAMES) {
        const v = `${itemRel}/${n}`.toLowerCase()
        if (low === v || low.startsWith(v + '/')) return true
      }
    }
  } catch { /* no table yet: nothing to protect */ }
  return false
}

/** The library paths (no trailing slash) of the versions folders of the live work items. */
function versionDirRels(project: ProjectRow): Set<string> {
  const out = new Set<string>()
  for (const f of liveItemFolders(project)) {
    const t = projectFileTarget(project, f)
    if (!t.ok) continue
    for (const n of VERSIONS_FOLDER_NAMES) out.add(`${t.dirRel.replace(/\/+$/, '')}/${n}`)
  }
  return out
}

/** Every folder inside the work items box, project-relative, parents before children.
 *  `files` holds the plain files of the box and of each folder (key = folder path), so a folder
 *  that is full on disk does not look empty. A folder that also holds a work item lists its files too (#488);
 *  only the item's own snapshot (marveen-item.json) and dotfiles are never listed. */
/** #501 (TG 2626): the rest of the project folder, outside the work items box, so the left tree can show the
 *  whole project like the Explorer does. Keys and folders are project-relative; a file's `rel` is the library path.
 *  #502 (TG 2656): a LINKED folder (a mount such as Fejlesztés/GIT_REPOS, or a folder link on the disk) shows what it
 *  links to, like the Explorer -- but its content is not walked here: one git repo is thousands of files, 7-15 s on the
 *  network-mapped depot drive (measured), and it used up the whole budget, so the repos after it read (0) and the
 *  project's later folders vanished. A linked folder, and every folder the walk had no time or room for, is listed in
 *  `lazy` (value: how many things it holds directly; null = not counted) and the page loads it with
 *  listProjectFolderLevel when it is opened. `linked`: the linked folders, with the mount's label ('' for a disk link). */
export type ProjectOutside = { folders: string[]; files: Record<string, WorkFolderFile[]>; truncated: boolean; lazy: Record<string, number | null>; linked: Record<string, string> }

/** How long one listing may read the disk before the rest is left for the page to load on opening (#502). */
export const OUTSIDE_TIME_BUDGET_MS = 1500
/** Folder NAMES a listing may carry (read or not): a guard against a folder holding thousands of folders. */
export const OUTSIDE_FOLDER_NAMES_MAX = 2000

export type OutsideWalkOpts = { budgetMs?: number; now?: () => number }

/** How many visible things a folder holds directly (its mounts included); null when it cannot be read. */
function directCount(abs: string, lifeRel: string): number | null {
  let names: string[]
  try { names = readdirSync(abs).filter((n) => !n.startsWith('.')) } catch { return null }
  const seen = new Set(names)
  try { for (const m of mountsInside(lifeRel)) seen.add(m.rel.slice(m.rel.lastIndexOf('/') + 1)) } catch { /* no mounts then */ }
  return seen.size
}

/** Breadth first, so every level is complete before the next one starts and the budget cuts the deep end. The start
 *  folder is always read; `startRel` is project-relative ('' = the project folder). */
function walkOutside(projectRel: string, startAbs: string, startRel: string, box: string | null, opts: OutsideWalkOpts): ProjectOutside {
  return drainSteps(walkOutsideSteps(projectRel, startAbs, startRel, box, opts))
}

/** #860: the same walk as a stepping generator. The time budget counts only the time the walk itself ran: the pauses
 *  where the event loop served other requests are not charged to it, so a busy server never cuts the listing short. */
function* walkOutsideSteps(projectRel: string, startAbs: string, startRel: string, box: string | null, opts: OutsideWalkOpts): Steps<ProjectOutside> {
  const now = opts.now ?? Date.now
  const budget = opts.budgetMs ?? OUTSIDE_TIME_BUDGET_MS
  let active = 0
  let sliceStart = now()
  const pause = function* (): Steps<void> { const t = now(); active += t - sliceStart; yield; sliceStart = now() }
  const spentTime = (): boolean => active + (now() - sliceStart) > budget
  const out: ProjectOutside = { folders: [], files: {}, truncated: false, lazy: {}, linked: {} }
  let fileTotal = 0
  let read = 0
  const queue: { abs: string; rel: string; depth: number }[] = [{ abs: startAbs, rel: startRel, depth: 1 }]
  for (let qi = 0; qi < queue.length; qi++) {
    const { abs, rel, depth } = queue[qi]
    const first = qi === 0
    const spent = () => !first && (spentTime() || fileTotal >= WORK_FILES_TOTAL_MAX)
    if (spent() || (!first && (read >= WORK_FOLDER_MAX || depth > WORK_FOLDER_MAX_DEPTH))) { out.lazy[rel] = null; continue }
    read++
    // #897: the folder is read through the stepping protocol (async in the yielding drain), so a cold folder on the
    // Windows drive no longer holds the main thread; the wait is not charged to the walk's own time budget.
    active += now() - sliceStart
    const got = yield { readdir: abs }
    sliceStart = now()
    if (!got) { if (!first) out.lazy[rel] = null; continue }
    const entries: import('node:fs').Dirent[] = got
    const here = `${projectRel}${rel ? '/' + rel : ''}`
    const fileNames: string[] = []
    const dirNames = new Set<string>()
    const diskLinks = new Set<string>()
    for (const d of entries) {
      if (d.name.startsWith('.')) continue
      if (d.isFile()) fileNames.push(d.name)
      else if (d.isDirectory()) { if (d.name !== 'node_modules') dirNames.add(d.name) }
      else if (d.isSymbolicLink()) {
        // A folder link on the disk (a symlink, or the junction a git mount gets for Windows): the Explorer follows
        // it (statSync), so this tree does too -- but only one that stays inside the depot: opening it goes through
        // resolveLifePath, which refuses the rest, so its content must not be read (counted) here either.
        try {
          const st = statSync(join(abs, d.name))
          if (st.isDirectory()) { if (resolveLifePath(`${here}/${d.name}`)) { dirNames.add(d.name); diskLinks.add(d.name) } } else if (st.isFile()) fileNames.push(d.name)
        } catch { /* a dangling link shows nothing */ }
      }
    }
    fileNames.sort((a, b) => a.localeCompare(b, 'hu', { numeric: true }))
    for (const name of fileNames) {
      if ((out.files[rel]?.length ?? 0) >= WORK_FOLDER_FILES_MAX) { out.truncated = true; break }
      // Out of time or room in the middle of a folder: what is listed stays, opening it loads the rest.
      if (spent()) { out.truncated = true; out.lazy[rel] = null; break }
      if (fileTotal % 32 === 31) yield* pause()
      let size = 0
      let at: number | undefined
      try { const st = statSync(join(abs, name)); size = st.size; at = fileStamp(st) } catch { /* gone meanwhile */ }
      ;(out.files[rel] = out.files[rel] || []).push({ name, size, ...(at !== undefined ? { at } : {}), rel: `${here}/${name}` })
      fileTotal++
    }
    // #601: a linked FILE (a pointer to one file somewhere else) is listed like a file lying here, flagged `linked`.
    try {
      for (const m of fileMountsInside(here)) {
        const name = m.rel.slice(m.rel.lastIndexOf('/') + 1)
        if (fileNames.includes(name)) continue
        const real = resolveLifePath(m.rel)
        let size = 0
        let at: number | undefined
        try { if (real) { const st = statSync(real); size = st.size; at = fileStamp(st) } } catch { continue } // the file is gone from its place: shows nothing
        ;(out.files[rel] = out.files[rel] || []).push({ name, size, ...(at !== undefined ? { at } : {}), rel: m.rel, linked: true })
        fileTotal++
      }
    } catch { /* a broken mount list must not hide the rest */ }
    // A mount (e.g. Fejlesztés/GIT_REPOS -> the real repos) is an empty folder on the disk, or none at all.
    const mounts = new Map<string, string>()
    try {
      for (const m of mountsInside(here)) { const n = m.rel.slice(m.rel.lastIndexOf('/') + 1); dirNames.add(n); mounts.set(n, String(m.label || '')) }
    } catch { /* a broken mount list must not hide the rest */ }
    for (const name of [...dirNames].sort((a, b) => a.localeCompare(b, 'hu'))) {
      const childRel = rel ? `${rel}/${name}` : name
      if (childRel === box) continue // the work items box has its own, richer listing
      if (out.folders.length >= OUTSIDE_FOLDER_NAMES_MAX) { out.truncated = true; break }
      let childAbs = join(abs, name)
      let linked = diskLinks.has(name)
      if (mounts.has(name)) {
        // An unreachable mount target leaves the folder on the disk as it is (the Explorer does the same).
        const real = resolveLifePath(`${here}/${name}`)
        if (real && existsSync(real)) { childAbs = real; linked = true }
        else if (!diskLinks.has(name) && !existsSync(childAbs)) continue
      }
      out.folders.push(childRel)
      if (linked) out.linked[childRel] = mounts.get(name) ?? ''
      // A git repo (the ones behind Fejlesztés/GIT_REPOS, or one lying in the folder) is shown but read only when
      // opened, like a linked folder: it alone can be thousands of files. (It used to be left out: then the repos
      // inside a mounted GIT_REPOS opened as an empty folder.)
      // Out of time it is not even looked at: it is queued, and the queue leaves it for opening anyway.
      if (linked || (!spent() && existsSync(join(childAbs, '.git')))) { out.lazy[childRel] = directCount(childAbs, `${here}/${name}`); continue }
      queue.push({ abs: childAbs, rel: childRel, depth: depth + 1 })
    }
  }
  return out
}

export function listProjectOutside(project: ProjectRow, box: string | null, opts: OutsideWalkOpts = {}): ProjectOutside {
  return drainSteps(listProjectOutsideSteps(project, box, opts))
}

function* listProjectOutsideSteps(project: ProjectRow, box: string | null, opts: OutsideWalkOpts = {}): Steps<ProjectOutside> {
  const t = projectFileTarget(project, '')
  if (!t.ok) return { folders: [], files: {}, truncated: false, lazy: {}, linked: {} }
  return yield* walkOutsideSteps(t.dirRel, t.dirAbs, '', box, opts)
}

/** #502: one folder of the project tree outside the box, opened on the page (a linked folder, or one the first
 *  listing had no time for): its files, its folders, and as deep as the time budget allows. Keys are project-relative. */
export function listProjectFolderLevel(project: ProjectRow, folder: unknown, opts: OutsideWalkOpts = {}): { ok: true; folder: string; outside: ProjectOutside } | { ok: false; code: FileErrorCode } {
  const rel = cleanFolderRel(folder)
  if (!rel || rel.split('/').some((s) => s.startsWith('.'))) return { ok: false, code: 'bad_folder' }
  const t = projectFileTarget(project, '')
  if (!t.ok) return t
  const box = findWorkItemsBox(project)
  if (box && (rel === box || rel.startsWith(box + '/'))) return { ok: false, code: 'bad_folder' }
  // resolveLifePath follows the mounts and the disk links, and never leads out of the depot.
  const abs = resolveLifePath(`${t.dirRel}/${rel}`)
  if (!abs || !existsSync(abs)) return { ok: false, code: 'bad_folder' }
  try { if (!statSync(abs).isDirectory()) return { ok: false, code: 'bad_folder' } } catch { return { ok: false, code: 'unreachable' } }
  return { ok: true, folder: rel, outside: walkOutside(t.dirRel, abs, rel, box, opts) }
}

/**
 * Boss TG 3025: a Life-tree document linked as an annex stands in the item's Attachments folder as a link (no copy):
 * it is listed there with the real path, flagged `linked` (the page offers no rename / move on it).
 */
function* linkedAnnexRows(project: ProjectRow, folders: string[], files: Record<string, WorkFolderFile[]>): Steps<void> {
  let rows: { folder: string; life_rel: string | null; path: string; id: string; item: string }[] = []
  try {
    rows = getDb().prepare(`SELECT w.folder AS folder, a.life_rel AS life_rel, a.path AS path, a.id AS id, a.work_item_id AS item FROM wb_doc_annexes a JOIN work_items w ON w.id = a.work_item_id
      WHERE w.project_id = ? AND w.deleted_at IS NULL AND w.folder IS NOT NULL AND w.folder != '' ORDER BY a.position`).all(project.id) as typeof rows
  } catch { return /* no annex table yet: nothing is linked */ }
  // #990: a language version shows its original's annexes. One that keeps its OWN folder lists them there too, else a
  // file linked into that folder is reported as linked and is nowhere to be seen.
  try {
    rows = rows.concat(getDb().prepare(`SELECT w.folder AS folder, a.life_rel AS life_rel, a.path AS path, a.id AS id, a.work_item_id AS item FROM wb_doc_annexes a
      JOIN work_items o ON o.id = a.work_item_id AND o.deleted_at IS NULL AND o.project_id = ?
      JOIN wb_doc_variants v ON v.source_item_id = o.id JOIN work_items w ON w.id = v.work_item_id
      WHERE w.project_id = o.project_id AND w.deleted_at IS NULL AND w.folder IS NOT NULL AND w.folder != '' AND w.folder IS NOT o.folder ORDER BY a.position`).all(project.id) as typeof rows)
  } catch { /* no language version was ever made */ }
  const have = new Set(folders)
  // The same annex can stand in several folders: its file is asked about once (slow drives).
  const seen = new Map<string, { size: number; at: number } | null>()
  for (const r of rows) {
    // A plain annex (#794, 7216) is a file of the project folder, a linked one ("doc:") a Life-tree document.
    const plain = !String(r.path).startsWith('doc:')
    const own = String(project.folder_path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const rel = plain ? [own, String(r.path ?? '').replace(/\\/g, '/').replace(/^\/+/, '')].filter(Boolean).join('/') : String(r.life_rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
    if (!rel || (plain && (rel.includes(`/${r.folder}/`) || rel.startsWith(`${r.folder}/`)))) continue
    const key = ['Mell\u00e9kletek', 'Attachments'].map((n) => `${r.folder}/${n}`).find((k) => have.has(k))
    if (!key) continue
    const name = rel.slice(rel.lastIndexOf('/') + 1)
    if ((files[key] || []).some((f) => f.name === name)) continue
    let found = seen.get(rel)
    if (found === undefined) {
      yield
      const abs = resolveLifePath(rel)
      found = null
      if (abs) { try { const st = statSync(abs); if (st.isFile()) found = { size: st.size, at: fileStamp(st) } } catch { /* not there */ } }
      seen.set(rel, found)
    }
    if (!found) continue
    ;(files[key] = files[key] || []).push({ name, size: found.size, at: found.at, rel, linked: true, annex: true, link: { kind: 'annex', item: r.item, id: r.id } })
  }
}

/**
 * Boss TG 3043: a registered material that lives in the Life tree (outside the item's own folder) stands in the item's
 * Uploads folder as a link, so the owner sees it there without a second copy on the disk. Flagged `annex` like the
 * annex links: the page offers no delete / rename / move on it (a delete would hit the real Life-tree file).
 */
function* linkedAssetRows(project: ProjectRow, folders: string[], files: Record<string, WorkFolderFile[]>): Steps<void> {
  let rows: { folder: string; path: string; name: string; id: string; item: string }[] = []
  try {
    rows = getDb().prepare(`SELECT w.folder AS folder, a.path AS path, a.name AS name, a.id AS id, a.work_item_id AS item FROM work_item_assets a JOIN work_items w ON w.id = a.work_item_id
      WHERE w.project_id = ? AND w.deleted_at IS NULL AND w.folder IS NOT NULL AND w.folder != '' AND a.removed_at IS NULL ORDER BY a.created_at`).all(project.id) as typeof rows
  } catch { return }
  const have = new Set(folders)
  for (const r of rows) {
    const rel = String(r.path ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
    if (!rel || rel.includes(`/${r.folder}/`) || rel.startsWith(`${r.folder}/`)) continue
    const key = ['Felt\u00f6lt\u00e9sek', 'Uploads'].map((n) => `${r.folder}/${n}`).find((k) => have.has(k))
    if (!key) continue
    const name = r.name || rel.slice(rel.lastIndexOf('/') + 1)
    if ((files[key] || []).some((f) => f.name === name || f.rel === rel)) continue
    yield
    const abs = resolveLifePath(rel)
    if (!abs) continue
    let size = 0
    let at = 0
    try { const st = statSync(abs); if (!st.isFile()) continue; size = st.size; at = fileStamp(st) } catch { continue }
    ;(files[key] = files[key] || []).push({ name, size, at, rel, linked: true, annex: true, link: { kind: 'asset', item: r.item, id: r.id } })
  }
}

/** #741: a linked file (#601 mount) left at the old place of a file that moved to the Life tree shows in the work folder it
 *  stood in, flagged `linked`. `boxLife` is the Life path of the box, `box` its project-relative name. */
function* mountedFileRows(boxLife: string, box: string, folders: string[], files: Record<string, WorkFolderFile[]>): Steps<void> {
  let mounts: ReturnType<typeof listMounts> = []
  try { mounts = listMounts().filter((m) => m.file) } catch { return }
  if (!mounts.length) return
  const known = new Set([box, ...folders])
  for (const m of mounts) {
    const cut = m.rel.lastIndexOf('/')
    const dir = m.rel.slice(0, cut)
    if (dir !== boxLife && !dir.startsWith(boxLife + '/')) continue
    const key = box + dir.slice(boxLife.length)
    if (!known.has(key)) continue
    const name = m.rel.slice(cut + 1)
    if ((files[key] || []).some((f) => f.name === name)) continue
    yield
    const real = resolveLifePath(m.rel)
    if (!real) continue
    let size = 0
    let at: number | undefined
    try { const st = statSync(real); if (!st.isFile()) continue; size = st.size; at = fileStamp(st) } catch { continue }
    ;(files[key] = files[key] || []).push({ name, size, ...(at !== undefined ? { at } : {}), rel: m.rel, linked: true })
  }
}

/** #809: `item_links` = folder -> ids of work items that are only LINKED into that folder (their home is elsewhere). */
export type WorkFoldersResult = { box: string | null; folders: string[]; truncated: boolean; files: Record<string, WorkFolderFile[]>; outside: ProjectOutside; root_name: string; own_folders: string[]; item_links?: Record<string, string[]> }

/** `outside: false`: only the box (the file actions that check a path against the box need no more). */
export function listWorkFolders(project: ProjectRow, opts: { outside?: boolean } = {}): WorkFoldersResult {
  return drainSteps(listWorkFoldersSteps(project, opts))
}

/** The listing the file actions work from; a request handler can pass one it listed with listWorkFoldersYielding. */
export type WorkFoldersListing = ReturnType<typeof listWorkFolders>

/** #860: same listing, but the disk walk gives the event loop back every few ms (the Munkapad tree polls every 20 s and the
 *  synchronous walk held the loop 2-3 s on the slow depot drive). */
export function listWorkFoldersYielding(project: ProjectRow, opts: { outside?: boolean } = {}): Promise<WorkFoldersResult> {
  return drainStepsYielding(listWorkFoldersSteps(project, opts))
}

function* listWorkFoldersSteps(project: ProjectRow, opts: { outside?: boolean } = {}): Steps<WorkFoldersResult> {
  const box = findWorkItemsBox(project)
  const outside = opts.outside === false ? { folders: [], files: {}, truncated: false, lazy: {}, linked: {} } : yield* listProjectOutsideSteps(project, box)
  // The real folder name of the project (it can differ from the project's display name).
  const rootName = String(project.folder_path ?? '').replace(/\\/g, '/').replace(/\/+$/g, '').split('/').pop() || ''
  if (!box) return { box: null, folders: [], truncated: false, files: {}, outside, root_name: rootName, own_folders: [] }
  const t = projectFileTarget(project, box)
  if (!t.ok) return { box, folders: [], truncated: false, files: {}, outside, root_name: rootName, own_folders: [] }
  const out: string[] = []
  const files: Record<string, WorkFolderFile[]> = {}
  const itemFolders = liveItemFolders(project)
  const ownFolders = liveOwnFolders(project)
  let fileTotal = 0
  let truncated = false
  // Returns true when the folder is a git repository (its own listing holds `.git`): it is then left out entirely.
  // #915: that used to be one existsSync per folder on the drive (~7 ms each on the 9p depot); the listing we read anyway says it.
  const walk = function* (abs: string, rel: string, depth: number, checkGit: boolean): Steps<boolean> {
    if (depth > WORK_FOLDER_MAX_DEPTH) return false
    yield
    // #897: asked for through the stepping protocol: the yielding drain reads it asynchronously (a cold folder blocked 0.8 s).
    const got = yield { readdir: abs }
    if (!got) return false
    const entries: import('node:fs').Dirent[] = got
    if (checkGit && entries.some((e) => e.name === '.git')) return true
    // #488: list the loose files in EVERY folder, even one that also holds a work item (its snapshot
    // sits directly in it after the #479 flatten). Only the snapshot file and dotfiles are kept out,
    // so a folder where Boss put pictures next to the presentation no longer looks empty (Boss TG
    // 2026-10-04 "a prezentacioba tette de nem latom ott").
    {
      const plain = entries.filter((d) => d.isFile() && !d.name.startsWith('.') && d.name !== ITEM_SNAPSHOT_NAME)
        .sort((a, b) => a.name.localeCompare(b.name, 'hu', { numeric: true }))
      const take: string[] = []
      let total = fileTotal
      for (const f of plain) {
        if (total >= WORK_FILES_TOTAL_MAX || (files[rel]?.length ?? 0) + take.length >= WORK_FOLDER_FILES_MAX) { truncated = true; break }
        take.push(f.name)
        total++
      }
      // #915: all stats of the folder in ONE step (the yielding drain runs them concurrently).
      const stats = new Map<string, import('node:fs').Stats | null>()
      if (take.length) yield { stat: take.map((n) => join(abs, n)), into: stats }
      for (const name of take) {
        const st = stats.get(join(abs, name))
        const size = st ? st.size : 0
        const at = st ? fileStamp(st) : undefined
        const lifeRel = `${t.dirRel}${rel.slice(box.length)}/${name}`
        ;(files[rel] = files[rel] || []).push({ name, size, ...(at !== undefined ? { at } : {}), rel: lifeRel, ...(itemFolders.has(rel) ? { item: true as const } : {}), ...(isVersionsFolderKey(rel, itemFolders) ? { version: true as const } : {}) })
        fileTotal++
      }
    }
    const dirs = entries.filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
      .sort((a, b) => a.name.localeCompare(b.name, 'hu'))
    for (const d of dirs) {
      if (out.length >= WORK_FOLDER_MAX) { truncated = true; return false }
      const childAbs = join(abs, d.name)
      const childRel = `${rel}/${d.name}`
      // Beyond the depth limit the child is not read at all, so only there the repository check still asks the drive.
      if (depth + 1 > WORK_FOLDER_MAX_DEPTH && existsSync(join(childAbs, '.git'))) continue
      // #691: a versions folder with no file in it is never shown (only a saved version makes it worth seeing).
      if (isVersionsFolderKey(childRel, itemFolders)) {
        const inner = yield { readdir: childAbs } // #897: through the stepping protocol, not readdirSync
        if (inner && inner.some((e) => e.name === '.git')) continue
        const any = !!inner && inner.some((e) => e.name !== FOLDER_MARKER)
        if (!any) continue
      }
      const at = out.length
      out.push(childRel)
      if (yield* walk(childAbs, childRel, depth + 1, true)) out.splice(at, 1)
    }
    return false
  }
  yield* walk(t.dirAbs, box, 1, false)
  // #698: a file that probably lies in the wrong place is only MARKED (nothing is moved or deleted).
  annotateMisplaced(box, files, itemFolders)
  yield* linkedAnnexRows(project, out, files)
  yield* linkedAssetRows(project, out, files)
  yield* mountedFileRows(t.dirRel, box, out, files)
  return { box, folders: out, truncated, files, outside, root_name: rootName, own_folders: out.filter((f) => ownFolders.has(f)), item_links: listFolderLinks(project.id) }
}

/** A new folder inside the work items box (parent '' = the box itself; the box is made if missing). */
export function makeWorkFolder(project: ProjectRow, parent: unknown, name: unknown, opts?: { own?: boolean }): { ok: true; folder: string; created: boolean } | { ok: false; code: WorkFolderError | 'folder_name'; message?: string } {
  // An explicit write: a project still without a folder (fresh install, seeded project) gets one now.
  ensureProjectHasFolder(project)
  let parentRel: string
  const raw = String(parent ?? '').trim()
  if (!raw || findWorkItemsBox(project) === null) {
    const box = projectWorkItemsFolder(project)
    // #681: the owner deleted the box -> it is not made again; a NEW item goes directly into the project folder instead.
    if (!box.ok && box.code === 'no_shared_folder' && !raw) parentRel = ''
    else if (!box.ok) return { ok: false, code: box.code === 'no_shared_folder' || box.code === 'not_found' ? 'no_box' : box.code, ...(box.message ? { message: box.message } : {}) }
    else parentRel = box.folder
  } else {
    const c = workFolderTarget(project, raw)
    if (c.ok && isVersionsFolderKey(c.folder, liveItemFolders(project))) return { ok: false, code: 'folder_versions_protected' }
    if (c.ok) parentRel = c.folder
    else {
      // #681 (Boss TG 9548): a picked parent that vanished from the disk was deleted by the owner and is NOT made again
      // (this used to rebuild it at any depth, Boss TG 2447): the pick is refused as gone.
      return c
    }
  }
  // #540: a NEW work item's own folder never lands in a folder that is already in use. A folder of the same name
  // that belongs to another work item, or holds anything, is left alone and the new one gets a free name next to
  // it ("Name (2)"); an empty folder nobody owns (made by hand just before) is taken as it is.
  let wanted = name
  if (opts?.own) {
    // #540: a new work item never goes UNDER another live work item's own folder; it takes the level beside it.
    if (isItemOwnFolder(project, parentRel)) parentRel = dirname(parentRel).replace(/\\/g, '/')
    const pt = projectFileTarget(project, parentRel)
    const seg = String(name ?? '').trim()
    if (pt.ok && seg && !seg.includes('/') && !seg.includes('\\') && workFolderInUse(project, pt.dirAbs, `${parentRel}/${seg}`, seg)) wanted = freeFileName(pt.dirAbs, seg)
  }
  const r = makeProjectFolder(project, parentRel, wanted)
  if (!r.ok) return r
  return { ok: true, folder: r.sub, created: r.created }
}

/** #540: does the last segment `seg` of a folder path read as the own folder of a work item titled `title` -- the
 *  name made from the title (folderNameFromTitle) or its numbered twin ("Name (2)")? */
function isOwnFolderName(title: string, seg: string): boolean {
  const base = folderNameFromTitle(title)
  return seg === base || new RegExp('^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' \\(\\d+\\)$').test(seg)
}

/**
 * #540: the folders (project-relative) that are a work item's OWN folder: the folder of exactly one LIVE work item,
 * named after that item's title or its numbered twin. A hand-named group, even when a lone work item sits in it
 * (flattenIntoGroup), is not. Live work only: a trashed item keeps its `folder` value after its folder left the disk,
 * and the next work item of the same name takes that folder again -- the trashed twin must not make the live one
 * look shared.
 */
function liveOwnFolders(project: ProjectRow): Set<string> {
  const own = new Set<string>()
  try {
    const rows = getDb().prepare("SELECT title, folder FROM work_items WHERE project_id = ? AND deleted_at IS NULL AND folder IS NOT NULL AND folder != ''").all(project.id) as { title: string; folder: string }[]
    const byFolder = new Map<string, string[]>()
    for (const r of rows) byFolder.set(r.folder, [...(byFolder.get(r.folder) ?? []), r.title])
    for (const [folder, titles] of byFolder) {
      if (titles.length === 1 && folder.includes('/') && isOwnFolderName(titles[0], folder.slice(folder.lastIndexOf('/') + 1))) own.add(folder)
    }
  } catch { /* no table yet */ }
  return own
}

/** #540: is `rel` a work item's OWN folder (see liveOwnFolders)? A new work item never goes under it. */
export function isItemOwnFolder(project: ProjectRow, rel: string): boolean {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return !!clean && liveOwnFolders(project).has(clean)
}

/** #540: is the folder `rel` (named `seg` in `parentAbs`) already somebody's -- a work item's own folder, or not empty? */
function workFolderInUse(project: ProjectRow, parentAbs: string, rel: string, seg: string): boolean {
  const abs = join(parentAbs, seg)
  if (!existsSync(abs)) return false
  // Trashed work counts here on purpose: its folder is still on the disk and a restore would put the item back in it.
  if (getDb().prepare('SELECT 1 FROM work_items WHERE project_id = ? AND folder = ?').get(project.id, rel)) return true
  try { return readdirSync(abs).length > 0 } catch { return true }
}

export type DeleteFolderResult =
  | { ok: true; folder: string; trashed?: { items: number; kuka: string } }
  | { ok: false; code: WorkFolderError | 'folder_is_box' | 'folder_not_empty' | 'folder_used_elsewhere' | 'write_failed'; items?: number; files?: number; folders?: number; users?: string[] }

/**
 * Deletes a folder inside the work items box. Without `trash` only an EMPTY one: nothing on disk (no file,
 * no subfolder) and no live work item filed under it. With `trash` (#492) a folder with content goes to the
 * Kuka with everything in it, but if a work item OUTSIDE the folder uses something in it (a deck elsewhere
 * showing a picture from here) it stops with `folder_used_elsewhere` and the item titles, until `force`
 * says the owner was told. The box itself always stays.
 */
export function deleteWorkFolder(project: ProjectRow, folder: unknown, opts: { trash?: boolean; force?: boolean } = {}): DeleteFolderResult {
  const c = workFolderTarget(project, folder)
  if (!c.ok) return c
  const box = findWorkItemsBox(project)
  if (!box || c.folder === box) return { ok: false, code: 'folder_is_box' }
  if (isVersionsFolderKey(c.folder, liveItemFolders(project))) return { ok: false, code: 'folder_versions_protected' }
  const t = projectFileTarget(project, c.folder)
  if (!t.ok) return t
  let entries: import('node:fs').Dirent[] = []
  try { entries = readdirSync(t.dirAbs, { withFileTypes: true }).filter((e) => e.name !== FOLDER_MARKER) } catch { return { ok: false, code: 'not_found' as FileErrorCode } }
  ensureAssetTables()
  const under = (v: string | null): boolean => !!v && (v === c.folder || v.startsWith(c.folder + '/'))
  const underIds = (getDb().prepare('SELECT id, container_folder AS cf, folder AS f, source_path AS sp FROM work_items WHERE project_id = ? AND deleted_at IS NULL').all(project.id) as { id: string; cf: string | null; f: string | null; sp: string | null }[])
    .filter((r) => under(r.cf) || under(r.f) || under(r.sp)).map((r) => r.id)
  const items = underIds.length
  if ((entries.length || items) && opts.trash) {
    // A picture of this folder shown by a deck elsewhere would turn into a dead link: say so first.
    if (!opts.force) {
      const users = itemsUsingFolder(project, t.dirRel, underIds)
      if (users.length) return { ok: false, code: 'folder_used_elsewhere', users }
    }
    // #492: a folder with content goes to the Kuka (restorable) with everything in it; its work items go to the
    // Workbench trash first, so none of them points at a folder that is gone. Undone if the move fails.
    for (const id of underIds) setWorkItemDeleted(id, true)
    const moved = trashLife(t.dirRel)
    if (!moved.ok) {
      for (const id of underIds) setWorkItemDeleted(id, false)
      return { ok: false, code: 'write_failed' }
    }
    getDb().prepare('DELETE FROM work_folder_ids WHERE project_id = ? AND (path = ? OR path LIKE ?)').run(project.id, c.folder, c.folder + '/%')
    return { ok: true, folder: c.folder, trashed: { items, kuka: moved.rel } }
  }
  if (entries.length || items) {
    const folders = entries.filter((e) => e.isDirectory()).length
    return { ok: false, code: 'folder_not_empty', items, files: entries.length - folders, folders }
  }
  try { unlinkSync(join(t.dirAbs, FOLDER_MARKER)) } catch { /* no marker, or already gone */ }
  try { rmdirSync(t.dirAbs) } catch { return { ok: false, code: 'write_failed' } }
  getDb().prepare('DELETE FROM work_folder_ids WHERE project_id = ? AND path = ?').run(project.id, c.folder)
  return { ok: true, folder: c.folder }
}

export type RenameFolderResult =
  | { ok: true; folder: string; renamed: boolean; item?: WorkItemRow }
  | { ok: false; code: WorkFolderError | 'folder_is_box' | 'folder_name' | 'folder_exists' | 'folder_has_canvas' | 'write_failed'; items?: number; message?: string }

/**
 * Renames a plain folder inside the work items box (same parent, new last
 * segment). Only a folder that no work item points into: a work item keeps its
 * own paths in the registry, and those are rewritten by renaming the ITEM (which
 * moves its folder). Loose files and subfolders on disk move along untouched.
 */
export function renameWorkFolder(project: ProjectRow, folder: unknown, newName: unknown): RenameFolderResult {
  const c = workFolderTarget(project, folder)
  if (!c.ok) return c
  const box = findWorkItemsBox(project)
  if (!box || c.folder === box) return { ok: false, code: 'folder_is_box' }
  if (isVersionsFolderKey(c.folder, liveItemFolders(project))) return { ok: false, code: 'folder_versions_protected' }
  const seg = String(newName ?? '').trim()
  const clean = safeLifeName(seg)
  if (!seg || seg.includes('/') || seg.includes('\\') || !clean || clean === '_' || clean.startsWith('.') || clean.length > 120 || clean !== seg) return { ok: false, code: 'folder_name' }
  const t = projectFileTarget(project, c.folder)
  if (!t.ok) return t
  const parentRel = c.folder.slice(0, c.folder.lastIndexOf('/'))
  const lastSeg = c.folder.slice(c.folder.lastIndexOf('/') + 1)
  if (clean === lastSeg) return { ok: true, folder: c.folder, renamed: false }
  const parentT = projectFileTarget(project, parentRel)
  if (!parentT.ok) return parentT
  const newAbs = join(parentT.dirAbs, clean)
  if (existsSync(newAbs)) return { ok: false, code: 'folder_exists' }
  const blocked = writeBlockReason(`${parentT.dirRel}/${clean}`)
  if (blocked) return { ok: false, code: 'write_failed', message: blocked }
  ensureAssetTables()
  const db = getDb()
  // #478: a folder is a named GROUP. Renaming it only renames the group: no work item changes its name, and
  // every path the registry keeps under the folder (items, versions, parts, materials, deck pictures) follows.
  // A drawing (.canvas.json) lives in its item's folder (Boss TG 2545): its picture paths are rewritten after the rename.
  const newFolder = parentRel ? `${parentRel}/${clean}` : clean
  try { renameSync(t.dirAbs, newAbs) } catch (e) { return { ok: false, code: 'write_failed', message: e instanceof Error ? e.message : String(e) } }
  const newPrefix = (toLifeRel(newAbs) || `${parentT.dirRel}/${clean}`) + '/'
  try {
    rewriteFolderRefs(project, c.folder, newFolder, t.dirRel + '/', newPrefix)
    rewriteCanvasFilesUnder(newAbs, t.dirRel + '/', newPrefix)
  } catch (e) {
    try { renameSync(newAbs, t.dirAbs) } catch { /* the error below goes on */ }
    return { ok: false, code: 'write_failed', message: e instanceof Error ? e.message : String(e) }
  }
  return { ok: true, folder: newFolder, renamed: true }
}

export type MoveFolderResult =
  | { ok: true; folder: string; moved: boolean }
  | { ok: false; code: WorkFolderError | 'folder_is_box' | 'folder_exists' | 'folder_into_itself' | 'write_failed'; message?: string }

/** Swaps a Depot-relative path prefix inside every drawing file under `abs` (best effort, depth-limited). */
function rewriteCanvasFilesUnder(abs: string, oldPrefix: string, newPrefix: string, depth = 0): void {
  if (depth > WORK_FOLDER_MAX_DEPTH) return
  let entries: import('node:fs').Dirent[]
  try { entries = readdirSync(abs, { withFileTypes: true }) } catch { return }
  for (const d of entries) {
    const full = join(abs, d.name)
    if (d.isDirectory()) { rewriteCanvasFilesUnder(full, oldPrefix, newPrefix, depth + 1); continue }
    if (!d.isFile() || !isCanvasFile(d.name)) continue
    try {
      const text = readFileSync(full, 'utf8')
      if (text.includes(oldPrefix)) writeFileSync(full, text.split(oldPrefix).join(newPrefix))
    } catch { /* an unreadable drawing file: the move itself already succeeded */ }
  }
}

/**
 * Moves a folder of the work items box, WITH everything in it, into another folder of the box (`parent`
 * '' = the box itself). Work items, files and subfolders move along; every path the registry keeps under
 * the folder follows in one transaction (same as a rename), and the drawing files inside get the same path
 * swap, so a drawing's pictures stay linked. Never overwrites: a name clash at the target refuses.
 */
export function moveWorkFolder(project: ProjectRow, folder: unknown, parent: unknown): MoveFolderResult {
  const c = workFolderTarget(project, folder)
  if (!c.ok) return c
  const box = findWorkItemsBox(project)
  if (!box || c.folder === box) return { ok: false, code: 'folder_is_box' }
  const p = workFolderTarget(project, parent)
  if (!p.ok) return p
  const itemFolders = liveItemFolders(project)
  if (isVersionsFolderKey(c.folder, itemFolders) || isVersionsFolderKey(p.folder, itemFolders)) return { ok: false, code: 'folder_versions_protected' }
  if (p.folder === c.folder || p.folder.startsWith(c.folder + '/')) return { ok: false, code: 'folder_into_itself' }
  const curParent = c.folder.slice(0, c.folder.lastIndexOf('/'))
  if (curParent === p.folder) return { ok: true, folder: c.folder, moved: false }
  const lastSeg = c.folder.slice(c.folder.lastIndexOf('/') + 1)
  const t = projectFileTarget(project, c.folder)
  if (!t.ok) return t
  const parentT = projectFileTarget(project, p.folder)
  if (!parentT.ok) return parentT
  const newAbs = join(parentT.dirAbs, lastSeg)
  if (existsSync(newAbs)) return { ok: false, code: 'folder_exists' }
  const blocked = writeBlockReason(`${parentT.dirRel}/${lastSeg}`)
  if (blocked) return { ok: false, code: 'write_failed', message: blocked }
  ensureAssetTables()
  const newFolder = `${p.folder}/${lastSeg}`
  try { renameSync(t.dirAbs, newAbs) } catch (e) { return { ok: false, code: 'write_failed', message: e instanceof Error ? e.message : String(e) } }
  const oldPrefix = t.dirRel + '/'
  const newPrefix = (toLifeRel(newAbs) || `${parentT.dirRel}/${lastSeg}`) + '/'
  try {
    rewriteFolderRefs(project, c.folder, newFolder, oldPrefix, newPrefix)
  } catch (e) {
    try { renameSync(newAbs, t.dirAbs) } catch { /* the error below goes on */ }
    return { ok: false, code: 'write_failed', message: e instanceof Error ? e.message : String(e) }
  }
  rewriteCanvasFilesUnder(newAbs, oldPrefix, newPrefix)
  return { ok: true, folder: newFolder, moved: true }
}

export type MoveFilesSkip = { name: string; reason: 'not_loose' | 'same_place' | 'name_taken' | 'in_use' | 'item_file' | 'version_file' | 'failed' }

/**
 * #486: a loose file that a work item references -- typically a deck's slide picture, whose Depot-relative
 * path lives in the canvas object's `src` inside the draft JSON (and the saved version files) -- can be
 * moved too. Every reference to it is repointed from oldRel to newRel in one transaction, so nothing turns
 * into a dead link and the deck keeps working. Exact file path, project-wide (another item may cite the same
 * picture), covering the same places loosePathsInUse scans: the item/version/part/asset columns and the
 * deck/timeline JSON (working draft + undo steps), plus the saved version JSON files on disk (best effort).
 */
/** #794: in a finalised version's metadata, the name stored next to `rel` becomes that path's own file name. */
function renameFinalFileNames(db: ReturnType<typeof getDb>, itemId: string, rel: string): void {
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  const rows = db.prepare('SELECT id, metadata_json FROM work_item_versions WHERE work_item_id = ? AND instr(metadata_json, ?) > 0').all(itemId, JSON.stringify(rel)) as { id: string; metadata_json: string }[]
  for (const r of rows) {
    let m: { pdf_path?: unknown; pdf_name?: unknown; files?: unknown }
    try { m = JSON.parse(r.metadata_json) } catch { continue }
    if (!m || typeof m !== 'object') continue
    if (m.pdf_path === rel) m.pdf_name = name
    if (Array.isArray(m.files)) for (const f of m.files) if (f && typeof f === 'object' && (f as { path?: unknown }).path === rel) (f as { name?: unknown }).name = name
    db.prepare('UPDATE work_item_versions SET metadata_json = ? WHERE id = ?').run(JSON.stringify(m), r.id)
  }
}

function repointMovedFileRefs(project: ProjectRow, oldRel: string, newRel: string, oldProjRel?: string, newProjRel?: string): void {
  if (!oldRel || !newRel || oldRel === newRel) return
  const db = getDb()
  const ids = (db.prepare('SELECT id FROM work_items WHERE project_id = ?').all(project.id) as { id: string }[]).map((r) => r.id)
  const draftTables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'work_item_[a-z]*_drafts'").all() as { name: string }[])
    .filter((t) => /^work_item_[a-z]+_drafts$/.test(t.name))
  // In the JSON (deck/timeline draft, undo steps, saved version files) the path is a quoted string value,
  // so swap the QUOTED form. This way a longer path that merely ENDS with oldRel (e.g. "diak/s1.png.bak"
  // vs "diak/s1.png") is left untouched -- a raw substring replace would corrupt it (usalackor, #487).
  // JSON-encoded, not hand-quoted: a name with `"` or `\` is stored escaped, and the new path must not
  // break the JSON it is written into.
  const oldQ = JSON.stringify(oldRel), newQ = JSON.stringify(newRel)
  db.transaction(() => {
    db.prepare('UPDATE work_items SET source_path = ? WHERE project_id = ? AND source_path = ?').run(newRel, project.id, oldRel)
    for (const id of ids) {
      db.prepare('UPDATE work_item_versions SET source_path = ? WHERE work_item_id = ? AND source_path = ?').run(newRel, id, oldRel)
      db.prepare('UPDATE work_item_parts SET asset_path = ? WHERE work_item_id = ? AND asset_path = ?').run(newRel, id, oldRel)
      db.prepare('UPDATE work_item_assets SET path = ? WHERE work_item_id = ? AND path = ?').run(newRel, id, oldRel)
      // A finalised version keeps its PDF and attachments in metadata_json (`pdf_path`, `files[].path`): same quoted swap.
      db.prepare('UPDATE work_item_versions SET metadata_json = replace(metadata_json, ?, ?) WHERE work_item_id = ? AND instr(metadata_json, ?) > 0').run(oldQ, newQ, id, oldQ)
      // #794: the file's NAME there (`pdf_name`, `files[].name`) follows a rename too, or the mail attaches it under the old name.
      if (oldRel.slice(oldRel.lastIndexOf('/') + 1) !== newRel.slice(newRel.lastIndexOf('/') + 1)) renameFinalFileNames(db, id, newRel)
      for (const { name } of draftTables) {
        db.prepare(`UPDATE ${name} SET doc = replace(doc, ?, ?) WHERE work_item_id = ? AND instr(doc, ?) > 0`).run(oldQ, newQ, id, oldQ)
        const steps = name.replace(/_drafts$/, '_steps')
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(steps)) {
          db.prepare(`UPDATE ${steps} SET patch = replace(patch, ?, ?) WHERE work_item_id = ? AND instr(patch, ?) > 0`).run(oldQ, newQ, id, oldQ)
        }
      }
    }
    // The annex list and the document's sources name a file by its PROJECT-relative path (not the Depot one).
    if (oldProjRel && newProjRel) {
      const has = (t: string): boolean => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)
      if (has('wb_doc_annexes')) {
        db.prepare('UPDATE wb_doc_annexes SET path = ? WHERE path = ? AND work_item_id IN (SELECT id FROM work_items WHERE project_id = ?)').run(newProjRel, oldProjRel, project.id)
      }
      if (has('wb_doc_sources') && has('wb_doc_claims')) {
        db.prepare(`UPDATE wb_doc_sources SET path = ? WHERE path = ? AND claim_id IN (SELECT c.id FROM wb_doc_claims c
          JOIN work_items w ON w.id = c.work_item_id WHERE w.project_id = ?)`).run(newProjRel, oldProjRel, project.id)
      }
    }
  })()
  // The registry is repointed now, so nothing below may throw: a caller treats a throw as "nothing was
  // rewritten" and puts the file back, which would leave these new references pointing at an empty place.
  for (const id of ids) {
    let versions: { source_path: string | null }[] = []
    try { versions = db.prepare('SELECT source_path FROM work_item_versions WHERE work_item_id = ?').all(id) as { source_path: string | null }[] } catch { continue }
    for (const v of versions) {
      const rel = v.source_path
      if (!rel || !/\.json$/i.test(rel)) continue
      try {
        const abs = resolveLifePath(rel)
        if (!abs) continue
        const text = readFileSync(abs, 'utf8')
        if (text.includes(oldQ)) writeFileSync(abs, text.split(oldQ).join(newQ))
      } catch { /* unreadable or vanished version file: the move itself already succeeded */ }
    }
  }
}
export type MoveFilesResult =
  | { ok: true; moved: string[]; skipped: MoveFilesSkip[] }
  | { ok: false; code: WorkFolderError | 'no_files' }

/** True when the registry (an item, a version, a part, a material, a deck draft or a saved version file) names the file. */
function loosePathsInUse(project: ProjectRow, rels: string[]): Set<string> {
  const used = new Set<string>()
  const ids = (getDb().prepare('SELECT id FROM work_items WHERE project_id = ?').all(project.id) as { id: string }[]).map((r) => r.id)
  const { eq, hay } = itemRefSources(ids)
  for (const rel of rels) {
    // Inside JSON a name with `"` or `\` is stored escaped, so look for that form too.
    const enc = JSON.stringify(rel).slice(1, -1)
    if (eq.has(rel) || hay.some((h) => h.includes(rel) || (enc !== rel && h.includes(enc)))) used.add(rel)
  }
  return used
}

/** The project-relative paths among `projRels` that the document model names: an annex (`wb_doc_annexes`) or a source (`wb_doc_sources`). */
function docModelPathsInUse(project: ProjectRow, projRels: string[]): Set<string> {
  const used = new Set<string>()
  if (!projRels.length) return used
  const db = getDb()
  const has = (t: string): boolean => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)
  const want = new Set(projRels)
  if (has('wb_doc_annexes')) {
    for (const r of db.prepare('SELECT a.path FROM wb_doc_annexes a JOIN work_items w ON w.id = a.work_item_id WHERE w.project_id = ?').all(project.id) as { path: string }[]) if (want.has(r.path)) used.add(r.path)
  }
  if (has('wb_doc_sources') && has('wb_doc_claims')) {
    for (const r of db.prepare(`SELECT s.path FROM wb_doc_sources s JOIN wb_doc_claims c ON c.id = s.claim_id
      JOIN work_items w ON w.id = c.work_item_id WHERE w.project_id = ? AND s.path IS NOT NULL`).all(project.id) as { path: string }[]) if (want.has(r.path)) used.add(r.path)
  }
  return used
}

/** Every path these work items name: exact paths (`eq`: item/version/part/asset columns) and JSON texts to search (`hay`: drafts, saved version files). */
function itemRefSources(ids: string[]): { eq: Set<string>; hay: string[] } {
  const db = getDb()
  const hay: string[] = []
  const eq = new Set<string>()
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'work_item_[a-z]*_drafts'").all() as { name: string }[]
  for (const id of ids) {
    const it = db.prepare('SELECT source_path FROM work_items WHERE id = ?').get(id) as { source_path: string | null }
    if (it.source_path) eq.add(it.source_path)
    for (const v of db.prepare('SELECT source_path FROM work_item_versions WHERE work_item_id = ?').all(id) as { source_path: string | null }[]) {
      if (!v.source_path) continue
      eq.add(v.source_path)
      if (/\.json$/i.test(v.source_path)) {
        try { const abs = resolveLifePath(v.source_path); if (abs) hay.push(readFileSync(abs, 'utf8')) } catch { /* unreadable: nothing to scan */ }
      }
    }
    for (const r of db.prepare('SELECT asset_path FROM work_item_parts WHERE work_item_id = ?').all(id) as { asset_path: string | null }[]) if (r.asset_path) eq.add(r.asset_path)
    for (const r of db.prepare('SELECT path FROM work_item_assets WHERE work_item_id = ?').all(id) as { path: string }[]) eq.add(r.path)
    // A finalised version names its PDF and attachments in metadata_json (`pdf_path`, `files[].path`).
    for (const r of db.prepare("SELECT metadata_json FROM work_item_versions WHERE work_item_id = ? AND metadata_json LIKE '%\"pdf_path\"%'").all(id) as { metadata_json: string | null }[]) if (r.metadata_json) hay.push(r.metadata_json)
    for (const { name } of tables) {
      if (!/^work_item_[a-z]+_drafts$/.test(name)) continue
      for (const r of db.prepare(`SELECT doc FROM ${name} WHERE work_item_id = ?`).all(id) as { doc: string | null }[]) if (r.doc) hay.push(r.doc)
    }
  }
  return { eq, hay }
}

/** #492: the titles of live work items OUTSIDE `skipIds` that name anything under the Depot-relative folder `dirRel`. */
function itemsUsingFolder(project: ProjectRow, dirRel: string, skipIds: string[]): string[] {
  const skip = new Set(skipIds)
  const prefix = dirRel.replace(/\/+$/, '') + '/'
  const enc = JSON.stringify(prefix).slice(1, -1)
  const rows = getDb().prepare('SELECT id, title FROM work_items WHERE project_id = ? AND deleted_at IS NULL').all(project.id) as { id: string; title: string }[]
  const out: string[] = []
  for (const r of rows) {
    if (skip.has(r.id)) continue
    const { eq, hay } = itemRefSources([r.id])
    if ([...eq].some((p) => p.startsWith(prefix)) || hay.some((h) => h.includes(prefix) || (enc !== prefix && h.includes(enc)))) out.push(r.title)
  }
  return out
}

/**
 * Move loose files (listed in the box, not work items) into another folder of the box: the Workbench
 * list's "move to folder" for ticked files. Never overwrites (a taken name is skipped). A file a work item
 * references (a deck's slide picture) moves too: its reference is repointed to the new path so the deck is
 * not broken (#486, Boss TG 2026-10-04 "a diákat a prezentáció mellé akartam rakni, nem engedte").
 * The target may be a folder that already holds a (flattened) work item: the files simply sit alongside it,
 * which is the whole point of seeing what belongs together in one folder.
 * A file lying in a work item's OWN folder is skipped as `item_file` (#492, Boss TG 7948): it belongs to the
 * item and is never taken away from it; copyLooseFiles makes an independent copy instead. The owner's explicit
 * `allowItem` (Boss TG 3001/3016) lets those files move out as well, also the ones the registry names (a material, a
 * finalised version's PDF or attachment, an annex, a source): every reference follows the file.
 */
export function moveLooseFiles(project: ProjectRow, rels: unknown, folder: unknown, opts: { allowItem?: boolean } = {}, listed?: WorkFoldersListing): MoveFilesResult {
  const want = Array.isArray(rels) ? [...new Set(rels.map((r) => String(r ?? '')).filter(Boolean))].slice(0, WORK_FILES_TOTAL_MAX) : []
  if (!want.length) return { ok: false, code: 'no_files' }
  const c = workFolderTarget(project, folder)
  if (!c.ok) return c
  const itemFolders = liveItemFolders(project)
  if (isVersionsFolderKey(c.folder, itemFolders)) return { ok: false, code: 'folder_versions_protected' }
  const target = projectFileTarget(project, c.folder)
  if (!target.ok) return target
  const wf = listed ?? listWorkFolders(project, { outside: false })
  const loose = new Map<string, string>()
  const itemFiles = new Set<string>()
  for (const k of Object.keys(wf.files)) for (const f of wf.files[k] ?? []) { loose.set(f.rel, k); if (f.item) itemFiles.add(f.rel) }
  const inUse = loosePathsInUse(project, want.filter((r) => loose.has(r)))
  // The annex list and the document's sources name a file by its project-relative path: folder key + name.
  const projRelOf = (rel: string): string => { const k = loose.get(rel) ?? ''; const n = rel.slice(rel.lastIndexOf('/') + 1); return k ? `${k}/${n}` : n }
  const docUsed = docModelPathsInUse(project, want.filter((r) => loose.has(r)).map(projRelOf))
  const moved: string[] = []
  const skipped: MoveFilesSkip[] = []
  for (const rel of want) {
    const name = rel.slice(rel.lastIndexOf('/') + 1)
    const from = loose.get(rel)
    if (from === undefined) { skipped.push({ name, reason: 'not_loose' }); continue }
    if (from === c.folder) { skipped.push({ name, reason: 'same_place' }); continue }
    // #691: a saved version stays where the restore expects it.
    if (isVersionsFolderKey(from, itemFolders)) { skipped.push({ name, reason: 'version_file' }); continue }
    // #492: a file in a work item's own folder belongs to that item: it is never taken away, only copied.
    // Boss TG 3001/3016: the owner may explicitly move a file out of an item's folder (`allowItem`); a file the
    // registry names (a material, a finalised version's attachment) moves too, its references follow below.
    if (itemFiles.has(rel) && !opts.allowItem) { skipped.push({ name, reason: 'item_file' }); continue }
    const src = resolveLifePath(rel)
    const newRel = `${target.dirRel}/${name}`
    const dst = join(target.dirAbs, name)
    const blocked = writeBlockReason(newRel)
    if (!src || blocked) { skipped.push({ name, reason: 'failed' }); continue }
    if (existsSync(dst) || isFileMount(newRel)) { skipped.push({ name, reason: 'name_taken' }); continue }
    // #745: a linked file (left at the old place by the Life-tree move) is only a pointer: the link moves,
    // the real file it leads to stays in the Life tree. resolveLifePath gives the TARGET, renaming that
    // would carry the Life-tree file off.
    if (isFileMount(rel)) {
      if (!moveFileMount(rel, newRel)) { skipped.push({ name, reason: 'failed' }); continue }
      if (inUse.has(rel) || docUsed.has(projRelOf(rel))) {
        try { repointMovedFileRefs(project, rel, newRel, projRelOf(rel), c.folder ? `${c.folder}/${name}` : name) } catch {
          if (moveFileMount(newRel, rel)) { skipped.push({ name, reason: 'failed' }); continue }
        }
      }
      moved.push(name)
      continue
    }
    try { renameSync(src, dst) } catch { skipped.push({ name, reason: 'failed' }); continue }
    // #486: if a work item references this file, its reference follows to the new path (no dead link).
    // The registry repoint is one transaction, so a throw means nothing was rewritten: the file goes back to
    // where its references still point, and then 'failed' is the truth (as in renameLooseFile). Only if even
    // that is impossible does it stay -- it really is in the new place then, so it counts as moved (#487).
    if (inUse.has(rel) || docUsed.has(projRelOf(rel))) {
      try { repointMovedFileRefs(project, rel, newRel, projRelOf(rel), c.folder ? `${c.folder}/${name}` : name) } catch {
        let back = false
        try { renameSync(dst, src); back = true } catch { /* it stays in the new place */ }
        if (back) { skipped.push({ name, reason: 'failed' }); continue }
      }
    }
    moved.push(name)
  }
  return { ok: true, moved, skipped }
}

export type CopyFilesResult =
  | { ok: true; copied: string[]; skipped: MoveFilesSkip[] }
  | { ok: false; code: WorkFolderError | 'no_files' }

/**
 * #492: copy listed files into a folder of the box. The original stays where it is (a work item's picture
 * stays with its item); the copy is an independent file nothing references. Never overwrites: a taken name
 * gets the next free `name (N)`, and `copied` holds the names the copies really got.
 */
export async function copyLooseFiles(project: ProjectRow, rels: unknown, folder: unknown, lang = APP_LANG): Promise<CopyFilesResult> {
  const want = Array.isArray(rels) ? [...new Set(rels.map((r) => String(r ?? '')).filter(Boolean))].slice(0, WORK_FILES_TOTAL_MAX) : []
  if (!want.length) return { ok: false, code: 'no_files' }
  const c = workFolderTarget(project, folder)
  if (!c.ok) return c
  if (isVersionsFolderKey(c.folder, liveItemFolders(project))) return { ok: false, code: 'folder_versions_protected' }
  const target = projectFileTarget(project, c.folder)
  if (!target.ok) return target
  const wf = await listWorkFoldersYielding(project, { outside: false })
  const loose = new Map<string, string>()
  for (const k of Object.keys(wf.files)) for (const f of wf.files[k] ?? []) loose.set(f.rel, k)
  const copied: string[] = []
  const skipped: MoveFilesSkip[] = []
  for (const rel of want) {
    const name = rel.slice(rel.lastIndexOf('/') + 1)
    const from = loose.get(rel)
    if (from === undefined) { skipped.push({ name, reason: 'not_loose' }); continue }
    if (from === c.folder) { skipped.push({ name, reason: 'same_place' }); continue }
    if (writeBlockReason(`${target.dirRel}/${name}`)) { skipped.push({ name, reason: 'failed' }); continue }
    const r = await copyLife(rel, target.dirRel, lang, { keepBoth: true })
    if (r.ok) copied.push(r.rel.slice(r.rel.lastIndexOf('/') + 1))
    else skipped.push({ name, reason: 'failed' })
  }
  return { ok: true, copied, skipped }
}

/** After a file went to the Kuka: work items, versions, parts and materials stop pointing at the vanished path. */
function detachDeletedFileRefs(rel: string): void {
  const db = getDb()
  try {
    db.prepare('UPDATE work_items SET source_path = NULL WHERE source_path = ?').run(rel)
    db.prepare('UPDATE work_item_versions SET source_path = NULL WHERE source_path = ?').run(rel)
    db.prepare('UPDATE work_item_parts SET asset_path = NULL WHERE asset_path = ?').run(rel)
    db.prepare('DELETE FROM work_item_assets WHERE path = ?').run(rel)
  } catch { /* the file is already in the Kuka; a stale reference only shows as a missing picture */ }
}

/** The owner deleted an item's snapshot file: remember it, so the snapshot sweep never writes it back. */
function optOutSnapshot(project: ProjectRow, rel: string): string[] {
  const db = getDb()
  const off: string[] = []
  try {
    db.exec('CREATE TABLE IF NOT EXISTS work_item_snapshot_off (work_item_id TEXT PRIMARY KEY)')
    const dir = rel.slice(0, rel.lastIndexOf('/'))
    const rows = db.prepare("SELECT id, folder FROM work_items WHERE project_id = ? AND folder IS NOT NULL AND folder != ''").all(project.id) as { id: string; folder: string }[]
    for (const r of rows) {
      const t = projectFileTarget(project, r.folder)
      if (t.ok && t.dirRel.replace(/\/+$/, '') === dir && db.prepare('INSERT OR IGNORE INTO work_item_snapshot_off (work_item_id) VALUES (?)').run(r.id).changes) off.push(r.id)
    }
  } catch { /* worst case the snapshot is written again: never a failed delete */ }
  return off
}

export type DeleteFilesResult =
  | { ok: true; deleted: string[]; skipped: MoveFilesSkip[]; trash: string[] }
  | { ok: false; code: 'no_files' | 'no_box' }

/**
 * #483: delete ticked loose files (the Workbench list's "Delete" for files, always behind a confirmation in the UI).
 * Only a file that really is loose in the box is deleted; a file the registry names (a deck picture, a version file,
 * a material) is deleted too, and the work items forget it (no limits; the Kuka keeps a copy).
 */
export function deleteLooseFiles(project: ProjectRow, rels: unknown, listed?: WorkFoldersListing): DeleteFilesResult {
  const want = Array.isArray(rels) ? [...new Set(rels.map((r) => String(r ?? '')).filter(Boolean))].slice(0, WORK_FILES_TOTAL_MAX) : []
  if (!want.length) return { ok: false, code: 'no_files' }
  // #535: a project that has no work item yet has no work-items box either, but its own folder may hold files, and
  // those are deletable (Boss 2723, below). Only a project whose folder is gone has nothing to delete from.
  if (!findWorkItemsBox(project) && !projectFileTarget(project, '').ok) return { ok: false, code: 'no_box' }
  const wf = listed ?? listWorkFolders(project, { outside: false })
  const loose = new Set<string>()
  for (const k of Object.keys(wf.files)) for (const f of wf.files[k] ?? []) loose.add(f.rel)
  // A work item's own snapshot file (marveen-item.json) is deletable too, and it is NOT written back (Boss 2511).
  const boxT = wf.box ? projectFileTarget(project, wf.box) : null
  const boxRel = boxT && boxT.ok ? boxT.dirRel.replace(/\/+$/, '') + '/' : null
  const snapshots = new Set<string>()
  for (const r of want) {
    if (loose.has(r) || !boxRel || !r.startsWith(boxRel) || r.slice(r.lastIndexOf('/') + 1) !== ITEM_SNAPSHOT_NAME) continue
    const a = resolveLifePath(r)
    if (a && existsSync(a)) { loose.add(r); snapshots.add(r) }
  }
  // Boss 2723: any plain file inside the project's own folder is deletable, not only the ones in the work items box
  // (an orphan .json beside no work item must not be undeletable). Hidden/.git paths stay out; the Kuka keeps a copy.
  const projRel = project.folder_path ? project.folder_path.replace(/\/+$/, '') + '/' : null
  for (const r of want) {
    if (loose.has(r) || !projRel || !r.startsWith(projRel)) continue
    if (r.split('/').some((seg) => seg === '..' || seg.startsWith('.') || seg === 'node_modules')) continue
    const a = resolveLifePath(r)
    try { if (a && lstatSync(a).isFile()) loose.add(r) } catch { /* not a file: stays not_loose */ }
  }
  const inUse = loosePathsInUse(project, want.filter((r) => loose.has(r) && !snapshots.has(r)))
  const deleted: string[] = []
  const skipped: MoveFilesSkip[] = []
  const trash: string[] = []
  const versionDirs = versionDirRels(project)
  for (const rel of want) {
    const name = rel.slice(rel.lastIndexOf('/') + 1)
    // #601: a linked file is only a pointer: "delete" takes the link off, the original stays where it is (never trashed).
    if (isFileMount(rel)) { if (removeMount(rel).ok) deleted.push(name); else skipped.push({ name, reason: 'failed' }); continue }
    if (!loose.has(rel)) { skipped.push({ name, reason: 'not_loose' }); continue }
    // #691: a saved version file is never deleted by hand (the versions list restores from it).
    if (versionDirs.has(rel.slice(0, rel.lastIndexOf('/')))) { skipped.push({ name, reason: 'version_file' }); continue }
    const src = resolveLifePath(rel)
    if (!src || writeBlockReason(rel)) { skipped.push({ name, reason: 'failed' }); continue }
    // #529: what the delete takes off the file is read first, so the Workbench trash can give it back.
    const refs = captureFileRefs(rel)
    // #492: a loose file goes to the Kuka (restorable), never straight to oblivion.
    const t = trashLife(rel)
    if (t.ok) {
      deleted.push(name)
      // A file a work item names is deletable too: the item simply forgets it, so nothing is "missing" later.
      if (inUse.has(rel)) detachDeletedFileRefs(rel)
      const off = snapshots.has(rel) ? optOutSnapshot(project, rel) : []
      const id = recordFileTrash(project.id, rel, t.rel, { ...refs, snapshotOff: off })
      if (id) trash.push(id)
    }
    else skipped.push({ name, reason: 'failed' })
  }
  return { ok: true, deleted, skipped, trash }
}

export type RenameFileResult =
  | { ok: true; name: string; renamed: boolean }
  | { ok: false; code: 'file_name' | 'file_not_loose' | 'file_name_taken' | 'write_failed' | 'no_box' | 'file_version_protected'; message?: string }

/**
 * #483: rename a loose file in place (same folder, never overwrites). A file a work item references (a deck
 * picture) is renamed too and every reference follows the new path, exactly like a move (#487); if the
 * references cannot be rewritten the rename is undone, so no link is left dead.
 */
export function renameLooseFile(project: ProjectRow, rel: unknown, newName: unknown, listed?: WorkFoldersListing): RenameFileResult {
  if (!findWorkItemsBox(project)) return { ok: false, code: 'no_box' }
  const from = String(rel ?? '')
  const seg = String(newName ?? '').trim()
  const clean = safeLifeName(seg)
  if (!seg || seg.includes('/') || seg.includes('\\') || !clean || clean === '_' || clean.startsWith('.') || clean.length > 120 || clean !== seg) return { ok: false, code: 'file_name' }
  const wf = listed ?? listWorkFolders(project, { outside: false })
  let folder: string | null = null
  for (const k of Object.keys(wf.files)) if ((wf.files[k] ?? []).some((f) => f.rel === from)) { folder = k; break }
  if (folder === null) return { ok: false, code: 'file_not_loose' }
  if (isVersionsFolderKey(folder, liveItemFolders(project))) return { ok: false, code: 'file_version_protected' }
  const oldName = from.slice(from.lastIndexOf('/') + 1)
  if (clean === oldName) return { ok: true, name: clean, renamed: false }
  const src = resolveLifePath(from)
  const newRel = `${from.slice(0, from.lastIndexOf('/'))}/${clean}`
  const dst = resolveLifePath(newRel)
  const blocked = writeBlockReason(newRel)
  if (!src || !dst || blocked) return { ok: false, code: 'write_failed', message: blocked ?? undefined }
  // A case-only rename ("a.png" -> "A.png") names the same file on a case-insensitive disk: not a clash.
  if (clean.toLowerCase() !== oldName.toLowerCase() && (existsSync(dst) || isFileMount(newRel))) return { ok: false, code: 'file_name_taken' }
  const used = loosePathsInUse(project, [from]).has(from)
  // #745: a linked file is renamed as a link: the real file behind it keeps its name and place.
  if (isFileMount(from)) {
    if (!moveFileMount(from, newRel)) return { ok: false, code: 'write_failed' }
    if (used) {
      try { repointMovedFileRefs(project, from, newRel) } catch (e) {
        moveFileMount(newRel, from)
        return { ok: false, code: 'write_failed', message: e instanceof Error ? e.message : String(e) }
      }
    }
    return { ok: true, name: clean, renamed: true }
  }
  try { renameSync(src, dst) } catch (e) { return { ok: false, code: 'write_failed', message: e instanceof Error ? e.message : String(e) } }
  if (used) {
    try { repointMovedFileRefs(project, from, newRel) } catch (e) {
      try { renameSync(dst, src) } catch { /* the error below goes on */ }
      return { ok: false, code: 'write_failed', message: e instanceof Error ? e.message : String(e) }
    }
  }
  return { ok: true, name: clean, renamed: true }
}

/** True when a drawing file lies anywhere inside the folder (depth-limited walk). */
function folderHasCanvas(abs: string, depth = 0): boolean {
  if (depth > WORK_FOLDER_MAX_DEPTH) return false
  let entries: import('node:fs').Dirent[]
  try { entries = readdirSync(abs, { withFileTypes: true }) } catch { return false }
  for (const d of entries) {
    if (d.isFile() && isCanvasFile(d.name)) return true
    if (d.isDirectory() && folderHasCanvas(join(abs, d.name), depth + 1)) return true
  }
  return false
}

/**
 * After a folder moved on disk: every path the registry keeps under it follows, in one transaction.
 * `oldRel`/`newRel` are project-relative folder paths (work_items.folder / container_folder),
 * `oldPrefix`/`newPrefix` Depot-relative with a trailing slash (everything else).
 */
function rewriteFolderRefs(project: ProjectRow, oldRel: string, newRel: string, oldPrefix: string, newPrefix: string): void {
  const db = getDb()
  const swapRel = (p: string | null): string | null => (p === oldRel ? newRel : p && p.startsWith(oldRel + '/') ? newRel + p.slice(oldRel.length) : p)
  const swap = (p: string | null): string | null => (p && p.startsWith(oldPrefix) ? newPrefix + p.slice(oldPrefix.length) : p)
  const ids: string[] = []
  db.transaction(() => {
    const items = db.prepare('SELECT id, folder, container_folder, source_path FROM work_items WHERE project_id = ?').all(project.id) as { id: string; folder: string | null; container_folder: string | null; source_path: string | null }[]
    for (const it of items) {
      const f = swapRel(it.folder), cf = swapRel(it.container_folder), sp = swap(it.source_path)
      if (f !== it.folder || cf !== it.container_folder || sp !== it.source_path) db.prepare('UPDATE work_items SET folder = ?, container_folder = ?, source_path = ? WHERE id = ?').run(f, cf, sp, it.id)
      ids.push(it.id)
    }
    for (const id of ids) {
      for (const v of db.prepare('SELECT id, source_path FROM work_item_versions WHERE work_item_id = ?').all(id) as { id: string; source_path: string | null }[]) {
        if (v.source_path && v.source_path.startsWith(oldPrefix)) db.prepare('UPDATE work_item_versions SET source_path = ? WHERE id = ?').run(swap(v.source_path), v.id)
      }
      for (const r of db.prepare('SELECT id, asset_path FROM work_item_parts WHERE work_item_id = ?').all(id) as { id: string; asset_path: string | null }[]) {
        if (r.asset_path && r.asset_path.startsWith(oldPrefix)) db.prepare('UPDATE work_item_parts SET asset_path = ? WHERE id = ?').run(swap(r.asset_path), r.id)
      }
      for (const a of db.prepare('SELECT id, path FROM work_item_assets WHERE work_item_id = ?').all(id) as { id: string; path: string }[]) {
        if (a.path.startsWith(oldPrefix)) db.prepare('UPDATE work_item_assets SET path = ? WHERE id = ?').run(swap(a.path), a.id)
      }
      moveDocModelPaths(getWorkItem(id) as WorkItemRow, project.id, `${oldRel}/`, `${newRel}/`, swap)
      moveDraftDocPaths(id, oldPrefix, newPrefix)
    }
  })()
  for (const id of ids) moveVersionFilePaths(id, oldPrefix, newPrefix)
}

/**
 * #945: the materials row of a GENERATED file (the item's context / to-do file) always shows the file's real name. Rows made
 * before the rename-follow fix still carry the item's first name ("Kontextus - Új dokumentum.md"), which showed up beside the
 * real file as a second context file. Uploaded files keep the name the owner gave them; this is only called for generated ones.
 */
export function syncAssetNamesToFile(rel: string): number {
  if (!rel) return 0
  ensureAssetTables()
  const base = rel.slice(rel.lastIndexOf('/') + 1)
  return Number(getDb().prepare('UPDATE work_item_assets SET name = ? WHERE path = ? AND name <> ?').run(base, rel, base).changes)
}

/**
 * A folder of the Depot was renamed or moved from OUTSIDE the Workbench (the Intezo / Eletfa rename, which
 * only knew mounts, backup rules, projects and the ledger). Every Depot-relative path a work item keeps under
 * it follows, in every project: the item's source file, its versions, parts and attached files (the
 * "present" flag of the attachments), the deck / drawing drafts and the saved version files. Before this, the
 * request PDF of a work item went "missing" the moment its folder got another name in the Eletfa.
 * `oldRel`/`newRel` are Depot-relative folder paths without a trailing slash. Returns the rows changed.
 */
export function followDepotFolderMove(oldRel: string, newRel: string): number {
  if (!oldRel || !newRel || oldRel === newRel) return 0
  ensureAssetTables()
  const db = getDb()
  const oldPrefix = oldRel + '/'
  const newPrefix = newRel + '/'
  const swap = (p: string | null): string | null => (p === oldRel ? newRel : p && p.startsWith(oldPrefix) ? newPrefix + p.slice(oldPrefix.length) : p)
  let changed = 0
  const ids: string[] = []
  db.transaction(() => {
    const upd = (sql: string, id: string, v: string | null): void => { db.prepare(sql).run(v, id); changed++ }
    for (const it of db.prepare('SELECT id, source_path FROM work_items').all() as { id: string; source_path: string | null }[]) {
      ids.push(it.id)
      const sp = swap(it.source_path)
      if (sp !== it.source_path) upd('UPDATE work_items SET source_path = ? WHERE id = ?', it.id, sp)
    }
    for (const v of db.prepare('SELECT id, source_path FROM work_item_versions').all() as { id: string; source_path: string | null }[]) {
      const sp = swap(v.source_path)
      if (sp !== v.source_path) upd('UPDATE work_item_versions SET source_path = ? WHERE id = ?', v.id, sp)
    }
    for (const r of db.prepare('SELECT id, asset_path FROM work_item_parts').all() as { id: string; asset_path: string | null }[]) {
      const sp = swap(r.asset_path)
      if (sp !== r.asset_path) upd('UPDATE work_item_parts SET asset_path = ? WHERE id = ?', r.id, sp)
    }
    for (const a of db.prepare('SELECT id, path, name FROM work_item_assets').all() as { id: string; path: string; name: string }[]) {
      const sp = swap(a.path)
      if (sp === a.path) continue
      upd('UPDATE work_item_assets SET path = ? WHERE id = ?', a.id, sp)
      // #945: the file itself was renamed (not just its folder moved): a row that showed the old file name shows the new one.
      const oldBase = a.path.slice(a.path.lastIndexOf('/') + 1), newBase = String(sp).slice(String(sp).lastIndexOf('/') + 1)
      if (oldBase !== newBase && a.name === oldBase) db.prepare('UPDATE work_item_assets SET name = ? WHERE id = ?').run(newBase, a.id)
    }
    for (const id of ids) moveDraftDocPaths(id, oldPrefix, newPrefix)
    // The context file row (work_item_context) keeps a Depot path too: without it the sweep takes the item for "file gone".
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work_item_context'").get()) {
      for (const c of db.prepare('SELECT item_id, rel FROM work_item_context').all() as { item_id: string; rel: string }[]) {
        const sp = swap(c.rel)
        if (sp !== c.rel) upd('UPDATE work_item_context SET rel = ? WHERE item_id = ?', c.item_id, sp)
      }
    }
    // The columns a work item keeps PROJECT-relative (its own folder, its group) and the document model's file paths follow a
    // rename INSIDE the project folder. (A rename of the project folder itself changes nothing here: those paths are relative.)
    for (const pr of db.prepare('SELECT id, folder_path FROM projects WHERE folder_path IS NOT NULL').all() as { id: string; folder_path: string }[]) {
      const base = String(pr.folder_path).replace(/\/+$/, '')
      if (!base || !oldRel.startsWith(base + '/') || !newRel.startsWith(base + '/')) continue
      const relOld = oldRel.slice(base.length + 1)
      const relNew = newRel.slice(base.length + 1)
      const swapRel = (p: string | null): string | null => (p === relOld ? relNew : p && p.startsWith(relOld + '/') ? relNew + p.slice(relOld.length) : p)
      for (const it of db.prepare('SELECT id, folder, container_folder FROM work_items WHERE project_id = ?').all(pr.id) as { id: string; folder: string | null; container_folder: string | null }[]) {
        const f = swapRel(it.folder), cf = swapRel(it.container_folder)
        if (f !== it.folder || cf !== it.container_folder) { db.prepare('UPDATE work_items SET folder = ?, container_folder = ? WHERE id = ?').run(f, cf, it.id); changed++ }
        const row = getWorkItem(it.id)
        if (row) moveDocModelPaths(row, pr.id, `${relOld}/`, `${relNew}/`, swap)
      }
    }
  })()
  for (const id of ids) moveVersionFilePaths(id, oldPrefix, newPrefix)
  return changed
}

/**
 * #481: a work item's folder now physically sits in ANOTHER project (the owner moved it in the file
 * manager). Re-homes the item: project_id + folder + container_folder, and EVERY path the registry keeps for
 * it (source_path, versions, parts, assets, doc model, drafts) moves from the old project's depot prefix to
 * the new one in one transaction -- the file links must not break. `newFolder` is project-relative in the
 * NEW project, or null when the file sits in that project's root. Only this item's records are touched.
 */
export function rehomeWorkItem(item: WorkItemRow, from: ProjectRow, to: ProjectRow, newFolder: string | null, prefixes?: { old: string; new: string }): void {
  if (!prefixes && (!from.folder_path || !to.folder_path)) return
  const db = getDb()
  const oldRel = item.folder ?? ''
  const base = (p: ProjectRow): string => (p.folder_path ?? '').replace(/\/+$/, '')
  const oldPrefix = prefixes?.old ?? (oldRel ? `${base(from)}/${oldRel}` : base(from)) + '/'
  const newPrefix = prefixes?.new ?? (newFolder ? `${base(to)}/${newFolder}` : base(to)) + '/'
  const swap = (p: string | null): string | null => (p && p.startsWith(oldPrefix) ? newPrefix + p.slice(oldPrefix.length) : p)
  const container = newFolder ? (newFolder.includes('/') ? newFolder.slice(0, newFolder.lastIndexOf('/')) : null) : PROJECT_ROOT_PLACE
  db.transaction(() => {
    // Doc model rows are looked up through the item's project, so they go first, while it is still the old one.
    moveDocModelPaths(item, from.id, `${oldRel}/`, `${newFolder ?? ''}/`, swap)
    moveDraftDocPaths(item.id, oldPrefix, newPrefix)
    for (const v of db.prepare('SELECT id, source_path FROM work_item_versions WHERE work_item_id = ?').all(item.id) as { id: string; source_path: string | null }[]) {
      if (v.source_path && v.source_path.startsWith(oldPrefix)) db.prepare('UPDATE work_item_versions SET source_path = ? WHERE id = ?').run(swap(v.source_path), v.id)
    }
    for (const r of db.prepare('SELECT id, asset_path FROM work_item_parts WHERE work_item_id = ?').all(item.id) as { id: string; asset_path: string | null }[]) {
      if (r.asset_path && r.asset_path.startsWith(oldPrefix)) db.prepare('UPDATE work_item_parts SET asset_path = ? WHERE id = ?').run(swap(r.asset_path), r.id)
    }
    for (const a of db.prepare('SELECT id, path FROM work_item_assets WHERE work_item_id = ?').all(item.id) as { id: string; path: string }[]) {
      if (a.path.startsWith(oldPrefix)) db.prepare('UPDATE work_item_assets SET path = ? WHERE id = ?').run(swap(a.path), a.id)
    }
    db.prepare('UPDATE work_items SET project_id = ?, folder = ?, container_folder = ?, source_path = ?, updated_at = ? WHERE id = ?')
      .run(to.id, newFolder, container, swap(item.source_path ?? null), Math.floor(Date.now() / 1000), item.id)
  })()
  moveVersionFilePaths(item.id, oldPrefix, newPrefix)
}

/**
 * #454 (Boss: "fő munkadarab és almunkadarab nem lesz többé"): converts every old
 * main/sub link into folders. A sub item keeps its folder (already inside the
 * main item's folder) and just loses the link. A main item that has no own
 * content (no materials, no parts) IS the folder now, so it goes to the trash
 * (restorable, nothing on disk is touched); one with own content stays as a
 * plain work item in that same folder. Idempotent; returns how many subs moved.
 */
export function migrateSubItemsToFolders(): number {
  ensureAssetTables()
  const db = getDb()
  const subs = db.prepare('SELECT id, parent_item_id FROM work_items WHERE parent_item_id IS NOT NULL').all() as { id: string; parent_item_id: string }[]
  if (!subs.length) return 0
  const mains = new Set<string>()
  for (const s of subs) {
    const main = getWorkItem(s.parent_item_id)
    if (main) {
      mains.add(main.id)
      const pf = ensureWorkItemFolder(main)
      if (pf.ok) db.prepare('UPDATE work_items SET container_folder = ? WHERE id = ?').run(pf.folder, s.id)
    }
    db.prepare('UPDATE work_items SET parent_item_id = NULL WHERE id = ?').run(s.id)
  }
  for (const id of mains) {
    const main = getWorkItem(id)
    if (!main || main.deleted_at != null) continue
    const own = (db.prepare('SELECT COUNT(*) AS n FROM work_item_assets WHERE work_item_id = ?').get(id) as { n: number }).n
    if (own === 0 && listWorkItemParts(id).length === 0) {
      db.prepare('UPDATE work_items SET deleted_at = ? WHERE id = ?').run(Date.now(), id)
    }
  }
  return subs.length
}

/** #681: a work item whose folder lies INSIDE another work item's folder (a debate report, a sub-document) is not a
 *  top-level item: nothing is made automatically in it. */
export function isSubDocumentItem(item: { id: string; project_id: string }, folder: string): boolean {
  ensureAssetTables()
  // A report filed in a debate folder (shared box-level one included) is a sub-document whatever else surrounds it.
  const debateNames: string[] = [DEBATE_FOLDER_NAMES.hu, DEBATE_FOLDER_NAMES.en, ...DEBATE_FOLDER_OLD_NAMES]
  if (folder.split('/').some(seg => debateNames.includes(seg))) return true
  const rows = getDb().prepare("SELECT folder FROM work_items WHERE project_id = ? AND id != ? AND folder IS NOT NULL AND folder != '' AND deleted_at IS NULL").all(item.project_id, item.id) as { folder: string }[]
  return rows.some(r => r.folder !== folder && folder.startsWith(r.folder + '/') && !isLetterFolderUnder(r.folder, folder))
}

/** #794 (Boss TG 4045, option B): the folder of a work item that sits DIRECTLY inside a case folder (another item's folder),
 *  not inside one of that item's standard folders, is a letter folder of its own: it gets its own three folders. */
export function isLetterFolderUnder(parent: string, folder: string): boolean {
  if (!folder.startsWith(parent + '/')) return false
  const rest = folder.slice(parent.length + 1)
  if (!rest || rest.includes('/')) return false
  const std: string[] = [FINISHED_FOLDER_NAMES.hu, FINISHED_FOLDER_NAMES.en, ...FINISHED_FOLDER_OLD_NAMES, 'Mellékletek', 'Attachments', 'Feltöltések', 'Uploads',
    AGENT_REFS_FOLDER_NAMES.hu, AGENT_REFS_FOLDER_NAMES.en, ...AGENT_REFS_FOLDER_OLD_NAMES, TRIGGER_FOLDER_NAMES.hu, TRIGGER_FOLDER_NAMES.en, 'Verziók', 'Versions']
  return !std.includes(rest)
}

/** True when the item's folder is a letter folder (see isLetterFolderUnder) of some other item's case folder. */
export function isLetterFolderItem(item: { id: string; project_id: string }, folder: string): boolean {
  ensureAssetTables()
  const rows = getDb().prepare("SELECT folder FROM work_items WHERE project_id = ? AND id != ? AND folder IS NOT NULL AND folder != '' AND deleted_at IS NULL").all(item.project_id, item.id) as { folder: string }[]
  return rows.some(r => isLetterFolderUnder(r.folder, folder))
}

/** #681: make the standard folders of an item. A TOP-LEVEL item gets all of them once; a sub-document or letter folder
 *  gets its own three (Trigger document, Attachments, Finished materials). A folder the user deleted stays deleted. */
function provisionStandardFolders(project: ProjectRow, item: WorkItemRow, folder: string): void {
  drainSteps(provisionStandardFoldersSteps(project, item, folder))
}
/** #887: the same pass as steps -- the startup sweep hands the event loop back before every single folder (each is several
 *  stat calls; on a cold Windows drive one item's folders together held the loop for 200+ ms). */
function* provisionStandardFoldersSteps(project: ProjectRow, item: WorkItemRow, folder: string): Steps<void> {
  ensureAssetTables()
  const db = getDb()
  migrateFinishedFolder(item) // only renames an existing old-name folder, never makes one
  // #794: the sixth folder ("Kiváltó irat") came after the others, so an item provisioned before it still lacks it. Top
  // up that one folder here; a deleted one is remembered (onceFolderFor) and stays deleted.
  const inDebate = folder.split('/').some(seg => (([DEBATE_FOLDER_NAMES.hu, DEBATE_FOLDER_NAMES.en, ...DEBATE_FOLDER_OLD_NAMES]) as string[]).includes(seg))
  const letter = isLetterFolderItem(item, folder) && !inDebate
  const sub = isSubDocumentItem(item, folder)
  // Boss TG 4557/4561 (option A): EVERY work item has its OWN three folders (Trigger document, Attachments, Finished
  // materials) -- a sub-document too, so which attachment belongs to which document and what was sent where stays
  // clear. Only a report filed inside a debate folder shares that folder. Topped up on every pass (existing items too);
  // onceFolderFor makes only EMPTY folders and a folder the owner deleted stays deleted.
  if (!inDebate) {
    const own = sub || letter ? letterFolderMakers() : [triggerFolderFor, receiptFolderFor]
    for (const f of own) { yield; try { f(project, folder) } catch { /* made with its first file instead */ } }
  }
  if (db.prepare('SELECT 1 FROM work_item_std_folders WHERE work_item_id = ?').get(item.id)) return
  if (!letter && !sub) for (const f of itemStandardFolderMakers(folder)) { yield; try { f(project, folder) } catch { /* made on demand with its first file instead */ } }
  db.prepare('INSERT OR IGNORE INTO work_item_std_folders (work_item_id, done_at) VALUES (?, ?)').run(item.id, Date.now())
}

/** #618: the "Mellekletek" subfolder every work item folder always has -- made for the items that already existed. Idempotent. */
export function ensureAllAttachmentsFolders(): { items: number } {
  return drainSteps(ensureAllAttachmentsFolderSteps())
}
/** #835: the same pass for the startup, handing the event loop back between work items (it blocked it for 5.2 s). */
export function ensureAllAttachmentsFoldersAsync(): Promise<{ items: number }> {
  return drainStepsYielding(ensureAllAttachmentsFolderSteps())
}
function* ensureAllAttachmentsFolderSteps(): Steps<{ items: number }> {
  ensureAssetTables()
  let items = 0
  for (const p of listProjects({ includeArchived: true })) {
    if (!p.folder_path) continue
    // #681: note which boxes exist now, so deleting one later is remembered.
    for (const key of ['workItems', 'moreMaterial', 'knowledgeBase'] as const) {
      for (const lang of ['hu', 'en'] as const) { yield; const n = lifeName(key, lang); if (projectFileTarget(p, n).ok) noteFolderMade(p, n) }
    }
    const rows = getDb().prepare("SELECT id FROM work_items WHERE project_id = ? AND folder IS NOT NULL AND folder != ''").all(p.id) as { id: string }[]
    for (const { id } of rows) {
      yield
      const folder = workItemFolder(id)
      if (!folder) continue
      // #887: one item's folder probes are ~20 stat-heavy calls; yield between them, not only between items.
      try {
        const it = getWorkItem(id)
        yield
        if (it) yield* provisionStandardFoldersSteps(p, it, folder)
        yield
        const listing = standardFolderListing(p, folder)
        for (const n of itemStandardFolderNames()) { yield; noteOneStandardFolder(p, folder, n, listing) }
        items++
      } catch { /* one unreadable folder never stops the rest */ }
    }
    // #794: an own-file item has no folder of its own (folder IS NULL), its files sit in a container folder that already
    // got the other standard folders. The sixth ("Kiváltó irat") is topped up there too; a deleted one stays deleted.
    const plain = getDb().prepare("SELECT DISTINCT container_folder AS cf FROM work_items WHERE project_id = ? AND (folder IS NULL OR folder = '') AND deleted_at IS NULL AND container_folder IS NOT NULL AND container_folder != ''").all(p.id) as { cf: string }[]
    for (const { cf } of plain) {
      yield
      if (cf === PROJECT_ROOT_PLACE) continue
      try {
        const hasStd = ['Mellékletek', 'Attachments'].some(n => projectFileTarget(p, `${cf}/${n}`).ok)
        if (hasStd) {
          yield
          triggerFolderFor(p, cf)
          receiptFolderFor(p, cf)
          yield
          const listing = standardFolderListing(p, cf)
          for (const n of itemStandardFolderNames()) { yield; noteOneStandardFolder(p, cf, n, listing) }
          items++
        }
      } catch { /* best effort */ }
    }
  }
  return { items }
}

/** #664 (Boss TG 9193): the item's "Elkészített iratok" / "Finished documents" subfolder becomes "Elkészített anyagok" /
 *  "Finished materials" on disk, and every registered path into it follows (the same rewrite a folder move uses).
 *  Idempotent; nothing is touched when the new folder already exists (finishedFolderFor still finds the old one), when
 *  another item shares the folder, or when the rename fails -- the old name stays readable, nothing is lost. */
export function migrateFinishedFolder(item: WorkItemRow): { renamed: boolean; reason?: string } {
  ensureAssetTables()
  const folder = workItemFolder(item.id)
  const project = getProject(item.project_id)
  if (!folder || !project) return { renamed: false, reason: 'no_folder' }
  for (const n of [FINISHED_FOLDER_NAMES.hu, FINISHED_FOLDER_NAMES.en]) {
    if (projectFileTarget(project, `${folder}/${n}`).ok) return { renamed: false, reason: 'already_new' }
  }
  let oldName: string | null = null
  for (const n of FINISHED_FOLDER_OLD_NAMES) if (projectFileTarget(project, `${folder}/${n}`).ok) { oldName = n; break }
  if (!oldName) return { renamed: false, reason: 'nothing_to_rename' }
  const cur = projectFileTarget(project, `${folder}/${oldName}`)
  if (!cur.ok) return { renamed: false, reason: 'missing' }
  const oldPrefix = cur.dirRel + '/'
  const db = getDb()
  const like = oldPrefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%'
  const shared = db.prepare(`SELECT 1 FROM work_items WHERE id != ? AND source_path LIKE ? ESCAPE '\\'
    UNION SELECT 1 FROM work_item_versions WHERE work_item_id != ? AND source_path LIKE ? ESCAPE '\\'
    UNION SELECT 1 FROM work_item_parts WHERE work_item_id != ? AND asset_path LIKE ? ESCAPE '\\'
    UNION SELECT 1 FROM work_item_assets WHERE work_item_id != ? AND path LIKE ? ESCAPE '\\' AND removed_at IS NULL LIMIT 1`)
    .get(item.id, like, item.id, like, item.id, like, item.id, like)
  if (shared) return { renamed: false, reason: 'shared' }
  const blocked = writeBlockReason(cur.dirRel)
  if (blocked) return { renamed: false, reason: 'blocked' }
  const newName = ol(FINISHED_FOLDER_NAMES.hu, FINISHED_FOLDER_NAMES.en)
  const newAbs = join(dirname(cur.dirAbs), newName)
  if (existsSync(newAbs)) return { renamed: false, reason: 'target_exists' }
  try { renameSync(cur.dirAbs, newAbs) } catch { return { renamed: false, reason: 'rename_failed' } }
  const newPrefix = (toLifeRel(newAbs) || `${dirname(cur.dirRel)}/${newName}`) + '/'
  const rw = rewriteItemPaths(item, project, `${folder}/${oldName}`, `${folder}/${newName}`, oldPrefix, newPrefix, { folderMoved: false })
  if (!rw.ok) {
    try { renameSync(newAbs, cur.dirAbs) } catch { /* the old name stays readable either way */ }
    return { renamed: false, reason: 'rewrite_failed' }
  }
  try { rewriteCanvasFilesUnder(newAbs, oldPrefix, newPrefix) } catch { /* best effort */ }
  return { renamed: true }
}

export interface FolderMigration { moved: number; skipped: number; container: string | null }

/** Every project with a folder gets its "Munkadarabok" folder and the old item folders move under it. */
export function migrateAllWorkItemFolders(): { projects: number; moved: number; skipped: number } {
  let projects = 0, moved = 0, skipped = 0
  for (const p of listProjects({ includeArchived: true })) {
    if (!p.folder_path) continue
    const r = migrateWorkItemFolders(p)
    if (r.container) projects++
    moved += r.moved
    skipped += r.skipped
  }
  return { projects, moved, skipped }
}

/** Same pass as migrateAllWorkItemFolders, but the event loop gets a turn after every project (startup stall: 6 s measured). */
export async function migrateAllWorkItemFoldersAsync(): Promise<{ projects: number; moved: number; skipped: number }> {
  let projects = 0, moved = 0, skipped = 0
  for (const p of listProjects({ includeArchived: true })) {
    if (!p.folder_path) continue
    const r = migrateWorkItemFolders(p)
    if (r.container) projects++
    moved += r.moved
    skipped += r.skipped
    await new Promise<void>((res) => setImmediate(res))
  }
  return { projects, moved, skipped }
}

/**
 * Makes sure the project has its "Munkadarabok" folder and moves the work item
 * folders that still sit elsewhere under it (registry paths follow). Items
 * whose folder is shared with another item or holds a drawing stay where they
 * are (relocateWorkItemFolder says why). Idempotent.
 */
export function migrateWorkItemFolders(project: ProjectRow): FolderMigration {
  ensureAssetTables()
  const box = projectWorkItemsFolder(project)
  if (!box.ok) return { moved: 0, skipped: 0, container: null }
  let moved = 0
  let skipped = 0
  const items = getDb().prepare("SELECT id FROM work_items WHERE project_id = ? AND folder IS NOT NULL AND folder != '' AND COALESCE(container_folder, '') != ?").all(project.id, PROJECT_ROOT_PLACE) as { id: string }[]
  for (const { id } of items) {
    const item = getWorkItem(id)
    const folder = item ? workItemFolder(id) : null
    if (!item || !folder || folder === box.folder || folder.startsWith(box.folder + '/')) continue
    const seg = folder.includes('/') ? folder.slice(folder.lastIndexOf('/') + 1) : folder
    const r = relocateWorkItemFolder(item, seg, box.folder)
    if (r.ok && r.renamed) moved++
    else skipped++
  }
  return { moved, skipped, container: box.folder }
}

/**
 * A munkadarab mappaja; ha meg nincs (vagy a nyilvantartott mappa eltunt),
 * letrehozza a munkadarab nevevel es megjegyzi.
 */
function ensurePlainTable(): void {
  getDb().exec('CREATE TABLE IF NOT EXISTS work_item_plain (item_id TEXT PRIMARY KEY)')
}

/**
 * #717 (Boss TG 3759): an item made from a file that already exists (right click, "Munkadarabba tétel") is a plain item:
 * the file stays where it is and NOTHING is generated for it (no folder, no context file, no to-do file).
 */
export function markPlainItem(itemId: string): void {
  ensurePlainTable()
  getDb().prepare('INSERT OR IGNORE INTO work_item_plain (item_id) VALUES (?)').run(itemId)
}

/** #721: the owner explicitly asked for the item's own folder ("tidy into a folder"): it stops being plain. */
function unmarkPlainItem(itemId: string): void {
  ensurePlainTable()
  getDb().prepare('DELETE FROM work_item_plain WHERE item_id = ?').run(itemId)
}

export function isPlainItem(itemId: string): boolean {
  ensurePlainTable()
  return !!getDb().prepare('SELECT 1 FROM work_item_plain WHERE item_id = ?').get(itemId)
}

/**
 * #721 (Boss TG 3914): the folder a plain item works in is the folder its file lies in (project-relative, '' = the
 * project root). Null when the item has no source file inside the project.
 */
export function plainItemFolder(project: ProjectRow, item: WorkItemRow): string | null {
  const src = String(item.source_path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const base = String(project.folder_path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!src || !base || !src.startsWith(base + '/')) return null
  const rel = src.slice(base.length + 1)
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
  const t = projectFileTarget(project, dir)
  return t.ok ? dir : null
}

/**
 * #737 (Boss TG 4102): a plain item whose file link is gone (a Word file read into the document model clears it) still
 * sits in the folder it is listed in. That folder is used as it is when it exists -- nothing is made, so #721 holds.
 * An item listed in the project folder itself works there ('' = the root), as a linked plain item at the root does.
 * Null: the item is listed nowhere or its folder is gone.
 */
export function plainContainerFolder(project: ProjectRow, item: Pick<WorkItemRow, 'container_folder'>): string | null {
  if (item.container_folder === PROJECT_ROOT_PLACE) return projectFileTarget(project, '').ok ? '' : null
  const c = String(item.container_folder ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return c && projectFileTarget(project, c).ok ? c : null
}

export function ensureWorkItemFolder(item: WorkItemRow, opts?: { remake?: boolean }): FolderOutcome {
  const r = ensureWorkItemFolderCore(item, opts)
  // #721: a plain item never gets standard subfolders made around its file; each one is made on demand by its first file.
  if (r.ok && r.plain) return r
  // #618 (Boss TG 3515: "mindig hozza letre"): every work item folder always has its "Mellekletek" / "Attachments"
  // subfolder, so the annexes have their place before the first one arrives. An existing one (either name) is reused.
  if (r.ok) {
    try {
      const project = getProject(item.project_id)
      if (project) provisionStandardFolders(project, item, r.folder)
    } catch { /* the folder is made on demand with the first annex instead */ }
  }
  return r
}

function ensureWorkItemFolderCore(item: WorkItemRow, opts?: { remake?: boolean }): FolderOutcome {
  ensureAssetTables()
  const project = getProject(item.project_id)
  if (!project) return { ok: false, code: 'not_found' }
  ensureProjectHasFolder(project)
  const known = workItemFolder(item.id)
  // #721 (Boss TG 3914: "megegyszer ne forduljon elo hogy uj mappaba teszi"): a plain item (#717) has no folder of its
  // own and NEVER gets one made -- not by finalizing, uploading or anything else. It works in the folder its file lies
  // in: the finished PDF goes into that folder's existing "Elkeszitett anyagok", made there on demand.
  if (!known && isPlainItem(item.id)) {
    const dir = plainItemFolder(project, item) ?? plainContainerFolder(project, item)
    return dir === null ? { ok: false, code: 'unreachable' } : { ok: true, folder: dir, created: false, plain: true }
  }
  if (known) {
    const t = projectFileTarget(project, known)
    if (t.ok) return { ok: true, folder: known, created: false }
    // #681 (Boss TG 9548): the folder is gone (deleted or renamed by the owner). It is NEVER made again by opening,
    // syncing or writing: the item simply has no folder to write into until the owner picks one.
    // #681 B (Boss TG 9567): only the owner's explicit upload (`remake`) makes the ONE folder it needs again.
    if (opts?.remake) {
      const again = makeProjectFolder(project, '', known)
      if (again.ok) return { ok: true, folder: known, created: true }
    }
    return { ok: false, code: 'unreachable' }
  }
  // #454: the folder the owner picked in the new-item form (must still exist
  // inside the work items box); otherwise the default box.
  let parentFolder: string | null = null
  if (item.container_folder === PROJECT_ROOT_PLACE) {
    // #479: made directly in the project folder, not in the work items box.
    const root = projectFileTarget(project, '')
    if (!root.ok) return root
    const rr = makeProjectFolder(project, '', freeFileName(root.dirAbs, folderNameFromTitle(item.title)))
    if (!rr.ok) return rr
    setItemFolder(item.id, rr.sub)
    return { ok: true, folder: rr.sub, created: rr.created }
  }
  if (item.container_folder) {
    const c = workFolderTarget(project, item.container_folder)
    if (c.ok) parentFolder = c.folder
  }
  const r = makeFreshFolder(project, item.title, parentFolder)
  if (!r.ok) return r
  setItemFolder(item.id, r.folder)
  return r
}

/**
 * Egy MAR LETEZO almappa kijelolese a munkadarab mappajanak (pl. a
 * tulajdonos kezzel mar csinalt egyet). Egy MASIK munkadarab mappaja nem
 * veheto at -- ket munkadarab nem osztozhat egy mappan.
 */
export function adoptExistingFolder(item: WorkItemRow, project: ProjectRow, folder: unknown): FolderOutcome {
  const t = projectFileTarget(project, folder)
  if (!t.ok) return t
  const rel = projectRelative(project, t.dirRel)
  if (!rel) return { ok: false, code: 'bad_folder' }
  const taken = getDb().prepare('SELECT 1 FROM work_items WHERE project_id = ? AND folder = ? AND id != ?').get(item.project_id, rel, item.id)
  if (taken) return { ok: false, code: 'folder_taken' }
  setItemFolder(item.id, rel)
  return { ok: true, folder: rel, created: false }
}

/** Egy friss munkadarabhoz a mar letrehozott mappa megjegyzese (feltoltesbol szuletett munkadarab). */
export function assignWorkItemFolder(itemId: string, folder: string): void {
  ensureAssetTables()
  setItemFolder(itemId, folder)
}

// ---------------------------------------------------------------------------
// Anyagok (K-0.14 ... K-0.18)
// ---------------------------------------------------------------------------

export interface WorkItemAssetRow {
  id: string
  work_item_id: string
  /** A Raktar-relativ ut (ugyanaz a forma, mint a `work_items.source_path`). */
  path: string
  name: string
  support: AssetSupport
  sha256: string
  bytes: number
  created_at: number
  created_by: string | null
}

export interface WorkItemAssetView extends WorkItemAssetRow {
  /** A projekt mappajahoz kepesti ut -- ezt kapja az agent `file.read`-hez. */
  project_path: string
  /** A fajl ott van-e meg, ahol a sor szerint lennie kell. */
  present: boolean
  /** A projekt kozos taraban all (K-0.19): hivatkozas, nem a munkadarab sajat fajlja. */
  shared: boolean
  /** #986: hang / video: hol tart a beszed atirata (nincs mezo, ha meg nem neztuk). */
  transcript?: TranscriptInfo
}

/** Egy iratkent olvashato anyag (PDF, irodai fajl, fotozott irat, e-mail) olvasasi allapota (1/A). */
export interface WorkItemAssetDocView extends WorkItemAssetView {
  doc: DocReadSummary | null
}

export function sha256Of(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Raktar-relativ ut -> a projekt mappajahoz kepest ('' ha kivul esik). */
export function projectRelative(project: ProjectRow, depotRel: string): string {
  const base = project.folder_path ? project.folder_path.replace(/\/+$/, '') : ''
  if (!base) return ''
  if (depotRel === base) return ''
  return depotRel.startsWith(base + '/') ? depotRel.slice(base.length + 1) : ''
}

/**
 * #893: one row costs a few 9p calls (resolveLifePath + stat), and a work item can hold 160+ rows: one synchronous pass
 * held the loop for seconds (measured in /api/perf/stalls: listWorkItemAssets > resolveLifePath > realpathSync). The pass is
 * a stepping generator that gives the loop back between rows; the sync wrapper drains it at once (same answer as before).
 */
/** #985: what one asset row looks like in the list (the per-row part of listWorkItemAssetsSteps). */
function assetViewOfRow(r: WorkItemAssetRow, project: ProjectRow | undefined, sharedPrefix: string | null): WorkItemAssetView {
  const abs = resolveLifePath(r.path)
  let present = false
  // One stat answers both "is there anything" and "is it a file".
  try { present = !!abs && statSync(abs).isFile() } catch { present = false }
  const shared = !!sharedPrefix && r.path.startsWith(sharedPrefix) && !r.path.slice(sharedPrefix.length).includes('/')
  // A tamogatasi allapot a fajl nevebol jon: egy regebben felvett sor is a mai tudast mutatta.
  // #986: where the transcript of a recording stands; with the recogniser installed a sound file needs nothing more.
  // Nothing is read out of our own finished outputs, nor in an archived / closed project: no transcript state there.
  const transcribed = present && !!abs && isSpeechKind(r.name) && !isOwnOutputPath(r.path) && !!project && project.archived_at === null && project.status !== 'closed'
  const transcript = transcribed ? transcriptInfo(r.work_item_id, abs as string) : null
  const support = isSpeechKind(r.name) && recogniserInstalled() ? 'usable' : assetSupport(r.name)
  return { ...r, support, ...(transcript ? { transcript } : {}), project_path: project ? projectRelative(project, r.path) : '', present, shared }
}

function sharedPrefixOf(project: ProjectRow | undefined): string | null {
  const sf = project ? projectSharedFolder(project) : null
  return sf && sf.ok ? sf.dirRel + '/' : null
}

export function* listWorkItemAssetsSteps(itemId: string): Steps<WorkItemAssetView[]> {
  ensureAssetTables()
  const rows = getDb().prepare('SELECT * FROM work_item_assets WHERE work_item_id = ? AND removed_at IS NULL ORDER BY created_at, rowid').all(itemId) as WorkItemAssetRow[]
  const item = getWorkItem(itemId)
  const project = item ? getProject(item.project_id) : undefined
  const sharedPrefix = rows.length ? sharedPrefixOf(project) : null
  const out: WorkItemAssetView[] = []
  for (const r of rows) {
    out.push(assetViewOfRow(r, project, sharedPrefix))
    yield
  }
  return out
}

/**
 * #985: ONE live asset of an item, without measuring all the others. registerAsset / the link functions only need the row
 * they just wrote; listing the whole item for that cost a few 9p calls per existing row, per attached file (O(n) each,
 * O(n^2) while a folder is synced), all synchronous on the dashboard loop.
 */
export function workItemAssetView(itemId: string, assetId: string): WorkItemAssetView | undefined {
  ensureAssetTables()
  const r = getDb().prepare('SELECT * FROM work_item_assets WHERE work_item_id = ? AND id = ? AND removed_at IS NULL').get(itemId, assetId) as WorkItemAssetRow | undefined
  if (!r) return undefined
  const item = getWorkItem(itemId)
  const project = item ? getProject(item.project_id) : undefined
  return assetViewOfRow(r, project, sharedPrefixOf(project))
}

export function listWorkItemAssets(itemId: string): WorkItemAssetView[] {
  return drainSteps(listWorkItemAssetsSteps(itemId))
}

/**
 * #989: the file behind one of the item's OWN materials, named by its Life-tree path. A linked material stands outside
 * the project folder, so the project-relative lookup cannot find it. Only a path that is on this item's list is taken.
 */
export function itemAssetFile(itemId: string, depotRel: string): string | null {
  ensureAssetTables()
  const has = getDb().prepare('SELECT id FROM work_item_assets WHERE work_item_id = ? AND path = ? AND removed_at IS NULL').get(itemId, depotRel)
  return has ? resolveLifePath(depotRel) : null
}

export function findAssetByHash(itemId: string, sha: string): WorkItemAssetRow | undefined {
  ensureAssetTables()
  return getDb().prepare('SELECT * FROM work_item_assets WHERE work_item_id = ? AND sha256 = ? AND removed_at IS NULL ORDER BY created_at LIMIT 1')
    .get(itemId, sha) as WorkItemAssetRow | undefined
}

export type AttachOutcome =
  | { ok: true; asset: WorkItemAssetView; renamed: boolean; folder: string; folderCreated: boolean }
  | { ok: false; code: 'asset_duplicate'; existing: WorkItemAssetRow }
  | { ok: false; code: 'asset_unsupported' | 'asset_limit' | 'not_found' | 'folder_name' | 'folder_taken' | FileErrorCode; message?: string }

/** The folder beside a work item that keeps what the owner uploads into it (Boss, TG 2872). */
export const UPLOADS_FOLDER_NAMES = { hu: 'Feltöltések', en: 'Uploads' } as const

/**
 * The "Feltöltések" / "Uploads" subfolder of the work item's own folder; made when missing. An existing one is
 * recognised under either name so a language switch never makes a second folder.
 */
export function ensureItemUploadsFolder(item: WorkItemRow, lang?: string): FolderOutcome {
  const project = getProject(item.project_id)
  if (!project) return { ok: false, code: 'not_found' }
  ensureProjectHasFolder(project)
  const f = ensureWorkItemFolder(item)
  if (!f.ok) return f
  const base = projectFileTarget(project, f.folder)
  if (!base.ok) return base
  const order = lang === 'en' ? [UPLOADS_FOLDER_NAMES.en, UPLOADS_FOLDER_NAMES.hu] : [UPLOADS_FOLDER_NAMES.hu, UPLOADS_FOLDER_NAMES.en]
  for (const n of order) {
    try {
      if (statSync(join(base.dirAbs, n)).isDirectory()) return { ok: true, folder: `${f.folder}/${n}`, created: false }
    } catch { /* not there: try the next name */ }
  }
  const r = makeProjectFolder(project, f.folder, order[0] as string)
  if (!r.ok) return r
  return { ok: true, folder: r.sub, created: r.created }
}

/**
 * The very same file (same name, same bytes) already stands in `dir`: it is taken as it is instead of being copied as
 * "name (2)" (Boss TG 3481). A different content under the same name is not a match (null: the caller writes it under a free name).
 */
function sameFileInFolder(project: ProjectRow, dir: string, name: string, data: UploadData): WriteOutcome | null {
  const t = projectFileTarget(project, dir)
  const wanted = safeFileName(name)
  if (!t.ok || !wanted) return null
  try {
    const have = join(t.dirAbs, wanted)
    if (existsSync(have) && statSync(have).isFile() && fileEqualsData(have, data)) {
      return { ok: true, rel: `${t.dirRel}/${wanted}`, name: wanted, renamed: false, bytes: dataBytes(data) }
    }
  } catch { /* unreadable: the normal write decides */ }
  return null
}

/**
 * Egy fajl csatolasa egy MEGLEVO munkadarabhoz: a munkadarab mappajaba kerul,
 * es bekerul az anyagai koze. Ugyanaz a tartalom masodszorra csak `force`-szal
 * (K-0.18) -- a felulet ilyenkor megkerdezi a felhasznalot.
 * `into: 'attachments'` (#501): a munkadarab mappajan belul a "Mellekletek" almappaba.
 */
export function attachAsset(
  item: WorkItemRow, name: string, data: UploadData,
  opts: { force?: boolean; createdBy?: string | null; uploads?: boolean; lang?: string; into?: 'attachments' | 'finished' | 'uploads'; remake?: boolean } = {},
): AttachOutcome {
  ensureAssetTables()
  if (assetSupport(name) === 'unsupported') return { ok: false, code: 'asset_unsupported' }
  const count = (getDb().prepare('SELECT COUNT(*) AS n FROM work_item_assets WHERE work_item_id = ? AND removed_at IS NULL').get(item.id) as { n: number }).n
  if (count >= ASSETS_MAX_PER_ITEM) return { ok: false, code: 'asset_limit' }
  const sha = dataSha256(data)
  if (!opts.force) {
    const dup = findAssetByHash(item.id, sha)
    if (dup) return { ok: false, code: 'asset_duplicate', existing: dup }
  }
  const project = getProject(item.project_id)
  if (!project) return { ok: false, code: 'not_found' }
  // Boss TG 3025: an uploaded or attached file goes to Uploads, an attachment of a document to Attachments, a finished
  // PDF to Finished materials; only a folder that cannot be made falls back to the item's own folder.
  const f = ensureWorkItemFolder(item, { remake: opts.remake })
  if (!f.ok) return f
  const into = opts.into ?? 'uploads'
  const dir = into === 'attachments' ? (attachmentsFolderFor(project, f.folder, opts.remake) ?? f.folder)
    : into === 'finished' ? (finishedFolderFor(project, f.folder) ?? f.folder)
      : (uploadsFolderFor(project, f.folder, opts.remake) ?? f.folder)
  // The very same file (same name, same bytes) already stands in the folder -- put there by hand, so it is not one of the
  // materials yet: it is taken as it is, not copied again as "name (2)" (Boss TG 3481). A forced upload still makes a copy.
  const out: WriteOutcome | null = opts.force ? null : sameFileInFolder(project, dir, name, data)
  const written = out ?? writeProjectFile(project, dir, name, data)
  if (!written.ok) return written
  const row = registerAsset(item.id, written.rel, written.name, sha, written.bytes, opts.createdBy ?? null)
  return { ok: true, asset: row, renamed: written.renamed, folder: f.folder, folderCreated: f.created }
}

export type ChatRefOutcome =
  | { ok: true; rel: string; name: string; renamed: boolean }
  | { ok: false; code: 'asset_unsupported' | 'not_found' | 'folder_name' | 'folder_taken' | FileErrorCode; message?: string }

/**
 * Boss, 2026-10-16: a file the owner attaches in the chat ONLY for the agent ("this is what I mean"). It is written
 * to the item's "Agent" folder and is NOT registered as an asset: it never shows among the materials and the
 * Uploads folder stays clean. The agent gets its project-relative path in the message and reads it from there.
 */
export function attachChatReference(item: WorkItemRow, name: string, data: UploadData, opts: { lang?: string; remake?: boolean } = {}): ChatRefOutcome {
  if (assetSupport(name) === 'unsupported') return { ok: false, code: 'asset_unsupported' }
  const project = getProject(item.project_id)
  if (!project) return { ok: false, code: 'not_found' }
  const f = ensureWorkItemFolder(item, { remake: opts.remake })
  if (!f.ok) return f
  const dir = agentRefsFolderFor(project, f.folder, opts.lang, opts.remake) ?? f.folder
  // The same file attached to the chat again is the one already there, not a "name (2)" twin (Boss TG 3481).
  const out = sameFileInFolder(project, dir, name, data) ?? writeProjectFile(project, dir, name, data)
  if (!out.ok) return out
  return { ok: true, rel: out.rel, name: out.name, renamed: out.renamed }
}

/** Egy MAR a helyen levo fajl felvetele az anyagok koze (a feltoltesbol szuletett munkadarab forrasa). */
export function registerAsset(itemId: string, depotRel: string, name: string, sha: string, bytes: number, createdBy: string | null): WorkItemAssetView {
  ensureAssetTables()
  // Egy korabban levett, ugyanitt allo fajl ujra felveve: a regi sor el ujra.
  const gone = getDb().prepare('SELECT id FROM work_item_assets WHERE work_item_id = ? AND path = ? AND removed_at IS NOT NULL LIMIT 1').get(itemId, depotRel) as { id: string } | undefined
  if (gone) {
    getDb().prepare('UPDATE work_item_assets SET name = ?, support = ?, sha256 = ?, bytes = ?, created_at = ?, created_by = ?, removed_at = NULL WHERE id = ?')
      .run(name, assetSupport(name), sha, bytes, Math.floor(Date.now() / 1000), createdBy, gone.id)
    const back = workItemAssetView(itemId, gone.id)
    if (!back) throw new Error('asset was restored but could not be read back')
    return back
  }
  const id = randomUUID().slice(0, 12)
  getDb().prepare(`INSERT INTO work_item_assets (id, work_item_id, path, name, support, sha256, bytes, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, itemId, depotRel, name, assetSupport(name), sha, bytes, Math.floor(Date.now() / 1000), createdBy)
  const view = workItemAssetView(itemId, id)
  if (!view) throw new Error('asset was registered but could not be read back')
  return view
}

/** Egy anyag levetele a listarol. A FAJL a mappaban marad (a Raktarbol nem torlunk). */
export function unlinkAsset(itemId: string, assetId: string): boolean {
  ensureAssetTables()
  return getDb().prepare('UPDATE work_item_assets SET removed_at = ? WHERE id = ? AND work_item_id = ? AND removed_at IS NULL')
    .run(Math.floor(Date.now() / 1000), assetId, itemId).changes > 0
}

export type DeleteAssetFileOutcome =
  | { ok: true }
  | { ok: false; code: 'asset_not_found' | 'asset_in_use' | 'asset_outside' | 'delete_failed'; users?: string[] }

/**
 * LEVETEL + VEGLEGES TORLES A MAPPABOL (Boss, 2026-09-29, 1884: "szemetet nem
 * kellene hagyni a rendszerben"). A fajl a lemezrol is torlodik, az anyag-sor
 * is megy. NEM torol, ha a fajlt mas is hasznalja -- egy masik munkadarab
 * anyaga, egy munkadarab fo fajlja, egy verzio vagy egy resz --, mert az
 * eltorne (`asset_in_use`, a hasznalok cimevel). A projekt mappajan kivuli
 * fajlhoz nem nyul (`asset_outside`).
 */
export function deleteAssetFile(itemId: string, assetId: string): DeleteAssetFileOutcome {
  ensureAssetTables()
  const db = getDb()
  const row = db.prepare('SELECT * FROM work_item_assets WHERE id = ? AND work_item_id = ? AND removed_at IS NULL')
    .get(assetId, itemId) as WorkItemAssetRow | undefined
  if (!row) return { ok: false, code: 'asset_not_found' }
  const item = getWorkItem(itemId)
  const project = item ? getProject(item.project_id) : undefined
  if (!item || !project) return { ok: false, code: 'asset_not_found' }
  const users = new Set<string>()
  const title = (id: string): string => (getWorkItem(id)?.title ?? id)
  for (const r of db.prepare('SELECT work_item_id FROM work_item_assets WHERE path = ? AND id <> ? AND removed_at IS NULL').all(row.path, row.id) as { work_item_id: string }[]) users.add(title(r.work_item_id))
  for (const r of db.prepare('SELECT id FROM work_items WHERE source_path = ?').all(row.path) as { id: string }[]) users.add(title(r.id))
  for (const r of db.prepare('SELECT work_item_id FROM work_item_versions WHERE source_path = ? OR manifest_path = ? OR preview_path = ?').all(row.path, row.path, row.path) as { work_item_id: string }[]) users.add(title(r.work_item_id))
  for (const r of db.prepare('SELECT work_item_id FROM work_item_parts WHERE asset_path = ?').all(row.path) as { work_item_id: string }[]) users.add(title(r.work_item_id))
  if (users.size) return { ok: false, code: 'asset_in_use', users: [...users] }
  const base = projectFileTarget(project, '')
  const abs = resolveLifePath(row.path)
  if (!base.ok || !abs || !abs.startsWith(base.dirAbs + sep)) return { ok: false, code: 'asset_outside' }
  try {
    if (existsSync(abs)) unlinkSync(abs)
  } catch { return { ok: false, code: 'delete_failed' } }
  db.prepare('DELETE FROM work_item_assets WHERE id = ?').run(row.id)
  return { ok: true }
}

export type WorkbenchPlace = 'assets' | 'shared' | 'versions' | 'asset'
export type PlaceOutcome =
  | { ok: true; abs: string; dirRel: string; select: string | null }
  | { ok: false; code: 'no_item_folder' | 'no_shared_folder' | 'asset_not_found' | 'not_found' | 'bad_place' }

/**
 * WHERE a Workbench list keeps its files, for the "open the folder" buttons
 * (#443, Boss 2026-09-29): the materials of a work item (its own folder), the
 * shared materials of the project, the versions (the folder of the current
 * version's file), or one material row (its folder, the file selected).
 * Everything stays inside the project folder -- a path outside it is
 * `not_found`, never opened.
 */
export function workbenchPlace(project: ProjectRow, item: WorkItemRow | null, place: unknown, assetId: unknown = null): PlaceOutcome {
  const root = projectFileTarget(project, '')
  if (!root.ok) return { ok: false, code: 'not_found' }
  const inside = (abs: string | null): abs is string => !!abs && (abs === root.dirAbs || abs.startsWith(root.dirAbs + sep)) && existsSync(abs)
  const out = (abs: string, select: string | null): PlaceOutcome => {
    const dir = select ? dirname(abs) : abs
    return { ok: true, abs, dirRel: toLifeRel(dir), select }
  }
  if (place === 'shared') {
    const sh = projectSharedFolder(project)
    if (!sh.ok) return { ok: false, code: 'no_shared_folder' }
    return out(sh.dirAbs, null)
  }
  // #476: no item picked -> the project's work items box, else the project folder itself (never a dead end).
  if (place === 'box') {
    const box = findWorkItemsBox(project)
    const t = box ? projectFileTarget(project, box) : root
    return out(t.ok && inside(t.dirAbs) ? t.dirAbs : root.dirAbs, null)
  }
  if (!item || item.project_id !== project.id) return { ok: false, code: 'not_found' }
  // The item's own folder, else the folder it is filed in (Boss #455: an item
  // that has no files yet still sits in a real folder; "no folder" was a lie).
  const itemDir = (): string | null => {
    for (const f of [workItemFolder(item.id), item.container_folder]) {
      if (!f || f === PROJECT_ROOT_PLACE) continue
      const t = projectFileTarget(project, f)
      if (t.ok && inside(t.dirAbs)) return t.dirAbs
    }
    return null
  }
  if (place === 'assets') {
    const d = itemDir()
    return d ? out(d, null) : { ok: false, code: 'no_item_folder' }
  }
  if (place === 'versions') {
    const cur = item.current_version_id ? getWorkItemVersion(item.current_version_id) : undefined
    for (const rel of [cur?.source_path, item.source_path]) {
      const abs = rel ? resolveLifePath(rel) : null
      if (inside(abs)) return out(dirname(abs), null)
    }
    const d = itemDir()
    return d ? out(d, null) : { ok: false, code: 'no_item_folder' }
  }
  if (place === 'asset') {
    ensureAssetTables()
    const row = getDb().prepare('SELECT path, name FROM work_item_assets WHERE id = ? AND work_item_id = ? AND removed_at IS NULL')
      .get(String(assetId ?? ''), item.id) as { path: string; name: string } | undefined
    if (!row) return { ok: false, code: 'asset_not_found' }
    const abs = resolveLifePath(row.path)
    if (!inside(abs)) return { ok: false, code: 'asset_not_found' }
    return out(abs, abs.slice(abs.lastIndexOf(sep) + 1))
  }
  return { ok: false, code: 'bad_place' }
}

// ---------------------------------------------------------------------------
// Rendrakas: az omlesztett forrasfajl a sajat mappaba (K-0.12)
// ---------------------------------------------------------------------------

/** Moves the work item's source file(s) (the current one and the ones its versions point at) into the project folder
 *  `folderRel`/`folderAbs` and repoints the registry in ONE transaction. A file another item uses, a file that is gone,
 *  one outside the project and one already there are skipped (and reported). Shared by the tidy and the item move. */
function relocateItemFiles(item: WorkItemRow, project: ProjectRow, folderRel: string, folderAbs: string, keepUnder?: string):
  { ok: true; moved: { from: string; to: string }[]; skipped: { path: string; reason: 'shared' | 'missing' | 'outside' | 'already' }[] } | { ok: false; code: 'move_failed'; message?: string } {
  const target = { dirRel: folderRel, dirAbs: folderAbs }
  const db = getDb()
  const paths = new Set<string>()
  if (item.source_path) paths.add(item.source_path)
  for (const r of db.prepare('SELECT DISTINCT source_path FROM work_item_versions WHERE work_item_id = ? AND source_path IS NOT NULL').all(item.id) as { source_path: string }[]) {
    paths.add(r.source_path)
  }
  const moved: { from: string; to: string }[] = []
  const skipped: { path: string; reason: 'shared' | 'missing' | 'outside' | 'already' }[] = []
  for (const p of paths) {
    if (p === folderRel || p.startsWith(folderRel + '/')) { skipped.push({ path: p, reason: 'already' }); continue }
    // The caller moves this folder as a whole: what is inside it already travels with the item.
    if (keepUnder && p.startsWith(keepUnder + '/')) { skipped.push({ path: p, reason: 'already' }); continue }
    if (!projectRelative(project, p)) { skipped.push({ path: p, reason: 'outside' }); continue }
    const other = db.prepare(`SELECT 1 FROM work_items WHERE source_path = ? AND id != ?
      UNION SELECT 1 FROM work_item_versions WHERE source_path = ? AND work_item_id != ? LIMIT 1`).get(p, item.id, p, item.id)
    if (other) { skipped.push({ path: p, reason: 'shared' }); continue }
    const abs = resolveLifePath(p)
    if (!abs || !existsSync(abs)) { skipped.push({ path: p, reason: 'missing' }); continue }
    // #745: a linked file (left at the old place by the Life-tree move) is only a pointer: the link moves,
    // the real file it leads to stays in the Life tree. `abs` is the TARGET, renaming that would carry it off.
    const linked = isFileMount(p)
    const fileName = linked ? p.slice(p.lastIndexOf('/') + 1) : abs.split(sep).pop() || 'file'
    let destName = freeFileName(target.dirAbs, fileName)
    if (linked) {
      // The link's place is a registry entry, not a file: a free name must also be free among the links.
      for (let n = 2; isFileMount(`${folderRel}/${destName}`) && n < 1000; n++) {
        const dot = fileName.lastIndexOf('.')
        destName = freeFileName(target.dirAbs, dot > 0 ? `${fileName.slice(0, dot)} (${n})${fileName.slice(dot)}` : `${fileName} (${n})`)
      }
    }
    const destAbs = join(target.dirAbs, destName)
    if (linked) {
      if (!moveFileMount(p, `${folderRel}/${destName}`)) return { ok: false, code: 'move_failed' }
    } else {
      try {
        renameSync(abs, destAbs)
      } catch (e) {
        return { ok: false, code: 'move_failed', message: e instanceof Error ? e.message : String(e) }
      }
    }
    const to = linked ? `${folderRel}/${destName}` : toLifeRel(destAbs) || `${folderRel}/${destName}`
    try {
      db.transaction(() => {
        db.prepare('UPDATE work_items SET source_path = ? WHERE id = ? AND source_path = ?').run(to, item.id, p)
        db.prepare('UPDATE work_item_versions SET source_path = ? WHERE work_item_id = ? AND source_path = ?').run(to, item.id, p)
        db.prepare('UPDATE work_item_parts SET asset_path = ? WHERE work_item_id = ? AND asset_path = ?').run(to, item.id, p)
        db.prepare('UPDATE work_item_assets SET path = ? WHERE work_item_id = ? AND path = ?').run(to, item.id, p)
      })()
    } catch (e) {
      // Az adatbazis nem frissult: a fajlt visszatesszuk, hogy a kapcsolat ne szakadjon.
      if (linked) moveFileMount(to, p)
      else { try { renameSync(destAbs, abs) } catch { /* a hibauzenet alabb megy tovabb */ } }
      return { ok: false, code: 'move_failed', message: e instanceof Error ? e.message : String(e) }
    }
    moved.push({ from: p, to })
  }
  return { ok: true, moved, skipped }
}

export type TidyOutcome =
  | { ok: true; folder: string; moved: { from: string; to: string }[]; skipped: { path: string; reason: 'shared' | 'missing' | 'outside' | 'already' }[] }
  | { ok: false; code: 'not_found' | 'folder_name' | 'folder_taken' | 'move_failed' | FileErrorCode; message?: string }

/**
 * A munkadarab forrasfajlja(i) -- a jelenlegi es a verziokban hivatkozottak --
 * atkerulnek a munkadarab sajat mappajaba. A munkadarab es MINDEN verzio
 * utvonala ugyanabban a lepesben frissul. Kimarad (es megmondjuk, miert):
 *   - amit egy MASIK munkadarab is hasznal (`shared`),
 *   - ami mar nincs meg (`missing`),
 *   - ami a projekt mappajan kivul van (`outside`),
 *   - ami mar a mappaban van (`already`).
 */
export function tidyWorkItemIntoFolder(item: WorkItemRow, opts: { folder?: unknown } = {}): TidyOutcome {
  ensureAssetTables()
  const project = getProject(item.project_id)
  if (!project) return { ok: false, code: 'not_found' }
  const ownWanted = opts.folder === undefined || opts.folder === null || String(opts.folder).trim() === ''
  // #721: tidying IS the owner asking for a folder of the item's own, so a plain item gets one here (and only here).
  if (ownWanted && isPlainItem(item.id)) unmarkPlainItem(item.id)
  const f = ownWanted
    ? ensureWorkItemFolder(item)
    : adoptExistingFolder(item, project, opts.folder)
  if (!f.ok) return f
  const target = projectFileTarget(project, f.folder)
  if (!target.ok) return target
  const rl = relocateItemFiles(item, project, target.dirRel, target.dirAbs)
  if (!rl.ok) return rl
  const { moved, skipped } = rl
  // A forrasfajl is anyag: ha meg nincs a listan, felvesszuk (a tartalom-ujjlenyomattal).
  const fresh = getWorkItem(item.id)
  if (fresh?.source_path) ensureSourceListed(fresh, fresh.source_path)
  return { ok: true, folder: f.folder, moved, skipped }
}

/** A forrasfajl felvetele az anyagok koze, ha meg nincs ott (utvonal szerint). */
export function ensureSourceListed(item: WorkItemRow, depotRel: string): void {
  ensureAssetTables()
  const has = getDb().prepare('SELECT 1 FROM work_item_assets WHERE work_item_id = ? AND path = ?').get(item.id, depotRel)
  if (has) return
  const abs = resolveLifePath(depotRel)
  if (!abs || !existsSync(abs)) return
  let data: Buffer
  try { data = readFileSync(abs) } catch { return }
  registerAsset(item.id, depotRel, abs.split(sep).pop() || depotRel, sha256Of(data), data.length, null)
}

// ---------------------------------------------------------------------------
// A mappa es a lista osszhangja (#441, 0/b)
// ---------------------------------------------------------------------------

/** Egyszerre ennyi, a mappaban talalt, meg nem nyilvantartott fajlt veszunk fel. */
export const FOLDER_SYNC_MAX = 100

const hiddenName = (n: string): boolean => n.startsWith('.') || /^(desktop\.ini|thumbs\.db)$/i.test(n) || n.startsWith('~$')

/**
 * A munkadarab mappajaban allo, de az anyagok kozott meg nem szereplo fajlok
 * felvetele (Boss 2026-09-29: a kezzel a mappaba tett v2/v3/v4 nem latszott
 * az Anyagok kozott). Csak a mappa FELSO szintje, csak fajl; a futtathato
 * fajl kimarad. Olcso, ha nincs uj fajl (utvonal szerinti osszevetes).
 */
/**
 * #948: a language version (doc.createVariant) sits in its original's folder and has NO context / to-do file of its own: the
 * generated "Kontextus - ..." / "Teendo - ..." files in that folder belong to the original. Listing them under the version
 * too showed a second Kontextus under the files (two work items, one file).
 */
function isLanguageVersion(itemId: string): boolean {
  try { return !!getDb().prepare('SELECT 1 FROM wb_doc_variants WHERE work_item_id = ?').get(itemId) } catch { return false /* no variants yet */ }
}

/** #948: takes the generated context / to-do rows off a language version's list (soft: the files stay, the original keeps its own rows). */
export function dropVersionNoteAssets(itemId: string): number {
  ensureAssetTables()
  if (!isLanguageVersion(itemId)) return 0
  const db = getDb()
  const rows = db.prepare('SELECT id, name FROM work_item_assets WHERE work_item_id = ? AND removed_at IS NULL').all(itemId) as { id: string; name: string }[]
  const now = Math.floor(Date.now() / 1000)
  let n = 0
  for (const r of rows) {
    if (!isContextFileName(r.name) && !isTodoFileName(r.name)) continue
    n += Number(db.prepare('UPDATE work_item_assets SET removed_at = ? WHERE id = ?').run(now, r.id).changes)
  }
  return n
}

/**
 * #1025: the item's own registry file (marveen-item.json) is never one of its materials. Rows an earlier sync made are
 * taken off the list here (soft: the file stays where it is).
 */
function dropSnapshotAssets(itemId: string): void {
  getDb().prepare('UPDATE work_item_assets SET removed_at = ? WHERE work_item_id = ? AND name = ? AND removed_at IS NULL')
    .run(Math.floor(Date.now() / 1000), itemId, ITEM_SNAPSHOT_NAME)
}

export function syncFolderAssets(itemId: string): number {
  ensureAssetTables()
  dropSnapshotAssets(itemId)
  const item = getWorkItem(itemId)
  if (!item || !item.folder) return 0
  const project = getProject(item.project_id)
  if (!project) return 0
  const t = projectFileTarget(project, item.folder)
  if (!t.ok) return 0
  let names: string[]
  try {
    names = readdirSync(t.dirAbs, { withFileTypes: true }).filter((d) => d.isFile() && !hiddenName(d.name) && d.name !== ITEM_SNAPSHOT_NAME).map((d) => d.name)
  } catch { return 0 }
  const known = new Set((getDb().prepare('SELECT path FROM work_item_assets WHERE work_item_id = ?').all(itemId) as { path: string }[]).map((r) => r.path))
  const version = isLanguageVersion(itemId)
  let added = 0
  for (const n of names.sort((a, b) => a.localeCompare(b, 'hu'))) {
    if (added >= FOLDER_SYNC_MAX) break
    const rel = `${t.dirRel}/${n}`
    if (known.has(rel) || assetSupport(n) === 'unsupported') continue
    if (version && (isContextFileName(n) || isTodoFileName(n))) continue
    let data: Buffer
    try { data = readFileSync(join(t.dirAbs, n)) } catch { continue }
    registerAsset(itemId, rel, n, sha256Of(data), data.length, null)
    added++
  }
  return added
}

/** A lista a mappa friss allapotaval (a felulet es az agent ezt kerdezi). */
export function listWorkItemAssetsSynced(itemId: string): WorkItemAssetView[] {
  try { syncFolderAssets(itemId) } catch { /* a lista akkor is jojjon */ }
  return listWorkItemAssets(itemId)
}

/** #893: the same list, but the loop is given back every few ms (hot GET routes and the chat prompt use this one). */
export async function listWorkItemAssetsSyncedYielding(itemId: string): Promise<WorkItemAssetView[]> {
  try { syncFolderAssets(itemId) } catch { /* a lista akkor is jojjon */ }
  return drainStepsYielding(listWorkItemAssetsSteps(itemId))
}

// ---------------------------------------------------------------------------
// Atnevezes: #478 -- a munkadarab neve FUGGETLEN a mappa nevetol

export type RenameItemOutcome =
  | { ok: true; item: WorkItemRow; folder: FolderRenameOutcome | { ok: true; renamed: false; reason: 'name_taken' | 'not_first' } }
  | { ok: false; code: 'title_required' | 'title_too_long' }

/**
 * #478 (Boss, grouping model): the work item's name is its own. Renaming it never touches a folder,
 * and renaming a folder (a named group) never touches a work item's name. The `folder` field is kept
 * in the answer so older callers keep working; it always says "independent".
 */
export function renameWorkItem(item: WorkItemRow, rawTitle: unknown): RenameItemOutcome {
  ensureAssetTables()
  const title = String(rawTitle ?? '').trim()
  if (!title) return { ok: false, code: 'title_required' }
  if (title.length > TITLE_MAX) return { ok: false, code: 'title_too_long' }
  getDb().prepare('UPDATE work_items SET title = ?, updated_at = ? WHERE id = ?').run(title, Math.floor(Date.now() / 1000), item.id)
  return { ok: true, item: getWorkItem(item.id) as WorkItemRow, folder: { ok: true, renamed: false, reason: 'independent' } }
}
// ---------------------------------------------------------------------------

export type FolderRenameOutcome =
  | { ok: true; renamed: false; reason: 'no_folder' | 'same_name' | 'missing' | 'shared' | 'canvas' | 'independent' }
  | { ok: true; renamed: true; from: string; to: string }
  | { ok: false; code: 'move_failed'; message: string }

/**
 * A munkadarab mappajat a megadott nevre nevezi at, es MINDEN hivatkozas
 * (a munkadarab, a verzioi, a reszei, az anyagai) az uj helyre mutat.
 * Nem nevezzuk at (es megmondjuk, miert), ha:
 *   - nincs sajat mappa / a mappa nincs meg,
 *   - egy MASIK munkadarab is hivatkozik a mappa valamelyik fajljara,
 *   - rajz (.canvas.json) van benne: a rajz a kepeit utvonallal hivja, azt
 *     nem irjuk at vakon -- a mappa ilyenkor a regi neven marad.
 * #478: a munkadarab atnevezese (felulet + Agent) mar NEM hivja; a nevek fuggetlenek.
 */
export function renameWorkItemFolder(item: WorkItemRow, newTitle: string): FolderRenameOutcome {
  return relocateWorkItemFolder(item, folderNameFromTitle(newTitle), null)
}

/** After a folder (an item's own, or a subfolder of it) was renamed on disk: every registered path that pointed into it
 *  follows, in one transaction, then the saved version files and the draft documents. `folderMoved` also moves the
 *  item's own `folder` field (the item's folder itself was renamed). Returns the failure text when the rewrite fails. */
function rewriteItemPaths(item: WorkItemRow, project: ProjectRow, folder: string, newFolder: string, oldPrefix: string, newPrefix: string, opts: { folderMoved: boolean }): { ok: true } | { ok: false; message: string } {
  const db = getDb()
  const swap = (p: string | null): string | null => (p && p.startsWith(oldPrefix) ? newPrefix + p.slice(oldPrefix.length) : p)
  try {
    db.transaction(() => {
      if (opts.folderMoved) db.prepare('UPDATE work_items SET folder = ?, source_path = ? WHERE id = ?').run(newFolder, swap(item.source_path), item.id)
      else db.prepare('UPDATE work_items SET source_path = ? WHERE id = ?').run(swap(item.source_path), item.id)
      for (const v of db.prepare('SELECT id, source_path FROM work_item_versions WHERE work_item_id = ?').all(item.id) as { id: string; source_path: string | null }[]) {
        if (v.source_path && v.source_path.startsWith(oldPrefix)) db.prepare('UPDATE work_item_versions SET source_path = ? WHERE id = ?').run(swap(v.source_path), v.id)
      }
      for (const r of db.prepare('SELECT id, asset_path FROM work_item_parts WHERE work_item_id = ?').all(item.id) as { id: string; asset_path: string | null }[]) {
        if (r.asset_path && r.asset_path.startsWith(oldPrefix)) db.prepare('UPDATE work_item_parts SET asset_path = ? WHERE id = ?').run(swap(r.asset_path), r.id)
      }
      for (const a of db.prepare('SELECT id, path FROM work_item_assets WHERE work_item_id = ?').all(item.id) as { id: string; path: string }[]) {
        if (a.path.startsWith(oldPrefix)) db.prepare('UPDATE work_item_assets SET path = ? WHERE id = ?').run(swap(a.path), a.id)
      }
      moveDocModelPaths(item, project.id, `${folder}/`, `${newFolder}/`, swap)
      moveDraftDocPaths(item.id, oldPrefix, newPrefix)
    })()
    moveVersionFilePaths(item.id, oldPrefix, newPrefix)
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
  return { ok: true }
}

/**
 * The one mover behind both the rename and the move into the project's
 * "Munkadarabok" folder: the folder gets the name `wanted` under `newParentRel`
 * (project-relative; null = stay under the current parent), and every path the
 * registry keeps follows in one transaction.
 */
function relocateWorkItemFolder(item: WorkItemRow, wanted: string, newParentRel: string | null): FolderRenameOutcome {
  ensureAssetTables()
  const folder = workItemFolder(item.id)
  if (!folder) return { ok: true, renamed: false, reason: 'no_folder' }
  const project = getProject(item.project_id)
  if (!project) return { ok: true, renamed: false, reason: 'missing' }
  const cur = projectFileTarget(project, folder)
  if (!cur.ok) return { ok: true, renamed: false, reason: 'missing' }
  const curParentRel = folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : ''
  const parentRel = newParentRel ?? curParentRel
  const lastSeg = folder.includes('/') ? folder.slice(folder.lastIndexOf('/') + 1) : folder
  if (wanted === lastSeg && parentRel === curParentRel) return { ok: true, renamed: false, reason: 'same_name' }
  const oldPrefix = cur.dirRel + '/'
  const db = getDb()
  const like = oldPrefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%'
  const shared = db.prepare(`SELECT 1 FROM work_items WHERE id != ? AND source_path LIKE ? ESCAPE '\\'
    UNION SELECT 1 FROM work_item_versions WHERE work_item_id != ? AND source_path LIKE ? ESCAPE '\\'
    UNION SELECT 1 FROM work_item_parts WHERE work_item_id != ? AND asset_path LIKE ? ESCAPE '\\'
    UNION SELECT 1 FROM work_item_assets WHERE work_item_id != ? AND path LIKE ? ESCAPE '\\' AND removed_at IS NULL LIMIT 1`)
    .get(item.id, like, item.id, like, item.id, like, item.id, like)
  if (shared) return { ok: true, renamed: false, reason: 'shared' }
  // A drawing's saved versions now live in this folder too (Boss TG 2545): they move with it, and the paths
  // inside them follow (moveVersionFilePaths), so a drawing no longer blocks the move.
  try { readdirSync(cur.dirAbs) } catch { return { ok: true, renamed: false, reason: 'missing' } }
  const parentT = projectFileTarget(project, parentRel)
  if (!parentT.ok) return { ok: true, renamed: false, reason: 'missing' }
  const parentAbs = parentT.dirAbs
  if (parentAbs === cur.dirAbs || parentAbs.startsWith(cur.dirAbs + sep)) return { ok: true, renamed: false, reason: 'missing' }
  const blocked = writeBlockReason(parentT.dirRel)
  if (blocked) return { ok: false, code: 'move_failed', message: blocked }
  const newSeg = freeFileName(parentAbs, wanted)
  const newAbs = join(parentAbs, newSeg)
  const newFolder = parentRel ? `${parentRel}/${newSeg}` : newSeg
  try { renameSync(cur.dirAbs, newAbs) } catch (e) {
    return { ok: false, code: 'move_failed', message: e instanceof Error ? e.message : String(e) }
  }
  const newPrefix = (toLifeRel(newAbs) || `${parentT.dirRel}/${newSeg}`) + '/'
  const rw = rewriteItemPaths(item, project, folder, newFolder, oldPrefix, newPrefix, { folderMoved: true })
  if (!rw.ok) {
    try { renameSync(newAbs, cur.dirAbs) } catch { /* a hibauzenet megy tovabb */ }
    return { ok: false, code: 'move_failed', message: rw.message }
  }
  return { ok: true, renamed: true, from: folder, to: newFolder }
}

/**
 * An existing item whose own folder sits inside a group: make the GROUP its folder. The files of the own
 * sub-folder move up into the group (nothing is ever overwritten: a name clash aborts before anything
 * moves), the emptied sub-folder goes away, and every registry path follows (rehomeWorkItem, project
 * unchanged). Refused (no change) when another item uses either folder, a drawing refers to the folder by
 * path, or another item's paths point into it.
 */
function flattenIntoGroup(item: WorkItemRow, project: ProjectRow, own: string, group: string): MoveItemOutcome {
  const db = getDb()
  const others = db.prepare("SELECT 1 FROM work_items WHERE id != ? AND (folder = ? OR folder = ? OR folder LIKE ? ESCAPE '\\') LIMIT 1")
    .get(item.id, group, own, own.replace(/[\\%_]/g, (ch) => '\\' + ch) + '/%')
  if (others) return { ok: true, moved: false, folder: own, reason: 'shared' }
  const cur = projectFileTarget(project, own)
  const grp = projectFileTarget(project, group)
  if (!cur.ok || !grp.ok) return { ok: true, moved: false, folder: own, reason: 'missing' }
  const oldPrefix = cur.dirRel + '/'
  const newPrefix = grp.dirRel + '/'
  const like = oldPrefix.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%'
  const shared = db.prepare(`SELECT 1 FROM work_items WHERE id != ? AND source_path LIKE ? ESCAPE '\\'
    UNION SELECT 1 FROM work_item_versions WHERE work_item_id != ? AND source_path LIKE ? ESCAPE '\\'
    UNION SELECT 1 FROM work_item_parts WHERE work_item_id != ? AND asset_path LIKE ? ESCAPE '\\'
    UNION SELECT 1 FROM work_item_assets WHERE work_item_id != ? AND path LIKE ? ESCAPE '\\' AND removed_at IS NULL LIMIT 1`)
    .get(item.id, like, item.id, like, item.id, like, item.id, like)
  if (shared) return { ok: true, moved: false, folder: own, reason: 'shared' }
  let names: string[]
  try { names = readdirSync(cur.dirAbs) } catch { return { ok: true, moved: false, folder: own, reason: 'missing' } }
  const blocked = writeBlockReason(grp.dirRel)
  if (blocked) return { ok: false, code: 'move_failed', message: blocked }
  const moving = names.filter((n) => n !== FOLDER_MARKER)
  // The group may hold a leftover registration file of an item that was deleted for good (a tombstone), or an
  // earlier copy of THIS item's own: that is bookkeeping, not owner content, so it is no name clash. It is
  // replaced by this item's own file moving up (the snapshot sweep never writes next to a tombstone).
  let staleSnapshot: string | null = null
  const groupSnap = join(grp.dirAbs, SNAPSHOT_FILE)
  if (moving.includes(SNAPSHOT_FILE) && existsSync(groupSnap)) {
    try {
      const text = readFileSync(groupSnap, 'utf8')
      const j = JSON.parse(text) as { tombstone?: boolean; id?: unknown }
      if (j.tombstone === true || String(j.id ?? '') === item.id) staleSnapshot = text
    } catch { /* unreadable: treated as a real clash below */ }
  }
  const clash = moving.find((n) => existsSync(join(grp.dirAbs, n)) && !(n === SNAPSHOT_FILE && staleSnapshot !== null))
  if (clash) {
    return { ok: false, code: 'move_failed', message: ol(
      `A(z) "${clash}" már van a csoportban, ezért nem tettem át semmit (nem írok felül fájlt). Nevezd át az egyiket, és próbáld újra.`,
      `"${clash}" already exists in the group, so nothing was moved (I never overwrite a file). Rename one of them and try again.`) }
  }
  const done: string[] = []
  const undo = (): void => {
    for (const n of done.reverse()) { try { renameSync(join(grp.dirAbs, n), join(cur.dirAbs, n)) } catch { /* best effort */ } }
    if (staleSnapshot !== null) { try { writeFileSync(groupSnap, staleSnapshot) } catch { /* best effort */ } }
  }
  try {
    if (staleSnapshot !== null) unlinkSync(groupSnap)
    for (const n of moving) { renameSync(join(cur.dirAbs, n), join(grp.dirAbs, n)); done.push(n) }
    rehomeWorkItem(item, project, project, group, { old: oldPrefix, new: newPrefix })
  } catch (e) {
    undo()
    return { ok: false, code: 'move_failed', message: e instanceof Error ? e.message : String(e) }
  }
  // The emptied sub-folder (and its auto-managed id file) goes away; the owner's own content never does.
  try { unlinkSync(join(cur.dirAbs, FOLDER_MARKER)) } catch { /* no marker */ }
  try { rmdirSync(cur.dirAbs) } catch { /* not empty after all (a file appeared meanwhile): it stays */ }
  db.prepare('DELETE FROM work_folder_ids WHERE project_id = ? AND path = ?').run(project.id, own)
  return { ok: true, moved: true, folder: group }
}

export type MoveItemOutcome =
  | { ok: true; moved: boolean; folder: string | null; reason?: 'same_place' | 'own_folder' | 'shared' | 'canvas' | 'missing' }
  | { ok: false; code: WorkFolderError | 'move_failed'; message?: string }

/**
 * Files an EXISTING work item into a folder of the work items box ('' = the box
 * itself): its own folder (if it has one) is moved inside the target, every
 * path follows; an item with no folder of its own yet just gets the new
 * container and makes its folder there. Nothing is ever overwritten.
 */
export function moveWorkItemToFolder(item: WorkItemRow, folder: unknown): MoveItemOutcome {
  ensureAssetTables()
  const project = getProject(item.project_id)
  if (!project) return { ok: false, code: 'not_found' as WorkFolderError }
  const c = workFolderTarget(project, folder)
  if (!c.ok) return c
  if (isVersionsFolderKey(c.folder, liveItemFolders(project))) return { ok: false, code: 'folder_versions_protected' }
  const own = workItemFolder(item.id)
  if (!own) {
    // Boss TG 2516: moving never makes a folder. The item has none of its own, so it only gets its new place.
    getDb().prepare('UPDATE work_items SET container_folder = ?, updated_at = ? WHERE id = ?').run(c.folder, Math.floor(Date.now() / 1000), item.id)
    // Boss TG 2692 (A): the item's file really goes there too and the item follows it (the tree shows an item where its
    // file lies, so only changing the registry looked like "it was not moved"). No folder is made.
    const tgt = projectFileTarget(project, c.folder)
    if (tgt.ok) {
      const rl = relocateItemFiles(item, project, tgt.dirRel, tgt.dirAbs)
      if (!rl.ok) return { ok: false, code: 'move_failed', message: rl.message }
    }
    return { ok: true, moved: true, folder: c.folder }
  }
  const curParent = own.includes('/') ? own.slice(0, own.lastIndexOf('/')) : ''
  // The target is the PARENT of the item's own folder: the owner wants the item directly in that group
  // (a folder is a named group, an own sub-folder is not mandatory) -> flatten. Only the work items box
  // itself is no group: there the item is simply where it belongs.
  if (curParent === c.folder) {
    if (curParent === (findWorkItemsBox(project) ?? '')) return { ok: true, moved: false, folder: own, reason: 'same_place' }
    return flattenIntoGroup(item, project, own, c.folder)
  }
  // The target is the item's own folder (or inside it): it already lives there.
  if (c.folder === own || c.folder.startsWith(own + '/')) return { ok: true, moved: false, folder: own, reason: 'own_folder' }
  const seg = own.includes('/') ? own.slice(own.lastIndexOf('/') + 1) : own
  const r = relocateWorkItemFolder(item, seg, c.folder)
  if (!r.ok) return { ok: false, code: 'move_failed', message: r.message }
  if (!r.renamed) return { ok: true, moved: false, folder: own, reason: r.reason === 'same_name' ? 'same_place' : r.reason === 'no_folder' || r.reason === 'independent' ? 'missing' : r.reason }
  getDb().prepare('UPDATE work_items SET container_folder = ?, updated_at = ? WHERE id = ?').run(c.folder, Math.floor(Date.now() / 1000), item.id)
  // #491 (Boss: "ne csinaljon mappat maganak!"): dropped on a group that holds no other work item, the item
  // goes DIRECTLY into the group; the title-named sub-folder the relocation just made would be pure nesting.
  // The flatten refuses (and the item then simply stays in its own sub-folder, nothing lost) on a name clash,
  // a drawing, or shared paths. A group that already holds other items keeps one sub-folder per item.
  if (c.folder !== (findWorkItemsBox(project) ?? '') && !groupHoldsOtherItem(item.id, c.folder)) {
    const fresh = getWorkItem(item.id) as WorkItemRow
    const flat = flattenIntoGroup(fresh, project, r.to, c.folder)
    if (flat.ok && flat.moved) return flat
  }
  return { ok: true, moved: true, folder: r.to }
}

/** True when a work item other than `itemId` lives in the group folder or anywhere below it. */
function groupHoldsOtherItem(itemId: string, group: string): boolean {
  const like = group.replace(/[\\%_]/g, (ch) => '\\' + ch) + '/%'
  return !!getDb().prepare("SELECT 1 FROM work_items WHERE id != ? AND (folder = ? OR folder LIKE ? ESCAPE '\\') LIMIT 1").get(itemId, group, like)
}

/**
 * A dokumentummodell utjai a mappaval egyutt (1/A): az irat-forrasok es a
 * mellekletek projekt-relativ utja (a projekt BARMELY munkadarabjaban, mert egy
 * masik dokumentum is idezhet ebbol a mappabol), es a vegleges PDF helye a
 * verzio adataiban. Nelkule egy atnevezes utan a forras "nem talalhato" lenne,
 * a melleklet "eltunt fajl", a vegleges PDF linkje pedig halott. A tablak csak
 * akkor leteznek, ha a dokumentummodellt mar hasznaltak -- ezert nezzuk meg elobb.
 */
/**
 * #471: a deck (or timeline) keeps its pictures as Depot-relative paths inside its JSON: in the working
 * draft and its undo steps (database), and in every saved version (a JSON file, in or outside the item's folder).
 * When the folder moves, those strings follow, otherwise every slide picture would be a dead link.
 */
function moveDraftDocPaths(itemId: string, oldPrefix: string, newPrefix: string): void {
  const db = getDb()
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'work_item_[a-z]*_drafts'").all() as { name: string }[]
  for (const { name } of tables) {
    if (!/^work_item_[a-z]+_drafts$/.test(name)) continue
    db.prepare(`UPDATE ${name} SET doc = replace(doc, ?, ?) WHERE work_item_id = ? AND instr(doc, ?) > 0`).run(oldPrefix, newPrefix, itemId, oldPrefix)
    const steps = name.replace(/_drafts$/, '_steps')
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(steps)) {
      db.prepare(`UPDATE ${steps} SET patch = replace(patch, ?, ?) WHERE work_item_id = ? AND instr(patch, ?) > 0`).run(oldPrefix, newPrefix, itemId, oldPrefix)
    }
  }
}

/**
 * The saved versions' JSON files get the same path swap. Best effort per file. Wherever the file sits: a
 * deck's moved with the folder, but a drawing (.canvas.json) is saved in the project folder while its
 * pictures live in the item's folder (#491) -- skipping it left every saved version with a dead picture.
 */
function moveVersionFilePaths(itemId: string, oldPrefix: string, newPrefix: string): void {
  const db = getDb()
  const seen = new Set<string>()
  for (const v of db.prepare('SELECT source_path FROM work_item_versions WHERE work_item_id = ?').all(itemId) as { source_path?: string | null }[]) {
    const rel = v.source_path
    if (!rel || seen.has(rel) || !/\.json$/i.test(rel)) continue
    seen.add(rel)
    try {
      const abs = resolveLifePath(rel)
      if (!abs) continue
      const text = readFileSync(abs, 'utf8')
      if (text.includes(oldPrefix)) writeFileSync(abs, text.split(oldPrefix).join(newPrefix))
    } catch { /* an unreadable or vanished version file: the rename itself already succeeded */ }
  }
}

function moveDocModelPaths(item: WorkItemRow, projectId: string, oldProj: string, newProj: string, swapDepot: (p: string | null) => string | null): void {
  const db = getDb()
  const has = (t: string): boolean => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)
  const swap = (p: string): string => (p.startsWith(oldProj) ? newProj + p.slice(oldProj.length) : p)
  if (has('wb_doc_sources') && has('wb_doc_claims')) {
    const rows = db.prepare(`SELECT s.id, s.path FROM wb_doc_sources s JOIN wb_doc_claims c ON c.id = s.claim_id
      JOIN work_items w ON w.id = c.work_item_id WHERE w.project_id = ? AND s.path IS NOT NULL`).all(projectId) as { id: string; path: string }[]
    for (const r of rows) if (r.path.startsWith(oldProj)) db.prepare('UPDATE wb_doc_sources SET path = ? WHERE id = ?').run(swap(r.path), r.id)
  }
  if (has('wb_doc_annexes')) {
    const rows = db.prepare(`SELECT a.id, a.path FROM wb_doc_annexes a JOIN work_items w ON w.id = a.work_item_id WHERE w.project_id = ?`).all(projectId) as { id: string; path: string }[]
    for (const r of rows) if (r.path.startsWith(oldProj)) db.prepare('UPDATE wb_doc_annexes SET path = ? WHERE id = ?').run(swap(r.path), r.id)
  }
  for (const v of db.prepare("SELECT id, metadata_json FROM work_item_versions WHERE work_item_id = ? AND metadata_json LIKE '%\"pdf_path\"%'").all(item.id) as { id: string; metadata_json: string }[]) {
    try {
      const m = JSON.parse(v.metadata_json) as Record<string, unknown>
      if (typeof m['pdf_path'] !== 'string') continue
      const moved = swapDepot(m['pdf_path'])
      const files = Array.isArray(m['files'])
        ? (m['files'] as Record<string, unknown>[]).map((f) => (f && typeof f['path'] === 'string' ? { ...f, path: swapDepot(f['path']) } : f))
        : m['files']
      if (moved !== m['pdf_path'] || JSON.stringify(files) !== JSON.stringify(m['files'])) {
        db.prepare('UPDATE work_item_versions SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...m, pdf_path: moved, ...(files !== undefined ? { files } : {}) }), v.id)
      }
    } catch { /* rossz JSON: nincs mit athelyezni */ }
  }
}

// ---------------------------------------------------------------------------
// A projekt KOZOS TARA (K-0.19)
// ---------------------------------------------------------------------------
//
// Egy logo vagy markaelem projektszinten EGYSZER van meg (a projekt mappajaban
// egy "Kozos anyagok" almappa), es a munkadarabhoz csak HIVATKOZASKENT kerul:
// az anyag-sor a kozos tarban allo fajlra mutat, masolat nem keszul. A
// levetel a munkadarabrol a fajlt nem erinti. Ez a 4. fazis (Brand Kit)
// elokeszitese.

/** A kozos tar mappaneve (a felulet nyelve szerint; egy mar letezot mindket neven felismerunk). */
export const SHARED_FOLDER_NAMES = { hu: 'Közös anyagok', en: 'Shared materials' } as const
/** Egyszerre ennyi fajlt listazunk a kozos tarbol. */
export const SHARED_LIST_MAX = 300

function ensureSharedTable(): void {
  ensureAssetTables()
  getDb().exec('CREATE TABLE IF NOT EXISTS workbench_shared_folders (project_id TEXT PRIMARY KEY, folder TEXT NOT NULL)')
}

const folderIsItems = (projectId: string, folder: string): boolean =>
  !!getDb().prepare('SELECT 1 FROM work_items WHERE project_id = ? AND folder = ?').get(projectId, folder)

export type SharedFolderOutcome =
  | { ok: true; folder: string; dirAbs: string; dirRel: string; created: boolean }
  | { ok: false; code: FileErrorCode | 'folder_name' | 'not_found' | 'no_shared_folder'; message?: string }

/**
 * A projekt kozos taranak mappaja. A megjegyzett mappa, ha meg megvan; kulonben
 * egy mar letezo "Kozos anyagok" / "Shared materials" mappa (ha nem egy
 * munkadarabe); kulonben -- csak `create`-tel -- egy uj, szabad nevu mappa.
 */
export function projectSharedFolder(project: ProjectRow, opts: { create?: boolean; lang?: 'hu' | 'en' } = {}): SharedFolderOutcome {
  ensureSharedTable()
  const db = getDb()
  const known = db.prepare('SELECT folder FROM workbench_shared_folders WHERE project_id = ?').get(project.id) as { folder: string } | undefined
  if (known) {
    const t = projectFileTarget(project, known.folder)
    if (t.ok && existsSync(t.dirAbs)) return { ok: true, folder: known.folder, dirAbs: t.dirAbs, dirRel: t.dirRel, created: false }
  }
  const root = projectFileTarget(project, '')
  if (!root.ok) return root
  const remember = (folder: string): void => {
    db.prepare('INSERT INTO workbench_shared_folders (project_id, folder) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET folder = excluded.folder')
      .run(project.id, folder)
  }
  const order = opts.lang === 'en' ? [SHARED_FOLDER_NAMES.en, SHARED_FOLDER_NAMES.hu] : [SHARED_FOLDER_NAMES.hu, SHARED_FOLDER_NAMES.en]
  for (const n of order) {
    const abs = join(root.dirAbs, n)
    let isDir = false
    try { isDir = existsSync(abs) && statSync(abs).isDirectory() } catch { isDir = false }
    if (!isDir || folderIsItems(project.id, n)) continue
    const t = projectFileTarget(project, n)
    if (!t.ok) continue
    remember(n)
    return { ok: true, folder: n, dirAbs: t.dirAbs, dirRel: t.dirRel, created: false }
  }
  if (!opts.create) return { ok: false, code: 'no_shared_folder' }
  const name = freeFileName(root.dirAbs, order[0] as string)
  const r = makeProjectFolder(project, '', name)
  if (!r.ok) return r
  const t = projectFileTarget(project, r.sub)
  if (!t.ok) return t
  remember(r.sub)
  return { ok: true, folder: r.sub, dirAbs: t.dirAbs, dirRel: t.dirRel, created: r.created }
}

export interface SharedFileView {
  /** Raktar-relativ ut (ez kerul az anyag-sorba). */
  path: string
  /** A projekt mappajahoz kepesti ut (az agent `file.read`-je ezt varja). */
  project_path: string
  name: string
  support: AssetSupport
  bytes: number
  /** Ennyi munkadarab hivatkozik ra. */
  used_by: number
}

/** A kozos tar fajljai (csak a felso szint, rejtett es futtathato fajl nelkul). */
export function listSharedFiles(project: ProjectRow): { folder: string | null; files: SharedFileView[] } {
  const f = projectSharedFolder(project)
  if (!f.ok) return { folder: null, files: [] }
  let names: string[]
  try {
    names = readdirSync(f.dirAbs, { withFileTypes: true }).filter((d) => d.isFile() && !hiddenName(d.name)).map((d) => d.name)
  } catch { return { folder: f.folder, files: [] } }
  const use = getDb().prepare(`SELECT COUNT(DISTINCT a.work_item_id) AS n FROM work_item_assets a
    JOIN work_items w ON w.id = a.work_item_id WHERE a.path = ? AND w.project_id = ? AND a.removed_at IS NULL`)
  const files: SharedFileView[] = []
  for (const n of names.sort((a, b) => a.localeCompare(b, 'hu')).slice(0, SHARED_LIST_MAX)) {
    if (assetSupport(n) === 'unsupported') continue
    let bytes = 0
    try { bytes = statSync(join(f.dirAbs, n)).size } catch { continue }
    const path = `${f.dirRel}/${n}`
    files.push({ path, project_path: projectRelative(project, path), name: n, support: assetSupport(n), bytes, used_by: (use.get(path, project.id) as { n: number }).n })
  }
  return { folder: f.folder, files }
}

/** A munkadarab egy anyaga a kozos tarbol valo-e (hivatkozas, nem sajat fajl). */
export function isSharedPath(project: ProjectRow, depotRel: string): boolean {
  const f = projectSharedFolder(project)
  return f.ok && depotRel.startsWith(f.dirRel + '/') && !depotRel.slice(f.dirRel.length + 1).includes('/')
}

export type SharedUploadOutcome =
  | { ok: true; file: SharedFileView; renamed: boolean; folder: string }
  | { ok: false; code: 'shared_duplicate'; existing: SharedFileView }
  | { ok: false; code: 'asset_unsupported' | FileErrorCode | 'folder_name' | 'not_found' | 'no_shared_folder'; message?: string }

/** Egy fajl a projekt kozos taraba. Ugyanaz a tartalom masodszorra csak `force`-szal. */
export function uploadSharedFile(project: ProjectRow, name: string, data: UploadData, opts: { force?: boolean; lang?: 'hu' | 'en' } = {}): SharedUploadOutcome {
  if (assetSupport(name) === 'unsupported') return { ok: false, code: 'asset_unsupported' }
  const f = projectSharedFolder(project, { create: true, lang: opts.lang })
  if (!f.ok) return f
  if (!opts.force) {
    const sha = dataSha256(data)
    for (const s of listSharedFiles(project).files) {
      if (s.bytes !== dataBytes(data)) continue
      try {
        if (fileSha256(join(f.dirAbs, s.name)) === sha) return { ok: false, code: 'shared_duplicate', existing: s }
      } catch { /* olvashatatlan fajl: nem duplikatum */ }
    }
  }
  const out = writeProjectFile(project, f.folder, name, data)
  if (!out.ok) return out
  const file = listSharedFiles(project).files.find((s) => s.path === out.rel)
  if (!file) return { ok: false, code: 'not_found' }
  return { ok: true, file, renamed: out.renamed, folder: f.folder }
}

export type LinkSharedOutcome =
  | { ok: true; asset: WorkItemAssetView; already: boolean }
  | { ok: false; code: 'not_found' | 'no_shared_folder' | 'not_shared' | 'asset_unsupported' | 'asset_limit' }

/**
 * Egy kozos tarban allo fajl HIVATKOZASKENT a munkadarab anyagai koze
 * (masolat nem keszul). `path` lehet Raktar-relativ, projekt-relativ vagy
 * csak a fajlnev. Ha mar a listan van, azt adja vissza.
 */
export function linkSharedAsset(item: WorkItemRow, rawPath: unknown, createdBy: string | null = null): LinkSharedOutcome {
  ensureAssetTables()
  const project = getProject(item.project_id)
  if (!project) return { ok: false, code: 'not_found' }
  const f = projectSharedFolder(project)
  if (!f.ok) return { ok: false, code: 'no_shared_folder' }
  const raw = String(rawPath ?? '').trim().replace(/\\/g, '/')
  const name = raw.split('/').pop() || ''
  const candidates = [raw, project.folder_path ? `${project.folder_path.replace(/\/+$/, '')}/${raw}` : '', `${f.dirRel}/${raw}`]
  const path = candidates.find((c) => c && c === `${f.dirRel}/${name}`)
  if (!name || !path || hiddenName(name)) return { ok: false, code: 'not_shared' }
  if (assetSupport(name) === 'unsupported') return { ok: false, code: 'asset_unsupported' }
  const abs = join(f.dirAbs, name)
  try { if (!statSync(abs).isFile()) return { ok: false, code: 'not_found' } } catch { return { ok: false, code: 'not_found' } }
  const has = getDb().prepare('SELECT id FROM work_item_assets WHERE work_item_id = ? AND path = ? AND removed_at IS NULL').get(item.id, path) as { id: string } | undefined
  if (has) {
    const view = workItemAssetView(item.id, has.id)
    if (view) return { ok: true, asset: view, already: true }
  }
  const count = (getDb().prepare('SELECT COUNT(*) AS n FROM work_item_assets WHERE work_item_id = ? AND removed_at IS NULL').get(item.id) as { n: number }).n
  if (count >= ASSETS_MAX_PER_ITEM) return { ok: false, code: 'asset_limit' }
  let data: Buffer
  try { data = readFileSync(abs) } catch { return { ok: false, code: 'not_found' } }
  return { ok: true, asset: registerAsset(item.id, path, name, sha256Of(data), data.length, createdBy), already: false }
}

// ---------------------------------------------------------------------------
// Iratok olvasasa (1/A, K-1.1 ... K-1.3)
// ---------------------------------------------------------------------------

/** Az anyagok az iratolvasas allapotaval (a felulet ezt mutatja a fajl mellett). */
export function withDocState(assets: WorkItemAssetView[]): WorkItemAssetDocView[] {
  return assets.map((a) => {
    const k = docKind(a.name)
    if (!k) return { ...a, doc: null }
    const d = docReadSummary(a.sha256)
    // #989: a file that is not there cannot be read again, so it must not show "being read".
    if (!a.present && d.status === 'stale') return { ...a, doc: null }
    // Egy kep (logo, fotó) csak kerésre irat: amig senki nem olvasta, nincs allapota.
    return { ...a, doc: k === 'image' && d.status === 'none' ? null : d }
  })
}

/**
 * A meg nem olvasott (vagy felbeszakadt) iratok feldolgozasanak inditasa a
 * hatterben. Nem var; a kovetkezo lista-lekeres mar az allapotot mutatja.
 */
export function startPendingDocReads(assets: WorkItemAssetView[]): number {
  let n = 0
  for (const a of assets) {
    const k = docKind(a.name)
    // A kep nem indul magatol (egy logo nem irat); kerésre a document.pages olvassa.
    if (!a.present || !k || k === 'image') continue
    const st = docReadSummary(a.sha256).status
    if (st !== 'none' && st !== 'stale') continue
    const abs = resolveLifePath(a.path)
    if (!abs) continue
    try {
      const r = startDocRead(abs, a.name, { sha: a.sha256, force: st === 'stale' })
      if (r.ok && r.started) { n++; r.done.catch(() => undefined) }
    } catch { /* egy olvashatatlan fajl nem allithatja meg a listat */ }
  }
  return n
}


// ---------------------------------------------------------------------------
// #481: folders renamed or moved OUTSIDE Marvin (Explorer, a sync client) are found again by a hidden id
// ---------------------------------------------------------------------------

/** The hidden file inside every folder of the work items box that holds the folder's stable id. */
export const FOLDER_MARKER = '.marveen-id'
const MARKER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface FolderReconcile {
  /** Folders found again under a new place: the registry paths already follow. */
  moved: { from: string; to: string }[]
  /** Folders with a known id that could not be found anywhere under the work items box any more. */
  lost: string[]
}

const reconciledAt = new Map<string, number>()
const lostReported = new Set<string>()
/** At most one disk walk per project in this many ms (the list endpoint calls this on every load). */
export const RECONCILE_MIN_GAP_MS = 4000

/**
 * Pairs the folders of the work items box with the ids the registry knows (by the .marveen-id file, not by
 * path): a folder renamed or moved outside Marvin gets every registry path rewritten to follow it; a folder
 * without an id gets one; a copy of a folder (same id twice) keeps the id on the original and gets a fresh one.
 * A folder that cannot be found any more is reported once per process (`lost`) but its row is KEPT (the disk may be unmounted); forgetLostFolder() drops it after the owner confirms. Never deletes or moves anything on disk.
 */
function* reconcileFolderMarkersSteps(project: ProjectRow, opts: { force?: boolean } = {}): Steps<FolderReconcile> {
  const out: FolderReconcile = { moved: [], lost: [] }
  ensureAssetTables()
  const box = findWorkItemsBox(project)
  if (!box) return out
  const t = projectFileTarget(project, box)
  if (!t.ok) return out
  const last = reconciledAt.get(project.id) ?? 0
  if (!opts.force && Date.now() - last < RECONCILE_MIN_GAP_MS) return out
  reconciledAt.set(project.id, Date.now())

  type Dir = { rel: string; abs: string; id: string | null }
  const dirs: Dir[] = []
  const walk = function* (abs: string, rel: string, depth: number, listed?: import('node:fs').Dirent[] | null): Steps<void> {
    if (depth > WORK_FOLDER_MAX_DEPTH || dirs.length >= WORK_FOLDER_MAX) return
    // #897: the folder read goes through the stepping protocol (async in the yielding drain), not readdirSync: measured 0.84 s on a cold folder.
    const got = listed ?? (yield { readdir: abs })
    if (!got) return
    const entries: import('node:fs').Dirent[] = got
    // #915: a sub-folder's own listing says whether it is a repository (`.git`) and whether it holds the id marker, so the
    // old existsSync + readFileSync per folder (two serial 9p calls each, ~0.9 s for 113 folders) are gone: the listings are
    // read ahead concurrently, and the marker files of one folder are read in ONE step.
    const kids: { d: import('node:fs').Dirent; cAbs: string; inner: import('node:fs').Dirent[] | null; marker: string | null }[] = []
    for (const d of entries) {
      if (!d.isDirectory() || d.name.startsWith('.') || d.name === 'node_modules') continue
      const cAbs = join(abs, d.name)
      const inner = (yield { readdir: cAbs }) || null
      if (inner && inner.some((e) => e.name === '.git')) continue
      kids.push({ d, cAbs, inner, marker: null })
    }
    const wanted = kids.filter((k) => k.inner?.some((e) => e.name === FOLDER_MARKER && !e.isDirectory()))
    if (wanted.length) {
      const text = new Map<string, string | null>()
      yield { read: wanted.map((k) => join(k.cAbs, FOLDER_MARKER)), into: text }
      for (const k of wanted) k.marker = text.get(join(k.cAbs, FOLDER_MARKER)) ?? null
    }
    for (const k of kids) {
      let id: string | null = null
      if (k.marker !== null) { const v = k.marker.trim(); if (MARKER_RE.test(v)) id = v }
      const cRel = `${rel}/${k.d.name}`
      dirs.push({ rel: cRel, abs: k.cAbs, id })
      yield // #835: let the async caller hand the loop back here
      yield* walk(k.cAbs, cRel, depth + 1, k.inner)
    }
  }
  yield* walk(t.dirAbs, box, 1)

  const db = getDb()
  const lifeRel = (rel: string): string => `${t.dirRel}${rel.slice(box.length)}`
  const byId = new Map<string, Dir[]>()
  for (const d of dirs) if (d.id) byId.set(d.id, [...(byId.get(d.id) ?? []), d])
  const stamp = (d: Dir, id: string): boolean => {
    try { writeFileSync(join(d.abs, FOLDER_MARKER), id + '\n', 'utf8'); d.id = id; return true } catch { return false }
  }
  const rows = db.prepare('SELECT id, path FROM work_folder_ids WHERE project_id = ?').all(project.id) as { id: string; path: string }[]
  const setPath = db.prepare('UPDATE work_folder_ids SET path = ? WHERE project_id = ? AND id = ?')
  for (const r of rows) {
    const cands = byId.get(r.id) ?? []
    if (cands.some((d) => d.rel === r.path)) { lostReported.delete(`${project.id}:${r.id}`); continue }
    if (cands.length === 1) {
      lostReported.delete(`${project.id}:${r.id}`)
      const to = cands[0].rel
      try { rewriteFolderRefs(project, r.path, to, lifeRel(r.path) + '/', lifeRel(to) + '/') } catch { continue }
      setPath.run(to, project.id, r.id)
      out.moved.push({ from: r.path, to })
    } else if (cands.length === 0) {
      const here = dirs.find((d) => d.rel === r.path)
      if (here && !here.id) { stamp(here, r.id); continue } // the marker was deleted, the folder is still there
      if (here) continue
      // Boss (TG 2450): a folder he deleted must simply be gone from the registry, no questions asked.
      // The box itself was reached above (`t.ok`), so the disk is mounted and a missing folder is a deleted one;
      // forgetLostFolder() still refuses when the folder is on disk after all (e.g. beyond the walk cap).
      forgetLostFolder(project, r.path)
    }
    // more than one candidate and none at the known path: ambiguous, left for the next look
  }
  const known = new Map((db.prepare('SELECT id, path FROM work_folder_ids WHERE project_id = ?').all(project.id) as { id: string; path: string }[]).map((r) => [r.id, r.path]))
  const put = db.prepare('INSERT OR REPLACE INTO work_folder_ids (project_id, id, path) VALUES (?, ?, ?)')
  for (const d of dirs) {
    const dup = d.id !== null && known.has(d.id) && known.get(d.id) !== d.rel
    if (d.id && !dup) {
      if (!known.has(d.id)) put.run(project.id, d.id, d.rel)
      continue
    }
    const fresh = randomUUID()
    if (stamp(d, fresh)) put.run(project.id, fresh, d.rel)
  }
  return out
}

export function reconcileFolderMarkers(project: ProjectRow, opts: { force?: boolean } = {}): FolderReconcile {
  return drainSteps(reconcileFolderMarkersSteps(project, opts))
}

/** Same pass, but the disk walk gives the event loop back every few ms (it held it for seconds on a slow drive, #835). */
export function reconcileFolderMarkersYielding(project: ProjectRow, opts: { force?: boolean } = {}): Promise<FolderReconcile> {
  return drainStepsYielding(reconcileFolderMarkersSteps(project, opts))
}

/** Test hook: forget the throttle. */
export function resetFolderReconcileThrottleForTests(): void { reconciledAt.clear() }

/**
 * The owner confirmed that a lost folder is really gone: drop its id row. Refuses (false) when the folder is
 * there after all, so a confirmation given for an unmounted disk can never forget a live folder.
 */
export function forgetLostFolder(project: ProjectRow, path: string): boolean {
  ensureAssetTables()
  const box = findWorkItemsBox(project)
  const t = box ? projectFileTarget(project, box) : null
  if (!box || !t || !t.ok) return false // the box itself is unreachable: that is "not looked", not "gone"
  const rel = path.startsWith(box + '/') ? path.slice(box.length + 1) : null
  if (rel === null || rel.includes('..')) return false
  if (existsSync(join(t.dirAbs, ...rel.split('/')))) return false
  const r = getDb().prepare('DELETE FROM work_folder_ids WHERE project_id = ? AND path = ?').run(project.id, path)
  return r.changes > 0
}

export type ProjectItemsMove =
  | { ok: true; moved: number; trashed: number; folders: number; files: number }
  | { ok: false; code: 'no_target_folder' | 'move_failed'; moved: number; message?: string }

/**
 * #509 (Boss TG 2914, A): a project merged into another takes its Workbench items along. A folder of the source
 * box that holds items -- an item's own folder, a group ("Wohngeld 2026") with its items, the folder a new table
 * was made in -- moves into the target project's "Munkadarabok" box as ONE unit, so its structure survives (a
 * taken name becomes `name (2)`, nothing is overwritten); every registry path under it follows (rewriteFolderRefs).
 * An own folder outside the box moves into the box the same way. A file of a grouped item that lies outside its
 * folder is put next to the item first. An item with no folder at all has its files go straight into the box
 * (moving never makes a folder, TG 2516). Items in the bin only change project. Nothing is deleted. On the first
 * failure it stops: the items moved so far are complete in the target, the rest stay complete in the source, so
 * a retry continues where it stopped.
 */
export function moveProjectWorkItems(source: ProjectRow, target: ProjectRow): ProjectItemsMove {
  ensureAssetTables()
  const db = getDb()
  const live = db.prepare('SELECT * FROM work_items WHERE project_id = ? AND deleted_at IS NULL').all(source.id) as WorkItemRow[]
  const trashedIds = (db.prepare('SELECT id FROM work_items WHERE project_id = ? AND deleted_at IS NOT NULL').all(source.id) as { id: string }[]).map((r) => r.id)
  let moved = 0, folders = 0, files = 0
  if (live.length) {
    ensureProjectHasFolder(target)
    const box = projectWorkItemsFolder(target, { remake: true })
    if (!box.ok) return { ok: false, code: 'no_target_folder', moved: 0, ...(box.message ? { message: box.message } : {}) }
    // Where the item is listed, and the folder that moves with it: the top folder of the source box above that
    // place. Moving each item's own folder alone pulled it out of its group (and a new table's file out of its
    // folder), leaving the group behind half-empty (fresh-install re-check).
    const srcBox = findWorkItemsBox(source)
    const srcRoot = (source.folder_path ?? '').replace(/\/+$/, '')
    // An item made from a file (#474) is placed by its file: it stays next to it (#868).
    const fileDir = (sp: string | null): string => {
      if (!sp || !srcRoot || !sp.startsWith(srcRoot + '/')) return ''
      const rel = sp.slice(srcRoot.length + 1)
      return rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
    }
    const place = (it: WorkItemRow): string => it.folder || (it.container_folder && it.container_folder !== PROJECT_ROOT_PLACE ? it.container_folder : '') || (it.container_folder ? '' : fileDir(it.source_path))
    const unitOf = (it: WorkItemRow): string | null => {
      const p = place(it)
      if (srcBox && p.startsWith(srcBox + '/')) return `${srcBox}/${p.slice(srcBox.length + 1).split('/')[0]}`
      return it.folder || null
    }
    const under = (p: string, unit: string): boolean => p === unit || p.startsWith(unit + '/')
    // Parents first, so an item folder nested in a moved one is already carried along.
    live.sort((a, b) => (unitOf(a) ?? '').split('/').length - (unitOf(b) ?? '').split('/').length)
    const handled = new Set<string>()
    for (const item of live) {
      if (handled.has(item.id)) continue
      const unit = unitOf(item)
      const cur = unit ? projectFileTarget(source, unit) : null
      if (unit && cur && cur.ok && existsSync(cur.dirAbs) && statSync(cur.dirAbs).isDirectory()) {
        const members = live.filter((it) => !handled.has(it.id) && under(place(it), unit))
        // A grouped item's file lying outside the folder goes next to the item BEFORE the folder moves, so a
        // failure here leaves the source project complete.
        for (const it of members) {
          if (it.folder || !it.container_folder) continue
          const t = projectFileTarget(source, it.container_folder)
          if (!t.ok || !existsSync(t.dirAbs)) continue
          const rl = relocateItemFiles(getWorkItem(it.id) ?? it, source, t.dirRel, t.dirAbs, cur.dirRel)
          if (!rl.ok) return { ok: false, code: 'move_failed', moved, message: rl.message }
          files += rl.moved.length
        }
        const seg = unit.includes('/') ? unit.slice(unit.lastIndexOf('/') + 1) : unit
        const newSeg = freeFileName(box.dirAbs, seg)
        const newAbs = join(box.dirAbs, newSeg)
        const blocked = writeBlockReason(box.dirRel)
        if (blocked) return { ok: false, code: 'move_failed', moved, message: blocked }
        try { renameSync(cur.dirAbs, newAbs) } catch (e) {
          return { ok: false, code: 'move_failed', moved, message: e instanceof Error ? e.message : String(e) }
        }
        const newRel = `${box.folder}/${newSeg}`
        const newDepot = toLifeRel(newAbs) || `${box.dirRel}/${newSeg}`
        try {
          db.transaction(() => {
            rewriteFolderRefs(source, unit, newRel, cur.dirRel + '/', newDepot + '/')
            const now = Math.floor(Date.now() / 1000)
            for (const it of members) {
              const f = (getWorkItem(it.id) ?? it).folder
              if (f) db.prepare('UPDATE work_items SET project_id = ?, container_folder = ?, updated_at = ? WHERE id = ?').run(target.id, f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : null, now, it.id)
              else db.prepare('UPDATE work_items SET project_id = ?, updated_at = ? WHERE id = ?').run(target.id, now, it.id)
            }
          })()
        } catch (e) {
          try { renameSync(newAbs, cur.dirAbs) } catch { /* the error below still goes out */ }
          return { ok: false, code: 'move_failed', moved, message: e instanceof Error ? e.message : String(e) }
        }
        db.prepare('DELETE FROM work_folder_ids WHERE project_id = ? AND (path = ? OR path LIKE ?)').run(source.id, unit, unit + '/%')
        for (const it of members) handled.add(it.id)
        folders++
        moved += members.length
        continue
      }
      // No folder of its own (or it is gone from the disk): its files go straight into the box.
      const rl = relocateItemFiles(item, source, box.dirRel, box.dirAbs)
      if (!rl.ok) return { ok: false, code: 'move_failed', moved, message: rl.message }
      files += rl.moved.length
      db.prepare('UPDATE work_items SET project_id = ?, folder = NULL, container_folder = ?, updated_at = ? WHERE id = ?')
        .run(target.id, box.folder, Math.floor(Date.now() / 1000), item.id)
      moved++
    }
  }
  if (trashedIds.length) db.prepare('UPDATE work_items SET project_id = ? WHERE project_id = ? AND deleted_at IS NOT NULL').run(target.id, source.id)
  return { ok: true, moved, trashed: trashedIds.length, folders, files }
}

export type ProjectLooseMove =
  | { ok: true; moved: number; skipped: string[] }
  | { ok: false; code: 'no_target_folder' | 'move_failed'; moved: number; message?: string }

/**
 * #509 (Boss TG 2948, A): a merged project's OTHER files (not part of any work item) go along too, so "everything
 * moves" is true. The source's "Tovabbi anyagok" content goes into the target's "Tovabbi anyagok" (its "Tudasbazis"
 * into the target's "Tudasbazis", its hidden snapshot folder into the target's), what is left in
 * its "Munkadarabok" box goes into the target's box, every other file/folder of the project root goes into the
 * target's root under its own name. A taken name becomes `name (2)`; nothing is overwritten or deleted (only the
 * emptied source folders are removed). A folder that is (or holds) ANOTHER project's folder stays where it is, and
 * a source folder shared with another project (or nested with the target) is not touched at all.
 */
export function moveProjectLooseFiles(source: ProjectRow, target: ProjectRow): ProjectLooseMove {
  const skipped: string[] = []
  const norm = (v: string | null | undefined) => String(v ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const srcRel = norm(source.folder_path)
  if (!srcRel) return { ok: true, moved: 0, skipped }
  const src = projectFileTarget(source, '')
  if (!src.ok) return { ok: true, moved: 0, skipped }
  const others = listProjects({ includeArchived: true })
    .filter((p) => p.id !== source.id && p.id !== target.id)
    .map((p) => norm(p.folder_path)).filter(Boolean)
  if (others.some((o) => o === srcRel || srcRel.startsWith(o + '/'))) return { ok: true, moved: 0, skipped: [srcRel] }
  let entries: string[] = []
  try { entries = readdirSync(src.dirAbs) } catch { return { ok: true, moved: 0, skipped } }
  if (!entries.length) { tryRemoveEmptyDir(src.dirAbs); return { ok: true, moved: 0, skipped } }
  ensureProjectHasFolder(target)
  const tgtRel = norm(target.folder_path)
  if (!tgtRel) return { ok: false, code: 'no_target_folder', moved: 0 }
  if (tgtRel === srcRel || tgtRel.startsWith(srcRel + '/') || srcRel.startsWith(tgtRel + '/')) return { ok: true, moved: 0, skipped: [srcRel] }
  const root = projectFileTarget(target, '')
  if (!root.ok) return { ok: false, code: 'no_target_folder', moved: 0, ...(root.message ? { message: root.message } : {}) }
  const blocked = writeBlockReason(root.dirRel)
  if (blocked) return { ok: false, code: 'move_failed', moved: 0, message: blocked }
  const holdsOther = (rel: string) => others.some((o) => o === rel || o.startsWith(rel + '/'))
  const srcBox = projectNamedFolderIfExists(source, 'workItems')
  const srcMat = projectNamedFolderIfExists(source, 'moreMaterial')
  // Every project folder is made with a "Tudasbazis" too: it joins the target's own, never "Tudasbazis (2)".
  const srcKb = projectNamedFolderIfExists(source, 'knowledgeBase')
  let moved = 0
  const moveInto = (fromAbs: string, fromRel: string, toDirAbs: string): string | null => {
    if (holdsOther(fromRel)) { skipped.push(fromRel); return null }
    const name = fromAbs.slice(fromAbs.lastIndexOf(sep) + 1)
    try { renameSync(fromAbs, join(toDirAbs, freeFileName(toDirAbs, name))) } catch (e) { return e instanceof Error ? e.message : String(e) }
    moved++
    return null
  }
  for (const name of entries) {
    const abs = join(src.dirAbs, name)
    const rel = `${srcRel}/${name}`
    let merge = name === srcBox ? projectWorkItemsFolder(target) : name === srcMat ? projectMaterialsFolder(target) : name === srcKb ? projectNamedFolder(target, 'knowledgeBase') : name === SNAPSHOT_FALLBACK_DIR ? snapshotDirOf(root.dirAbs) : null
    // #681: a target box the owner deleted is not made again for the merge: the source folder moves in as it is.
    if (merge && !merge.ok && 'code' in merge && merge.code === 'no_shared_folder') merge = null
    if (merge) {
      if (!merge.ok) return { ok: false, code: 'no_target_folder', moved, ...(merge.message ? { message: merge.message } : {}) }
      let inner: string[] = []
      try { inner = readdirSync(abs) } catch { inner = [] }
      for (const n of inner) {
        const err = moveInto(join(abs, n), `${rel}/${n}`, merge.dirAbs)
        if (err) return { ok: false, code: 'move_failed', moved, message: err }
      }
      tryRemoveEmptyDir(abs)
      continue
    }
    const err = moveInto(abs, rel, root.dirAbs)
    if (err) return { ok: false, code: 'move_failed', moved, message: err }
  }
  tryRemoveEmptyDir(src.dirAbs)
  return { ok: true, moved, skipped }
}

/** The target's hidden snapshot folder, so a merged project's snapshots join it instead of landing beside it as "(2)". */
function snapshotDirOf(rootAbs: string): { ok: true; dirAbs: string } | { ok: false; message?: string } {
  const dirAbs = join(rootAbs, SNAPSHOT_FALLBACK_DIR)
  try { mkdirSync(dirAbs, { recursive: true }) } catch (e) { return { ok: false, message: e instanceof Error ? e.message : String(e) } }
  return { ok: true, dirAbs }
}

/** The name of the project's existing "Munkadarabok" / "Tovabbi anyagok" / "Tudasbazis" folder (either language), never creating one. */
function projectNamedFolderIfExists(project: ProjectRow, key: 'workItems' | 'moreMaterial' | 'knowledgeBase'): string | null {
  const root = projectFileTarget(project, '')
  if (!root.ok) return null
  for (const n of [lifeName(key), lifeName(key, APP_LANG === 'hu' ? 'en' : 'hu')]) {
    try { if (existsSync(join(root.dirAbs, n)) && statSync(join(root.dirAbs, n)).isDirectory()) return n } catch { /* next */ }
  }
  return null
}

function tryRemoveEmptyDir(abs: string): void {
  try { if (!readdirSync(abs).length) rmdirSync(abs) } catch { /* left in place: harmless */ }
}

/** #700: where would each of these uploaded file names rather go than `folder`? Reads only; nothing is moved or refused. */
export function adviseUploadPlaces(project: ProjectRow, folder: unknown, names: string[], listed?: WorkFoldersListing): { ok: true; advice: Record<string, UploadAdvice> } | { ok: false; code: WorkFolderError | 'bad_folder' } {
  const t = projectFileTarget(project, folder)
  if (!t.ok) return t
  const box = findWorkItemsBox(project)
  const advice: Record<string, UploadAdvice> = {}
  const rel = String(folder ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!box) { for (const n of names) advice[n] = { ok: true }; return { ok: true, advice } }
  const folders = (listed ?? listWorkFolders(project, { outside: false })).folders
  const items = liveItemFolders(project)
  for (const n of names) advice[n] = adviseUpload(box, rel, n, folders, items)
  return { ok: true, advice }
}

// ---------------------------------------------------------------------------
// Boss TG 4484: the right-click "link a file" menu of an item's Attachments / Uploads folder
// ---------------------------------------------------------------------------

export type ItemSubfolder = { item: WorkItemRow; kind: 'annex' | 'uploads' }

/**
 * `folder` (project-relative, as the folder tree names it) is the Attachments or Uploads subfolder of a live work item
 * of the project: which item and which of the two. Any other folder (the plain work items box, an item's own folder,
 * the other standard subfolders) is null.
 */
export function itemSubfolderOf(project: ProjectRow, folder: string): ItemSubfolder | null {
  const cut = folder.lastIndexOf('/')
  if (cut <= 0) return null
  const parent = folder.slice(0, cut)
  const last = folder.slice(cut + 1)
  const kind = ['Mellékletek', 'Attachments'].includes(last) ? 'annex' : ['Feltöltések', 'Uploads'].includes(last) ? 'uploads' : null
  if (!kind) return null
  // #990: language versions share the folder of their original. The folder speaks for the original (else the oldest
  // item filed in it); annexes always belong to the original, wherever the version keeps its own folder.
  const rows = getDb().prepare('SELECT id FROM work_items WHERE project_id = ? AND deleted_at IS NULL AND folder = ? ORDER BY created_at ASC, rowid ASC').all(project.id, parent) as { id: string }[]
  const row = rows.find((r) => annexOwnerId(r.id) === r.id) ?? rows[0]
  if (!row) return null
  const item = getWorkItem(kind === 'annex' ? annexOwnerId(row.id) : row.id)
  return item && !item.deleted_at && item.project_id === project.id ? { item, kind } : null
}

export type LinkUploadOutcome =
  | { ok: true; asset: WorkItemAssetView; already: boolean }
  | { ok: false; code: 'not_found' | 'asset_unsupported' | 'asset_limit' }

/** A Life-tree file as a material of the item, no copy: it shows in the item's Uploads folder as a link. */
export function linkLifeFileAsUpload(item: WorkItemRow, lifeRel: string, createdBy: string | null = null): LinkUploadOutcome {
  ensureAssetTables()
  const rel = lifeRel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const abs = rel && !rel.split('/').includes('..') ? resolveLifePath(rel) : null
  if (!abs) return { ok: false, code: 'not_found' }
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  try { if (!statSync(abs).isFile()) return { ok: false, code: 'not_found' } } catch { return { ok: false, code: 'not_found' } }
  if (assetSupport(name) === 'unsupported') return { ok: false, code: 'asset_unsupported' }
  const has = getDb().prepare('SELECT id FROM work_item_assets WHERE work_item_id = ? AND path = ? AND removed_at IS NULL').get(item.id, rel) as { id: string } | undefined
  if (has) {
    const view = workItemAssetView(item.id, has.id)
    if (view) return { ok: true, asset: view, already: true }
  }
  const count = (getDb().prepare('SELECT COUNT(*) AS n FROM work_item_assets WHERE work_item_id = ? AND removed_at IS NULL').get(item.id) as { n: number }).n
  if (count >= ASSETS_MAX_PER_ITEM) return { ok: false, code: 'asset_limit' }
  let data: Buffer
  try { data = readFileSync(abs) } catch { return { ok: false, code: 'not_found' } }
  return { ok: true, asset: registerAsset(item.id, rel, name, sha256Of(data), data.length, createdBy), already: false }
}
