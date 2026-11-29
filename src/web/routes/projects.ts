// Iroda -> Projektek (kanban #321, c17e3a2d).
//
//   GET    /api/projects                     -- lista (+ archivaltak ?archived=1), statisztikaval
//   POST   /api/projects                     -- uj projekt (+ mappa letrehozasa vagy kivalasztasa)
//   GET    /api/projects/names               -- id -> nev (a kanban ezt irja ki az id helyett)
//   GET    /api/projects/folder-options      -- hova kerulhet a projektmappa (a Raktar alapjan)
//   GET    /api/projects/folder-preview      -- LETREHOZAS ELOTT: pontosan mi jonne letre
//   GET    /api/projects/migration           -- a regi adatok atvetelenek DRY-RUN terve + naplo
//   POST   /api/projects/migration/apply     -- a jovahagyott hozzarendeles vegrehajtasa
//   POST   /api/projects/migration/:id/revert -- egy atvetel visszavonasa
//   POST   /api/projects/card-suggestion  -- egy uj kartya javaslata (kulon sor, a nagy futast nem erinti)
//   POST   /api/projects/migration/classify  -- a projekt nelkuli kartyak besorolasi JAVASLATA a tartalmuk alapjan (hatterben)
//   GET    /api/projects/scope-map?type=&ids= -- a Memoria/Utemezes/Skill/Jovahagyas/Uzenet elemek projektje (szureshez)
//   GET    /api/projects/context?q=          -- "folytassuk a projektet": a projekt teljes kontextusa az agensnek
//   GET    /api/projects/:id                 -- egy projekt
//   PUT    /api/projects/:id                 -- szerkesztes (+ mappa-csere)
//   POST   /api/projects/:id/archive         -- archivalas / visszahozas
//   GET    /api/projects/:id/delete-preview  -- mit erint a torles
//   DELETE /api/projects/:id?confirm=1       -- torles = CSAK a kapcsolat bontasa (&contents=1: a kartyak es otletek is torlodnek)
//   POST   /api/projects/:id/move            -- kijelolt elemek masik projektbe {target, items:[{type,id}]}
//   POST   /api/projects/:id/merge           -- egyesites masik projektbe {target, confirm:true}
//   GET    /api/projects/:id/overview        -- az Attekintes (csak mert forrasbol)
//   POST   /api/projects/:id/summary         -- AI-osszefoglalo, CSAK kezi keresre (mentve, idoponttal)
//   GET    /api/projects/:id/ideas           -- a projekt otletei + a meg sehova nem tartozok
//   POST   /api/projects/:id/ideas           -- uj otlet, a projekthez kotve
//   POST   /api/projects/:id/links           -- meglevo objektum (otlet) kotese a projekthez
//   DELETE /api/projects/:id/links/:type/:objectId -- a kotes bontasa (az objektum marad)
//   GET    /api/projects/:id/folders         -- a projektmappa almappai (hova keruljon az uj fajl)
//   POST   /api/projects/:id/placement       -- javasolt hely egy uj fajlnak (a projekt almappai kozul, vagy uj mappa)
//   POST   /api/projects/:id/mkdir           -- uj almappa (CSAK a 'Rendben' gombra)
//   POST   /api/projects/:id/upload?name=&sub= -- fajl feltoltese a projektmappaba (nyers bajtok)
//   POST   /api/projects/:id/note            -- uj szoveges jegyzet a projektmappaba
//
// Minden hiba `{ error: <kod>, message: <emberi mondat> }` alaku. A felulet a
// kodhoz tartozo, forditott mondatot mutatja (`projects.err.<kod>`), a
// `message` csak tartalek.
import { existsSync, statSync, readFileSync } from 'node:fs'
import { json, readBody, RequestBodyTooLargeError } from '../http-helpers.js'
import { logger } from '../../logger.js'
import { APP_LANG, MAIN_AGENT_ID } from '../../config.js'
import { explorerRoot, resolveLifePath, mkdirLife, mkdirLifePath, toLifeRel } from '../../life-explorer.js'
import { loadLifeConfig, lifeName, safeLifeName, personRel } from '../../life-tree.js'
import { writeBlockReason } from '../../git-guard.js'
import {
  ensureProjectTables, listProjects, getProject, createProject, updateProject, setProjectArchived,
  projectDeletePreview, deleteProject, projectNameMap, cleanFolderRel, validateProjectInput, projectNameTaken,
  listProjectIdeas, projectIdeaCandidates, linkObject, unlinkObject, detachObject, projectForObject, isLinkType, hasTable,
} from '../../projects.js'
import { buildProjectOverview, recentFiles } from '../../project-overview.js'
import { summarizeProject } from '../../project-summary.js'
import {
  projectSubfolders, makeProjectFolder, writeProjectFile, writeProjectNote, projectFileTarget,
  listProjectDir, findProjectFiles, warmProjectNameIndex, forgetProjectNameIndex,
} from '../../project-files.js'
import { uploadExceeds, uploadLimitBytes, uploadLimitMbForMessage, streamBodyToStage, UploadDiskError, type StagedUpload } from '../../upload-stream.js'
import { createIdea, getDb } from '../../db.js'
import { randomUUID } from 'node:crypto'
import {
  planProjectMigration, applyProjectMigration, listProjectMigrations, revertProjectMigration,
  type MigrationMapping,
} from '../../project-migration.js'
import { classificationStatus, listCardSuggestions, startCardClassification, queueCardSuggestion, CONFIDENT } from '../../project-card-classify.js'
import type { RouteContext } from './types.js'
import { resolveCardLabels, applyCardLabels } from '../kanban-labels.js'
import { createAgentMessage } from '../../db.js'
import { NoLiveAgentError } from '../../agent-live-gate.js'
import { suggestPlacement } from '../../project-file-placement.js'
import { projectContents, parseMoveItems, moveItemsBetweenProjects, mergeProjectInto, deleteProjectWithContents } from '../../project-move.js'
import { isVFolderKind, listVFolders, createVFolder, renameVFolder, deleteVFolder, assignVFolder, suggestVFolders, applyVFolderPlan, forgetProjectVFolders } from '../../project-vfolders.js'
import { OWNER_DASHBOARD_SENDER } from '../agent-message-wrap.js'
import { currentAvailability } from '../agent-availability-watch.js'
import { resolveCardRefs } from '../card-work-guard.js'
import {
  createStarterCard, isScopeType, projectScopeMap, isRequestKind, projectRequestMessage, pickRequestAgent, researchObjectId,
  researchProject, debateProject,
} from '../../project-scope.js'
import { researchFilePath } from './research.js'
import { listDebateSessions, findProject, projectContext } from '../../project-context.js'

function uiLang(url: URL): 'hu' | 'en' {
  const v = url.searchParams.get('lang')
  return v === 'en' || v === 'hu' ? v : (APP_LANG === 'en' ? 'en' : 'hu')
}

