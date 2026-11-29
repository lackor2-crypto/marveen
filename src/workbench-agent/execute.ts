/**
 * A TOOLOK VEGREHAJTASA (kanban #336, 2. fazis, spec 5/10-11. lepes).
 *
 * A `tools.ts` megmondja, MI letezik es SZABAD-E; ez a modul csinalja meg.
 * Ket szabaly all minden sor folott:
 *
 *   1. A PROJEKT MAPPAJAN KIVULRE NEM LATUNK. A `file.read` a meglevo
 *      `projectFileTarget()`-en megy at, ami a Raktaron es a projektmappan
 *      kivuli utat elutasitja -- tehat egy kitalalt `../../etc/passwd` nem a
 *      mi ellenorzesunkon mulik, hanem azon, amit a Projektek modul mar tud.
 *   2. A NULLA KET DOLGOT JELENTHET. Minden eredmeny megmondja, hogy "nincs
 *      ilyen" vagy "nem latok oda" -- a tool SOSE ad vissza ures listat
 *      magyarazat nelkul.
 */
import { appendItemContext, rewriteItemContext, isContextSection, markPlainItem, setSendDetails } from '../workbench-item-context.js'
import { resolveLifePath } from '../life-explorer.js'
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { getTool } from './tools.js'
import { dirname, join, sep } from 'node:path'
import { getProject, type ProjectRow } from '../projects.js'
import { annexNeedsLifeMove } from '../workbench-annex-guard.js'
import { projectContext } from '../project-context.js'
import { projectFileTarget, writeProjectFile, safeFileName, freeFileName } from '../project-files.js'
import { recentFiles, buildProjectOverview } from '../project-overview.js'
import { moveLife, renameLife, trashLife } from '../life-explorer.js'
import { fileKind } from '../file-kind.js'
import { convertOfficeToPdf, isOfficeConvertible } from '../office-convert.js'
import { ensureWorkItemFolder, listWorkItemAssetsSynced, listSharedFiles, linkSharedAsset } from '../workbench-assets.js'
import {
  convertWorkItemToDocument, createWorkItem, getWorkItem, listWorkItems, listWorkItemVersions, isWorkItemStatus,
  listWorkItemParts, addWorkItemPart, type WorkItemRow,
  createWorkItemVersion, restoreWorkItemVersion, listWorkItemVersionsView,
} from '../workbench.js'
import { applyCanvasOps, canvasSummary } from '../workbench-graphic.js'
import { readCanvas, commitCanvasChange, canvasOpsLabel, flushCanvasDraft } from '../workbench-canvas-store.js'
import { listCanvasPlatforms, canvasPlatform, platformForSize } from '../workbench-canvas-platforms.js'
import { createCardWithRules } from '../kanban-create.js'
import { getDb } from '../db.js'
import { ensureWorkbenchTables } from '../workbench.js'
import { MAIN_AGENT_ID } from '../config.js'
import { timelineGet, timelineEdit, timelineRender, timelineAutoSubtitle } from './timeline-tools.js'
import { deckGet, deckEdit, deckExport } from './deck-tools.js'
import { ideaCreate, ideaList, kanbanComment, kanbanRelate, researchSave, researchList, researchRead, decisionList, decisionRecord, todoAdd, brandGet, brandCheck, brandUseTemplate, workmodePropose } from './project-tools.js'
import { webSearch } from './web-search.js'
import { searchBlock } from '../workbench-privacy.js'
import { createFromTemplate, WORKBENCH_TEMPLATES } from '../workbench-templates.js'
import { createVariant, variantInfo, variantsSummary, translateSection, setBackTranslation, listGlossary, addGlossaryTerm, removeGlossaryTerm, backchecks } from '../workbench-doclang.js'
import { reopenWorkItem } from '../workbench-approval.js'

/** The doc.* tools that change a work item; refused while the item is finalised (Boss TG 10496). */
const FINAL_LOCKED_DOC_TOOLS = new Set(['doc.addSection', 'doc.updateSection', 'doc.removeSection', 'doc.addBlock', 'doc.updateBlock', 'doc.removeBlock', 'doc.addClaim', 'doc.removeClaim', 'doc.proposeRewrite', 'doc.addAnnex', 'doc.updateAnnex', 'doc.removeAnnex', 'doc.annexSettings', 'doc.translateSection', 'doc.backTranslate'])
import {
  documentOutline, addSection, updateSection, removeSection, addBlock, updateBlock, removeBlock, addClaim, removeClaim, proposeRewrite,
  documentCheck, recheckPendingSources, hasDocModel, listSections, imageBlockPathOk, PLACEHOLDER_SECTION_TITLES,
} from '../workbench-docmodel.js'
import { finalizationState } from '../workbench-docfinal.js'
import { addAnnex, annexCheck, docSettings, listAnnexes, removeAnnex, setDocSettings, updateAnnex } from '../workbench-docannex.js'
import { consistencyIssues } from '../workbench-doccheck.js'
import { itemDeadlines } from '../workbench-deadlines.js'
import { itemCourtState, proposeRule, setItemProfile } from '../workbench-courtprofile.js'
import { contentHash, listFinals } from '../workbench-docfinal.js'
import { buildPreview } from '../workbench-preview.js'
import { saveTextSourceAsNewVersion } from '../workbench-edit.js'
import { scheduleOutlineMirror } from '../workbench-docmirror.js'
import { saveDraftToMailbox, saveMailDraft } from '../workbench-maildraft.js'
import { isLinkedDocPath, resolveLinkedDoc, sourceWorldFor } from '../workbench-docmodel-world.js'
import { aiMayReadLinked } from '../workbench-doc-links.js'
import { documentOverview, documentPagesText, verifyQuote, makeSearchableCopy, searchableName, searchableCopyAvailable } from '../workbench-docread.js'
import { scanForRedaction, makeRedactedCopy, redactedName } from '../workbench-redact.js'
import { restoreWordVersion } from '../workbench-worddoc.js'

/** Egy fajlbol ennyit adunk at a modellnek. A kontextus meretkorlatos (spec 16). */
export const FILE_READ_MAX_CHARS = 8000
/**
 * Egy tool-eredmeny ennyi karakterig jut el a modellhez (JSON-kent, lasd
 * `toolResultForModel`). A file.read oldala ENNEL kisebb kell legyen, kulonben
 * a modell az oldal veget nem latja (#432, merve 2026-09-28: 8000 karakteres
 * oldal, 6000-es vagas -> a 6-8., 16-20. es 33. fejezet kimaradt).
 */
export const TOOL_RESULT_MAX_CHARS = 12_000
/** A file.read oldal szovegenek JSON-kodolt hossza legfeljebb ennyi; a
 *  maradek (ut, meret, eltolas) boven befer a TOOL_RESULT_MAX_CHARS ala. */
export const FILE_READ_MAX_JSON_CHARS = 10_000
/** Ennyi fajlt sorolunk fel. */
export const LIST_FILES_MAX = 60

/** Egy surrogate-par elso fele nem maradhat a vegen, kulonben a byte-hossz
 *  (es vele a nextOffset) elcsuszna. */
function dropLoneHighSurrogate(s: string): string {
  const last = s.charCodeAt(s.length - 1)
  return s.length && last >= 0xd800 && last <= 0xdbff ? s.slice(0, -1) : s
}

/**
 * A file.read oldal addig rovidul, amig JSON-kodolva is belefer a
 * FILE_READ_MAX_JSON_CHARS-ba. Sok idezojel, sortores vagy vezerlo karakter
 * eseten a kodolt alak joval hosszabb a nyers szovegnel -- a modell a KODOLT
 * alakot kapja, tehat annak kell befernie.
 */
export function fitFilePage(text: string): string {
  let page = dropLoneHighSurrogate(text)
  for (;;) {
    const over = JSON.stringify(page).length - FILE_READ_MAX_JSON_CHARS
    if (over <= 0 || !page.length) return page
    // Minden karakter legalabb egy kodolt karakter: `over` levagasa biztosan
    // halad, es par korben a keret ala er.
    page = dropLoneHighSurrogate(page.slice(0, Math.max(0, page.length - over)))
  }
}

/**
 * Egy sikeres tool-eredmeny a modellnek. Ha a keretnel hosszabb, NEM vagjuk
 * nemán: a modell megtudja, hogy a vege hianyzik (kulonben azt hinne, mindent
 * latott, es a hianyzo reszt kitalalna).
 */
export function toolResultForModel(data: unknown): string {
  const s = JSON.stringify(data) ?? 'null'
  if (s.length <= TOOL_RESULT_MAX_CHARS) return s
  return `${s.slice(0, TOOL_RESULT_MAX_CHARS)}\n[CUT: only the first ${TOOL_RESULT_MAX_CHARS} of ${s.length} characters of this result are shown above. The rest was NOT shown to you -- do not claim to know it.]`
}

export interface ToolContext {
  projectId: string
  workItemId: string | null
  lang: 'hu' | 'en'
  /** Ki kerte a dashboardon (a kanban-komment szerzoje). Nelkule a fo agens. */
  actor?: string | null
  /** A tulajdonos EGY keresenek azonositoja. A rajz visszavonasi naplojaban
   *  ez fogja ossze egy lepesse, amit az agent egy keresre tett (v4 spec K-2.1). */
  turnId?: string | null
}

export type ToolResult =
  | { ok: true; data: unknown }
  | { ok: false; code: string; detail: string }

