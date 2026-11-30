/**
 * DOKUMENTUMMODELL ES FORRASRENDSZER (kanban #441, v4 spec 1/A, K-1.7 ... K-1.16, K-1.22).
 *
 * Egy hivatalos dokumentum (beadvany, level) EGY szerkezetben all (K-1.15):
 * fejezetek (cim + allapot) es bennuk blokkok (bekezdes, felsorolas,
 * tablazat, labjegyzet, alairasblokk). Ezt szerkeszti az agent ES a
 * tulajdonos is (K-1.16) -- ugyanazokkal a muveletekkel.
 *
 * A TENYALLITASOK (claim) egy blokk szovegenek szo szerinti reszei, es
 * mindegyikhez egy vagy tobb FORRAS tartozik (K-1.7), negy fajtaban:
 *
 *   1. document -- feltoltott irat: fajl + oldal + szo szerinti idezet. A
 *                  program ellenorzi (K-1.12), nem az agent onbevallasa.
 *   2. owner    -- a tulajdonos kozlese: a chatuzenet szovege es ideje. NEM
 *                  igazolt teny (K-1.9): csak a tulajdonos allitasonkenti,
 *                  kifejezett megerositesevel kerulhet a vegleges iratba, es
 *                  ezt csak a tulajdonos kattintasa adhatja meg, agent nem.
 *   3. official -- kulso hivatalos forras (jogszabaly, itelet): pontos
 *                  hivatkozas + cim + idezet. Amig nincs a hivatalos
 *                  forrasban ellenorizve, "Ellenorizetlen hivatkozas" (K-1.11).
 *   4. inference-- a Marvin kovetkeztetese: melyik allitasokra epul. TENYT NEM
 *                  IGAZOL (K-1.8), csak erveles lehet.
 *
 * Az allitas ereje a legerosebb IGAZOLT forrase (K-1.7). A veglegesites
 * elotti ellenorzes (`documentCheck`, K-1.22) ebbol szamol.
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolveLifePath } from './life-explorer.js'
import { getDb } from './db.js'
import { verifyQuote, normalizeForMatch, bestFuzzyMatch } from './workbench-docread.js'
import { annexCheck, annexTitleIssuesAuto, type FileResolver } from './workbench-docannex.js'
import { consistencyIssues } from './workbench-doccheck.js'
import { variantCheckItems } from './workbench-doclang.js'
import { SIGNATURE_TERMS } from './workbench-signatures.js'
import { blockText } from './workbench-blanklines.js'
import { letterHeadMissing, letterSpacingMissing, enforceRecipientWindow } from './workbench-letterhead.js'
import { applyTickedTodos, needsOverride } from './workbench-check-todos.js'
import { isBlockAlign, parsePfmt, pfmtToStored, richMatches, richToPlain, sanitizePfmt, sanitizeRich, type ParaFmt } from './workbench-docrich.js'

export const SECTION_STATUSES = ['todo', 'in_progress', 'done'] as const
export type SectionStatus = typeof SECTION_STATUSES[number]
export const BLOCK_KINDS = ['paragraph', 'list', 'table', 'footnote', 'signature', 'image'] as const
export type BlockKind = typeof BLOCK_KINDS[number]

/** Picture formats an `image` block can hold (the ones LibreOffice embeds in the PDF / Word copy). */
export const DOC_IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp'])

/**
 * An `image` block's text is the picture's path under the Marveen folder (the same
 * `rel` the Uploads panel shows, Boss TG 2901). It must be a plain relative path to a
 * picture file: no `..`, no absolute path, a picture extension.
 */
export function imageBlockPathOk(text: string): boolean {
  const t = imageBlockParts(text).path.replace(/\\/g, '/')
  if (!t || t.startsWith('/') || /^[a-z]:/i.test(t) || t.split('/').some((x) => x === '..' || x === '.')) return false
  const ext = (t.split('.').pop() || '').toLowerCase()
  return DOC_IMAGE_EXT.has(ext)
}
/**
 * #508 (Boss TG 2920): a picture on the page can be resized and moved left/right. Kept in the block's own text
 * as a suffix after the path: `<path>#w=<10..100>&a=<l|c|r>` (width in percent of the text width, alignment).
 * No suffix: the old behaviour (natural size up to the text width, centred).
 */
export function imageBlockParts(text: string): { path: string; width: number | null; align: 'l' | 'c' | 'r'; x: number | null; y: number | null; over: boolean } {
  const t = String(text || '')
  const m = /^([\s\S]*)#w=(\d{1,3})(?:&a=([lcr]))?(?:&x=(\d{1,3}(?:\.\d)?)&y=(\d{1,3}(?:\.\d)?))?(&o=1)?$/.exec(t)
  if (!m) return { path: t, width: null, align: 'c', x: null, y: null, over: false }
  const width = Math.max(10, Math.min(100, Number(m[2])))
  const align = (m[3] as 'l' | 'c' | 'r') || 'c'
  // #566: `&o=1` -- the picture lies OVER the text: it takes no room and pushes nothing; x / y are the offset from the
  // paragraph it is anchored at (the block's own place in the text), in percent of the text width.
  if (m[6]) {
    const x = m[4] === undefined ? 0 : Math.max(0, Math.min(OVER_X_MAX, 100 - width, Number(m[4])))
    const y = m[5] === undefined ? 0 : Math.max(0, Math.min(OVER_Y_MAX, Number(m[5])))
    return { path: m[1] as string, width, align, x, y, over: true }
  }
  return { path: m[1] as string, width, align, ...freePlace(m[4], m[5], width), over: false }
}

/**
 * #521 (the owner, TG 8337 / TG 8451: "kepek, tablazat, barmi" must go anywhere on the page): a picture or a table can
 * be PLACED FREELY -- `&x=<0..90>&y=<0..150>` after the size: the distance from the left edge of the text and the empty
 * space above it, both in percent of the text WIDTH (one unit for both, so the editor and the PDF scale alike).
 * It stays in the text flow: a page break moves it like any block, it never covers text and never leaves the page.
 * `x` is cut so that the element still fits beside it. No `&x=`: the old left / centre / right behaviour.
 */
export const FREE_X_MAX = 90
/** #566: the range of a picture that lies over the text (x across the text width, y below its anchor paragraph). */
export const OVER_X_MAX = 100
export const OVER_Y_MAX = 300
export const FREE_Y_MAX = 150
function freePlace(rawX: string | undefined, rawY: string | undefined, width: number): { x: number | null; y: number | null } {
  if (rawX === undefined || rawY === undefined) return { x: null, y: null }
  return { x: Math.max(0, Math.min(FREE_X_MAX, 100 - width, Number(rawX))), y: Math.max(0, Math.min(FREE_Y_MAX, Number(rawY))) }
}

/**
 * A table block can carry a width and an alignment like a picture does (#508, Boss TG 2995/2998): its text then ends
 * with one extra line `#w=<10..100>&a=<l|c|r>`. A table narrower than the page and aligned left or right lets the text
 * run beside it. No such line: the old behaviour (the whole text width).
 * #590 (Boss, TG 9007: "az Excelnel is ugyanazt, mint a fotonal"): a table takes the picture's second mode too --
 * `&x=..&y=..&o=1` after the size: it lies OVER the text, takes no room, x / y from the paragraph it is anchored at.
 */
export function tableBlockParts(text: string): { text: string; width: number | null; align: 'l' | 'c' | 'r'; x: number | null; y: number | null; over: boolean } {
  const t = String(text || '')
  const m = /^([\s\S]*?)\n#w=(\d{1,3})(?:&a=([lcr]))?(?:&x=(\d{1,3}(?:\.\d)?)&y=(\d{1,3}(?:\.\d)?))?(&o=1)?\s*$/.exec(t)
  if (!m) return { text: t, width: null, align: 'c', x: null, y: null, over: false }
  const width = Math.max(10, Math.min(100, Number(m[2])))
  const align = (m[3] as 'l' | 'c' | 'r') || 'c'
  if (m[6]) {
    const x = m[4] === undefined ? 0 : Math.max(0, Math.min(OVER_X_MAX, 100 - width, Number(m[4])))
    const y = m[5] === undefined ? 0 : Math.max(0, Math.min(OVER_Y_MAX, Number(m[5])))
    return { text: m[1] as string, width, align, x, y, over: true }
  }
  return { text: m[1] as string, width, align, ...freePlace(m[4], m[5], width), over: false }
}

export const SOURCE_KINDS = ['document', 'owner', 'official', 'inference'] as const
export type SourceKind = typeof SOURCE_KINDS[number]

export const SECTION_TITLE_MAX = 200

/**
 * #565 (Boss TG 8971: "ures sorokat nem tur meg a lapon"): an EMPTY LINE the owner put on the page with Enter is a
 * paragraph of its own and must stay where it is -- on the page, in the preview, in the PDF and the Word file. A block's
 * text is never empty in the model (every reader relies on that), so an empty line is stored as this one invisible
 * character (a zero-width space: `trim()` keeps it). Nothing prints for it; it only holds the line.
 */
export const BLANK_LINE = '\u200B'
export function isBlankLine(text: unknown): boolean {
  const t = String(text ?? '')
  return t.length > 0 && t.replace(/\u200B/g, '').trim() === ''
}