// Tartalek-mondatok (a felulet a sajat forditasat mutatja, ha ismeri a kodot).
const MESSAGES: Record<string, { hu: string; en: string }> = {
  same_project: { hu: 'Ez ugyanaz a projekt: válassz egy másikat.', en: 'That is the same project: pick another one.' },
  target_missing: { hu: 'A célprojekt nem található (lehet, hogy közben törölték).', en: 'The target project was not found (it may have been deleted).' },
  target_archived: { hu: 'A célprojekt archiválva van: előbb hozd vissza, vagy válassz másikat.', en: 'The target project is archived: bring it back first, or pick another one.' },
  bad_items: { hu: 'Jelölj ki legalább egy elemet.', en: 'Tick at least one item.' },
  has_work_items: { hu: 'A projekt Munkapadján még vannak munkadarabok. Azok valódi fájlok a projekt mappájában, ezért nem viszem át és nem törlöm őket magától: előbb a Munkapadon dolgozz velük (Kuka vagy archiválás), utána ismételd meg.', en: 'The project still has Workbench items. They are real files in the project folder, so they are neither moved nor deleted automatically: deal with them on the Workbench first (bin or archive), then try again.' },
  files_move_failed: { hu: 'A projekt egyik fájlját nem tudtam átvinni a célprojekt mappájába, ezért az összevonást itt megállítottam: a projekt megmaradt, semmi nem veszett el (amit már átvittem, az a célprojektben van). Nézd meg az okot, és próbáld újra: onnan folytatom.', en: 'I could not move one of the project\'s files into the target project\'s folder, so I stopped the merge here: the project is still there and nothing was lost (whatever already moved is in the target project). Check the reason and try again: I continue from there.' },
  work_items_move_failed: { hu: 'Egy munkadarabot nem tudtam átvinni a célprojektbe, ezért az összevonást itt megállítottam: a projekt megmaradt, semmi nem veszett el (amit már átvittem, az a célprojektben van, teljes egészében). Nézd meg az okot, és próbáld újra: onnan folytatom.', en: 'I could not move a work item into the target project, so I stopped the merge here: the project is still there and nothing was lost (whatever already moved is complete in the target project). Check the reason and try again: I continue from there.' },
  name_required: { hu: 'Adj nevet a projektnek.', en: 'Give the project a name.' },
  name_taken: { hu: 'Már van ilyen nevű projekt. Adj neki más nevet.', en: 'A project with this name already exists. Pick another name.' },
  empty_label_filter: { hu: 'Legalább egy címkét jelölj be, vagy válaszd a „mind” lehetőséget.', en: 'Tick at least one label, or choose "all".' },
  bad_status: { hu: 'Ismeretlen projekt-állapot.', en: 'Unknown project status.' },
  bad_folder: { hu: 'A mappa útvonala nem érvényes.', en: 'The folder path is not valid.' },
  query_short: { hu: 'Legalább két betűt írj a keresőbe.', en: 'Type at least two letters to search.' },
  bad_label: { hu: 'Ez a címke nem létezik (lehet, hogy közben törölték).', en: 'This label does not exist (it may have been deleted).' },
  memory_missing: { hu: 'Ez a memória nem található (lehet, hogy közben törölték).', en: 'This memory was not found (it may have been deleted).' },
  folder_name: { hu: 'A mappa neve nem jó: ne legyen üres, ne kezdődjön ponttal, és ne legyen benne \\ : * ? " < > | jel.', en: 'The folder name is not valid: it must not be empty, start with a dot, or contain \\ : * ? " < > |.' },
  not_found: { hu: 'Ez a projekt nem található (lehet, hogy közben törölték).', en: 'This project was not found (it may have been deleted).' },
  no_depot: { hu: 'Még nincs beállítva a Raktár (hol tárolja a Marveen a fájljaidat). Iroda -> Beállítások -> Raktár beállítások.', en: 'The Depot (where Marveen keeps your files) is not set up yet. Office -> Settings -> Depot settings.' },
  folder_outside: { hu: 'Ez a hely nincs a Raktár mappáján belül.', en: 'This place is not inside the Depot folder.' },
  folder_missing: { hu: 'Ez a mappa nem létezik. Válaszd az „Új mappa létrehozása” lehetőséget.', en: 'This folder does not exist. Choose "Create a new folder".' },
  folder_exists: { hu: 'Ilyen nevű mappa már van ott. Válaszd a „Meglévő mappa” lehetőséget, vagy adj más nevet.', en: 'A folder with that name already exists there. Choose "Existing folder", or pick another name.' },
  folder_not_dir: { hu: 'Ez nem mappa, hanem fájl.', en: 'This is a file, not a folder.' },
  folder_failed: { hu: 'Nem sikerült létrehozni a mappát.', en: 'Could not create the folder.' },
  confirm_required: { hu: 'A törléshez meg kell erősíteni.', en: 'Deletion needs confirmation.' },
  bad_json: { hu: 'A kérés nem értelmezhető.', en: 'The request could not be read.' },
  bad_mapping: { hu: 'Az átvételi hozzárendelés hiányos.', en: 'The migration mapping is incomplete.' },
  unknown_value: { hu: 'Egy régi érték közben eltűnt -- frissítsd az előnézetet.', en: 'An old value disappeared meanwhile -- refresh the preview.' },
  unknown_alias: { hu: 'Egy kód-híd alias közben eltűnt -- frissítsd az előnézetet.', en: 'A code bridge alias disappeared meanwhile -- refresh the preview.' },
  unknown_project: { hu: 'A kiválasztott projekt nem található.', en: 'The selected project was not found.' },
  alias_target_skipped: { hu: 'Egy kód-híd aliast olyan régi értékhez kötöttél, amit kihagysz.', en: 'A code bridge alias points to an old value you are skipping.' },
  duplicate_value: { hu: 'Egy régi érték kétszer szerepel.', en: 'An old value appears twice.' },
  bad_action: { hu: 'Ismeretlen művelet a hozzárendelésben.', en: 'Unknown action in the mapping.' },
  apply_failed: { hu: 'Az átvétel nem sikerült, semmi nem változott.', en: 'The migration failed; nothing was changed.' },
  already_reverted: { hu: 'Ezt az átvételt már visszavonták.', en: 'This migration was already reverted.' },
  bad_log: { hu: 'Az átvétel naplója sérült, nem vonható vissza automatikusan.', en: 'The migration log is damaged; it cannot be reverted automatically.' },
  history_target_skipped: { hu: 'Egy alias régi feladatait „ugyanoda” küldted, de magát az aliast kihagyod. Válassz nekik célt.', en: 'You sent the old tasks of an alias to "the same place", but you skip the alias itself. Pick a target for them.' },
  card_not_unassigned: { hu: 'Egy kártya közben projektet kapott -- frissítsd a listát.', en: 'A card got a project meanwhile -- refresh the list.' },
  no_projects: { hu: 'Még nincs projekt, amibe a kártyákat sorolni lehetne. Előbb hozz létre egyet (vagy vedd át a régi adatokat).', en: 'There is no project yet to sort the cards into. Create one first (or take over the old data).' },
  nothing_to_do: { hu: 'Nincs projekt nélküli kártya, amit be lehetne sorolni.', en: 'There is no card without a project to sort.' },
  classify_busy: { hu: 'A besorolási javaslat már készül. Várd meg, amíg elkészül.', en: 'The sorting suggestion is already being made. Wait until it is done.' },
  no_ai: { hu: 'Ezen a gépen most nincs elérhető AI: se bejelentkezett Claude-fiók, se helyi modell.', en: 'No AI is available on this machine right now: no signed-in Claude account and no local model.' },
  no_answer: { hu: 'Az AI most nem adott használható választ. Próbáld újra pár perc múlva.', en: 'The AI gave no usable answer now. Try again in a few minutes.' },
  busy: { hu: 'Ehhez a projekthez már készül egy összefoglaló. Várd meg, amíg elkészül.', en: 'A summary for this project is already being made. Wait until it is done.' },
  title_required: { hu: 'Adj címet az ötletnek.', en: 'Give the idea a title.' },
  bad_link: { hu: 'Ez a kapcsolat nem értelmezhető.', en: 'This link could not be read.' },
  idea_missing: { hu: 'Ez az ötlet nem található (lehet, hogy közben törölték).', en: 'This idea was not found (it may have been deleted).' },
  not_linked: { hu: 'Ez az elem nincs ehhez a projekthez kötve.', en: 'This item is not linked to this project.' },
  no_folder: { hu: 'A projektnek még nincs mappája. Szerkesztés -> Mappa.', en: 'The project has no folder yet. Edit -> Folder.' },
  missing: { hu: 'A projekt mappája nem található a Raktárban (lehet, hogy átnevezték vagy áthelyezték).', en: 'The project folder was not found in the Depot (it may have been renamed or moved).' },
  unreachable: { hu: 'A projekt mappáját most nem érem el (a Raktár nem elérhető).', en: 'The project folder cannot be reached now (the Depot is not available).' },
  bad_name: { hu: 'Adj meg egy érvényes fájlnevet.', en: 'Give a valid file name.' },
  repo_inside: { hu: 'Ez a hely egy git-repó belseje, ide nem teszek fájlt.', en: 'This place is inside a git repository; no file is put here.' },
  write_failed: { hu: 'Nem sikerült menteni a fájlt.', en: 'Could not save the file.' },
  json_outside_item: { hu: 'Munkadarab-fájl (.deck.json, .canvas.json, .timeline.json) a projekt gyökerébe nem kerülhet. Tedd egy munkadarab mappájába.', en: 'A work item file (.deck.json, .canvas.json, .timeline.json) cannot go into the project root. Put it into a work item folder.' },
  starter_label_required: { hu: 'A kezdő kártyához címke kell: válassz alapértelmezett címkét, vagy vedd ki a pipát a „Kezdő kártya” elől.', en: 'The starter card needs a label: pick a default label, or untick "Starter card".' },
  create_failed: { hu: 'A projektet nem sikerült létrehozni (semmi nem maradt félkész). Próbáld újra.', en: 'The project could not be created (nothing was left half-done). Please try again.' },
  request_text_required: { hu: 'Írd le, miről szóljon.', en: 'Write down what it should be about.' },
  bad_request_kind: { hu: 'Ismeretlen kérés-fajta.', en: 'Unknown request kind.' },
  no_live_agent: { hu: 'Nem adtam ki: most egyetlen ügynök sincs bejelentkezve, futva és kerettel. Semmit nem tettem sorba. Jelentkeztess be egy fiókot a Fiókok oldalon vagy indíts el egy ügynököt, majd küldd el újra.', en: 'Not sent: no agent is signed in, running and within quota right now. Nothing was queued. Sign an account in on the Accounts page or start an agent, then send it again.' },
  debate_missing: { hu: 'Ez a vitáztatás nem található.', en: 'This debate was not found.' },
  research_missing: { hu: 'Ez a kutatás nem található.', en: 'This research was not found.' },
  bad_kind: { hu: 'Ismeretlen fül (ötlet, vita vagy kutatás lehet).', en: 'Unknown tab (it can be idea, debate or research).' },
  vfolder_name_required: { hu: 'Adj nevet a mappának.', en: 'Give the folder a name.' },
  vfolder_exists: { hu: 'Már van ilyen nevű mappa ezen a fülön.', en: 'There is already a folder with this name on this tab.' },
  vfolder_missing: { hu: 'Ez a mappa nem található (lehet, hogy közben törölték). Frissítsd a listát.', en: 'This folder was not found (it may have been deleted). Refresh the list.' },
  vfolder_limit: { hu: 'Ezen a fülön már 100 mappa van, többet nem lehet létrehozni.', en: 'This tab already has 100 folders; no more can be created.' },
  nothing_to_sort: { hu: 'Minden elem mappában van, nincs mit besorolni.', en: 'Every item is in a folder; there is nothing to sort.' },
  get too_large() {
    const mb = uploadLimitMbForMessage()
    return {
      hu: `A fájl túl nagy a feltöltéshez (legfeljebb ${mb} MB). A nagyobbat húzd be közvetlenül a mappába a Windows Intézőben, vagy emeld meg a limitet a Beállításokban.`,
      en: `The file is too large to upload (${mb} MB at most). Drag a bigger one straight into the folder in Windows Explorer, or raise the limit in Settings.`,
    }
  },
  upload_disk_full: { hu: 'Nincs elég szabad hely a lemezen ehhez a fájlhoz. Szabadíts fel helyet, és próbáld újra.', en: 'There is not enough free disk space for this file. Free some space and try again.' },
  upload_disk_error: { hu: 'A fájlt nem sikerült a lemezre menteni a feltöltés közben. Próbáld újra.', en: 'The file could not be saved to disk during the upload. Try again.' },
}