function asString(v: unknown): string {
  return v === undefined || v === null ? '' : String(v).trim()
}

/** Szam-input laza olvasasa (a modell stringkent is kuldheti). Nem-szamra 0. */
function asNumber(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim())
    return Number.isFinite(n) ? n : 0
  }
  return 0
}

/** A mappa-allapot kodja emberi mondatta -- "nem latok oda" vs "nincs semmi". */
function folderStateDetail(state: string): string {
  switch (state) {
    case 'no_depot': return 'the Depot (file storage) is not set up on this machine'
    case 'no_folder': return 'this project has no folder yet'
    case 'missing': return 'the project folder was not found (it may have been renamed or moved)'
    case 'unreachable': return 'the project folder cannot be reached right now'
    default: return state
  }
}


/**
 * EGY hely, ahol egy projekten beluli fajl-ut feloldodik.
 *
 * Eddig a `file.read` es a `workItem.addPart` kulon-kulon csinalta ugyanezt a
 * hat sort; a 6. fazis hat tovabbi fajl-toolt hoz, es hat masolat garantaltan
 * szetcsuszna. A hatar-ellenorzes tovabbra is a MEGLEVO `projectFileTarget()`,
 * ami a Raktaron es a projektmappan kivuli utat elutasitja.
 */
type FileRef =
  | { ok: true; dirAbs: string; dirRel: string; name: string; abs: string; rel: string }
  | { ok: false; code: string; detail: string }

/**
 * A file the agent may READ: a file of the project folder, or (#530, phase 4) a document of
 * the Life tree that the project links and the owner left open to the AI (`doc:<id>`, as the
 * context lists it). Used by the read tools only -- nothing is written, moved or deleted
 * through a linked path.
 */
function readableFileRef(project: ProjectRow, raw: unknown): FileRef {
  const path = asString(raw)
  if (!isLinkedDocPath(path)) {
    const ref = projectFileRef(project, raw)
    // #986: the context (and the context tools) name the context file by its Life-tree path, which begins with the
    // project folder. Reading takes that form too, or a long transcript could not be read to its end. The shorter
    // form goes through the same checks, so nothing outside the project folder opens.
    const folder = String(project.folder_path || '').replace(/\/+$/, '')
    if (!folder || !path.startsWith(`${folder}/`) || (ref.ok && existsSync(ref.abs))) return ref
    return projectFileRef(project, path.slice(folder.length + 1))
  }
  if (!aiMayReadLinked(project.id, path)) {
    return { ok: false, code: 'not_selected', detail: 'this document is not among the ones the owner selected for the AI in this project (Documents panel); ask the owner to select it there' }
  }
  const d = resolveLinkedDoc(path)
  if (!d) return { ok: false, code: 'file_missing', detail: 'the linked document is not at its place right now (moved, or the drive is not connected); it was not deleted' }
  const cut = d.rel.lastIndexOf('/')
  return { ok: true, dirAbs: dirname(d.abs), dirRel: cut < 0 ? '' : d.rel.slice(0, cut), name: d.name, abs: d.abs, rel: d.rel }
}

function projectFileRef(project: ProjectRow, raw: unknown): FileRef {
  const rel = asString(raw)
  if (!rel) return { ok: false, code: 'bad_input', detail: 'path is required' }
  // A linked document (`doc:<id>`) is not a file of the project folder: it can be READ (readableFileRef), never
  // written, moved, renamed or deleted from here -- and it must not become a file literally named "doc:...".
  if (isLinkedDocPath(rel)) return { ok: false, code: 'linked_read_only', detail: 'this is a linked document of the owner\'s archive: it can be read, but not written, moved, renamed or deleted from the project' }
  const segments = rel.split('/').filter(Boolean)
  const name = segments.pop() || ''
  if (!name || name === '.' || name === '..') return { ok: false, code: 'bad_input', detail: 'path does not name a file' }
  const target = projectFileTarget(project, segments.join('/'))
  if (!target.ok) return { ok: false, code: target.code, detail: folderStateDetail(target.code) }
  const abs = join(target.dirAbs, name)
  // A join utan is ellenorizzuk: egy `..`-t tartalmazo fajlnev nem vihet ki.
  if (!abs.startsWith(target.dirAbs)) return { ok: false, code: 'bad_input', detail: 'path leads outside the project folder' }
  // #406 bugkereses 1.: a mappat a projectFileTarget feloldja, a fajlnevet
  // nem -- egy projektbeli jelkapcsolat (`titok.txt -> ~/.ssh/...`) a
  // statSync/readFileSync-en at KIFELE vezetett. A link celja a projekt
  // mappajan belul kell maradjon; ha nem (vagy nem tudjuk feloldani), elutasitjuk.
  if (isEscapingLink(project, abs)) {
    return { ok: false, code: 'bad_input', detail: 'this is a link that points outside the project folder; the workbench does not follow it' }
  }
  return { ok: true, dirAbs: target.dirAbs, dirRel: target.dirRel, name, abs, rel: `${target.dirRel}/${name}` }
}

function isEscapingLink(project: ProjectRow, abs: string): boolean {
  let isLink = false
  try { isLink = lstatSync(abs).isSymbolicLink() } catch { return false }
  if (!isLink) return false
  const root = projectFileTarget(project, '')
  if (!root.ok) return true
  try {
    const base = realpathSync(root.dirAbs)
    const real = realpathSync(abs)
    return real !== base && !real.startsWith(base + sep)
  } catch {
    // Torott link, vagy nem tudjuk megnezni, hova mutat: inkabb nem kovetjuk.
    return true
  }
}

/** Letezik-e, es fajl-e. A hibauzenetet SOSE talaljuk ki: az eredeti megy tovabb. */
function mustBeFile(abs: string): { ok: true; size: number } | { ok: false; code: string; detail: string } {
  try {
    const st = statSync(abs)
    if (st.isDirectory()) return { ok: false, code: 'not_a_file', detail: 'this is a folder, not a file' }
    return { ok: true, size: st.size }
  } catch (e) {
    return { ok: false, code: 'not_found', detail: e instanceof Error ? e.message : String(e) }
  }
}

/** #781: restoring a Word item's earlier state kept in Marveen's store folder writes it back into the item's OWN file (a
 *  LibreOffice read, so it is async). Null = not this case: the plain restore of `executeTool` runs. */