/**
 * #534 (Boss TG 8882): a new document is an EMPTY page -- the chapter is the owner's decision (a real Heading 1), not the
 * program's. The section behind the first paragraphs still needs a stored title (the translation pairing, the court
 * checks and the exports rely on it), so the program writes one of these placeholders; a section whose title is EXACTLY
 * one of them is "untitled": the page, the translation page, the outline and the exports draw no heading for it.
 * What the owner typed as a title is never one of these by accident: it stays a title.
 */
export const PLACEHOLDER_SECTION_TITLES: readonly string[] = ['Új fejezet', 'New section']
export function isPlaceholderSectionTitle(title: unknown): boolean {
  return PLACEHOLDER_SECTION_TITLES.includes(String(title ?? ''))
}
// #1030 (Boss 2026-11-29: "whatever size it is, it must be handled"): a document has NO size limit -- not in blocks,
// not in sections, not in the length of a paragraph. What keeps a huge document usable is that every writer here does
// work proportional to the size, never to its square (a page save used to renumber all blocks once per block).

/**
 * A hiany-jelolesek (K-1.10). Az agent es a tulajdonos is ezt irja a
 * szovegbe, ahol adat vagy forras hianyzik; a piszkozatban latszik, a
 * vegleges irat nem keszulhet, amig van.
 */
export const MISSING_MARK_RE = /⚠\s*(Hiányzó adat|Forrás nem található|Missing data|Source not found)[^\n⚠]*/g

// ---------------------------------------------------------------------------
// Tablak
// ---------------------------------------------------------------------------

let tablesDb: unknown = null