function fail(res: RouteContext['res'], status: number, code: string, lang: 'hu' | 'en', extra: Record<string, unknown> = {}): true {
  const m = MESSAGES[code]
  json(res, { error: code, message: m ? m[lang] : code, ...extra }, status)
  return true
}

async function readJson(req: RouteContext['req']): Promise<Record<string, unknown> | null> {
  try {
    const raw = (await readBody(req)).toString('utf-8').trim()
    if (!raw) return {}
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? v as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** A projektmappa lehetseges szulo-helyei: minden felvett szemely `Projektek`
 *  mappaja, minden ceg mappaja, es a Raktar gyokereben egy kozos `Projektek`.
 *  Semmi nincs beegetve: a nevek a sajat eletfa-beallitasbol jonnek. */
function folderParents(lang: 'hu' | 'en'): { rel: string; label: string; kind: 'person' | 'company' | 'shared'; exists: boolean }[] {
  const out: { rel: string; label: string; kind: 'person' | 'company' | 'shared'; exists: boolean }[] = []
  const projectsDir = lifeName('projects')
  const exists = (rel: string): boolean => {
    const abs = resolveLifePath(rel)
    return !!abs && existsSync(abs)
  }
  let cfg: ReturnType<typeof loadLifeConfig> | null = null
  try { cfg = loadLifeConfig() } catch { cfg = null }
  for (const p of cfg?.persons ?? []) {
    const rel = `${personRel(cfg, p.name)}/${projectsDir}`
    out.push({ rel, label: `${p.name} / ${projectsDir}`, kind: 'person', exists: exists(rel) })
  }
  for (const c of cfg?.companies ?? []) {
    const rel = `${lifeName('companies')}/${safeLifeName(c.name)}`
    out.push({ rel, label: `${lifeName('companies', lang)} / ${c.name}`, kind: 'company', exists: exists(rel) })
  }
  out.push({ rel: projectsDir, label: projectsDir, kind: 'shared', exists: exists(projectsDir) })
  return out
}

type FolderRequest =
  | { mode: 'none' }
  | { mode: 'existing'; path: string }
  | { mode: 'create'; parent: string; name: string; subfolders: boolean }

function parseFolderRequest(v: unknown): FolderRequest | null {
  if (v === undefined || v === null) return { mode: 'none' }
  if (typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (o.mode === 'none') return { mode: 'none' }
  if (o.mode === 'existing') return { mode: 'existing', path: String(o.path ?? '') }
  if (o.mode === 'create') return { mode: 'create', parent: String(o.parent ?? ''), name: String(o.name ?? ''), subfolders: o.subfolders !== false }
  return null
}

/** A projekt alapertelmezett almappai -- ugyanaz a ket ag, amit az eletfa a
 *  szemelyes projektek ala tesz (Tudasbazis, Tovabbi anyagok, Munkadarabok). */
function defaultSubfolders(): string[] {
  return [lifeName('knowledgeBase'), lifeName('moreMaterial'), lifeName('workItems')]
}

/** Mit jelent a kert mappa -- IRAS NELKUL. A letrehozas elotti elonezet ez. */
function previewFolder(req: FolderRequest): { ok: true; rel: string | null; exists: boolean; willCreate: string[] } | { ok: false; code: string } {
  if (req.mode === 'none') return { ok: true, rel: null, exists: false, willCreate: [] }
  if (!explorerRoot()) return { ok: false, code: 'no_depot' }
  if (req.mode === 'existing') {
    const rel = cleanFolderRel(req.path)
    if (!rel) return { ok: false, code: 'bad_folder' }
    const abs = resolveLifePath(rel)
    if (!abs) return { ok: false, code: 'folder_outside' }
    if (!existsSync(abs)) return { ok: false, code: 'folder_missing' }
    try { if (!statSync(abs).isDirectory()) return { ok: false, code: 'folder_not_dir' } } catch { return { ok: false, code: 'folder_missing' } }
    return { ok: true, rel, exists: true, willCreate: [] }
  }
  const name = safeLifeName(req.name)
  if (!name || name === '_') return { ok: false, code: 'name_required' }
  const parent = cleanFolderRel(req.parent) ?? ''
  if (req.parent && !parent) return { ok: false, code: 'bad_folder' }
  const rel = parent ? `${parent}/${name}` : name
  const abs = resolveLifePath(rel)
  if (!abs) return { ok: false, code: 'folder_outside' }
  if (existsSync(abs)) return { ok: false, code: 'folder_exists' }
  const willCreate: string[] = []
  // A hianyzo koztes szintek is letrejonnek (pl. a szemely `Projektek` mappaja).
  const parts = rel.split('/')
  let acc = ''
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part
    const a = resolveLifePath(acc)
    if (a && !existsSync(a)) willCreate.push(acc)
  }
  if (req.subfolders) for (const s of defaultSubfolders()) willCreate.push(`${rel}/${s}`)
  return { ok: true, rel, exists: false, willCreate }
}

/** A kert mappa letrehozasa / ellenorzese. `rel` = a projektbe irando ut. */
function realizeFolder(req: FolderRequest, lang: 'hu' | 'en'): { ok: true; rel: string | null } | { ok: false; code: string; message?: string } {
  const pre = previewFolder(req)
  if (!pre.ok) return pre
  if (req.mode !== 'create' || !pre.rel) return { ok: true, rel: pre.rel }
  // Git-repo munkapeldanyaba nem teszunk kezzel mappat (git-guard).
  const blocked = writeBlockReason(cleanFolderRel(req.parent) ?? '')
  if (blocked) return { ok: false, code: 'folder_failed', message: blocked }
  const made = mkdirLifePath(pre.rel, lang)
  if (!made.ok) return { ok: false, code: 'folder_failed', message: made.message }
  if (req.subfolders) {
    for (const s of defaultSubfolders()) {
      const sub = mkdirLife(made.rel, s, lang)
      if (!sub.ok && sub.code !== 'exists') logger.warn({ rel: made.rel, sub: s, msg: sub.message }, '[projects] almappa nem jott letre')
    }
  }
  const abs = resolveLifePath(made.rel)
  return { ok: true, rel: abs ? toLifeRel(abs) || made.rel : made.rel }
}

export async function tryHandleProjects(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx
  if (path !== '/api/projects' && !path.startsWith('/api/projects/')) return false
  const lang = uiLang(url)
  ensureProjectTables()

  if (path === '/api/projects' && method === 'GET') {
    const includeArchived = url.searchParams.get('archived') === '1'
    // A regi adatok atvetelenek terve kulon vegponton jon (/migration): az
    // minden kartyat bejar, a lista betoltese ne fizesse meg.
    json(res, {
      projects: listProjects({ includeArchived }),
      depot: { configured: !!explorerRoot() },
    })
    return true
  }

  if (path === '/api/projects/names' && method === 'GET') {
    json(res, projectNameMap())
    return true
  }

  if (path === '/api/projects/folder-options' && method === 'GET') {
    const configured = !!explorerRoot()
    json(res, {
      depot: { configured },
      parents: configured ? folderParents(lang) : [],
      subfolders: defaultSubfolders(),
    })
    return true
  }

  if (path === '/api/projects/folder-preview' && method === 'GET') {
    const mode = url.searchParams.get('mode') || 'create'
    const fr = parseFolderRequest(mode === 'existing'
      ? { mode, path: url.searchParams.get('path') ?? '' }
      : mode === 'none' ? { mode } : { mode: 'create', parent: url.searchParams.get('parent') ?? '', name: url.searchParams.get('name') ?? '', subfolders: url.searchParams.get('subfolders') !== '0' })
    if (!fr) return fail(res, 400, 'bad_folder', lang)
    const pre = previewFolder(fr)
    if (!pre.ok) return fail(res, 400, pre.code, lang)
    json(res, pre)
    return true
  }

  // --- regi adatok atvetele ---------------------------------------------------
  if (path === '/api/projects/migration' && method === 'GET') {
    json(res, {
      plan: planProjectMigration(),
      history: listProjectMigrations(),
      classification: { status: classificationStatus(), suggestions: listCardSuggestions(), confident: CONFIDENT },
    })
    return true
  }

  // Egy projekt nelkuli kartya besorolasi javaslata (a kartya-ablak mutatja,
  // egy kattintassal elfogadhato). Nincs javaslat -> suggestion: null.
  // "Folytassuk a X projektet": az agens EGY hivassal megkapja a projekt teljes
  // kontextusat (src/project-context.ts). A projektet a tulajdonos szavaibol
  // keresi; tobb talalatnal nem valaszt, hanem felsorolja (az agens visszakerdez).
  if (path === '/api/projects/context' && method === 'GET') {
    const found = findProject(url.searchParams.get('q') ?? '')
    const brief = (p: { id: string; name: string }) => ({ id: p.id, name: p.name })
    if (found.kind === 'found') {
      const ctx = await projectContext(found.project.id, lang)
      if (!ctx) return fail(res, 404, 'not_found', lang)
      json(res, { state: 'found', project: brief(ctx.project), text: ctx.text })
    } else if (found.kind === 'ambiguous') {
      json(res, { state: 'ambiguous', matches: found.matches.map(brief) })
    } else {
      json(res, { state: 'none', projects: found.projects.map(brief) })
    }
    return true
  }

  // Projekt-szures a bal menu tobbi oldalan (Memoria, Utemezesek, Skillek,
  // Jovahagyasok, Uzenetek): melyik elem melyik projekte.
  if (path === '/api/projects/scope-map' && method === 'GET') {
    const type = url.searchParams.get('type')
    if (!isScopeType(type)) return fail(res, 400, 'bad_link', lang)
    const rawIds = url.searchParams.get('ids')
    const ids = rawIds === null ? null : rawIds.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 1000)
    json(res, { map: projectScopeMap(type, ids, resolveCardRefs) })
    return true
  }

  if (path === '/api/projects/card-suggestion' && method === 'GET') {
    const cardId = url.searchParams.get('card') || ''
    const hit = listCardSuggestions().find((x) => x.cardId === cardId) ?? null
    json(res, { suggestion: hit, confident: CONFIDENT, status: classificationStatus() })
    return true
  }

  // Egy uj, projekt nelkul mentett kartya javaslata. Kulon sor: nem irja felul
  // a nagy besorolo futas allapotat, es nem vesz el, ha az eppen fut.
  if (path === '/api/projects/card-suggestion' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    const out = queueCardSuggestion(String(body.card ?? ''), lang)
    json(res, { ok: out === 'queued', state: out }, out === 'queued' ? 202 : 200)
    return true
  }

  if (path === '/api/projects/migration/classify' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    const ids = Array.isArray(body.cardIds) ? body.cardIds.map(String) : null
    const out = startCardClassification(lang, ids)
    if (!out.ok) return fail(res, out.code === 'busy' ? 409 : 400, out.code === 'busy' ? 'classify_busy' : out.code, lang, { status: out.status })
    logger.info({ total: out.status.total }, '[projects] projekt nelkuli kartyak besorolasi javaslata indul')
    json(res, { ok: true, status: out.status }, 202)
    return true
  }

  if (path === '/api/projects/migration/apply' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    if (body.confirm !== true) return fail(res, 400, 'confirm_required', lang)
    const out = applyProjectMigration(body.mapping as MigrationMapping, typeof body.actor === 'string' ? body.actor : 'dashboard')
    if (!out.ok) return fail(res, 400, out.code, lang, { detail: out.detail ?? null })
    logger.info({ id: out.result.id, created: out.result.createdProjects.length, moved: out.result.movedCards }, '[projects] regi adatok atveve')
    json(res, { ok: true, result: out.result })
    return true
  }

  const revertMatch = path.match(/^\/api\/projects\/migration\/([^/]+)\/revert$/)
  if (revertMatch && method === 'POST') {
    const body = await readJson(req)
    if (!body || body.confirm !== true) return fail(res, 400, 'confirm_required', lang)
    const out = revertProjectMigration(decodeURIComponent(revertMatch[1]))
    if (!out.ok) return fail(res, 400, out.code, lang)
    json(res, out)
    return true
  }

  // --- letrehozas ------------------------------------------------------------
  if (path === '/api/projects' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    const fr = parseFolderRequest(body.folder)
    if (!fr) return fail(res, 400, 'bad_folder', lang)
    // Eloszor a mezok (mappa nelkul), hogy egy rossz nev ne hagyjon maga utan
    // egy felesleges mappat a lemezen.
    const probe = createProjectDryCheck(body)
    if (probe) return fail(res, 400, probe, lang)
    // Uj projekt = egy kezdo kartya is (Boss 2026-09-19), hacsak a hivo kifejezetten
    // nem keri, hogy ne. A cimke a projekt alapertelmezett cimkeje: ha a tablan
    // kotelezo a cimke es nincs megadva, meg a mappa elott szolunk.
    const wantStarter = body.starter_card !== false
    let starterLabels: string[] = []
    if (wantStarter) {
      const lab = resolveCardLabels(body.default_label_id ? [String(body.default_label_id)] : [])
      if (!lab.ok) return fail(res, 400, 'starter_label_required', lang)
      starterLabels = lab.labelIds
    }
    const folder = realizeFolder(fr, lang)
    if (!folder.ok) return fail(res, 400, folder.code, lang, folder.message ? { message: folder.message } : {})
    // Projekt + kezdo kartya + cimkeje EGY tranzakcio: ha barmelyik elbukik,
    // egyik sem marad meg (nincs kartya nelkuli "fel projekt").
    let made: ReturnType<typeof createProject>
    let starterCardId: string | null = null
    try {
      const out = getDb().transaction(() => {
        const m = createProject({ ...body, folder_path: folder.rel })
        if (!m.ok) return { made: m, starter: null }
        let sid: string | null = null
        if (wantStarter) {
          sid = createStarterCard(m.project, lang)
          applyCardLabels(sid, starterLabels)
        }
        return { made: m, starter: sid }
      })()
      made = out.made
      starterCardId = out.starter
    } catch (e) {
      logger.error({ err: e }, '[projects] projekt + kezdo kartya letrehozasa elbukott, visszagorgetve')
      return fail(res, 500, 'create_failed', lang)
    }
    if (!made.ok) return fail(res, 400, made.code, lang)
    json(res, { ok: true, project: made.project, starterCardId })
    return true
  }

  if (tryUnlink(ctx, lang)) return true

  const vfMatch = path.match(/^\/api\/projects\/([^/]+)(\/vfolders(?:\/[^/]+)?)$/)
  if (vfMatch) {
    const vid = decodeURIComponent(vfMatch[1])
    const vproject = getProject(vid)
    if (!vproject || vproject.id !== vid) return fail(res, 404, 'not_found', lang)
    if (await handleVFolders(ctx, vid, vproject.name, vfMatch[2], lang)) return true
    return false
  }

  const idMatch = path.match(/^\/api\/projects\/([^/]+)(\/[a-z-]+)?$/)
  if (!idMatch) return false
  const id = decodeURIComponent(idMatch[1])
  const sub = idMatch[2] || ''
  const project = getProject(id)
  if (!project || project.id !== id) return fail(res, 404, 'not_found', lang)

  if (sub === '' && method === 'GET') {
    json(res, { project })
    return true
  }

  if (sub === '' && method === 'PUT') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    const patch: Record<string, unknown> = { ...body }
    delete patch.folder
    // A mezok ellenorzese a mappa letrehozasa ELOTT (lasd a POST-ot).
    const probe = validateProjectInput({ ...patch, folder_path: undefined }, true)
    if (!probe.ok) return fail(res, 400, probe.code, lang)
    if (probe.fields.name && projectNameTaken(probe.fields.name, id)) return fail(res, 400, 'name_taken', lang)
    if (body.folder !== undefined) {
      const fr = parseFolderRequest(body.folder)
      if (!fr) return fail(res, 400, 'bad_folder', lang)
      const folder = realizeFolder(fr, lang)
      if (!folder.ok) return fail(res, 400, folder.code, lang, folder.message ? { message: folder.message } : {})
      patch.folder_path = folder.rel
    }
    const out = updateProject(id, patch)
    if (!out.ok) return fail(res, out.code === 'not_found' ? 404 : 400, out.code, lang)
    json(res, { ok: true, project: out.project })
    return true
  }

  if (sub === '/archive' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    setProjectArchived(id, body.archived !== false)
    json(res, { ok: true, project: getProject(id) })
    return true
  }

  if (sub === '/delete-preview' && method === 'GET') {
    const pv = projectDeletePreview(id)
    json(res, pv ? { ...pv, workItems: projectContents(id).workItems } : pv)
    return true
  }

  // Move chosen items to another project (Boss TG 2549).
  if (sub === '/move' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    const items = parseMoveItems(body.items)
    if (!items) return fail(res, 400, 'bad_items', lang)
    const out = moveItemsBetweenProjects(id, String(body.target ?? ''), items, derivedOwnerOf)
    if (!out.ok) return fail(res, out.code === 'same_project' || out.code === 'bad_items' || out.code === 'target_archived' ? 400 : 404, out.code, lang)
    logger.info({ id, target: body.target, ...out, by: MAIN_AGENT_ID }, '[projects] elemek athelyezve masik projektbe')
    json(res, out)
    return true
  }

  // Merge this project into another: everything moves (Workbench items too, #509 TG 2914), the empty project is deleted (Boss TG 2547).
  if (sub === '/merge' && method === 'POST') {
    const body = await readJson(req)
    if (!body || body.confirm !== true) return fail(res, 400, 'confirm_required', lang)
    const out = mergeProjectInto(id, String(body.target ?? ''))
    if (!out.ok) return fail(res, out.code === 'has_work_items' || out.code === 'work_items_move_failed' || out.code === 'files_move_failed' ? 409 : out.code === 'same_project' || out.code === 'target_archived' ? 400 : 404, out.code, lang, { workItems: out.workItems, moved: out.moved, ...((out.code === 'work_items_move_failed' || out.code === 'files_move_failed') && out.message ? { message: `${MESSAGES[out.code][lang]} (${out.message})` } : {}) })
    forgetProjectVFolders(id)
    logger.info({ id, name: project.name, target: body.target, ...out, by: MAIN_AGENT_ID }, '[projects] projekt egyesitve masikba')
    json(res, out)
    return true
  }

  if (sub === '' && method === 'DELETE') {
    if (url.searchParams.get('confirm') !== '1') return fail(res, 400, 'confirm_required', lang)
    if (url.searchParams.get('contents') === '1') {
      const full = deleteProjectWithContents(id)
      if (!full.ok) return fail(res, full.code === 'has_work_items' ? 409 : 404, full.code, lang, { workItems: full.workItems })
      forgetProjectVFolders(id)
      logger.info({ id, name: project.name, ...full, by: MAIN_AGENT_ID }, '[projects] projekt torolve a tartalmaval egyutt')
      json(res, full)
      return true
    }
    const out = deleteProject(id)
    forgetProjectVFolders(id)
    logger.info({ id, name: project.name, ...out, by: MAIN_AGENT_ID }, '[projects] projekt torolve (csak a kapcsolat)')
    json(res, out)
    return true
  }

  if (sub === '/overview' && method === 'GET') {
    json(res, await buildProjectOverview(id))
    return true
  }

  // --- 2. fazis: osszefoglalo, otletek, fajlok --------------------------------
  if (sub === '/summary' && method === 'POST') {
    const out = await summarizeProject(id, lang)
    if (!out.ok) return fail(res, out.code === 'not_found' ? 404 : out.code === 'busy' ? 409 : 503, out.code, lang)
    logger.info({ id, engine: out.engine, model: out.model }, '[projects] osszefoglalo elkeszult')
    json(res, { ok: true, project: out.project, engine: out.engine, model: out.model })
    return true
  }

  if (sub === '/ideas' && method === 'GET') {
    json(res, { ideas: listProjectIdeas(id), candidates: projectIdeaCandidates() })
    return true
  }

  if (sub === '/ideas' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    const title = String(body.title ?? '').trim().slice(0, 300)
    if (!title) return fail(res, 400, 'title_required', lang)
    const description = String(body.description ?? '').trim().slice(0, 20000) || null
    const category = String(body.category ?? '').trim().slice(0, 80) || 'Egyéb'
    const ideaId = randomUUID().slice(0, 8)
    // Egy lepesben: az otlet es a kotese -- ne maradhasson projekt nelkuli otlet
    // egy felbeszakadt keres utan.
    getDb().transaction(() => {
      createIdea({ id: ideaId, title, description, category, status: 'new', source: 'manual', kanban_id: null, impact: null, effort: null })
      linkObject(id, 'idea', ideaId, 'dashboard')
    })()
    json(res, { ok: true, id: ideaId })
    return true
  }

  if (sub === '/links' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    const type = body.type
    const objectId = String(body.id ?? '').trim()
    // Kezzel kotheto: otlet, vitaztatas, hatteranyag (`<agens>/<fajl>.md`).
    if (!objectId || !isLinkType(type) || !['idea', 'debate', 'research', 'memory', 'schedule', 'skill'].includes(type)) return fail(res, 400, 'bad_link', lang)
    if (type === 'memory' && (!hasTable('memories') || !getDb().prepare('SELECT 1 FROM memories WHERE id = ?').get(Number(objectId)))) return fail(res, 404, 'memory_missing', lang)
    // Utemezes / skill: a nevuk (helyi skillnel `<agens>/<nev>`) -- csak biztonsagos jelek.
    if ((type === 'schedule' || type === 'skill') && !/^[A-Za-z0-9._:/ -]{1,200}$/.test(objectId)) return fail(res, 400, 'bad_link', lang)
    if (type === 'idea' && (!hasTable('idea_box') || !getDb().prepare('SELECT 1 FROM idea_box WHERE id = ?').get(objectId))) return fail(res, 404, 'idea_missing', lang)
    if (type === 'debate' && !debateExists(objectId)) return fail(res, 404, 'debate_missing', lang)
    if (type === 'research' && !researchExists(objectId)) return fail(res, 404, 'research_missing', lang)
    const before = projectForObject(type, objectId)
    linkObject(id, type, objectId, 'dashboard')
    json(res, { ok: true, movedFrom: before && before !== id ? before : null })
    return true
  }

  // Projektbol inditott vitaztatas / hatteranyag-gyujtes: a fo agens vegzi, az
  // uzenet megmondja, hogyan jelolje meg az eredmenyt (src/project-scope.ts).
  if (sub === '/requests' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    if (!isRequestKind(body.kind)) return fail(res, 400, 'bad_request_kind', lang)
    const text = String(body.text ?? '').trim().slice(0, 8000)
    if (!text) return fail(res, 400, 'request_text_required', lang)
    let avail: Array<{ agent: string; available: boolean }> = []
    try { avail = await currentAvailability() } catch { /* fail-open: fall back to the main agent */ }
    const target = pickRequestAgent(avail, MAIN_AGENT_ID)
    // #1008: nobody live = nothing queued, and the owner is told.
    if (!target) return fail(res, 409, 'no_live_agent', lang)
    let msg
    try {
      msg = createAgentMessage(OWNER_DASHBOARD_SENDER, target, projectRequestMessage(project, body.kind, text, lang))
    } catch (err) {
      if (err instanceof NoLiveAgentError) return fail(res, 409, 'no_live_agent', lang)
      throw err
    }
    logger.info({ id, kind: body.kind, messageId: msg.id, agent: msg.to_agent }, '[projects] keres az elerheto agensnek a projektbol')
    json(res, { ok: true, messageId: msg.id, agent: msg.to_agent })
    return true
  }

  // A projekt Fajlok fule: a mappa legutobb modositott fajljai (a projekt oldalan
  // helyben, nem az Intezobe atugorva).
  if (sub === '/files' && method === 'GET') {
    const scan = await recentFiles(project, 100)
    json(res, { state: scan.state, path: project.folder_path, files: scan.files })
    return true
  }

  // Fajlok ful, mapparendszer (#359): a projekt mappajanak EGY szintje.
  if (sub === '/tree' && method === 'GET') {
    const out = listProjectDir(project, url.searchParams.get('dir'))
    if (!out.ok) return fail(res, out.code === 'bad_folder' ? 400 : 200, out.code, lang, { state: out.code, path: project.folder_path })
    if (!out.sub) warmProjectNameIndex(project)
    json(res, { state: 'ok', path: project.folder_path, dir: out.sub, entries: out.entries, truncated: out.truncated })
    return true
  }

  // Fajlok ful, kereso (#359): CSAK a projekt mappajaban.
  if (sub === '/find' && method === 'GET') {
    const out = await findProjectFiles(project, url.searchParams.get('q'))
    if (!out.ok) return fail(res, 400, out.code, lang)
    json(res, { q: out.q, hits: out.hits, truncated: out.truncated, indexing: out.indexing, more: out.more, capped: out.capped })
    return true
  }

  if (sub === '/folders' && method === 'GET') {
    const t = projectFileTarget(project, '')
    json(res, t.ok
      ? { state: 'ok', path: project.folder_path, subfolders: await projectSubfolders(project), maxBytes: uploadLimitBytes() }
      : { state: t.code, path: project.folder_path, subfolders: [], maxBytes: uploadLimitBytes() })
    return true
  }

  // A javasolt hely egy uj fajlnak (a fajtajabol es nevebol, a projekt SAJAT
  // almappai kozul -- src/project-file-placement.ts). Semmit nem hoz letre.
  if (sub === '/placement' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    const t = projectFileTarget(project, '')
    if (!t.ok) return fail(res, 400, t.code, lang)
    json(res, { placement: suggestPlacement(String(body.name ?? ''), typeof body.mime === 'string' ? body.mime : null, await projectSubfolders(project)) })
    return true
  }

  // Uj almappa -- CSAK a felhasznalo "Rendben" gombjara (a javaslat elonezet volt).
  if (sub === '/mkdir' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    const out = makeProjectFolder(project, body.parent, body.name)
    forgetProjectNameIndex(project)
    if (!out.ok) return fail(res, out.code === 'write_failed' ? 500 : 400, out.code, lang, out.message ? { detail: out.message } : {})
    if (out.created) logger.info({ id, sub: out.sub }, '[projects] uj almappa a projektben')
    json(res, out)
    return true
  }

  if (sub === '/upload' && method === 'POST') {
    // A tul nagy fajlt meg olvasas elott visszautasitjuk -- igy a bongeszo
    // valaszt kap, nem egy megszakadt kapcsolatot.
    const declared = Number(req.headers['content-length'] || 0)
    if (uploadExceeds(declared)) return fail(res, 413, 'too_large', lang)
    let data: StagedUpload
    try {
      data = await streamBodyToStage(req)
    } catch (e) {
      if (e instanceof RequestBodyTooLargeError) return fail(res, 413, 'too_large', lang)
      if (e instanceof UploadDiskError) return fail(res, 507, e.full ? 'upload_disk_full' : 'upload_disk_error', lang)
      throw e
    }
    res.on('close', () => data.discard())
    const out = writeProjectFile(project, url.searchParams.get('sub'), url.searchParams.get('name'), data)
    forgetProjectNameIndex(project)
    if (!out.ok) return fail(res, out.code === 'write_failed' ? 500 : 400, out.code, lang, out.message ? { detail: out.message } : {})
    logger.info({ id, rel: out.rel, bytes: out.bytes }, '[projects] fajl feltoltve a projektmappaba')
    json(res, out)
    return true
  }

  if (sub === '/note' && method === 'POST') {
    const body = await readJson(req)
    if (!body) return fail(res, 400, 'bad_json', lang)
    const out = writeProjectNote(project, body.sub, body.name, body.text, body.ext)
    forgetProjectNameIndex(project)
    if (!out.ok) return fail(res, out.code === 'write_failed' ? 500 : 400, out.code, lang, out.message ? { detail: out.message } : {})
    json(res, out)
    return true
  }

  return false
}