async function wordRestoreTool(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult | null> {
  const project = getProject(ctx.projectId)
  if (!project || project.archived_at != null) return null
  const item = getWorkItem(asString(input.id) || ctx.workItemId || '')
  const versionId = asString(input.version)
  if (!item || item.project_id !== project.id || !versionId) return null
  const w = await restoreWordVersion(item, versionId, 'workbench-agent')
  if (!w) return null
  if (!w.ok) return { ok: false, code: w.code, detail: `the version was not restored: ${w.code}${w.detail ? ` (${w.detail})` : ''}` }
  return {
    ok: true,
    data: {
      version: w.version,
      note: 'the restore wrote a NEW version and read the Word file onto the page again; the earlier version and the later ones are all kept',
    },
  }
}

/** IDOT IGENYLO eszkozok (7. fazis). A tobbseg azonnal valaszol, es marad a
 *  szinkron `executeTool`; egy dokumentum PDF-fe alakitasa viszont masodpercek,
 *  es egy kulso folyamat futasa -- azt nem lehet a szal blokkolasaval megoldani.
 *
 *  Ezert EGY belepesi pont van a hivoknak: `runTool`. Az azonnali eszkozoket
 *  valtozatlanul a `executeTool` vegzi (nincs ketszer megirva semmi), a lassukat
 *  pedig ez a fuggveny -- igy a hivonak nem kell tudnia, melyik melyik. */
export async function runTool(name: string, input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (name === 'workItem.restoreVersion') return (await wordRestoreTool(input, ctx)) ?? executeTool(name, input, ctx)
  if (name !== 'web.search' && name !== 'document.toPdf' && name !== 'document.redact' && name !== 'timeline.render' && name !== 'timeline.autoSubtitle' && name !== 'timeline.edit' && name !== 'deck.export' && name !== 'doc.mailDraft' && !DEPOT_WALK_TOOLS.has(name)) return executeTool(name, input, ctx)

  // #406 bugkereses 8.: a lassu eszkozok is UGYANAZON a kapun mennek at, mint
  // az executeTool -- kulonben egy uj async eszkoz csendben kikerulne.
  const project = getProject(ctx.projectId)
  if (!project) return { ok: false, code: 'project_not_found', detail: 'the project was not found (it may have been deleted)' }
  const archived = archivedGate(name, project)
  if (archived) return archived
  if (name === 'timeline.render') return timelineRender(project, ctx, input)
  if (name === 'doc.mailDraft') return emailDraftTool(project, ctx, input)
  if (name === 'deck.export') return deckExport(project, ctx, input)
  if (name === 'timeline.autoSubtitle') return timelineAutoSubtitle(project, ctx, input)
  if (name === 'timeline.edit') return timelineEdit(project, ctx, input)
  if (DEPOT_WALK_TOOLS.has(name)) return depotWalkTool(name, project, ctx)
  if (name === 'web.search') {
    // ERZEKENY munkadarab/projekt (#441, K-1.32): a keresokifejezes nem vihet ki szemelyes adatot.
    const hits = searchBlock(project.id, ctx.workItemId, asString(input.query))
    if (hits) {
      return {
        ok: false, code: 'sensitive_personal_data',
        detail: `This work item is marked SENSITIVE by the owner, so a web search may not carry personal data. Found in the phrase: ${hits.map((h) => `${h.kind} "${h.value}"`).join(', ')}. Search again with a generic phrase (the legal question, the rule, the court) WITHOUT these, or tell the owner why you can not.`,
      }
    }
    return webSearch(input, ctx.lang)
  }

  const ref = projectFileRef(project, input.path)
  if (!ref.ok) return { ok: false, code: ref.code, detail: ref.detail }
  const st = mustBeFile(ref.abs)
  if (!st.ok) return { ok: false, code: st.code, detail: st.detail }
  if (name === 'document.redact') return redactTool(ref, input, ctx)
  if (!isOfficeConvertible(ref.name)) {
    return { ok: false, code: 'unsupported', detail: `${ref.name} is not an office document, so no PDF can be made from it` }
  }
  const out = await convertOfficeToPdf(ref.abs)
  if (!out.ok) {
    // A HIBA OKAT az atalakito mondja meg (nincs telepitve / nem tudtam
    // megkerdezni / idotullepes / a sajat hibauzenete). Nem talalgatunk, es a
    // "nem tudtam megkerdezni" SOSE valik "nincs"-cse.
    // A `detail` sosem maradhat ures: ha az atalakito nem mondott tobbet, akkor
    // azt mondjuk el, AMIT TUDUNK -- es nem talalunk ki ehelyett okot.
    const fallback = out.code === 'not_installed'
      ? 'LibreOffice is not installed on this machine, so office documents cannot be turned into PDF here'
      : out.code === 'no_output'
        ? 'the converter ran but produced no PDF (a damaged or password-protected document does this)'
        : 'the converter gave no further information'
    return { ok: false, code: out.code, detail: out.detail || fallback }
  }
  return {
    ok: true,
    data: {
      path: ref.rel, ready: true, cached: out.cached,
      note: out.cached
        ? 'the PDF preview was already made earlier, it is ready'
        : 'the PDF preview has been made; the original document was not changed',
    },
  }
}

/** The e-mail draft of a document: stored, then put into the Drafts folder of the sender account the owner chose on the page (#725: no .eml file). */
async function emailDraftTool(project: ProjectRow, ctx: ToolContext, input: Record<string, unknown>): Promise<ToolResult> {
  const id = asString(input.id) || ctx.workItemId || ''
  if (!id) return { ok: false, code: 'bad_input', detail: 'id is required (open a work item first)' }
  const item = getWorkItem(id)
  if (!item || item.project_id !== project.id) return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
  const r = await saveMailDraft(item, { to: input.to, cc: input.cc, subject: input.subject, body: input.body }, ctx.lang === 'en' ? 'en' : 'hu')
  if (!r.ok) {
    const why = r.code === 'bad_input' ? `the ${r.detail ?? 'input'} is not valid (to / cc: e-mail addresses; subject up to 300, body up to 20000 characters)`
      : r.code === 'final_required' ? 'the final PDF does not exist yet (or the text changed since): the e-mail draft is made only after the final PDF, in its language -- ask the owner to make the final PDF first'
      : r.code === 'outline_empty' ? 'this work item has no document structure yet (write the document first)'
      : r.code === 'mail_language_mismatch' ? `the e-mail subject or text is not in the language of the letter (${r.detail ?? ''}): write BOTH in the letter's language (the language of the document TEXT), or leave them out to get the default text in that language`
      : `the e-mail draft could not be made (${r.code}${r.label ? ' ' + r.label : ''}${r.detail ? ': ' + r.detail : ''})`
    return { ok: false, code: r.code === 'bad_input' || r.code === 'outline_empty' ? r.code : 'failed', detail: why }
  }
  const d = r.draft
  if (!d.from_account) return { ok: false, code: 'failed', detail: 'no sender account is chosen yet: ask the owner to choose the sender in the e-mail box of the document page (the draft goes into that account\'s Drafts folder)' }
  const box = await saveDraftToMailbox(item, ctx.lang === 'en' ? 'en' : 'hu')
  if (!box.ok) return { ok: false, code: 'failed', detail: `the draft could not be put into the Drafts folder (${box.code}${box.detail ? ': ' + box.detail : ''})` }
  return {
    ok: true,
    data: {
      mailbox: box.mailbox, to: d.to, cc: d.cc, subject: d.subject,
      attachments: d.attachments.map((a) => ({ name: a.name, kb: Math.round(a.bytes / 1024), kind: a.kind })),
      note: 'The draft is in the Drafts folder of the sender account; the owner opens it in the mail program and presses send (nothing was sent, no file was put next to the work item). Every call makes a new draft there. Tell the owner the attachment list.',
    },
  }
}

/** Kitakaras (K-1.35): `dry_run` eseten csak a talalatok, kulonben a masolat. */
async function redactTool(ref: { abs: string; name: string; dirAbs: string; rel: string }, input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (!/\.pdf$/i.test(ref.name)) return { ok: false, code: 'bad_input', detail: 'only a PDF can be redacted' }
  const dry = input.dry_run === true || asString(input.dry_run) === 'true'
  const fail = (r: { code: string; detail: string }): ToolResult => ({
    ok: false, code: r.code,
    detail: r.code === 'not_installed' ? `${r.detail}; tell the owner exactly this` : r.code === 'verify_failed' ? `${r.detail}. Tell the owner; do not send the original instead.` : r.detail,
  })
  if (dry) {
    const r = await scanForRedaction(ref.abs, input.terms)
    if (!r.ok) return fail(r)
    return {
      ok: true,
      data: {
        path: asString(input.path), pages: r.data.pages, findings: r.data.findings, unreadable_pages: r.data.unreadable_pages, ocr: r.data.ocr,
        note: 'nothing was made yet. Show the owner what would be redacted, ask about names that were not found (pass them in terms), then call again without dry_run; ids the owner wants to keep visible go to skip',
      },
    }
  }
  const destName = freeFileName(ref.dirAbs, redactedName(ref.name, ctx.lang === 'en' ? 'en' : 'hu'))
  const r = await makeRedactedCopy(ref.abs, join(ref.dirAbs, destName), { terms: input.terms, skip: input.skip })
  if (!r.ok) return fail(r)
  // A tulajdonos es az Agent a projektmappahoz kepest latja az utat (a ref.rel a Raktarhoz kepest van).
  const relDir = asString(input.path).split('/').filter(Boolean).slice(0, -1).join('/')
  return {
    ok: true,
    data: {
      created: relDir ? `${relDir}/${r.name}` : r.name, redacted: r.redacted, pages: r.pages, searchable: r.searchable,
      unreadable_pages: r.unreadable_pages, verified: true,
      note: 'the copy was rebuilt from page images with the redacted words blacked out in the pixels, and machine-checked: none of the redacted texts can be read from it. The original was not changed.'
        + (r.unreadable_pages.length ? ` Pages ${r.unreadable_pages.join(', ')} had no readable text, so nothing was found there: tell the owner to look at them.` : ''),
    },
  }
}

/** The tools that walk the project folder on the depot. On a slow (9p) depot a
 *  synchronous walk froze the whole event loop -- every agent's dashboard
 *  waited -- so these are answered off the loop, from `runTool`. */
const DEPOT_WALK_TOOLS = new Set(['project.getContext', 'project.listFiles', 'project.listKanban'])

async function depotWalkTool(name: string, project: ProjectRow, ctx: ToolContext): Promise<ToolResult> {
  if (name === 'project.getContext') {
    const c = await projectContext(project.id, ctx.lang)
    if (!c) return { ok: false, code: 'project_not_found', detail: 'the project was not found' }
    return { ok: true, data: { text: c.text } }
  }
  if (name === 'project.listFiles') {
    const r = await recentFiles(project, LIST_FILES_MAX)
    if (r.state !== 'ok') return { ok: false, code: r.state, detail: folderStateDetail(r.state) }
    return {
      ok: true,
      data: {
        count: r.files.length,
        // Ures lista != hiba: kimondjuk, hogy a mappa LATSZIK es ures.
        note: r.files.length ? '' : 'the project folder is reachable and contains no files',
        files: r.files.map((f) => ({ path: f.rel, name: f.name })),
      },
    }
  }
  const overview = await buildProjectOverview(project.id)
  if (!overview) return { ok: false, code: 'project_not_found', detail: 'the project was not found' }
  const cards = overview.nextSteps
  return {
    ok: true,
    data: {
      count: overview.nextStepsTotal,
      shown: cards.length,
      note: overview.nextStepsTotal ? '' : 'this project has no open kanban card',
      cards: cards.map((c) => ({ id: c.id, seq: c.seq, title: c.title, status: c.status, priority: c.priority })),
    },
  }
}

/** Az archivalt projekt CSAK OLVASHATO: minden jogosultsag-koteles eszkoz
 *  (van autonomia-kategoriaja) elutasitva. Egy helyen, hogy a runTool es az
 *  executeTool ne terhessen el. */
function archivedGate(name: string, project: ProjectRow): ToolResult | null {
  const def = getTool(name)
  if (def && def.autonomyCategory !== null && project.archived_at != null) {
    return { ok: false, code: 'project_archived', detail: 'the project is archived, so it is read-only; the owner can restore it on the Projects page first' }
  }
  return null
}

export function executeTool(name: string, input: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const project = getProject(ctx.projectId)
  if (!project) return { ok: false, code: 'project_not_found', detail: 'the project was not found (it may have been deleted)' }
  // Az archivalt projekt CSAK OLVASHATO -- a felulet is igy mutatja, es a
  // REST-utak is elutasitjak. Az ugynok iro toolja eddig ezt megkerulte.
  const archived = archivedGate(name, project)
  if (archived) return archived

  switch (name) {
    case 'project.get':
      return {
        ok: true,
        data: {
          id: project.id, name: project.name, description: project.description,
          client: project.client, status: project.status, archived: project.archived_at != null,
          hasFolder: !!project.folder_path,
        },
      }

    // project.getContext / project.listFiles / project.listKanban walk the
    // project folder on the (slow) depot: they live in `runTool` (async), see
    // `depotWalkTool`. A direct call here must say so, not pose as "unknown tool".
    case 'project.getContext':
    case 'project.listFiles':
    case 'project.listKanban':
      return { ok: false, code: 'async_tool', detail: `${name} reads the project folder, call it through runTool` }

    case 'document.pages':
    case 'document.read': {
      const ref = readableFileRef(project, input.path)
      if (!ref.ok) return { ok: false, code: ref.code, detail: ref.detail }
      const st = mustBeFile(ref.abs)
      if (!st.ok) return { ok: false, code: st.code, detail: st.detail }
      const retry = input.retry === true || input.retry === 'true'
      const r = name === 'document.pages'
        ? documentOverview(ref.abs, ref.name, { retry })
        : documentPagesText(ref.abs, ref.name, asNumber(input.from) || 1, asNumber(input.to) || asNumber(input.from) || 1, { retry })
      if (!r.ok) return { ok: false, code: r.code, detail: r.detail }
      return { ok: true, data: { path: asString(input.path), ...r.data } }
    }
    case 'source.verifyQuote': {
      const ref = readableFileRef(project, input.path)
      if (!ref.ok) return { ok: false, code: ref.code, detail: ref.detail }
      const st = mustBeFile(ref.abs)
      if (!st.ok) return { ok: false, code: st.code, detail: st.detail }
      const r = verifyQuote(ref.abs, ref.name, asNumber(input.page), asString(input.quote))
      if (!r.ok) return { ok: false, code: r.code, detail: r.detail }
      return { ok: true, data: { path: asString(input.path), ...r.data } }
    }
    case 'document.makeSearchable': {
      const ref = projectFileRef(project, input.path)
      if (!ref.ok) return { ok: false, code: ref.code, detail: ref.detail }
      const st = mustBeFile(ref.abs)
      if (!st.ok) return { ok: false, code: st.code, detail: st.detail }
      if (!/\.pdf$/i.test(ref.name)) return { ok: false, code: 'bad_input', detail: 'only a PDF can get a searchable copy' }
      if (!searchableCopyAvailable()) return { ok: false, code: 'not_installed', detail: 'OCRmyPDF (ocrmypdf) is not installed on this machine; tell the owner exactly this' }
      const destName = freeFileName(ref.dirAbs, searchableName(ref.name, ctx.lang === 'en' ? 'en' : 'hu'))
      makeSearchableCopy(ref.abs, join(ref.dirAbs, destName)).catch(() => undefined)
      const relDir = asString(input.path).split('/').slice(0, -1).join('/')
      return {
        ok: true,
        data: {
          started: true, will_create: relDir ? `${relDir}/${destName}` : destName,
          note: 'it runs in the background; the copy appears in the same folder when ready (list the materials or the folder to see it)',
        },
      }
    }
    case 'doc.outline': case 'doc.addSection': case 'doc.updateSection': case 'doc.removeSection':
    case 'doc.addBlock': case 'doc.updateBlock': case 'doc.removeBlock': case 'doc.addClaim': case 'doc.removeClaim':
    case 'doc.proposeRewrite': case 'doc.check': case 'doc.annexes': case 'doc.addAnnex': case 'doc.updateAnnex': case 'doc.removeAnnex': case 'doc.annexSettings':
    case 'doc.deadlines': case 'doc.variants': case 'doc.createVariant': case 'doc.translateSection': case 'doc.backTranslate':
    case 'doc.glossary': case 'doc.addTerm': case 'doc.removeTerm': case 'doc.court': case 'doc.setCourt': case 'doc.proposeCourtRule': case 'doc.reopen': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required (open a work item first)' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      // Boss TG 10496: a FINALISED work item (status done) is locked for the assistant too; the owner has to say yes to a reopen first.
      if (name === 'doc.reopen') {
        const r = reopenWorkItem(item.id, { by: 'workbench-agent' })
        return r.ok ? { ok: true, data: { reopened: true, status: r.item.status } } : { ok: false, code: r.code, detail: 'this work item is not finalised, nothing to reopen' }
      }
      if (item.status === 'done' && FINAL_LOCKED_DOC_TOOLS.has(name)) {
        return { ok: false, code: 'item_finalised', detail: 'This work item is finalised and locked: do not edit it. Ask the owner: "This work item is finalised. Shall I reopen it?" and only after a yes call doc.reopen, then make the change.' }
      }
      const world = sourceWorldFor(project, item.id)
      const num = (v: unknown): number | undefined => (v === undefined || v === null || v === '' ? undefined : Number(v))
      const res = ((): { ok: true; data: unknown } | { ok: false; code: string; detail: string } => {
        switch (name) {
          case 'doc.outline': recheckPendingSources(item.id, world); return { ok: true, data: documentOutline(item.id) }
          case 'doc.deadlines': {
            const list = itemDeadlines(item.id, listWorkItemAssetsSynced(item.id))
            return {
              ok: true,
              data: {
                deadlines: list.map((d) => ({
                  kind: d.kind, topic: d.topic, date: d.date, time: d.time, counts_from: d.relative, file: d.path, page: d.page, quote: d.quote,
                  hard_to_read_page: d.low, added_as_todo: d.todo ? d.todo.due_date : null, not_relevant_by_owner: d.dismissed,
                })),
                note: 'Found by rules in the documents already read (materials of this work item). Say them with their source (file, page). A deadline that counts from delivery (counts_from) is NOT computed by you: ask the owner for the delivery date; Marveen proposes the day and the owner approves it with a click in the "Határidők és időpontok" box, which also makes the to-do (and from there the calendar entry). If a page is hard to read, tell the owner to check it in the document.',
              },
            }
          }
          case 'doc.variants': {
            const v = variantInfo(item.id)
            if (!v) return { ok: true, data: { is_language_version: false, language_versions: variantsSummary(item.id), note: 'This is an original. Make a language version with doc.createVariant {lang}.' } }
            const src = documentOutline(v.source_item_id)
            return {
              ok: true,
              data: {
                is_language_version: true, lang: v.lang, original: { id: v.source_item_id, title: v.source_title },
                sections: v.sections, original_sections_not_here_yet: v.new_in_source,
                original_outline: src.sections.map((s) => ({ id: s.id, title: s.title, status: s.status, blocks: s.blocks.map((b) => ({ kind: b.kind, text: b.text, claims: b.claims.map((c) => ({ id: c.id, text: c.text, strength: c.strength })) })) })),
                glossary: listGlossary(project.id, v.lang).map((g) => ({ id: g.id, term: g.term, translation: g.translation, note: g.note })),
                back_translations: backchecks(item.id).map((b) => ({ section: b.section_id, stale: b.stale })),
              },
            }
          }
          case 'doc.createVariant': {
            const r = createVariant(item, input.lang, 'workbench-agent')
            return r.ok ? { ok: true, data: { item_id: r.item.id, title: r.item.title, existing: r.existing, note: 'Now translate it section by section: doc.variants {id: item_id} shows the original outline to translate from, then doc.translateSection {id: item_id, source_section, title, blocks} for each section. Tell the owner the language version is a separate work item they can open.' } } : { ok: false, code: 'bad_input', detail: r.detail }
          }
          case 'doc.translateSection': { const r = translateSection(item.id, { source_section: input.source_section, title: input.title, blocks: input.blocks }, 'workbench-agent'); return r.ok ? { ok: true, data: r.result } : r }
          case 'doc.backTranslate': { const r = setBackTranslation(item.id, asString(input.section), input.text, 'workbench-agent'); return r.ok ? { ok: true, data: r.backcheck } : r }
          case 'doc.glossary': return { ok: true, data: { glossary: listGlossary(project.id, asString(input.lang).toLowerCase() || undefined) } }
          case 'doc.addTerm': { const r = addGlossaryTerm(project.id, { term: input.term, translation: input.translation, lang: input.lang, note: input.note }, 'workbench-agent'); return r.ok ? { ok: true, data: r.term } : r }
          case 'doc.removeTerm': { const r = removeGlossaryTerm(project.id, asString(input.term_id)); return r.ok ? { ok: true, data: r } : r }
          case 'doc.check': {
            recheckPendingSources(item.id, world)
            const fin = finalizationState(item)
            return {
              ok: true,
              data: {
                ...documentCheck(item.id, world.resolveFile),
                consistency: consistencyIssues(item.id).map((i) => ({ kind: i.kind, values: i.values, section: i.where, marked_intentional_by_owner: i.acked })),
                reviewed_by_owner: fin.reviewed,
                final: fin.final ? { label: fin.final.label, version_no: fin.final.version_no, file: fin.final.pdf_path, stale: fin.final.stale } : null,
                pdf: 'The owner makes the draft PDF (watermarked, any time) and the final PDF (after they opened and reviewed it and ticked that they take responsibility; the open points of this check never block it: the content points are in the to-do list of the work item, and a missing signature or annex only asks the owner for a "finalize anyway" tick) with the buttons of the Vázlat box. You can not finalize.',
              },
            }
          }
          case 'doc.annexes': return { ok: true, data: { annexes: listAnnexes(item.id, world.resolveFile), settings: docSettings(item.id), check: annexCheck(item.id, world.resolveFile) } }
          case 'doc.addAnnex': {
            // #716 (Boss TG 10015): only a file of the Life tree can be an annex; a file still inside the work item's own folder (Uploads, ...) is moved first by the owner ("Move to the Life tree").
            const annexProject = getProject(item.project_id)
            if (annexProject && annexNeedsLifeMove(annexProject, asString(input.path))) return { ok: false, code: 'not_in_life', detail: 'this file is still inside the work item folder, not in the Life tree: ask the owner to move it (Move to the Life tree); it can be attached as a linked annex only after that' }
            const r = addAnnex(item.id, { path: input.path, title: input.title, position: input.position }, world.resolveFile, 'workbench-agent'); if (r.ok) scheduleOutlineMirror(item.id); return r.ok ? { ok: true, data: r } : r
          }
          case 'doc.updateAnnex': { const r = updateAnnex(item.id, asString(input.annex), { title: input.title, position: input.position }); if (r.ok) scheduleOutlineMirror(item.id); return r.ok ? { ok: true, data: r } : r }
          case 'doc.removeAnnex': { const r = removeAnnex(item.id, asString(input.annex)); if (r.ok) scheduleOutlineMirror(item.id); return r.ok ? { ok: true, data: r } : r }
          case 'doc.court': {
            const st = itemCourtState(item.id)
            const f = listFinals(item.id)[0]
            // #806: a check of a final the document has changed since is about the old PDF, not about the text now.
            const finalStale = !!f && f.content_hash !== contentHash(item)
            const current = !!st.check && !!f && !finalStale && st.check.version_id === f.version_id && st.check.result.profile_id === st.profile_id
            return {
              ok: true,
              data: {
                profile: st.profile, choices: st.profiles.map((p) => ({ id: p.id, name: p.name.en, version: p.version, last_checked: p.last_checked, stale: p.stale })),
                last_check: st.check ? { ...st.check.result, for_current_final: current, for_current_rules: current && !!st.profile && st.check.result.version === st.profile.version } : null,
                document_changed_since_final: finalStale,
                machine_check_available: st.available,
                stale_after_days: st.max_age_days,
                open_rule_proposals: st.proposals.map((p) => ({ id: p.id, profile_id: p.profile_id, kind: p.kind, diff: p.diff })),
                profile_file_problem: st.file_error,
                skipped_profiles: st.skipped,
                note: 'The check runs on the finished files when the owner finalizes; the owner can re-run it with the "Újraellenőrzés" button. If document_changed_since_final is true, last_check is about the OLD final PDF: never present its findings as problems of the document now -- the next final is checked when the owner makes it. For a not searchable annex the owner can make a searchable copy with one click in the "Célbíróság" box (the annex list then points to it; finalize again). If the profile is stale, tell the owner when it was last checked and offer to look at the official source; after looking, record what you found with doc.proposeCourtRule. If profile_file_problem is set, tell the owner the profile file is broken and that the built-in profiles are used until it is fixed.',
              },
            }
          }
          case 'doc.setCourt': { const r = setItemProfile(item.id, input.profile); return r.ok ? { ok: true, data: { profile_id: r.profile_id } } : r }
          case 'doc.proposeCourtRule': {
            const r = proposeRule({
              profile_id: input.profile_id, name: input.name, unchanged: input.unchanged, version: input.version,
              reason: input.reason, checked_sources: input.checked_sources, work_item_id: item.id,
            })
            return r.ok ? { ok: true, data: { proposal: r.proposal, note: 'The owner sees it in the "Célbíróság" box of this work item and accepts or rejects it. Nothing changed yet.' } } : r
          }
          case 'doc.annexSettings': { const r = setDocSettings(item.id, { annex_scheme: input.scheme, annex_prefix: input.prefix, annex_mode: input.mode }); return r.ok ? { ok: true, data: r } : r }
          case 'doc.addSection': { const r = addSection(item.id, input.title, { position: num(input.position), status: input.status }); if (r.ok) scheduleOutlineMirror(item.id); return r.ok ? { ok: true, data: r.section } : r }
          case 'doc.updateSection': { const r = updateSection(item.id, asString(input.section), { title: input.title, status: input.status, position: input.position }); if (r.ok) scheduleOutlineMirror(item.id); return r.ok ? { ok: true, data: r.section } : r }
          case 'doc.removeSection': { const r = removeSection(item.id, asString(input.section)); if (r.ok) scheduleOutlineMirror(item.id); return r.ok ? { ok: true, data: r } : r }
          case 'doc.addBlock': { const r = addBlock(item.id, asString(input.section), { kind: input.kind, text: input.text, position: input.position, author: 'agent' }); if (r.ok) scheduleOutlineMirror(item.id); return r.ok ? { ok: true, data: r.block } : r }
          case 'doc.updateBlock': { const r = updateBlock(item.id, asString(input.block), { text: input.text, kind: input.kind, author: 'agent' }); if (r.ok) scheduleOutlineMirror(item.id); return r.ok ? { ok: true, data: r } : r }
          case 'doc.proposeRewrite': { const r = proposeRewrite(item.id, asString(input.block), { text: input.text, style: input.style }, 'workbench-agent'); return r.ok ? { ok: true, data: { ...r.rewrite, note: r.rewrite.would_drop.length ? 'These sourced claims would drop out on accept, because their text is not in the proposal verbatim. Keep them word for word and propose again, unless dropping them is intended.' : 'The owner sees the proposal in the outline and accepts or dismisses it.' } } : r }
          case 'doc.removeBlock': { const r = removeBlock(item.id, asString(input.block)); if (r.ok) scheduleOutlineMirror(item.id); return r.ok ? { ok: true, data: r } : r }
          case 'doc.addClaim': { const r = addClaim(item.id, asString(input.block), input.text, input.sources, world, 'workbench-agent'); return r.ok ? { ok: true, data: r.claim } : r }
          default: { const r = removeClaim(item.id, asString(input.claim)); return r.ok ? { ok: true, data: r } : r }
        }
      })()
      return res.ok ? { ok: true, data: res.data } : { ok: false, code: res.code, detail: res.detail }
    }
    case 'file.read': {
      const ref = readableFileRef(project, input.path)
      if (!ref.ok) return { ok: false, code: ref.code, detail: ref.detail }
      const st = mustBeFile(ref.abs)
      if (!st.ok) return { ok: false, code: st.code, detail: st.detail }
      // Honnan olvassunk: a lapozashoz byte-eltolas. Enelkul egy 8000
      // karakternel hosszabb fajl tobbi resze SOHA nem volt elerheto (valos
      // eset: 29k karakteres MD, csak az 1-5. fejezet jott vissza, a 6.-tol
      // semmi). A blokk vege a `nextOffset`, azzal kell ujra hivni.
      const start = Math.max(0, Math.floor(asNumber(input.offset)))
      // Csak a szukseges resz kerul memoriaba: egy tobb GB-os fajl egesze eddig
      // sem olvasodott be, csak a blokk.
      let text: string
      try {
        const cap = FILE_READ_MAX_CHARS * 4 + 4
        const remaining = Math.max(0, st.size - start)
        const buf = Buffer.alloc(Math.min(cap, remaining))
        const fd = openSync(ref.abs, 'r')
        let n = 0
        try { n = readSync(fd, buf, 0, buf.length, start) } finally { closeSync(fd) }
        text = buf.subarray(0, n).toString('utf-8')
        // Ha a blokk nem er a fajl vegeig, az utolso karakter lehet elvagott
        // tobb-bajtos UTF-8; a csonkot levagjuk, hogy a kovetkezo lapozas ott
        // folytassa, ahol egy ep karakter kezdodik.
        const reachedEof = start + n >= st.size
        if (!reachedEof && text.endsWith('\uFFFD')) text = text.replace(/\uFFFD+$/, '')
      } catch (e) {
        // SOSE talalgatjuk az okot: a tenyleges hibauzenet megy tovabb.
        return { ok: false, code: 'unreadable', detail: e instanceof Error ? e.message : String(e) }
      }
      // Egy blokkban legfeljebb ennyi karakter. A vegen ne vagjunk kette egy
      // surrogate-part (emoji), kulonben a byte-hossz elcsuszna.
      const capped = fitFilePage(text.length > FILE_READ_MAX_CHARS ? text.slice(0, FILE_READ_MAX_CHARS) : text)
      // A tenylegesen atadott szoveg byte-hossza mondja meg, hol folytassuk.
      const nextOffset = start + Buffer.byteLength(capped, 'utf-8')
      const hasMore = nextOffset < st.size
      return {
        ok: true,
        data: {
          path: asString(input.path),
          size: st.size,
          offset: start,
          truncated: hasMore,
          // A modell ebbol tudja, hogy VAN meg, es honnan folytassa a file.read-et.
          nextOffset: hasMore ? nextOffset : null,
          text: capped,
        },
      }
    }

    case 'workItem.open': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      return { ok: true, data: item }
    }

    case 'workItem.listVersions': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      const versions = listWorkItemVersions(item.id)
      return { ok: true, data: { count: versions.length, versions } }
    }

    case 'workItem.create': {
      // #717 (Boss TG 3759): "make this existing file a work item" = a plain item on the file where it lies; nothing is generated.
      const src = asString(input.source_path).trim().replace(/\\/g, '/').replace(/^\/+/, '')
      if (src) {
        const base = String(project.folder_path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        const abs = base && src.startsWith(base + '/') ? resolveLifePath(src) : null
        let isFile = false
        try { isFile = !!abs && statSync(abs).isFile() } catch { /* not there */ }
        if (!isFile) return { ok: false, code: 'bad_input', detail: 'source_path must be the Life-relative path of an existing file inside the project folder' }
        const name = src.slice(src.lastIndexOf('/') + 1)
        const made = createWorkItem({
          project_id: project.id,
          title: asString(input.title).trim() || name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || name,
          type: input.type,
          source_path: src,
          created_by: 'workbench-agent',
        })
        if (!made.ok) return { ok: false, code: made.code, detail: `the work item was not created: ${made.code}` }
        markPlainItem(made.item.id)
        return { ok: true, data: { item: getWorkItem(made.item.id) ?? made.item, version: made.version } }
      }
      const r = createWorkItem({
        project_id: project.id,
        title: input.title,
        type: input.type,
        created_by: 'workbench-agent',
      })
      if (!r.ok) return { ok: false, code: r.code, detail: `the work item was not created: ${r.code}` }
      try { ensureWorkItemFolder(r.item) } catch { /* the folder is made with the first file instead */ }
      return { ok: true, data: { item: getWorkItem(r.item.id) ?? r.item, version: r.version } }
    }

    case 'workItem.fromTemplate': {
      const r = createFromTemplate(project, input.template, { title: input.title, lang: ctx.lang, created_by: 'workbench-agent', platform: input.platform, source: 'agent' })
      if (!r.ok) {
        const known = WORKBENCH_TEMPLATES.map((t) => t.id).join(', ')
        return { ok: false, code: r.code, detail: r.code === 'template_not_found' ? `no such template; use one of: ${known}` : `the work item was not created: ${r.detail ?? r.code}` }
      }
      return { ok: true, data: { item: r.item, version: r.version, parts: r.parts.map((p) => ({ id: p.id, text: p.text })), ...(r.canvas === undefined ? {} : { canvas: r.canvas }) } }
    }

    case 'workItem.toDocument': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      const r = convertWorkItemToDocument(item.id)
      if (!r.ok) return { ok: false, code: r.code, detail: r.code === 'convert_item_done' ? 'the item is finalized; the owner has to reopen it first' : 'only a mixed or note item without its own file can become a document' }
      return { ok: true, data: { item: r.item } }
    }

    case 'workItem.update': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      const title = input.title === undefined ? null : asString(input.title)
      const status = input.status === undefined ? null : asString(input.status)
      if (title !== null && !title) return { ok: false, code: 'title_required', detail: 'the title cannot be empty' }
      if (status !== null && !isWorkItemStatus(status)) return { ok: false, code: 'bad_status', detail: 'unknown work item status' }
      if (title === null && status === null) return { ok: false, code: 'bad_input', detail: 'nothing to change' }
      ensureWorkbenchTables()
      const now = Math.floor(Date.now() / 1000)
      getDb().prepare(
        'UPDATE work_items SET title = COALESCE(?, title), status = COALESCE(?, status), updated_at = ? WHERE id = ?',
      ).run(title, status, now, item.id)
      // #478: a munkadarab neve FUGGETLEN a mappajatol -- az atnevezes NEM nevezi
      // at a mappat (sem a UI-vegponton, sem itt az Agent-nel). A mappa nevet a
      // mappa sajat atnevezese valtoztatja (a folderek fuggetlen nevu csoportok).
      const renamedTitle = title !== null && title !== item.title
      const updated = getWorkItem(item.id) as WorkItemRow
      return { ok: true, data: renamedTitle ? { ...updated, folder_rename: { ok: true, renamed: false, reason: 'independent' } } : updated }
    }

    case 'workItem.listAssets': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      const assets = listWorkItemAssetsSynced(item.id)
      return {
        ok: true,
        data: {
          folder: item.folder ?? null,
          count: assets.length,
          note: assets.length ? '' : 'this work item exists and has no attached materials yet',
          assets: assets.map((a) => ({
            path: a.project_path || a.path, name: a.name, support: a.support,
            bytes: a.bytes, present: a.present, shared: a.shared,
          })),
        },
      }
    }
    case 'project.listShared': {
      const r = listSharedFiles(project)
      return {
        ok: true,
        data: {
          folder: r.folder,
          count: r.files.length,
          note: r.folder ? (r.files.length ? '' : 'the shared folder exists but it is empty') : 'this project has no shared materials yet',
          files: r.files.map((f) => ({ path: f.project_path || f.path, name: f.name, support: f.support, bytes: f.bytes, used_by: f.used_by })),
        },
      }
    }
    case 'workItem.linkShared': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      const r = linkSharedAsset(item, input.path, 'workbench-agent')
      if (!r.ok) {
        const detail = r.code === 'not_shared' ? 'this file is not in the shared materials of the project (see project.listShared)'
          : r.code === 'no_shared_folder' ? 'this project has no shared materials yet'
          : r.code
        return { ok: false, code: r.code === 'not_found' ? 'not_found' : 'bad_input', detail }
      }
      return { ok: true, data: { linked: r.asset.project_path || r.asset.path, already: r.already } }
    }
    case 'workItem.listParts': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      const parts = listWorkItemParts(item.id)
      return {
        ok: true,
        data: {
          count: parts.length,
          // Ures lista != hiba: kimondjuk, hogy a munkadarab LATSZIK es ures.
          // #792: a document-page item's text is not in the parts: say where it is instead of "no parts yet".
          note: hasDocModel(item.id) ? 'this work item is written on the document page: its text is in doc.outline, not in the parts'
            : parts.length ? '' : 'this work item exists and has no parts yet',
          parts: parts.map((p) => ({
            id: p.id, position: p.position, kind: p.kind,
            text: p.text, path: p.asset_path, caption: p.caption,
          })),
        },
      }
    }

    case 'workItem.addPart': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      const kind = asString(input.kind) || (asString(input.path) ? 'image' : 'text')
      let assetPath = ''
      if (kind === 'image') {
        // A kep a PROJEKT mappajabol jon -- a meglevo, projektmappan beluli
        // ellenorzesen at. Kitalalt ut nem kerulhet be a munkadarabba.
        if (!asString(input.path)) return { ok: false, code: 'bad_input', detail: 'path is required for an image part' }
        const ref = projectFileRef(project, input.path)
        if (!ref.ok) return { ok: false, code: ref.code, detail: ref.detail }
        const st = mustBeFile(ref.abs)
        if (!st.ok) return { ok: false, code: st.code, detail: st.detail }
        assetPath = ref.rel
      }
      // #792: a document on the document page keeps its text in the page (sections + blocks), not in the parts: a part was
      // "added" yet never showed on the page nor in its PDF. The piece goes onto the page instead, at its end.
      // A document with no file of its own opens on the (empty) document page too (web: docTabsHtml): a part is invisible there.
      if (hasDocModel(item.id) || (item.type === 'document' && !item.source_path)) {
        if (kind !== 'text' && kind !== 'image') return { ok: false, code: 'bad_input', detail: 'kind must be text or image' }
        if (kind === 'image' && !imageBlockPathOk(assetPath)) {
          return { ok: false, code: 'bad_input', detail: 'this picture format cannot stand on the document page (jpg, png, gif or webp)' }
        }
        let section = listSections(item.id).slice(-1)[0]
        if (!section) {
          const made = addSection(item.id, PLACEHOLDER_SECTION_TITLES[ctx.lang === 'en' ? 1 : 0])
          if (!made.ok) return { ok: false, code: made.code, detail: made.detail }
          section = made.section
        }
        const pieces: { kind: string; text: unknown }[] = kind === 'image' ? [{ kind: 'image', text: assetPath }] : [{ kind: 'paragraph', text: input.text }]
        if (kind === 'image' && asString(input.caption)) pieces.push({ kind: 'paragraph', text: input.caption })
        const blocks: unknown[] = []
        for (const piece of pieces) {
          const b = addBlock(item.id, section.id, { kind: piece.kind, text: piece.text, author: 'agent' })
          if (!b.ok) return { ok: false, code: b.code, detail: `the ${piece.kind} was not added to the document page: ${b.detail}` }
          blocks.push(b.block)
        }
        scheduleOutlineMirror(item.id)
        return {
          ok: true,
          data: {
            on_document_page: true, section: section.id, blocks,
            note: 'This work item is written on the document page, so the piece was added there as a block at the end of the last section (it shows on the page and in its PDF). Next time use doc.outline / doc.addBlock to put it where it belongs.',
          },
        }
      }
      const r = addWorkItemPart({
        work_item_id: item.id,
        kind,
        text: input.text,
        asset_path: assetPath,
        caption: input.caption,
        created_by: 'workbench-agent',
      })
      if (!r.ok) return { ok: false, code: r.code, detail: `the part was not added: ${r.code}` }
      return { ok: true, data: { part: r.part, count: listWorkItemParts(item.id).length } }
    }

    case 'context.append':
    case 'context.rewrite': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      if (typeof input.text !== 'string' || !input.text.trim()) return { ok: false, code: 'bad_input', detail: 'text is required' }
      let r
      if (name === 'context.append') {
        if (!isContextSection(input.section)) return { ok: false, code: 'bad_input', detail: 'section must be task, info, decisions, open or log' }
        r = appendItemContext(item, project, input.section, input.text)
      } else {
        r = rewriteItemContext(item, project, input.text)
      }
      if (!r.ok) return { ok: false, code: r.code, detail: `the context file was not changed: ${r.code}` }
      return { ok: true, data: { file: r.rel, note: 'saved in the context file next to the work item' } }
    }

    case 'context.send': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      const pick = (k: string): string | undefined => (typeof input[k] === 'string' ? (input[k] as string) : undefined)
      const patch = { name: pick('name'), email: pick('email'), postal: pick('postal'), subject: pick('subject'), body: pick('body'), lang: pick('lang') }
      if (!patch.name && !patch.email && !patch.postal && !patch.subject && !patch.body) return { ok: false, code: 'bad_input', detail: 'give at least one of name, email, postal, subject, body' }
      const r = setSendDetails(item, project, patch)
      if (!r.ok) return { ok: false, code: r.code, detail: `the sending details were not saved: ${r.code}` }
      return { ok: true, data: { file: r.rel, note: 'saved in the "Sending details" block at the top of the context file' } }
    }

    case 'workItem.writeText': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      if (typeof input.text !== 'string') return { ok: false, code: 'bad_input', detail: 'text is required (the whole new content of the file)' }
      const p = buildPreview(item.id)
      if (!p.available || p.kind !== 'text' || !p.rel) {
        return { ok: false, code: 'no_text_file', detail: 'this work item has no md or txt file of its own; add the text as a part (workItem.addPart) instead' }
      }
      const r = saveTextSourceAsNewVersion(item, project, p.rel, input.text, { created_by: 'workbench-agent' })
      if (!r.ok) return { ok: false, code: r.code, detail: r.detail || `the text was not saved: ${r.code}` }
      return { ok: true, data: { name: r.file.name, version: r.version.version_no, note: 'saved as a new version; the owner sees it in the preview' } }
    }

    case 'file.preview': {
      const ref = projectFileRef(project, input.path)
      if (!ref.ok) return { ok: false, code: ref.code, detail: ref.detail }
      const st = mustBeFile(ref.abs)
      if (!st.ok) return { ok: false, code: st.code, detail: st.detail }
      const k = fileKind(ref.name)
      return {
        ok: true,
        data: {
          path: ref.rel, size: st.size, kind: k.kind, mime: k.mime, previewable: k.previewable,
          // A "nem" is valasz, es megmondja MIERT nem -- nem ures mezo.
          note: k.previewable ? '' : 'the browser cannot show this file type on its own; it can only be downloaded or converted',
        },
      }
    }

    case 'file.write': {
      const rel = asString(input.path)
      if (!rel) return { ok: false, code: 'bad_input', detail: 'path is required' }
      // A linked document's path is not a file name: nothing may be written "as" it (see projectFileRef).
      if (isLinkedDocPath(rel)) return { ok: false, code: 'linked_read_only', detail: 'this is a linked document of the owner\'s archive: it can be read, but not written from the project' }
      const segments = rel.split('/').filter(Boolean)
      const wanted = segments.pop() || ''
      if (!safeFileName(wanted)) return { ok: false, code: 'bad_name', detail: 'this file name cannot be used' }
      // A meglevo iro fuggveny: SOSE ir felul, foglalt nevnel `nev (2).ext`.
      const out = writeProjectFile(project, segments.join('/'), wanted, Buffer.from(String(input.text ?? ''), 'utf-8'))
      if (!out.ok) return { ok: false, code: out.code, detail: out.message || folderStateDetail(out.code) }
      return {
        ok: true,
        data: {
          path: out.rel, name: out.name, bytes: out.bytes, renamed: out.renamed,
          // A nev-valtast KI KELL MONDANI, kulonben a modell a kert nevrol beszelne tovabb.
          note: out.renamed ? `the name was taken, so the file was saved as ${out.name}` : '',
        },
      }
    }

    case 'file.copy': {
      const from = projectFileRef(project, input.path)
      if (!from.ok) return { ok: false, code: from.code, detail: from.detail }
      const st = mustBeFile(from.abs)
      if (!st.ok) return { ok: false, code: st.code, detail: st.detail }
      const toRel = asString(input.to)
      if (!toRel) return { ok: false, code: 'bad_input', detail: 'to is required (the target file path)' }
      const toSegments = toRel.split('/').filter(Boolean)
      const toName = toSegments.pop() || ''
      if (!safeFileName(toName)) return { ok: false, code: 'bad_name', detail: 'this target file name cannot be used' }
      let bytes: Buffer
      try {
        bytes = readFileSync(from.abs)
      } catch (e) {
        return { ok: false, code: 'unreadable', detail: e instanceof Error ? e.message : String(e) }
      }
      const out = writeProjectFile(project, toSegments.join('/'), toName, bytes)
      if (!out.ok) return { ok: false, code: out.code, detail: out.message || folderStateDetail(out.code) }
      return {
        ok: true,
        data: {
          from: from.rel, path: out.rel, name: out.name, bytes: out.bytes, renamed: out.renamed,
          note: out.renamed ? `the name was taken, so the copy was saved as ${out.name}` : '',
        },
      }
    }

    case 'file.move': {
      const from = projectFileRef(project, input.path)
      if (!from.ok) return { ok: false, code: from.code, detail: from.detail }
      const st = mustBeFile(from.abs)
      if (!st.ok) return { ok: false, code: st.code, detail: st.detail }
      // A CEL is a projektmappan belul kell legyen -- ezt ugyanaz a hatar dönti el.
      const target = projectFileTarget(project, asString(input.to))
      if (!target.ok) return { ok: false, code: target.code, detail: folderStateDetail(target.code) }
      const r = moveLife(from.rel, target.dirRel, ctx.lang)
      if (!r.ok) return { ok: false, code: r.code || 'move_failed', detail: r.message }
      return { ok: true, data: { from: from.rel, path: r.rel, note: r.notice || '' } }
    }

    case 'file.rename': {
      const from = projectFileRef(project, input.path)
      if (!from.ok) return { ok: false, code: from.code, detail: from.detail }
      const st = mustBeFile(from.abs)
      if (!st.ok) return { ok: false, code: st.code, detail: st.detail }
      const newName = asString(input.name)
      if (!newName) return { ok: false, code: 'bad_input', detail: 'name is required' }
      if (!safeFileName(newName)) return { ok: false, code: 'bad_name', detail: 'this file name cannot be used' }
      const r = renameLife(from.rel, newName, ctx.lang)
      if (!r.ok) return { ok: false, code: r.code || 'rename_failed', detail: r.message }
      return { ok: true, data: { from: from.rel, path: r.rel, note: r.notice || '' } }
    }

    case 'file.delete': {
      const from = projectFileRef(project, input.path)
      if (!from.ok) return { ok: false, code: from.code, detail: from.detail }
      const st = mustBeFile(from.abs)
      if (!st.ok) return { ok: false, code: st.code, detail: st.detail }
      // NEM torles: a Raktar Kukajaba kerul, ahonnan a tulajdonos visszaveheti.
      const r = trashLife(from.rel, ctx.lang)
      if (!r.ok) return { ok: false, code: r.code || 'trash_failed', detail: r.message }
      return { ok: true, data: { from: from.rel, path: r.rel, trashed: true, note: 'the file was moved to the Trash, not erased' } }
    }

    case 'project.listWorkItems': {
      const items = listWorkItems(project.id)
      return {
        ok: true,
        data: {
          count: items.length,
          // Ures lista != hiba: a projekt LATSZIK es nincs benne munkadarab.
          note: items.length ? '' : 'this project exists and has no work items yet',
          items: items.map((i) => ({ id: i.id, title: i.title, type: i.type, status: i.status, version: i.current_version_id })),
        },
      }
    }

    // GRAFIKA (9. fazis, spec 9): a rajz STRUKTURALT -- az objektumoknak stabil
    // ID-juk van, ezert az agent nevvel hivatkozhat rajuk, es nem kell ujra
    // felrajzolnia az egeszet egy apro modositas miatt.
    case 'canvas.get': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      const r = readCanvas(item.id)
      // A "nem latok oda" NEM valik "ures rajz"-za: a hibakod es a rendszer
      // sajat uzenete megy vissza, hogy a modell ne talalgasson helyette.
      if (!r.ok) return { ok: false, code: r.code, detail: r.detail || r.code }
      return {
        ok: true,
        data: {
          canvas: r.doc, exists: r.exists, summary: canvasSummary(r.doc),
          version: r.version_no, unsaved_since_version: !!r.draft?.since_version,
          // K-2.8: a platformmeretek (a {op:"resize", platform} ezeket ismeri),
          // es a mostani mereten ervenyes biztonsagi zona (K-2.10).
          platforms: listCanvasPlatforms().platforms.map((p) => ({ id: p.id, name: p.label.en, width: p.width, height: p.height, safe_zone: p.safe })),
          safe_zone: platformForSize(r.doc.width, r.doc.height)?.safe ?? null,
          note: r.exists ? '' : 'there is no drawing yet on this work item; this is an empty canvas to start from',
        },
      }
    }

    case 'canvas.edit': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      const current = readCanvas(item.id)
      if (!current.ok) return { ok: false, code: current.code, detail: current.detail || current.code }
      const applied = applyCanvasOps(current.doc, input.ops, { platform: canvasPlatform })
      if (!applied.ok) return { ok: false, code: applied.code, detail: applied.detail }
      // A munkapeldanyba megy (K-2.2), verzio NELKUL; a tulajdonos egy kerese
      // egy visszavonhato lepes (K-2.1), es NAGY valtozas elott a verziozatlan
      // munka verziot kap (K-2.3).
      const saved = commitCanvasChange(item, applied.doc, {
        source: 'agent', grp: ctx.turnId ? `agent:${ctx.turnId}` : null, label: canvasOpsLabel(input.ops),
        actor: 'workbench-agent', name: current.name, versionBeforeBig: true,
      })
      if (!saved.ok) return { ok: false, code: saved.code, detail: saved.detail || folderStateDetail(saved.code) }
      const notes: string[] = []
      if (saved.versioned) notes.push(`this was a big change, so the unsaved work before it was first kept as version ${saved.versioned.version_no}`)
      if (saved.created) {
        notes.push(saved.created.renamed
          ? `the drawing was created as a new version; the file name was taken, so it was written as ${saved.created.name}`
          : 'the drawing was created as a new version')
      } else {
        notes.push('saved to the working copy (no new version); the owner can undo this whole request in one step. Make a version with workItem.createVersion only when the owner asks for it or the work reached a milestone')
      }
      return {
        ok: true,
        data: {
          canvas: applied.doc, applied: applied.applied, summary: canvasSummary(applied.doc),
          path: saved.created ? saved.created.rel : current.rel,
          version: saved.created ? saved.created.version.version_no : current.version_no,
          unsaved_since_version: !!saved.draft?.since_version,
          note: notes.join('; '),
        },
      }
    }

    case 'workItem.createVersion': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      // Rajznal a latott allapot a munkapeldanyban all: az lesz a verzio.
      const flushed = flushCanvasDraft(item, { reason: 'agent', actor: 'workbench-agent', label: input.label })
      if (flushed) {
        if (!flushed.ok) return { ok: false, code: flushed.code, detail: flushed.detail || `the version was not created: ${flushed.code}` }
        return { ok: true, data: { version: flushed.version, versions: listWorkItemVersionsView(item.id).length } }
      }
      const r = createWorkItemVersion(item.id, { created_by: 'workbench-agent' })
      if (!r.ok) return { ok: false, code: r.code, detail: `the version was not created: ${r.code}` }
      return { ok: true, data: { version: r.version, versions: listWorkItemVersionsView(item.id).length } }
    }

    case 'workItem.restoreVersion': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      const versionId = asString(input.version)
      if (!versionId) return { ok: false, code: 'bad_input', detail: 'version is required' }
      const r = restoreWorkItemVersion(versionId, { created_by: 'workbench-agent', work_item_id: item.id })
      if (!r.ok) return { ok: false, code: r.code, detail: `the version was not restored: ${r.code}` }
      return {
        ok: true,
        data: {
          version: r.version,
          note: 'the restore wrote a NEW version; the earlier version and the later ones are all kept',
        },
      }
    }

    case 'workItem.compareVersions': {
      const id = asString(input.id) || ctx.workItemId || ''
      if (!id) return { ok: false, code: 'bad_input', detail: 'id is required' }
      const item = getWorkItem(id)
      if (!item || item.project_id !== project.id) {
        return { ok: false, code: 'not_found', detail: 'no work item with this id in this project' }
      }
      const known = listWorkItemVersionsView(item.id)
      const fromId = asString(input.from)
      const toId = asString(input.to)
      if (!fromId || !toId) return { ok: false, code: 'bad_input', detail: 'from and to are required (two version ids)' }
      const fromV = known.find((v) => v.id === fromId)
      const toV = known.find((v) => v.id === toId)
      // KULON mondjuk meg, MELYIK nem talalhato -- a "nem talalom" onmagaban semmit nem er.
      if (!fromV) return { ok: false, code: 'version_not_found', detail: `no version ${fromId} on this work item` }
      if (!toV) return { ok: false, code: 'version_not_found', detail: `no version ${toId} on this work item` }
      const snapshot = (v: { id: string }) => listWorkItemParts(item.id, v.id === item.current_version_id ? null : v.id)
      const a = snapshot(fromV)
      const b = snapshot(toV)
      const sig = (p: { kind: string; text: string | null; asset_path: string | null; caption: string | null }) =>
        `${p.kind}|${p.text || ''}|${p.asset_path || ''}|${p.caption || ''}`
      // #406 bugkereses 9.: MULTISET-kulonbseg. Halmazkent egy [A, A] -> [A]
      // valtozas "semmi nem valtozott" lett; itt darabra szamolunk.
      const minus = <T extends Parameters<typeof sig>[0]>(from: T[], other: T[]): T[] => {
        const left = new Map<string, number>()
        for (const p of other) left.set(sig(p), (left.get(sig(p)) || 0) + 1)
        return from.filter((p) => {
          const k = sig(p)
          const n = left.get(k) || 0
          if (n > 0) { left.set(k, n - 1); return false }
          return true
        })
      }
      const added = minus(b, a)
      const removed = minus(a, b)
      return {
        ok: true,
        data: {
          from: { id: fromV.id, version_no: fromV.version_no, parts: a.length },
          to: { id: toV.id, version_no: toV.version_no, parts: b.length },
          added: added.map((p) => ({ kind: p.kind, text: p.text, path: p.asset_path, caption: p.caption })),
          removed: removed.map((p) => ({ kind: p.kind, text: p.text, path: p.asset_path, caption: p.caption })),
          // Ket azonos verzio nem hiba: kimondjuk, hogy NINCS kulonbseg.
          note: added.length || removed.length ? '' : 'the two versions hold exactly the same parts',
        },
      }
    }

    case 'kanban.create': {
      const title = asString(input.title)
      if (!title) return { ok: false, code: 'bad_input', detail: 'title is required' }
      // A KARTYA MINDIG EHHEZ A PROJEKTHEZ KOTODIK (Boss, 2026-09-21: "ha az
      // agenttol kanban kartyat kerunk egy projekt Munkapad-feluleten, a
      // kartyat MINDIG az ADOTT projekthez kell kotni"). Amit a modell a
      // `project` mezobe irna, azt szandekosan NEM vesszuk figyelembe.
      const out = createCardWithRules({
        title,
        description: asString(input.description) || undefined,
        priority: asString(input.priority) || undefined,
        status: 'planned',
        project: project.id,
        // #403: a modell altal adott cimke(k) -- id vagy nev. Ha nem ad, a
        // createCardWithRules a projekt alapertelmezett cimkejet veszi; ha
        // az sincs, label_error jon a valaszthato cimkek listajaval, es a
        // modell abbol valaszt. Beegetett cimke vagy "a leggyakoribb a
        // projektben" talalgatas NINCS: egy projektben vegyes cimkek allnak.
        labels: labelsInput(input.labels ?? input.label ?? input.tags),
        related: input.related,
        separate_project: input.separate_project,
      })
      if (!out.ok) {
        return {
          ok: false,
          code: out.code,
          detail: out.code === 'related_required'
            ? `${out.error} Candidates: ${out.similar.map((c) => `${c.id} (${c.title})`).join('; ')}`
            : out.error,
        }
      }
      return { ok: true, data: { id: out.id, project: project.id, projectName: project.name, labels: out.labels, linked: out.linked } }
    }

    // #404 H5: a projekt tobbi feluleve (Otletlada, Kutatas, meglevo kartyak).
    case 'idea.list': return ideaList(project)
    case 'idea.create': return ideaCreate(project, input)
    case 'research.save': return researchSave(project, input, ctx.workItemId)
    case 'research.list': return researchList(project, asString(input.id) || ctx.workItemId || '')
    case 'research.read': return researchRead(project, input)
    case 'workmode.propose': return workmodePropose(project, input, ctx.workItemId)
    case 'kanban.comment': return kanbanComment(project, input, ctx.actor || MAIN_AGENT_ID)
    case 'kanban.relate': return kanbanRelate(project, input)
    case 'brand.get': return brandGet(project)
    case 'brand.check': return brandCheck(project, asString(input.id) || ctx.workItemId || '')
    case 'brand.useTemplate': return brandUseTemplate(project, input)
    case 'timeline.get': return timelineGet(project, ctx, input)
    case 'deck.get': return deckGet(project, ctx, input)
    case 'deck.edit': return deckEdit(project, ctx, input)
    case 'decision.list': return decisionList(project)
    case 'decision.record': return decisionRecord(project, input)
    case 'workItem.addTodo': return todoAdd(project, input)

    default:
      return { ok: false, code: 'tool_unknown', detail: `there is no tool named ${name}` }
  }
}

/** A modell cimke-bemenete (lista, egyetlen szoveg, vagy vesszovel elvalasztott
 *  szoveg) -> tiszta lista. Ures -> undefined (a szerver dont a projekt-alapbol). */
export function labelsInput(v: unknown): string[] | undefined {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []
  const out = raw.map((x) => String(x ?? '').trim()).filter(Boolean)
  return out.length ? out : undefined
}

/** A projekt munkadarabjai -- a kontextus-epito hasznalja (nem tool). */
export function workItemsOf(projectId: string): WorkItemRow[] {
  return listWorkItems(projectId)
}