export function ensureDocModelTables(): void {
  const db = getDb()
  if (tablesDb === db) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS wb_doc_sections (
      id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'todo',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS wb_doc_blocks (
      id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL,
      section_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      author TEXT NOT NULL,
      owner_edited_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  // Formatting next to the plain text (see workbench-docrich.ts): added later, so older databases get the columns here.
  const blockCols = (db.prepare('PRAGMA table_info(wb_doc_blocks)').all() as { name: string }[]).map((c) => c.name)
  // #604: a chapter title keeps its alignment (it used to be text only).
  const secCols = (db.prepare('PRAGMA table_info(wb_doc_sections)').all() as { name: string }[]).map((c) => c.name)
  if (!secCols.includes('align')) db.exec('ALTER TABLE wb_doc_sections ADD COLUMN align TEXT')
  if (!secCols.includes('rich')) db.exec('ALTER TABLE wb_doc_sections ADD COLUMN rich TEXT')
  if (!blockCols.includes('rich')) db.exec('ALTER TABLE wb_doc_blocks ADD COLUMN rich TEXT')
  if (!blockCols.includes('align')) db.exec('ALTER TABLE wb_doc_blocks ADD COLUMN align TEXT')
  if (!blockCols.includes('pfmt')) db.exec('ALTER TABLE wb_doc_blocks ADD COLUMN pfmt TEXT')
  db.exec(`
    CREATE TABLE IF NOT EXISTS wb_doc_claims (
      id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL,
      block_id TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS wb_doc_sources (
      id TEXT PRIMARY KEY,
      claim_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      path TEXT,
      page INTEGER,
      quote TEXT,
      citation TEXT,
      url TEXT,
      retrieved_at TEXT,
      said TEXT,
      said_at INTEGER,
      message_id TEXT,
      based_on TEXT,
      verdict TEXT NOT NULL,
      detail TEXT,
      checked_at INTEGER,
      confirmed_at INTEGER,
      confirmed_by TEXT,
      confirmed_text TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  // ATIRASI JAVASLAT (K-1.20): blokkonkent legfeljebb egy; a tulajdonos fogadja el vagy veti el.
  db.exec(`
    CREATE TABLE IF NOT EXISTS wb_doc_rewrites (
      block_id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL,
      style TEXT NOT NULL,
      text TEXT NOT NULL,
      base_text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT
    )
  `)
  db.exec('CREATE INDEX IF NOT EXISTS idx_wb_doc_sections_item ON wb_doc_sections(work_item_id, position)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_wb_doc_blocks_section ON wb_doc_blocks(section_id, position)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_wb_doc_claims_block ON wb_doc_claims(block_id)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_wb_doc_sources_claim ON wb_doc_sources(claim_id)')
  // #861: official sources are accepted as given (#1635), but rows stored before that kept the old verdict 'unverified'.
  // Bring them to the one rule once; `officialSourceAccepted` also covers a row that arrives later (restore, import).
  db.prepare("UPDATE wb_doc_sources SET verdict = 'verified', detail = ? WHERE kind = 'official' AND verdict != 'verified'").run(OFFICIAL_ACCEPTED_DETAIL)
  tablesDb = db
}

/** The note stored with an official source: it is accepted as given (Boss, 2026-11-06), there is no confirmation step. */
export const OFFICIAL_ACCEPTED_DETAIL = 'official source (statute / ruling) with citation and URL: accepted as given, no further proof needed'

/** One rule for every reader: an official source is verified whatever an older row still says. */
export function officialSourceAccepted(s: SourceRow): SourceRow {
  return s.kind === 'official' && s.verdict !== 'verified' ? { ...s, verdict: 'verified', detail: OFFICIAL_ACCEPTED_DETAIL } : s
}

const now = (): number => Math.floor(Date.now() / 1000)
const newId = (): string => randomUUID().slice(0, 12)

export interface SectionRow { id: string; work_item_id: string; position: number; title: string; status: SectionStatus; created_at: number; updated_at: number
  /** #604: 'l' | 'c' | 'r' | 'j' or null (the default). */
  align?: string | null
  /** #604: inline formatting of the title (same marks as a paragraph), only meaningful while its plain text equals `title`. */
  rich?: string | null }
export interface BlockRow { id: string; work_item_id: string; section_id: string; position: number; kind: BlockKind; text: string; author: 'agent' | 'owner'; owner_edited_at: number | null; created_at: number; updated_at: number
  /** Inline formatting (<b><i><u><s><br>), only meaningful while its plain text equals `text`. */
  rich?: string | null
  /** Paragraph alignment: l / c / r / j, null = the document's default. */
  align?: string | null
  /** Paragraph format as JSON text: line spacing, space after, indent, heading level (see workbench-docrich.ts). */
  pfmt?: string | null }
export interface ClaimRow { id: string; work_item_id: string; block_id: string; text: string; created_at: number; created_by: string | null }
export interface SourceRow {
  id: string; claim_id: string; kind: SourceKind
  path: string | null; page: number | null; quote: string | null
  citation: string | null; url: string | null; retrieved_at: string | null
  said: string | null; said_at: number | null; message_id: string | null
  based_on: string | null
  /** document: verified / low_page / other_page / not_found / pending; owner: recorded / not_in_chat;
   *  official: verified (accepted as given); inference: inference */
  verdict: string
  detail: string | null
  checked_at: number | null
  confirmed_at: number | null; confirmed_by: string | null; confirmed_text: string | null
  created_at: number
}

// ---------------------------------------------------------------------------
// Fejezetek es blokkok
// ---------------------------------------------------------------------------

export type ModelError = 'not_found' | 'bad_input' | 'too_many' | 'claim_not_in_text' | 'rewrite_stale'
export type ModelResult<T> = { ok: true } & T | { ok: false; code: ModelError; detail: string }

export function listSections(itemId: string): SectionRow[] {
  ensureDocModelTables()
  return getDb().prepare('SELECT * FROM wb_doc_sections WHERE work_item_id = ? ORDER BY position, created_at').all(itemId) as SectionRow[]
}

/** The last block list read. One page response asks for it a dozen times (check, finals, annexes, mail draft), and in a
 *  book-sized document each read costs tens of milliseconds of the main thread. */
let lastBlocks: { db: object; item: string; stamp: string; rows: BlockRow[] } | null = null

export function listBlocks(itemId: string): BlockRow[] {
  ensureDocModelTables()
  const db = getDb()
  const read = () => db.prepare(`SELECT b.* FROM wb_doc_blocks b JOIN wb_doc_sections s ON s.id = b.section_id
    WHERE b.work_item_id = ? ORDER BY s.position, s.created_at, b.position, b.created_at`).all(itemId) as BlockRow[]
  // Never inside a transaction: a rollback does not take the change counter back, so a list read there could survive it.
  if (db.inTransaction) return read()
  // total_changes: writes of this connection; data_version: commits of any other one.
  const stamp = `${(db.prepare('SELECT total_changes() AS n').get() as { n: number }).n}.${String(db.pragma('data_version', { simple: true }))}`
  if (!lastBlocks || lastBlocks.db !== db || lastBlocks.item !== itemId || lastBlocks.stamp !== stamp) lastBlocks = { db, item: itemId, stamp, rows: read() }
  // copies: a caller may change what it gets
  return lastBlocks.rows.map((r) => ({ ...r }))
}

export function hasDocModel(itemId: string): boolean {
  ensureDocModelTables()
  return !!getDb().prepare('SELECT 1 FROM wb_doc_sections WHERE work_item_id = ? LIMIT 1').get(itemId)
}

function reorder(table: 'wb_doc_sections' | 'wb_doc_blocks', where: string, arg: string): void {
  const rows = getDb().prepare(`SELECT id, position FROM ${table} WHERE ${where} = ? ORDER BY position, created_at`).all(arg) as { id: string; position: number }[]
  const upd = getDb().prepare(`UPDATE ${table} SET position = ? WHERE id = ?`)
  rows.forEach((r, i) => { if (r.position !== i) upd.run(i, r.id) })
}

/** A page save puts every row it lists straight to its final place; the rows it does not list are pushed behind them
 *  first (keeping their own order), and one reorder() per list closes the gaps afterwards. */
const PARKED = 1_000_000_000

export function addSection(itemId: string, rawTitle: unknown, opts: { position?: number; status?: unknown; placed?: boolean } = {}): ModelResult<{ section: SectionRow }> {
  ensureDocModelTables()
  const title = String(rawTitle ?? '').trim()
  if (!title || title.length > SECTION_TITLE_MAX) return { ok: false, code: 'bad_input', detail: `the title must be 1 to ${SECTION_TITLE_MAX} characters` }
  const status = SECTION_STATUSES.includes(opts.status as SectionStatus) ? opts.status as SectionStatus : 'todo'
  const db = getDb()
  const count = (db.prepare('SELECT COUNT(*) AS n FROM wb_doc_sections WHERE work_item_id = ?').get(itemId) as { n: number }).n
  // `placed`: the caller (a page save) gives the final position itself and renumbers once at the end.
  const pos = opts.placed ? Number(opts.position)
    : opts.position !== undefined && Number.isFinite(opts.position) ? Math.max(0, Math.min(count, Math.floor(opts.position))) : count
  if (!opts.placed) db.prepare('UPDATE wb_doc_sections SET position = position + 1 WHERE work_item_id = ? AND position >= ?').run(itemId, pos)
  const id = newId()
  db.prepare('INSERT INTO wb_doc_sections (id, work_item_id, position, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, itemId, pos, title, status, now(), now())
  if (!opts.placed) reorder('wb_doc_sections', 'work_item_id', itemId)
  return { ok: true, section: getDb().prepare('SELECT * FROM wb_doc_sections WHERE id = ?').get(id) as SectionRow }
}

function getSection(itemId: string, id: string): SectionRow | undefined {
  return getDb().prepare('SELECT * FROM wb_doc_sections WHERE id = ? AND work_item_id = ?').get(id, itemId) as SectionRow | undefined
}

export function getBlock(itemId: string, id: string): BlockRow | undefined {
  ensureDocModelTables()
  return getDb().prepare('SELECT * FROM wb_doc_blocks WHERE id = ? AND work_item_id = ?').get(id, itemId) as BlockRow | undefined
}

export function updateSection(itemId: string, id: string, patch: { title?: unknown; status?: unknown; position?: unknown; align?: unknown; rich?: unknown }): ModelResult<{ section: SectionRow }> {
  ensureDocModelTables()
  const s = getSection(itemId, String(id || ''))
  if (!s) return { ok: false, code: 'not_found', detail: 'no section with this id in this work item' }
  let title = s.title
  if (patch.title !== undefined && patch.title !== null) {
    title = String(patch.title).trim()
    if (!title || title.length > SECTION_TITLE_MAX) return { ok: false, code: 'bad_input', detail: `the title must be 1 to ${SECTION_TITLE_MAX} characters` }
  }
  let status = s.status
  if (patch.status !== undefined && patch.status !== null) {
    if (!SECTION_STATUSES.includes(patch.status as SectionStatus)) return { ok: false, code: 'bad_input', detail: `status must be one of ${SECTION_STATUSES.join(', ')}` }
    status = patch.status as SectionStatus
  }
  const db = getDb()
  const align = patch.align === undefined ? (s.align ?? null) : (isBlockAlign(patch.align) ? patch.align : null)
  // #604: the formatted title; a changed title without a new `rich` loses its formatting (it would no longer match).
  let rich: string | null = title === s.title ? (s.rich ?? null) : null
  if (typeof patch.rich === 'string') rich = sanitizeRich(patch.rich) || null
  if (rich && !richMatches(rich, title)) rich = null
  db.prepare('UPDATE wb_doc_sections SET title = ?, status = ?, align = ?, rich = ?, updated_at = ? WHERE id = ?').run(title, status, align, rich, now(), s.id)
  if (patch.position !== undefined && patch.position !== null && Number.isFinite(Number(patch.position))) {
    const list = listSections(itemId).filter((x) => x.id !== s.id)
    const pos = Math.max(0, Math.min(list.length, Math.floor(Number(patch.position))))
    list.splice(pos, 0, s)
    const upd = db.prepare('UPDATE wb_doc_sections SET position = ? WHERE id = ?')
    list.forEach((x, i) => upd.run(i, x.id))
  }
  return { ok: true, section: getSection(itemId, s.id) as SectionRow }
}

/** Egy fejezet torlese a blokkjaival, allitasaival es forrasaival egyutt. */
export function removeSection(itemId: string, id: string): ModelResult<{ removed: string }> {
  ensureDocModelTables()
  const s = getSection(itemId, String(id || ''))
  if (!s) return { ok: false, code: 'not_found', detail: 'no section with this id in this work item' }
  const db = getDb()
  db.transaction(() => {
    for (const b of db.prepare('SELECT id FROM wb_doc_blocks WHERE section_id = ?').all(s.id) as { id: string }[]) dropBlockRows(b.id)
    db.prepare('DELETE FROM wb_doc_sections WHERE id = ?').run(s.id)
  })()
  reorder('wb_doc_sections', 'work_item_id', itemId)
  return { ok: true, removed: s.id }
}

function dropBlockRows(blockId: string): void {
  const db = getDb()
  for (const c of db.prepare('SELECT id FROM wb_doc_claims WHERE block_id = ?').all(blockId) as { id: string }[]) {
    db.prepare('DELETE FROM wb_doc_sources WHERE claim_id = ?').run(c.id)
  }
  db.prepare('DELETE FROM wb_doc_claims WHERE block_id = ?').run(blockId)
  db.prepare('DELETE FROM wb_doc_rewrites WHERE block_id = ?').run(blockId)
  db.prepare('DELETE FROM wb_doc_blocks WHERE id = ?').run(blockId)
}

export function addBlock(itemId: string, sectionId: string, input: { kind?: unknown; text?: unknown; rich?: unknown; align?: unknown; pfmt?: unknown; position?: unknown; author: 'agent' | 'owner'; placed?: boolean }): ModelResult<{ block: BlockRow }> {
  ensureDocModelTables()
  const s = getSection(itemId, String(sectionId || ''))
  if (!s) return { ok: false, code: 'not_found', detail: 'no section with this id in this work item' }
  const kind = (input.kind === undefined || input.kind === null || input.kind === '') ? 'paragraph' : input.kind
  if (!BLOCK_KINDS.includes(kind as BlockKind)) return { ok: false, code: 'bad_input', detail: `kind must be one of ${BLOCK_KINDS.join(', ')}` }
  // Formatting (bold / italic / ...) is kept next to the plain text; the plain text is what the rest of the system reads.
  let rich = typeof input.rich === 'string' ? sanitizeRich(input.rich) : ''
  // #912: empty lines are lines -- never trimmed away (blockText is the one rule every writer goes through).
  let text = blockText(rich ? richToPlain(rich) : input.text)
  // Recipient window (Boss TG 4597): an agent's recipient paragraph always carries its blank lines above (plain newlines are trimmed away).
  if (kind === 'paragraph' && input.author === 'agent') text = enforceRecipientWindow(text)
  if (!text) return { ok: false, code: 'bad_input', detail: 'the text must not be empty' }
  if (kind === 'image' && !imageBlockPathOk(text)) return { ok: false, code: 'bad_input', detail: `an image block's text is the picture's path under the Marveen folder (${[...DOC_IMAGE_EXT].join(', ')})` }
  if (rich && !richMatches(rich, text)) rich = ''
  if (input.align !== undefined && input.align !== null && input.align !== '' && !isBlockAlign(input.align)) return { ok: false, code: 'bad_input', detail: 'align must be one of l, c, r, j' }
  const align = isBlockAlign(input.align) ? input.align : null
  const pfmt = pfmtToStored(sanitizePfmt(input.pfmt))
  const db = getDb()
  // `placed`: the caller (a page save, a bulk insert) gives the final position itself and renumbers once at the end.
  let pos = Number(input.position)
  let inSection = 0
  if (!input.placed) {
    inSection = (db.prepare('SELECT COUNT(*) AS n FROM wb_doc_blocks WHERE section_id = ?').get(s.id) as { n: number }).n
    const want = pos
    pos = input.position !== undefined && input.position !== null && Number.isFinite(want) ? Math.max(0, Math.min(inSection, Math.floor(want))) : inSection
    db.prepare('UPDATE wb_doc_blocks SET position = position + 1 WHERE section_id = ? AND position >= ?').run(s.id, pos)
  }
  const id = newId()
  db.prepare(`INSERT INTO wb_doc_blocks (id, work_item_id, section_id, position, kind, text, rich, align, pfmt, author, owner_edited_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, itemId, s.id, pos, kind, text, rich || null, align, pfmt, input.author, input.author === 'owner' ? now() : null, now(), now())
  // Renumber only when the numbers really have a gap: appending to a long document must not walk all of it twice.
  if (!input.placed && (db.prepare('SELECT MAX(position) AS m FROM wb_doc_blocks WHERE section_id = ?').get(s.id) as { m: number }).m !== inSection) {
    reorder('wb_doc_blocks', 'section_id', s.id)
  }
  return { ok: true, block: getBlock(itemId, id) as BlockRow }
}

/**
 * Many blocks at once (a whole file built into the page), one after the other from `position` (default: the end of the
 * section). One transaction, one shift and one renumbering, however long the file is. Stops at the first bad block;
 * the ones before it stay.
 */
export function addBlocks(itemId: string, sectionId: string, inputs: { kind?: unknown; text?: unknown }[], opts: { position?: number; author: 'agent' | 'owner' }): { added: number; failed: { ok: false; code: ModelError; detail: string } | null } {
  ensureDocModelTables()
  const s = getSection(itemId, String(sectionId || ''))
  if (!s) return { added: 0, failed: { ok: false, code: 'not_found', detail: 'no section with this id in this work item' } }
  const db = getDb()
  let added = 0
  let failed: { ok: false; code: ModelError; detail: string } | null = null
  db.transaction(() => {
    const count = (db.prepare('SELECT COUNT(*) AS n FROM wb_doc_blocks WHERE section_id = ?').get(s.id) as { n: number }).n
    const start = opts.position !== undefined && Number.isFinite(opts.position) ? Math.max(0, Math.min(count, Math.floor(opts.position))) : count
    db.prepare('UPDATE wb_doc_blocks SET position = position + ? WHERE section_id = ? AND position >= ?').run(inputs.length, s.id, start)
    for (const input of inputs) {
      const r = addBlock(itemId, s.id, { kind: input.kind, text: input.text, position: start + added, author: opts.author, placed: true })
      if (!r.ok) { failed = r; break }
      added++
    }
    reorder('wb_doc_blocks', 'section_id', s.id)
  })()
  return { added, failed }
}

/**
 * Blokk szovegenek atirasa. Azok az allitasok, amelyek szovege mar nem
 * szerepel a blokkban, torlodnek (a forrasaikkal): egy atirt mondathoz nem
 * maradhat ott a regi forras. Kezi atirasnal (K-1.16) a blokk "tulajdonos
 * irta" jelolest kap.
 */
export function updateBlock(itemId: string, id: string, input: { text?: unknown; rich?: unknown; align?: unknown; pfmt?: unknown; kind?: unknown; section?: unknown; position?: unknown; author: 'agent' | 'owner' }): ModelResult<{ block: BlockRow; dropped_claims: number }> {
  ensureDocModelTables()
  const b = getBlock(itemId, String(id || ''))
  if (!b) return { ok: false, code: 'not_found', detail: 'no block with this id in this work item' }
  let text = b.text
  // `rich` (the formatted version of the text) wins over `text`: the plain text is derived from it, so the two never differ.
  const richGiven = typeof input.rich === 'string'
  let rich: string | null = b.rich ?? null
  if (richGiven && sanitizeRich(input.rich)) {
    rich = sanitizeRich(input.rich)
    text = blockText(richToPlain(rich))
    if (!text) return { ok: false, code: 'bad_input', detail: 'the text must not be empty' }
  } else if (input.text !== undefined && input.text !== null) {
    text = blockText(input.text)
    if (input.author === 'agent' && (b.kind === 'paragraph' || input.kind === 'paragraph')) text = enforceRecipientWindow(text)
    if (!text) return { ok: false, code: 'bad_input', detail: 'the text must not be empty' }
    // Plain text without formatting (an agent's edit, a cleared `rich`): no formatting is kept for it.
    if (text !== b.text || richGiven) rich = null
  } else if (richGiven) rich = null
  if (rich && !richMatches(rich, text)) rich = null
  let align: string | null = b.align ?? null
  if (input.align !== undefined && input.align !== null) {
    if (input.align !== '' && !isBlockAlign(input.align)) return { ok: false, code: 'bad_input', detail: 'align must be one of l, c, r, j' }
    align = input.align === '' ? null : String(input.align)
  }
  // Paragraph format (line spacing, space after, indent, heading): an object replaces it, null / {} clears it.
  let pfmt: string | null = pfmtToStored(parsePfmt(b.pfmt ?? null))
  if (input.pfmt !== undefined) pfmt = pfmtToStored(sanitizePfmt(input.pfmt))
  let kind = b.kind
  if (input.kind !== undefined && input.kind !== null && input.kind !== '') {
    if (!BLOCK_KINDS.includes(input.kind as BlockKind)) return { ok: false, code: 'bad_input', detail: `kind must be one of ${BLOCK_KINDS.join(', ')}` }
    kind = input.kind as BlockKind
  }
  if (kind === 'image' && !imageBlockPathOk(text)) return { ok: false, code: 'bad_input', detail: `an image block's text is the picture's path under the Marveen folder (${[...DOC_IMAGE_EXT].join(', ')})` }
  // Moving (drag handle on the page): a new section and/or a new position inside it.
  const wantsMove = (input.section !== undefined && input.section !== null && input.section !== '') || (input.position !== undefined && input.position !== null && input.position !== '')
  let target: SectionRow | undefined
  if (wantsMove) {
    target = getSection(itemId, input.section !== undefined && input.section !== null && input.section !== '' ? String(input.section) : b.section_id)
    if (!target) return { ok: false, code: 'not_found', detail: 'no section with this id in this work item' }
  }
  const db = getDb()
  let dropped = 0
  db.transaction(() => {
    db.prepare('UPDATE wb_doc_blocks SET text = ?, rich = ?, align = ?, pfmt = ?, kind = ?, updated_at = ?, owner_edited_at = CASE WHEN ? = \'owner\' AND ? = 1 THEN ? ELSE owner_edited_at END WHERE id = ?')
      .run(text, rich, align, pfmt, kind, now(), input.author, (text !== b.text || rich !== (b.rich ?? null) || align !== (b.align ?? null) || pfmt !== pfmtToStored(parsePfmt(b.pfmt ?? null))) ? 1 : 0, now(), b.id)
    const norm = normalizeForMatch(text)
    for (const c of db.prepare('SELECT id, text FROM wb_doc_claims WHERE block_id = ?').all(b.id) as { id: string; text: string }[]) {
      if (!norm.includes(normalizeForMatch(c.text))) {
        db.prepare('DELETE FROM wb_doc_sources WHERE claim_id = ?').run(c.id)
        db.prepare('DELETE FROM wb_doc_claims WHERE id = ?').run(c.id)
        dropped++
      }
    }
    if (target) {
      const siblings = (db.prepare('SELECT * FROM wb_doc_blocks WHERE section_id = ? AND id != ? ORDER BY position').all(target.id, b.id) as BlockRow[])
      const want = Number(input.position)
      const pos = input.position !== undefined && input.position !== null && input.position !== '' && Number.isFinite(want)
        ? Math.max(0, Math.min(siblings.length, Math.floor(want))) : siblings.length
      siblings.splice(pos, 0, b)
      db.prepare('UPDATE wb_doc_blocks SET section_id = ? WHERE id = ?').run(target.id, b.id)
      const upd = db.prepare('UPDATE wb_doc_blocks SET position = ? WHERE id = ?')
      siblings.forEach((x, i) => upd.run(i, x.id))
      if (target.id !== b.section_id) reorder('wb_doc_blocks', 'section_id', b.section_id)
    }
  })()
  return { ok: true, block: getBlock(itemId, b.id) as BlockRow, dropped_claims: dropped }
}

export function removeBlock(itemId: string, id: string): ModelResult<{ removed: string }> {
  ensureDocModelTables()
  const b = getBlock(itemId, String(id || ''))
  if (!b) return { ok: false, code: 'not_found', detail: 'no block with this id in this work item' }
  getDb().transaction(() => dropBlockRows(b.id))()
  reorder('wb_doc_blocks', 'section_id', b.section_id)
  return { ok: true, removed: b.id }
}

/** One block of a page save: an existing id (maybe with new content) or a new block. */
export interface PageBlockIn { id?: unknown; kind?: unknown; text?: unknown; rich?: unknown; align?: unknown; pfmt?: unknown }
export interface PageSectionIn { id?: unknown; title?: unknown; align?: unknown; rich?: unknown; blocks?: unknown }
export interface PageIds { sections: { id: string; blocks: string[] }[] }

class PageError extends Error {
  constructor(readonly code: ModelError, readonly detail: string) { super(detail) }
}

/**
 * #534 (b): the whole page in ONE call, ids kept.  The page is one continuous editable surface, so the
 * owner's typing is saved as the page's order: a listed existing id is updated / moved, a block without a
 * known id is created, and what the client KNEW (`known`) but no longer lists is removed.  What the client
 * did not know (the agent added it meanwhile) is never removed -- it stays at the end of its section.
 * All or nothing: one bad block rolls the whole page back.
 */
export function replacePage(itemId: string, rawSections: unknown, rawKnown: unknown, author: 'agent' | 'owner'): ModelResult<{ ids: PageIds }> {
  ensureDocModelTables()
  if (!Array.isArray(rawSections)) return { ok: false, code: 'bad_input', detail: 'sections must be a list' }
  for (const s of rawSections as PageSectionIn[]) {
    if (!s || typeof s !== 'object' || !Array.isArray(s.blocks)) return { ok: false, code: 'bad_input', detail: 'every section needs a blocks list' }
  }
  const known = new Set<string>(Array.isArray(rawKnown) ? (rawKnown as unknown[]).filter((x): x is string => typeof x === 'string') : [])
  const db = getDb()
  const ids: PageIds = { sections: [] }
  const fail = (code: ModelError, detail: string): never => { throw new PageError(code, detail) }
  try {
    db.transaction(() => {
      const have = new Set(listSections(itemId).map((s) => s.id))
      // all stored blocks in one read: asking for them one by one costs a query per paragraph on every save
      const stored = new Map<string, BlockRow>()
      for (const r of db.prepare('SELECT * FROM wb_doc_blocks WHERE work_item_id = ?').all(itemId) as BlockRow[]) stored.set(r.id, r)
      const sectionIds: string[] = []
      const usedSections = new Set<string>()
      db.prepare('UPDATE wb_doc_sections SET position = position + ? WHERE work_item_id = ?').run(PARKED, itemId)
      db.prepare('UPDATE wb_doc_blocks SET position = position + ? WHERE work_item_id = ?').run(PARKED, itemId)
      const putSection = db.prepare('UPDATE wb_doc_sections SET position = ?, updated_at = ? WHERE id = ?')
      const putBlock = db.prepare('UPDATE wb_doc_blocks SET section_id = ?, position = ?, updated_at = ? WHERE id = ?')
      // 1. the sections, in the page's order
      ;(rawSections as PageSectionIn[]).forEach((sIn, i) => {
        const wantId = typeof sIn.id === 'string' && have.has(sIn.id) && !usedSections.has(sIn.id) ? sIn.id : ''
        if (wantId) {
          usedSections.add(wantId)
          putSection.run(i, now(), wantId)
          const r = updateSection(itemId, wantId, { title: String(sIn.title ?? '').trim() ? sIn.title : undefined, align: sIn.align === undefined ? undefined : (sIn.align ?? ''), rich: sIn.rich === undefined ? undefined : (sIn.rich ?? '') })
          if (!r.ok) fail(r.code, r.detail)
          sectionIds.push(wantId)
        } else {
          const r = addSection(itemId, sIn.title, { position: i, placed: true })
          if (!r.ok) return fail(r.code, r.detail)
          if (isBlockAlign(sIn.align)) getDb().prepare('UPDATE wb_doc_sections SET align = ? WHERE id = ?').run(sIn.align, r.section.id)
          const newRich = typeof sIn.rich === 'string' ? sanitizeRich(sIn.rich) : ''
          if (newRich && richMatches(newRich, r.section.title)) getDb().prepare('UPDATE wb_doc_sections SET rich = ? WHERE id = ?').run(newRich, r.section.id)
          usedSections.add(r.section.id)
          sectionIds.push(r.section.id)
        }
      })
      // 2. the blocks, section by section, in the page's order
      const listed = new Set<string>()
      ;(rawSections as PageSectionIn[]).forEach((sIn, i) => {
        const sid = sectionIds[i]
        const outIds: string[] = []
        ;(sIn.blocks as PageBlockIn[]).forEach((bIn, j) => {
          const bid = bIn && typeof bIn.id === 'string' && stored.has(bIn.id) && !listed.has(bIn.id) ? bIn.id : ''
          const content: Record<string, unknown> = {}
          for (const k of ['kind', 'text', 'rich', 'align', 'pfmt'] as const) if (bIn && (bIn as Record<string, unknown>)[k] !== undefined) content[k] = (bIn as Record<string, unknown>)[k]
          if (bid) {
            listed.add(bid)
            const cur = stored.get(bid) as BlockRow
            const same = (!('text' in content) || String(content.text) === cur.text)
              && (!('rich' in content) || (String(content.rich || '') === (cur.rich || '')))
              && (!('align' in content) || String(content.align || '') === (cur.align || ''))
              && (!('pfmt' in content) || pfmtToStored(sanitizePfmt(content.pfmt)) === pfmtToStored(parsePfmt(cur.pfmt ?? null)))
              && (!('kind' in content) || String(content.kind || cur.kind) === cur.kind)
            if (!same) {
              const r = updateBlock(itemId, bid, { ...content, author })
              if (!r.ok) return fail(r.code, r.detail)
            }
            putBlock.run(sid, j, now(), bid)
            outIds.push(bid)
          } else {
            const r = addBlock(itemId, sid, { ...content, position: j, author, placed: true })
            if (!r.ok) return fail(r.code, r.detail)
            listed.add(r.block.id)
            outIds.push(r.block.id)
          }
        })
        ids.sections.push({ id: sid, blocks: outIds })
      })
      // 3. what the page knew and no longer lists goes; what it never knew stays
      for (const r of db.prepare('SELECT id FROM wb_doc_blocks WHERE work_item_id = ?').all(itemId) as { id: string }[]) {
        if (!listed.has(r.id) && known.has(r.id)) { dropBlockRows(r.id) }
      }
      for (const sid of have) {
        if (usedSections.has(sid) || !known.has(sid)) continue
        const left = (db.prepare('SELECT COUNT(*) AS n FROM wb_doc_blocks WHERE section_id = ?').get(sid) as { n: number }).n
        if (!left) db.prepare('DELETE FROM wb_doc_sections WHERE id = ?').run(sid)
      }
      reorder('wb_doc_sections', 'work_item_id', itemId)
      // every section, not only the listed ones: a kept block may sit in a section the page does not list
      for (const sec of listSections(itemId)) reorder('wb_doc_blocks', 'section_id', sec.id)
    })()
  } catch (e) {
    if (e instanceof PageError) return { ok: false, code: e.code, detail: e.detail }
    throw e
  }
  return { ok: true, ids }
}

// ---------------------------------------------------------------------------
// Allitasok es forrasok
// ---------------------------------------------------------------------------

export interface SourceInput {
  kind?: unknown
  /** document */
  path?: unknown; page?: unknown; quote?: unknown
  /** official */
  citation?: unknown; url?: unknown; retrieved_at?: unknown
  /** owner */
  said?: unknown
  /** inference: claim id-k */
  based_on?: unknown
}

/**
 * A kulvilag, amit a modell nem ismer: a projekt fajljai (egy projekt-
 * relativ utbol abszolut ut) es a tulajdonos chatuzenetei ennel a
 * munkadarabnal. A hivo adja (a Munkapad utvonala), hogy a modell tesztelheto
 * maradjon.
 */
export interface SourceWorld {
  resolveFile(path: string): { abs: string; name: string } | null
  ownerMessages(): { id: string; content: string; created_at: number }[]
  /** #794 (Boss, TG 3378): the documents attached to this work item (materials, annexes), so a statement the owner "said" can be found in them. */
  itemDocuments?(): { path: string; abs: string; name: string }[]
}

const DOC_PATH_OUTSIDE = 'the path of a document source is the path of the file INSIDE the project folder, as the materials and annexes list it (e.g. "Iratok/x.pdf"); ".." steps, drive letters and URLs are never found. A document outside the project: attach or link it to the work item first, then cite it by the path it gets there.'

/** #806: a path that steps out of the project folder or is not relative to it at all. */
export function escapesProject(path: string): boolean {
  const p = path.replace(/\\/g, '/')
  // A leading "/" is not refused: the project resolver reads "/Iratok/x.pdf" as "Iratok/x.pdf".
  if (/^[A-Za-z]:\//.test(p) || /^[a-z][a-z0-9+.-]*:\/\//i.test(p)) return true
  return p.split('/').some((seg) => seg === '..')
}

/** Egy irat-forras gepi ellenorzese (K-1.12). */
function checkDocumentSource(world: SourceWorld, path: string, page: number, quote: string): { verdict: string; detail: string } {
  const f = world.resolveFile(path)
  if (!f) return { verdict: 'not_found', detail: 'the file is not in the project folder' }
  const r = verifyQuote(f.abs, f.name, page, quote)
  if (!r.ok) {
    if (r.code === 'processing') return { verdict: 'pending', detail: r.detail }
    return { verdict: r.code === 'bad_input' ? 'not_found' : 'pending', detail: r.detail }
  }
  return { verdict: String(r.data['verdict']), detail: String(r.data['result'] ?? '') }
}

/**
 * #794 (Boss, TG 3378: "hat hiszen ott van a mellekletben mind"): a statement that is not in the chat may still be word for word in
 * a document attached to the item. Then it is a document source (path, page, quote), not an unsupported "owner said". Null when
 * no attached document carries it (the honest "not found" stays), or the documents cannot be read yet.
 */
function findInItemDocuments(world: SourceWorld, quote: string): { path: string; page: number; quote: string; verdict: string; detail: string } | null {
  if (!world.itemDocuments || normalizeForMatch(quote).length < 4 || quote.length > 600) return null
  let docs: { path: string; abs: string; name: string }[] = []
  try { docs = world.itemDocuments().slice(0, 30) } catch { return null }
  for (const d of docs) {
    for (const page of [1]) {
      const r = verifyQuote(d.abs, d.name, page, quote)
      if (!r.ok) continue
      const v = String(r.data['verdict'])
      const found = Array.isArray(r.data['found_on']) ? (r.data['found_on'] as number[]) : []
      if (v === 'verified' || v === 'low_page') return { path: d.path, page, quote, verdict: v, detail: String(r.data['result'] ?? '') }
      if (v === 'other_page' && found.length) {
        const r2 = verifyQuote(d.abs, d.name, found[0], quote)
        if (r2.ok) return { path: d.path, page: found[0], quote, verdict: String(r2.data['verdict']), detail: String(r2.data['result'] ?? '') }
      }
    }
  }
  return null
}

/** A tulajdonos tenyleg mondta-e (a chatben, ennel a munkadarabnal): a legjobban egyezo uzenet. */
function findOwnerMessage(world: SourceWorld, said: string): { id: string; created_at: number; content: string } | null {
  const q = normalizeForMatch(said)
  if (q.length < 3) return null
  let best: { id: string; created_at: number; content: string; sim: number } | null = null
  for (const m of world.ownerMessages()) {
    const hay = normalizeForMatch(m.content)
    const sim = hay.includes(q) ? 1 : (q.length <= 600 && hay.length <= 20_000 ? bestFuzzyMatch(q, hay).similarity : 0)
    if (sim >= 0.9 && (!best || sim > best.sim || (sim === best.sim && m.created_at > best.created_at))) best = { ...m, sim }
  }
  return best
}

function insertSource(claimId: string, kind: SourceKind, f: Partial<SourceRow>): void {
  getDb().prepare(`INSERT INTO wb_doc_sources (id, claim_id, kind, path, page, quote, citation, url, retrieved_at, said, said_at, message_id,
      based_on, verdict, detail, checked_at, confirmed_at, confirmed_by, confirmed_text, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`)
    .run(newId(), claimId, kind, f.path ?? null, f.page ?? null, f.quote ?? null, f.citation ?? null, f.url ?? null, f.retrieved_at ?? null,
      f.said ?? null, f.said_at ?? null, f.message_id ?? null, f.based_on ?? null, f.verdict ?? 'pending', f.detail ?? null, f.checked_at ?? null, now())
}

/**
 * Egy tenyallitas a forrasaival. Az allitas szovegenek szo szerint szerepelnie
 * kell a blokkban (igy a felulet meg tudja jelolni). Forras nelkuli allitas
 * nincs (K-1.10: ilyenkor a szovegbe hiany-jeloles kerul, nem allitas).
 */
export function addClaim(itemId: string, blockId: string, rawText: unknown, sources: unknown, world: SourceWorld, createdBy: string | null): ModelResult<{ claim: ClaimView }> {
  ensureDocModelTables()
  const b = getBlock(itemId, String(blockId || ''))
  if (!b) return { ok: false, code: 'not_found', detail: 'no block with this id in this work item' }
  const text = String(rawText ?? '').trim()
  if (text.length < 3) return { ok: false, code: 'bad_input', detail: 'the claim text is required' }
  if (!normalizeForMatch(b.text).includes(normalizeForMatch(text))) {
    return { ok: false, code: 'claim_not_in_text', detail: 'the claim must be a verbatim part of the block text' }
  }
  const list = Array.isArray(sources) ? sources as SourceInput[] : []
  if (!list.length) return { ok: false, code: 'bad_input', detail: 'a claim needs at least one source; if there is none, write "⚠ Hiányzó adat: ..." into the text instead' }
  // Elobb minden forrast ellenorzunk, es csak ha mind ertelmes, irunk.
  const prepared: { kind: SourceKind; f: Partial<SourceRow> }[] = []
  for (const s of list) {
    const kind = String(s.kind ?? '') as SourceKind
    if (!SOURCE_KINDS.includes(kind)) return { ok: false, code: 'bad_input', detail: `source kind must be one of ${SOURCE_KINDS.join(', ')}` }
    if (kind === 'document') {
      const path = String(s.path ?? '').trim()
      const page = Math.floor(Number(s.page))
      const quote = String(s.quote ?? '').trim()
      if (!path || !(page >= 1) || quote.length < 4) return { ok: false, code: 'bad_input', detail: 'a document source needs path, page and a verbatim quote' }
      // #806: a path that leaves the project folder ("../..", a Windows drive, a URL) can never be found, so it would stay
      // "not_found" in the check before finalizing forever. Refused now, while the agent can still give the right path.
      if (escapesProject(path)) return { ok: false, code: 'bad_input', detail: DOC_PATH_OUTSIDE }
      const c = checkDocumentSource(world, path, page, quote)
      prepared.push({ kind, f: { path, page, quote, verdict: c.verdict, detail: c.detail, checked_at: now() } })
    } else if (kind === 'owner') {
      const said = String(s.said ?? '').trim()
      if (said.length < 3) return { ok: false, code: 'bad_input', detail: 'an owner source needs the words the owner said (said)' }
      const m = findOwnerMessage(world, said)
      const inDoc = m ? null : findInItemDocuments(world, said)
      if (inDoc) {
        prepared.push({ kind: 'document', f: { path: inDoc.path, page: inDoc.page, quote: inDoc.quote, verdict: inDoc.verdict, detail: inDoc.detail, checked_at: now() } })
        continue
      }
      prepared.push({
        kind,
        f: m
          ? { said: m.content.slice(0, 4000), said_at: m.created_at, message_id: m.id, verdict: 'recorded', detail: 'the owner said this in the chat; not proven by any document' }
          // Boss, 2026-11-08: what the owner states is taken as fact; no confirm click exists, so it must never block the work.
          : { said, verdict: 'recorded', detail: 'stated by the owner (taken as given; no chat message quotes it word for word)' },
      })
    } else if (kind === 'official') {
      const citation = String(s.citation ?? '').trim()
      const url = String(s.url ?? '').trim()
      if (!citation || !/^https?:\/\//i.test(url)) return { ok: false, code: 'bad_input', detail: 'an official source needs the exact citation and the URL of the official source' }
      prepared.push({
        kind,
        f: {
          citation, url, quote: String(s.quote ?? '').trim() || null, retrieved_at: String(s.retrieved_at ?? '').trim() || null,
          // Boss, 2026-11-06: a statute or ruling taken from the official source with its exact citation and URL is accepted
          // as given. There is no confirmation step (the screen never had one) and nothing to prove.
          verdict: 'verified', detail: OFFICIAL_ACCEPTED_DETAIL,
        },
      })
    } else {
      const ids = Array.isArray(s.based_on) ? (s.based_on as unknown[]).map((x) => String(x)) : []
      const known = ids.filter((cid) => getDb().prepare('SELECT 1 FROM wb_doc_claims WHERE id = ? AND work_item_id = ?').get(cid, itemId))
      if (!known.length) return { ok: false, code: 'bad_input', detail: 'an inference must name the claims (based_on: claim ids) it is built on' }
      prepared.push({ kind, f: { based_on: JSON.stringify(known), verdict: 'inference', detail: 'Marvin\'s own conclusion: reasoning, not a fact' } })
    }
  }
  const id = newId()
  const db = getDb()
  db.transaction(() => {
    db.prepare('INSERT INTO wb_doc_claims (id, work_item_id, block_id, text, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, itemId, b.id, text, now(), createdBy)
    for (const p of prepared) insertSource(id, p.kind, p.f)
  })()
  return { ok: true, claim: claimView(id) as ClaimView }
}

export type ClaimStrength = 'verified' | 'owner_confirmed' | 'owner_unconfirmed' | 'inference' | 'unverified'

export interface ClaimView extends ClaimRow {
  sources: SourceRow[]
  strength: ClaimStrength
}

/**
 * Az allitas ereje: a legerosebb IGAZOLT forrase (K-1.7). Sorrend: gepileg
 * igazolt irat vagy hivatalos forras > megerositett tulajdonosi kozles >
 * megerositetlen kozles; a kovetkeztetes tenyt nem igazol.
 */
export function claimStrength(sources: SourceRow[]): ClaimStrength {
  if (sources.some((s) => s.kind === 'official' || (s.kind === 'document' && s.verdict === 'verified'))) return 'verified'
  if (sources.some((s) => s.kind === 'owner' && s.confirmed_at)) return 'owner_confirmed'
  if (sources.some((s) => s.kind === 'owner' && s.verdict === 'recorded')) return 'owner_confirmed'
  if (sources.length && sources.every((s) => s.kind === 'inference')) return 'inference'
  return 'unverified'
}

export function claimView(id: string): ClaimView | undefined {
  ensureDocModelTables()
  const c = getDb().prepare('SELECT * FROM wb_doc_claims WHERE id = ?').get(id) as ClaimRow | undefined
  if (!c) return undefined
  const sources = (getDb().prepare('SELECT * FROM wb_doc_sources WHERE claim_id = ? ORDER BY created_at').all(id) as SourceRow[]).map(officialSourceAccepted)
  return { ...c, sources, strength: claimStrength(sources) }
}

export function listClaims(itemId: string): ClaimView[] {
  ensureDocModelTables()
  const rows = getDb().prepare('SELECT id FROM wb_doc_claims WHERE work_item_id = ? ORDER BY created_at').all(itemId) as { id: string }[]
  return rows.map((r) => claimView(r.id) as ClaimView)
}

export function removeClaim(itemId: string, id: string): ModelResult<{ removed: string }> {
  ensureDocModelTables()
  const c = getDb().prepare('SELECT id FROM wb_doc_claims WHERE id = ? AND work_item_id = ?').get(String(id || ''), itemId) as { id: string } | undefined
  if (!c) return { ok: false, code: 'not_found', detail: 'no claim with this id in this work item' }
  getDb().transaction(() => {
    getDb().prepare('DELETE FROM wb_doc_sources WHERE claim_id = ?').run(c.id)
    getDb().prepare('DELETE FROM wb_doc_claims WHERE id = ?').run(c.id)
  })()
  return { ok: true, removed: c.id }
}

/** A kifejezett megerosites szovege (K-1.9); az altalanos "atneztem" nem ez. */
export const CONFIRM_TEXT = { hu: 'Igen, ezt vállalom, így kerüljön be.', en: 'Yes, I stand by this; include it as it is.' } as const

/**
 * A tulajdonos allitasonkenti megerositese (K-1.9). CSAK a tulajdonos
 * kattintasa hivhatja (a hivo utvonal ellenorzi), agent eszkoz nincs ra.
 */
export function confirmOwnerClaim(itemId: string, claimId: string, by: string | null, lang: 'hu' | 'en'): ModelResult<{ claim: ClaimView }> {
  ensureDocModelTables()
  const c = claimView(String(claimId || ''))
  if (!c || c.work_item_id !== itemId) return { ok: false, code: 'not_found', detail: 'no claim with this id in this work item' }
  const owner = c.sources.filter((s) => s.kind === 'owner')
  if (!owner.length) return { ok: false, code: 'bad_input', detail: 'this claim has no statement of the owner to confirm' }
  getDb().prepare('UPDATE wb_doc_sources SET confirmed_at = ?, confirmed_by = ?, confirmed_text = ? WHERE claim_id = ? AND kind = \'owner\'')
    .run(now(), by, CONFIRM_TEXT[lang], c.id)
  return { ok: true, claim: claimView(c.id) as ClaimView }
}

/** A meg fuggo (a feldolgozas alatt allo irat miatt meg nem ellenorzott) irat-forrasok ujraellenorzese.
 *  Also a source that was "not found" only because its file was missing from the project folder (e.g. after a restore)
 *  is checked again, so it turns green by itself once the file is back (Boss, 2026-10-16). */
export function recheckPendingSources(itemId: string, world: SourceWorld): number {
  ensureDocModelTables()
  const rows = getDb().prepare(`SELECT s.* FROM wb_doc_sources s JOIN wb_doc_claims c ON c.id = s.claim_id
    WHERE c.work_item_id = ? AND s.kind = 'document'
      AND (s.verdict = 'pending' OR (s.verdict = 'not_found' AND s.detail = 'the file is not in the project folder'))`).all(itemId) as SourceRow[]
  let changed = 0
  // #794: an "owner said" source nobody said in the chat, but whose words stand in an attached document, becomes that document's source.
  const unsaid = getDb().prepare(`SELECT s.* FROM wb_doc_sources s JOIN wb_doc_claims c ON c.id = s.claim_id
    WHERE c.work_item_id = ? AND s.kind = 'owner' AND s.verdict = 'not_in_chat'`).all(itemId) as SourceRow[]
  for (const s of unsaid) {
    const f = findInItemDocuments(world, s.said || '')
    if (!f) continue
    getDb().prepare("UPDATE wb_doc_sources SET kind = 'document', path = ?, page = ?, quote = ?, verdict = ?, detail = ?, checked_at = ? WHERE id = ?")
      .run(f.path, f.page, f.quote, f.verdict, f.detail, now(), s.id)
    changed++
  }
  for (const s of rows) {
    const r = checkDocumentSource(world, s.path || '', s.page || 0, s.quote || '')
    if (r.verdict !== 'pending' && !(s.verdict === 'not_found' && r.verdict === 'not_found' && r.detail === s.detail)) {
      getDb().prepare('UPDATE wb_doc_sources SET verdict = ?, detail = ?, checked_at = ? WHERE id = ?').run(r.verdict, r.detail, now(), s.id)
      changed++
    }
  }
  return changed
}

// ---------------------------------------------------------------------------
// Atirasi javaslat: "egyszerubben" / "hivatalosabban" (K-1.20)
// ---------------------------------------------------------------------------
//
// Az agent NEM irja at helyben a bekezdest: javaslatot tesz, amit a
// tulajdonos a vazlatban lat az eredeti mellett, es egy kattintassal elfogad
// vagy elvet (mint a Word / Google Docs "javaslat" modja). Igy semmi nem
// valtozik a hata mogott, es latja, ha egy forrasolt allitas kiesne.

export const REWRITE_STYLES = ['simpler', 'formal', 'other'] as const
export type RewriteStyle = typeof REWRITE_STYLES[number]
/** Csak szoveges blokkokat irunk at; a tablazat es az alairas szerkezet, nem stilus kerdese. */
export const REWRITABLE_KINDS: readonly BlockKind[] = ['paragraph', 'list', 'footnote']

export interface RewriteView {
  style: RewriteStyle
  text: string
  /** A bekezdes azota megvaltozott: a javaslat a regi szovegre szolt, nem fogadhato el. */
  stale: boolean
  /** Ezek a forrasolt allitasok esnenek ki (a szoveguk nincs benne a javaslatban). */
  would_drop: string[]
  created_at: number
  created_by: string | null
}

interface RewriteRow { block_id: string; work_item_id: string; style: RewriteStyle; text: string; base_text: string; created_at: number; created_by: string | null }

function droppedClaims(blockId: string, text: string): string[] {
  const norm = normalizeForMatch(text)
  return (getDb().prepare('SELECT text FROM wb_doc_claims WHERE block_id = ? ORDER BY created_at').all(blockId) as { text: string }[])
    .filter((c) => !norm.includes(normalizeForMatch(c.text))).map((c) => c.text)
}

function rewriteView(r: RewriteRow, blockText: string): RewriteView {
  return { style: r.style, text: r.text, stale: r.base_text !== blockText, would_drop: droppedClaims(r.block_id, r.text), created_at: r.created_at, created_by: r.created_by }
}

export function proposeRewrite(itemId: string, blockId: string, input: { text?: unknown; style?: unknown }, by: string | null): ModelResult<{ rewrite: RewriteView }> {
  ensureDocModelTables()
  const b = getBlock(itemId, String(blockId || ''))
  if (!b) return { ok: false, code: 'not_found', detail: 'no block with this id in this work item' }
  if (!REWRITABLE_KINDS.includes(b.kind)) return { ok: false, code: 'bad_input', detail: `only ${REWRITABLE_KINDS.join(', ')} blocks can be rewritten this way; edit a ${b.kind} with doc.updateBlock` }
  const text = blockText(input.text)
  if (!text) return { ok: false, code: 'bad_input', detail: 'the text must not be empty' }
  if (text === b.text) return { ok: false, code: 'bad_input', detail: 'the proposal is the same as the current text' }
  const style = REWRITE_STYLES.includes(input.style as RewriteStyle) ? input.style as RewriteStyle : 'other'
  getDb().prepare(`INSERT INTO wb_doc_rewrites (block_id, work_item_id, style, text, base_text, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(block_id) DO UPDATE SET style = excluded.style, text = excluded.text, base_text = excluded.base_text, created_at = excluded.created_at, created_by = excluded.created_by`)
    .run(b.id, itemId, style, text, b.text, now(), by)
  return { ok: true, rewrite: rewriteView(getDb().prepare('SELECT * FROM wb_doc_rewrites WHERE block_id = ?').get(b.id) as RewriteRow, b.text) }
}

/**
 * A javaslat elfogadasa: CSAK a tulajdonos kattintasa (a hivo utvonal
 * ellenorzi). A szoveget az agent irta, ezert a blokk szerzoje nem valtozik
 * "tulajdonos irta"-ra; a kieso allitasok a forrasaikkal egyutt kiesnek (ezt
 * a felulet elore mutatta).
 */
export function acceptRewrite(itemId: string, blockId: string): ModelResult<{ block: BlockRow; dropped_claims: number }> {
  ensureDocModelTables()
  const b = getBlock(itemId, String(blockId || ''))
  const r = b ? getDb().prepare('SELECT * FROM wb_doc_rewrites WHERE block_id = ?').get(b.id) as RewriteRow | undefined : undefined
  if (!b || !r) return { ok: false, code: 'not_found', detail: 'no rewrite proposal for this block' }
  if (r.base_text !== b.text) return { ok: false, code: 'rewrite_stale', detail: 'the block changed since the proposal was made' }
  const out = updateBlock(itemId, b.id, { text: r.text, author: 'agent' })
  if (out.ok) getDb().prepare('DELETE FROM wb_doc_rewrites WHERE block_id = ?').run(b.id)
  return out
}

export function dismissRewrite(itemId: string, blockId: string): ModelResult<{ removed: string }> {
  ensureDocModelTables()
  const r = getDb().prepare('DELETE FROM wb_doc_rewrites WHERE block_id = ? AND work_item_id = ?').run(String(blockId || ''), itemId)
  return r.changes ? { ok: true, removed: String(blockId) } : { ok: false, code: 'not_found', detail: 'no rewrite proposal for this block' }
}

// ---------------------------------------------------------------------------
// A teljes nezet es a veglegesites elotti ellenorzes (K-1.14, K-1.22)
// ---------------------------------------------------------------------------

export interface SectionView extends SectionRow {
  blocks: (Omit<BlockRow, 'pfmt'> & { pfmt: ParaFmt | null; claims: ClaimView[]; missing: string[]; rewrite: RewriteView | null })[]
  /** Hiany-jelolesek + nem igazolt allitasok szama a fejezetben. */
  problems: number
  /** #534: the title is the program's placeholder -- no heading is drawn for the section. */
  untitled: boolean
}

export function missingMarks(text: string): string[] {
  return (text.match(MISSING_MARK_RE) || []).map((m) => m.trim())
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const r of rows) {
    const list = out.get(key(r))
    if (list) list.push(r)
    else out.set(key(r), [r])
  }
  return out
}

export function documentOutline(itemId: string): { sections: SectionView[] } {
  ensureDocModelTables()
  const claims = listClaims(itemId)
  const blocks = listBlocks(itemId)
  const rewrites = new Map((getDb().prepare('SELECT * FROM wb_doc_rewrites WHERE work_item_id = ?').all(itemId) as RewriteRow[]).map((r) => [r.block_id, r]))
  // grouped once: filtering the whole list for every section / block grows with the square of the document
  const bySection = groupBy(blocks, (b) => b.section_id)
  const byBlock = groupBy(claims, (c) => c.block_id)
  const sections = listSections(itemId).map((s) => {
    const bs = (bySection.get(s.id) ?? []).map((b) => {
      const rw = rewrites.get(b.id)
      return { ...b, rich: richMatches(b.rich, b.text) ? b.rich : null, align: isBlockAlign(b.align) ? b.align : null, pfmt: parsePfmt(b.pfmt ?? null) as ParaFmt | null, claims: byBlock.get(b.id) ?? [], missing: missingMarks(b.text), rewrite: rw ? rewriteView(rw, b.text) : null }
    })
    const problems = bs.reduce((n, b) => n + b.missing.length, 0)
    return { ...s, align: isBlockAlign(s.align) ? s.align : null, rich: richMatches(s.rich, s.title) ? s.rich : null, blocks: bs, problems, untitled: isPlaceholderSectionTitle(s.title) }
  })
  return { sections }
}

export interface CheckItem { key: string; ok: boolean; count: number; total?: number; detail?: string[]; /** #807: points of the row the owner ticked off in the to-do list. */ ticked?: number }

/**
 * A VEGLEGESITES elotti ellenorzes (K-1.22). Minden sor egy feltetel; #751 ota
 * egyik sem akadaly: a tartalmi pontok teendove valnak, az alairas es a
 * mellekletek egy "ennek ellenere veglegesitem" pipat kernek. A tulajdonos
 * sajat kezzel irt blokkjai tajekoztatasul szerepelnek (a sajat szavaiert
 * felel), nem akadalyoznak.
 */
export function documentCheck(itemId: string, resolve?: FileResolver): { ready: boolean; needs_override: boolean; items: CheckItem[] } {
  const { sections } = documentOutline(itemId)
  const claims = sections.flatMap((s) => s.blocks.flatMap((b) => b.claims))
  const blocks = sections.flatMap((s) => s.blocks)
  const sources = claims.flatMap((c) => c.sources)
  const docSources = sources.filter((s) => s.kind === 'document')
  const docBad = docSources.filter((s) => s.verdict !== 'verified')
  const official = sources.filter((s) => s.kind === 'official')
  // an official source (statute, ruling) is accepted as given: it never holds the finalizing back (Boss, 2026-11-06)
  const officialBad: SourceRow[] = []
  const inferenceOnly = claims.filter((c) => c.strength === 'inference')
  const missing = blocks.flatMap((b) => b.missing)
  // #534: a chapter is what the owner made with a real heading. The section the program keeps behind a page without
  // headings (its title is only the placeholder) has no status control on the page any more, so it cannot hold the
  // finalizing back: only the titled sections are counted, and a document without any is ready on this point.
  const titled = sections.filter((s) => !isPlaceholderSectionTitle(s.title))
  // #568: the chapter status is information, not a gate. Only a chapter the owner EXPLICITLY marked 'in_progress'
  // holds the finalizing back; a never-touched 'todo' chapter does not (a court filing follows the same rule).
  const notDone = titled.filter((s) => s.status === 'in_progress')
  const items: CheckItem[] = [
    { key: 'sections_done', ok: sections.length > 0 && notDone.length === 0, count: notDone.length, total: titled.length, detail: notDone.map((s) => s.title) },
    { key: 'missing_data', ok: missing.length === 0, count: missing.length, detail: missing },
    { key: 'unverified_references', ok: officialBad.length === 0, count: officialBad.length, total: official.length, detail: officialBad.map((s) => s.citation || '') },
    {
      key: 'quotes_verified', ok: docBad.length === 0, count: docSources.length - docBad.length, total: docSources.length,
      detail: docBad.map((s) => `${s.path}:${s.page} -- ${s.verdict}`),
    },
    // Boss TG 3443/3445 + TG 4511 (#843): there is NO check for statements without a verified source. What the owner says is so;
    // only quotes from attached documents and official references are checked.
    { key: 'inference_as_fact', ok: true, count: inferenceOnly.length, detail: inferenceOnly.map((c) => c.text) },
    { key: 'owner_written', ok: true, count: blocks.filter((b) => b.owner_edited_at).length },
  ]
  // MELLEKLETEK (K-1.18): csak ha van melleklet, vagy a szoveg hivatkozik egyre.
  const ax = annexCheck(itemId, resolve)
  if (ax.total || ax.dangling.length) {
    items.push({ key: 'annexes', ok: ax.ok === ax.total && !ax.dangling.length, count: ax.ok, total: ax.total })
    if (ax.dangling.length) items.push({ key: 'annex_dangling', ok: false, count: ax.dangling.length, detail: ax.dangling })
    if (ax.missing_files.length) items.push({ key: 'annex_missing_file', ok: false, count: ax.missing_files.length, detail: ax.missing_files })
    if (ax.unsupported.length) items.push({ key: 'annex_unsupported', ok: false, count: ax.unsupported.length, detail: ax.unsupported })
  }
  // ANNEX TITLE LANGUAGE (owner, 2026-11-08): the cover page of an annex carries its title in the document's language.
  const titleBad = annexTitleIssuesAuto(itemId)
  if (titleBad.length) items.push({ key: 'annex_title_language', ok: false, count: titleBad.length, detail: titleBad.map((b) => `${b.label}: ${b.title}`) })
  // PICTURES (Boss TG 2901): a picture block whose file is gone would end up as a warning line in the final PDF.
  const pics = blocks.filter((b) => b.kind === 'image')
  if (pics.length) {
    const gone = pics.map((b) => imageBlockParts(b.text).path).filter((p) => { const abs = resolveLifePath(p); return !abs || !existsSync(abs) }).map((p) => p.split('/').pop() || p)
    items.push({ key: 'image_missing_file', ok: gone.length === 0, count: gone.length, total: pics.length, detail: gone })
  }
  // HANDWRITTEN SIGNATURE (Boss TG 3618): a letter that ends in a signature block should carry the owner's
  // signature picture. A WARNING only (ok stays true): a plain e-mailed reply needs none by law, so it never
  // holds the finalizing back; it shows on the Gaps tab so the owner sees it before sending.
  const hasSignatureBlock = blocks.some((b) => b.kind === 'signature')
  const hasSignaturePicture = pics.some((b) => {
    const name = (imageBlockParts(b.text).path.split('/').pop() || '').toLowerCase()
    return SIGNATURE_TERMS.some((term) => name.includes(term))
  })
  items.push({ key: 'signature_missing', ok: true, count: hasSignatureBlock && !hasSignaturePicture ? 1 : 0 })
  // LETTER HEAD (Boss, 2026-11-02): a letter to a court / authority carries a labelled, framed sender and recipient. Content
  // point -> to-do list (#751), never a gate on finalizing.
  const headMissing = letterHeadMissing(blocks)
  if (headMissing) items.push({ key: 'letter_head_missing', ok: false, count: headMissing })
  // LETTER SPACING (Boss, 2026-11-03): subject, references, salutation and closing stand apart by blank lines. A content point ->
  // to-do list (#751), never a gate on finalizing. ok:false on purpose (#848): an ok:true row is skipped by the to-do list and by the
  // open-points box, and the check list would show it with a tick.
  const spacingMissing = letterSpacingMissing(blocks)
  if (spacingMissing) items.push({ key: 'letter_spacing_missing', ok: false, count: spacingMissing })
  // KOVETKEZETESSEG (K-1.19): nevek, ugyszam, datumok, osszegek, cimek. A tulajdonos
  // altal szandekosnak jelolt elteres nem allitja meg a veglegesitest.
  const cons = consistencyIssues(itemId)
  const open = cons.filter((i) => !i.acked)
  items.push({ key: 'consistency', ok: open.length === 0, count: open.length, total: cons.length, detail: open.map((i) => `${i.kind}: ${i.values.join(' / ')}`) })
  // NYELVI VALTOZAT (K-1.28): leforditatlan vagy elavult fejezettel nem veglegesitheto.
  items.push(...variantCheckItems(itemId))
  // #807: a point the owner ticked off in the to-do list is settled, not open any more.
  const shown = applyTickedTodos(itemId, items)
  // #751: `ready` only says whether every point is clear; nothing here holds the finalizing back any more. The content
  // points go to the to-do list, and only the signature / annexes ask for the owner's "finalize anyway" tick.
  return { ready: shown.every((i) => i.ok), needs_override: needsOverride(shown), items: shown }
}