/**
 *   GET    /api/projects/:id/vfolders?kind=        -- a ful mappai + melyik elem hol van
 *   POST   /api/projects/:id/vfolders              -- uj mappa {kind, name}
 *   PUT    /api/projects/:id/vfolders/:fid         -- atnevezes {kind, name}
 *   DELETE /api/projects/:id/vfolders/:fid?kind=   -- a mappa torlese (az elemek "Nincs mappaban" lesznek)
 *   POST   /api/projects/:id/vfolders/assign       -- elem athelyezese {kind, id, folder: fid|null}
 *   POST   /api/projects/:id/vfolders/suggest      -- besorolasi JAVASLAT {kind, items:[{id,title,hint}]} (nem ment)
 *   POST   /api/projects/:id/vfolders/apply        -- a kipipalt javaslat {kind, rows:[{id, folder}]}
 */
async function handleVFolders(ctx: RouteContext, id: string, projectName: string, sub: string, lang: 'hu' | 'en'): Promise<boolean> {
  const { req, res, url, method } = ctx
  if (sub === '/vfolders' && method === 'GET') {
    const kind = url.searchParams.get('kind')
    if (!isVFolderKind(kind)) return fail(res, 400, 'bad_kind', lang)
    json(res, listVFolders(id, kind))
    return true
  }
  if (method !== 'POST' && method !== 'PUT' && method !== 'DELETE') return false
  const m = sub.match(/^\/vfolders(?:\/([^/]+))?$/)
  if (!m) return false
  const action = m[1] ? decodeURIComponent(m[1]) : ''
  let body: Record<string, unknown> = {}
  if (method !== 'DELETE') {
    const b = await readJson(req)
    if (!b) return fail(res, 400, 'bad_json', lang)
    body = b
  }
  const kind = method === 'DELETE' ? url.searchParams.get('kind') : body.kind
  if (!isVFolderKind(kind)) return fail(res, 400, 'bad_kind', lang)
  const done = (out: { ok: boolean; code?: string } & Record<string, unknown>): true => {
    if (!out.ok) return fail(res, out.code === 'vfolder_missing' ? 404 : out.code === 'vfolder_exists' ? 409 : 400, String(out.code), lang)
    json(res, out)
    return true
  }
  if (method === 'POST' && action === '') return done(createVFolder(id, kind, body.name))
  if (method === 'POST' && action === 'assign') {
    const objectId = typeof body.id === 'string' ? body.id.trim() : ''
    if (!objectId) return fail(res, 400, 'bad_json', lang)
    const folder = typeof body.folder === 'string' && body.folder ? body.folder : null
    return done(assignVFolder(id, kind, objectId, folder))
  }
  if (method === 'POST' && action === 'suggest') {
    const raw = Array.isArray(body.items) ? body.items : []
    const items = raw
      .map((it: any) => ({ id: typeof it?.id === 'string' ? it.id.trim() : '', title: typeof it?.title === 'string' ? it.title : '', hint: typeof it?.hint === 'string' ? it.hint : '' }))
      .filter((it) => it.id && it.title)
    const out = await suggestVFolders(id, projectName, kind, items, lang)
    if (!out.ok) return fail(res, out.code === 'nothing_to_sort' ? 400 : 503, out.code, lang)
    logger.info({ id, kind, rows: out.plan.length, engine: out.engine }, '[projects] mappa-besorolasi javaslat')
    json(res, out)
    return true
  }
  if (method === 'POST' && action === 'apply') {
    const rows = Array.isArray(body.rows) ? body.rows as { id: string; folder: string }[] : []
    const out = applyVFolderPlan(id, kind, rows)
    logger.info({ id, kind, ...out }, '[projects] mappa-besorolas alkalmazva')
    json(res, out)
    return true
  }
  if (method === 'PUT' && action) return done(renameVFolder(id, kind, action, body.name))
  if (method === 'DELETE' && action) return done(deleteVFolder(id, kind, action))
  return false
}

/** DELETE /api/projects/:id/links/:type/:objectId -- a kotes bontasa. Az objektum
 *  (pl. az otlet) megmarad, csak a projekthez tartozasa szunik meg. */
function tryUnlink(ctx: RouteContext, lang: 'hu' | 'en'): boolean {
  const { res, path, method } = ctx
  const m = path.match(/^\/api\/projects\/([^/]+)\/links\/([a-z_]+)\/([^/]+)$/)
  if (!m || method !== 'DELETE') return false
  const id = decodeURIComponent(m[1])
  const type = m[2]
  const objectId = decodeURIComponent(m[3])
  if (!isLinkType(type)) return fail(res, 400, 'bad_link', lang)
  const linked = projectForObject(type, objectId)
  // Vitaztatas / hatteranyag: a projektje a forrasbol (naplo, fajl-jeloles) is
  // johet. A "nincs projekt" valasztas itt TARTOS: a jeloles sem hozza vissza.
  if (type === 'debate' || type === 'research') {
    if (linked && linked !== id) return fail(res, 404, 'not_linked', lang)
    detachObject(type, objectId)
    json(res, { ok: true })
    return true
  }
  if (linked !== id) return fail(res, 404, 'not_linked', lang)
  unlinkObject(type, objectId)
  json(res, { ok: true })
  return true
}

/** A hatteranyag / vitaztatas projektje kifejezett kotes NELKUL (fajl-jeloles, naplo) -- az athelyezeshez. */
function derivedOwnerOf(type: string, objectId: string): string | null {
  try {
    if (type === 'debate') {
      const d = listDebateSessions().find((x) => x.id === objectId)
      return d ? debateProject(d.id, d.loggedProject) : null
    }
    const r = researchRef(objectId)
    if (!r) return null
    return researchProject(r.agent, r.name, readFileSync(r.file, 'utf8'))
  } catch { return null }
}

/** Van-e ilyen vitaztatas a naplóban (a kezi koteshez). */
function debateExists(sessionId: string): boolean {
  return listDebateSessions().some((d) => d.id === sessionId)
}

/** Van-e ilyen hatteranyag-fajl (`<agens>/<fajl>.md`) valamelyik agens research/ mappajaban. */
function researchExists(objectId: string): boolean {
  return researchRef(objectId) !== null
}

/** `<agens>/<utvonal>.md` -> a fajl. Az utvonal almappas is lehet (`<agens>/nightly/x.md`),
 *  ugyanugy, ahogy a Kutatas-lista adja (#507). */
function researchRef(objectId: string): { agent: string; name: string; file: string } | null {
  const slash = objectId.indexOf('/')
  if (slash <= 0) return null
  const agent = objectId.slice(0, slash)
  const name = objectId.slice(slash + 1)
  if (researchObjectId(agent, name) !== objectId) return null
  const file = researchFilePath(agent, name)
  return file ? { agent, name, file } : null
}

/** A mezok ellenorzese mappa-letrehozas ELOTT (nev kotelezo, allapot, cimke),
 *  hogy egy rossz mezo ne hagyjon maga utan felesleges mappat a lemezen. */
function createProjectDryCheck(body: Record<string, unknown>): string | null {
  const v = validateProjectInput({ ...body, folder_path: undefined }, false)
  if (!v.ok) return v.code
  if (v.fields.name && projectNameTaken(v.fields.name)) return 'name_taken'
  return null
}
