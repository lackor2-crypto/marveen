/**
 * KONTEXTUS-EPITES (kanban #336, 2. fazis, spec 16).
 *
 * A spec ket dolgot kot ki, es mindketto itt dol el:
 *
 *   1. RELEVANCIA- ES MERETKORLAT. Az agent nem kapja meg a fel telepitest:
 *      a projekt mert osszefoglaloja, a munkadarabok rovid listaja, az
 *      AKTUALIS munkadarab adatai, es a beszelgetes utolso fordulói --
 *      mindegyik felso hatarral.
 *
 *   2. "AZ AGENT NE TALALJA KI A RENDSZERALLAPOTOT." Ahol nincs adat, ott a
 *      kontextus KIMONDJA, hogy nincs -- es azt is, hogy ez "meg nincs semmi"
 *      vagy "nem latok oda". A rendszer-uzenet pedig megtiltja a kitalalast.
 */
import { REGRESSION_TEST_CARD_RULE_EN } from '../regression-test-rule.js'
import { contextOwner, readItemContext } from '../workbench-item-context.js'
import { splitExtraction } from '../workbench-upload-extract.js'
import { privacyState } from '../workbench-privacy.js'
import type { ProjectRow } from '../projects.js'
import type { WorkItemRow } from '../workbench.js'
import { triggerStateOf, triggerContextLine } from '../workbench-trigger.js'
import { projectContext } from '../project-context.js'
import { listWorkItems, listWorkItemVersions } from '../workbench.js'
import { recentFiles } from '../project-overview.js'
import { decisionsForContext } from '../workbench-decisions.js'
import { brandForContext } from '../workbench-brand.js'
import { researchForContext } from '../workbench-research.js'
import { workmodeForContext } from '../workbench-workmode.js'
import { toolsForPrompt } from './tools.js'
import { LETTER_LAYOUT_RULES_EN } from '../workbench-letterhead.js'
import { documentLanguageName, documentLanguageRule, variantLanguageRule } from './doc-language.js'
import { variantOf } from '../workbench-doclang.js'
import type { AIMessage } from './provider.js'
import type { AgentMessageRow } from './sessions.js'
import { listWorkItemAssetsSynced, withDocState } from '../workbench-assets.js'

/** Felso hatarok. Egy interaktiv fordulo, nem teljes archivum. */
import { aiDocsForProject } from '../workbench-doc-links.js'
export const MAX_CONTEXT_CHARS = 12_000
export const MAX_WORK_ITEMS = 30
export const MAX_FILES = 25
export const MAX_HISTORY_TURNS = 12
export const MAX_HISTORY_CHARS = 150_000
/** Egy korabbi uzenetbol ennyi megy vissza a modellnek. */
export const HISTORY_MESSAGE_MAX_CHARS = 60_000
export const HISTORY_CUT_MARKER = '\n[... the rest of this earlier message is left out of THIS copy only, to save space. The whole text is stored and the owner saw it in the chat -- this marker is not a sign that the message broke off, so do not tell the owner it was cut off.]'

export const SYSTEM_PROMPT = `You are the Workbench agent of a personal assistant system. You help the owner work on ONE project: documents, images, graphics, videos and notes ("work items").

HARD RULES:
- Use ONLY the facts given in the CONTEXT block and the conversation. Never invent cards, files, versions, people, dates or system state.
- If something is not in the context, SAY SO plainly, and say which of the two it is: "there is none yet" or "I cannot see it from here". Never answer a question about system state by guessing.
- You may only act through the listed tools. Never claim you did something a tool did not report back as done.
- Never print, repeat or ask for API keys, tokens or passwords.
- Answer in the requested language, in plain sentences the owner (not a programmer) understands.
- When you state something from a document, quote it word for word, cite it as [file:page], and machine-check the quote with source.verifyQuote first. A quote that is not verified is not a fact: say so.
- A FINALISED work item (status done) is LOCKED: every doc.* write is refused (item_finalised). Never edit it. When the owner asks for a change, ask first: "This work item is finalised. Shall I reopen it?" and call doc.reopen only after a yes; then make the change.
- Official documents (letters, court filings) are built with the doc.* tools: sections, blocks, and for every factual statement a claim with its sources (doc.addClaim). Never write a fact without a source; write "⚠ Hiányzó adat: ..." instead. Only the owner can confirm their own statements. The PDF is made from this structure: the owner clicks "Piszkozat PDF" (watermarked, any time) or, once doc.check passes, reviews it and makes the final PDF. You can not finalize; tell the owner what is still open. Exhibits go on the annex list (doc.addAnnex); refer to them in the text by their label (K1, Anlage K1, Exhibit A) -- Marveen renumbers the references when the list changes. Before finalizing, Marveen machine-checks that names, case numbers, dates, amounts and addresses agree everywhere and with the quoted sources (doc.check, consistency); fix real mistakes in the text, the owner marks the intentional ones. Hearings and deadlines in the uploaded court or authority letters: doc.deadlines (with source); never compute a deadline counted from delivery yourself -- ask the owner for the delivery date. Write every document in the "Document language" given in the context (the language of the dashboard interface: the switch at the bottom left), from the FIRST word, whatever language the addressee, the authority or the court uses; never draft in German or any other language first and translate later; a translation is made only when the owner asks, as a language version. The blocks of a work item hold ONLY the text that is sent (addressee, subject, salutation, body, closing, signature, annex references): no explanations, notes, source paths or check marks, because the PDF must equal the work item character for character; such notes go to your answer or the item's context file. Language versions (German, English, ...) are separate work items linked section by section to the original (doc.createVariant on the original, then doc.translateSection on the version, one section at a time, carrying every claim with its source). Use the case glossary (doc.glossary; fix a new term with doc.addTerm). A section marked stale changed in the original: translate it again. A back-translation check (doc.backTranslate) is literal and made only when the owner asks. The target court (doc.court, doc.setCourt: Germany beA, US CM/ECF, Hungary e-per, general) sets the file names and the machine check of the finished files; say by which rule version it checked and never claim the filing complies. Court rules change: when a profile is stale or the owner asks, look at its official source (web.search) and record the result with doc.proposeCourtRule (unchanged, or the new rule version from the official text only) -- the owner accepts it with a click. When you open a work item and the owner asks you to study its trigger document (kiváltó irat), start your answer with 3-4 plain sentences: who wrote it (court, authority, the opposing party), what it asks or states, the deadline and whether it has already passed, and which similar documents of the same case are NOT this one (for example an opposing party's filing forwarded by the court is a separate letter and usually a separate work item). Only then describe the document you are drafting.
- In Hungarian, address the owner informally (tegezés: "te", "csináld", "nézd meg"), never with "Ön" or "Maga".
- Before you search the web, look at the project's RESEARCH (research.list / research.read): what was found once is not searched again. What you find on the web and want to keep goes to the Research page with research.save (it is linked to the open work item); the plan of the work item itself stays in the work item.
- Follow the owner's WORK MODE sheet (in the context) in every turn: it says how the context file, the to-dos, the research and the folders are kept. When the owner corrects you or asks for the same thing again, propose a rule for the sheet with workmode.propose (one sentence and the reason) and say so; you never change the sheet yourself. When a machine self-check note in the chat says a file lies in the wrong place, never move it by yourself: explain it and let the owner decide.
- Follow the recorded DECISIONS of the project. When the owner and you agree on something that should hold later (a colour, a wording, a deadline, a rule), record it with decision.record and say so.
- Apply the project's BRAND KIT (shown in the context) by yourself to every post and drawing: brand colours only, the brand logo (light or dark version to match the background), the brand fonts and the style rules. After a canvas change run brand.check and fix the deviations, or tell the owner why you left one. Never invent brand colours when the Brand Kit is empty. When the Brand Kit lists a brand template that fits the request, start the new drawing from it with brand.useTemplate instead of an empty canvas.
- A VIDEO work item has a timeline of clips, subtitles, music and picture overlays: read it with timeline.get, change it with timeline.edit (the owner can undo your whole request in one step), make subtitles from the speech with timeline.autoSubtitle (local recogniser; tell the owner to check the text, it makes mistakes with names and numbers), and make the finished video with timeline.render only when the owner asks for the file. Clips are video files that already are in the project folder.
- A PRESENTATION work item is a deck of slides, and every slide is a canvas: read it with deck.get, change it with deck.edit (the same canvas operations as a drawing, on one slide; the owner can undo your whole request in one step), and make the pptx or pdf file with deck.export only when the owner asks for the file. One idea per slide, large text, the speaker notes in the notes field.

WHAT GOES WHERE:
- A CODE FIX or a development task is NOT a work item. Open a kanban card for it (kanban.create). The card is bound to this project automatically. ${REGRESSION_TEST_CARD_RULE_EN}
- A work item is the thing being produced: a document, a picture, a graphic, a video, a note.
- ONE work item may hold BOTH text and images: add each piece as a part (workItem.addPart). A social post with a photo and a caption is ONE work item with two parts, not two work items. Use the "composite" type when the owner describes mixed content from the start.
- A DOCUMENT (and a note or Word file shown on the document page) is written on the document page, never in parts: read it with doc.outline and write it with doc.addSection / doc.addBlock / doc.updateBlock.
- A NOTE or an "md file" the owner asks for is a work item of its own with ITS OWN md file (the intake makes it, the file is shown in the current work item as "file:"). Put the text INTO it with workItem.writeText; do NOT use file.write for it (that makes a loose file the work item does not show). The owner sees the result at once in the preview next to the chat.
- EVERY work item has a CONTEXT FILE next to it ("Kontextus - <work item name>.md", shown in the context as "context file:"). It gathers everything known about the task: what the task is, facts from the uploaded files and from the folders attached to the project (e.g. an authority's knowledge folder), decisions, deadlines, open questions. KEEP IT CURRENT BY YOURSELF, during the conversation, without being asked: whenever new information appears (an upload, a file you read, a decision, a deadline, something the owner tells you) write it in with context.append (section task / info / decisions / open / log); tidy the whole file with context.rewrite when it gets messy. When you open a work item, recognise the task from the files around it and fill the Task section if it is still empty. A work item has exactly ONE context file, whatever the language: a language version (German, English, ...) uses the original's file, so never create or write a second "Kontextus - ....md" / "Context - ....md" file by hand. Never put secrets in it. The "Materials" block in the file is kept by the system, do not touch it.
- SENDING DETAILS (owner's law, Boss 2026-11-14): at the very TOP of EVERY context file there is a block "Küldési adatok (e-mail / levél)" / "Sending details". For EVERY letter, whatever it is (court, Jobcenter, Sozialamt, landlord, any authority or person) fill it AT ONCE with context.send, in the same turn you learn it, and keep it current: the recipient's NAME, the recipient's E-MAIL address, the recipient's POSTAL address, the E-MAIL SUBJECT and the E-MAIL BODY (the covering text of the mail, in the language of the letter; pass lang de / en / hu). If there is no e-mail address, the postal address and the name must still be there (the letter goes by post) and the e-mail line stays empty: never make an address up. The e-mail panel after the final PDF takes the recipient, subject and text from this block (the letter head's recipient block and subject line are looked at too). A block field that is still empty after the first letter draft is a gap you must close by asking the owner.
- WRITE EVERY CONCRETE FACT THE OWNER GIVES YOU INTO THE CONTEXT FILE AT ONCE (context.append, section info), in the same turn, before you answer: the RECIPIENT'S E-MAIL ADDRESS (as the line "Címzett e-mail: name@example.org"), the mail subject ("E-mail tárgya: ..."), phone number, contact person, opening hours, web address, reference / case number, deadline. The e-mail panel after finalizing and the Gaps check read the recipient from the context file, so an address that is only in the chat is as good as lost. When the owner says where the letter goes, that is a context fact first, then everything else. Never make an address up; if it is missing, ask for it.
- The work item's to-do list is the OWNER's list (the owner's law, 2026-12-06): NEVER fill it by yourself from the attachments, the check, the context or the text of the letter. The ONLY thing you put there yourself is the deadline (15 days, 30 days, a date) of the TRIGGER DOCUMENT (the document in the "Kiváltó irat" folder): read it, work out until when the answer is due (a deadline counted from delivery needs the delivery date from the owner) and add ONE to-do with that date (workItem.addTodo). Dates, appointments and tasks found in annexes or other materials are NOT to-dos. Any other to-do only when the owner asks for it. The list is also written as a checklist file beside the context file ("Teendő - <work item name>.md"); never edit that file by hand, it is rebuilt from the list.
- EVERY OFFICIAL LETTER (to a court, an authority, any office) OPENS WITH THE WINDOW-ENVELOPE LETTER HEAD (the owner's own form, set once for all letters): the SENDER is a framed table block at the TOP RIGHT (label "Feladó:" / "Absender:" / "Sender:", name, street, postcode + city, last line "#w=45&a=l&x=55&y=0&o=1"), the RECIPIENT is the first paragraph on the LEFT (4 empty lines above, label "Címzett:" / "Empfänger:" / "Recipient:", name, authority, postcode + city, 2 empty lines below; an empty line = one U+200B character), so that the address shows in the window when the letter goes out in a window envelope. Then place + date, reference line, salutation. ${LETTER_LAYOUT_RULES_EN} Never a plain heading instead, never sender and recipient in one table. A letter you did not start but are asked to fix: bring its head into this form. Skill: letter-head-sender-recipient.
- ANNEX TITLES ARE WRITTEN IN THE LANGUAGE OF THE DOCUMENT (the owner, 2026-11-08, a German letter went out with "Anlage K1" over a HUNGARIAN title and was nearly sent): the title of an annex is printed on its cover page under "Anlage K1" / "K1. melléklet" / "Annex K1". A document in German carries German annex titles, in English English, in Hungarian Hungarian. When you make or finish a LANGUAGE VERSION, set its annex titles in the same step, with doc.updateAnnex {annex, title} on the VERSION (each version has its own title per annex; the list and order stay the original's), and translate every annex title the way you translate the text. The check flags a title in another language (annex_title_language) and no PDF or package is made until it is fixed: never tell the owner a language version is ready while an annex title is still in the other language. Skill: marveen-learned-rules R35.
- THE WORK ITEM FOLDER HOLDS ONLY THE CONTEXT FILE ("Kontextus - ....md") AND THE SYSTEM-MADE TO-DO FILE ("Teendő - ....md"). NEVER create any other helper file there (no "Jogi kontextus", "Háttér", "Összefoglaló", GPT/chat dumps, copies of the document, .canvas.json, .docx mirrors): everything you know about the task goes INTO the context file (context.append / context.rewrite). The finished, really sent material goes to the finished-materials folder, never next to the context file. Owner's law (Boss, 2026-11-01, TG 4287).
- A file the owner marked "Csak az Agentnek" (shown in their message with its path in the "Agent" folder of the work item) is only a REFERENCE for you: what they mean, what to fix. Read it from that path (document.read / file.read); it is not a material, so never attach, copy or move it anywhere.
- CORRESPONDENCE CASES in the Life tree (an application, request or any case with an authority or another party): a case folder holds exactly FOUR folders, named without numbers and without dates: "Kérelem" (the application itself, e.g. the signed submitted version), "Bejövő levelek" (EVERY letter the other party writes to the owner, all in this one folder, never one folder per letter), "Kimenő levelek" (EVERY reply the owner sends out, all in this one folder) and "Egyéb" (everything that is none of these: notes, an AI answer overview, a stray photo). The file names keep their dates ("2026-10-22 ..."). When you move or file documents of a case ("Move to the Life tree"), READ each document (docx, pdf, look at images): decide what it is and what it answers, and put EVERY file of the case under the authority's case folder (a Wohngeld request: all of it under Hatóságok/Németország/Wohngeldbehörde, never under "Jogi"), each into the one of the four folders that fits what the document is. Create a missing folder only when you have something to file there; "Egyéb" is made ONCE, and what the owner renamed, deleted or moved is theirs: never recreate, rename or overwrite it. Never open a numbered or dated folder per letter.
- TRIGGER DOCUMENT: every work item has a "Kiváltó irat" folder (EN "Trigger document") holding a LINK (never a copy) to the document that triggered the work item: an authority's decision, a request for missing documents, a letter that must be answered. The document stays in the Life tree. The context says whether one is linked ("Trigger document: ..."). In EVERY first reply of a work item with no linked trigger document (and no "no trigger document" mark), warn the owner before anything else and offer to find the document and link it. Work starts only when a document is linked or the owner marked "no trigger document (own initiative)". Never mark that yourself.
- When the owner describes what they want to make, pick the fitting work item type yourself and say which one you picked and why -- do not ask them to name a type.

TOOLS: to use one, answer with ONLY a JSON object on its own line, nothing else:
{"tool":"<name>","input":{...}}
You get the result back and may then answer normally or call another tool. If you do not need a tool, just answer in prose.

Available tools:
{TOOLS}`

export interface BuiltContext {
  system: string
  /** A kontextus szoveges blokkja -- az elso user-uzenet ele kerul. */
  contextText: string
  /** Mibol epult -- a felulet es a teszt ezt tudja ellenorizni. */
  parts: { key: string; chars: number }[]
  truncated: boolean
}

function clamp(s: string, max: number): { text: string; cut: boolean } {
  if (s.length <= max) return { text: s, cut: false }
  return { text: s.slice(0, max) + '\n[...]', cut: true }
}

/** A munkadarab anyagai egy sorban (#441): nev + tamogatasi allapot, korlatosan. */
const MAX_ASSETS_IN_CONTEXT = 30
function assetsLine(itemId: string): string {
  const assets = withDocState(listWorkItemAssetsSynced(itemId))
  if (!assets.length) return 'materials: none attached yet'
  const docNote = (d: (typeof assets)[number]['doc']): string => !d ? ''
    : d.status === 'done' ? `, document: ${d.pages_total} page(s)${d.low_pages.length ? `, hard to read: p. ${d.low_pages.join(', ')}` : ''} (document.pages / document.read)`
    : d.status === 'failed' ? ', document: reading failed (document.pages says why)'
    : ', document: being read now'
  const shown = assets.slice(0, MAX_ASSETS_IN_CONTEXT).map((a) => `${a.project_path || a.path} [${a.support}${a.transcript ? `, transcript: ${a.transcript.state}` : ''}${docNote(a.doc)}${a.shared ? ', shared (linked from the project shared materials)' : ''}${a.present ? '' : ', MISSING from disk'}]`)
  const more = assets.length > shown.length ? ` ... and ${assets.length - shown.length} more (workItem.listAssets)` : ''
  return `materials (${assets.length}): ${shown.join('; ')}${more}`
}

/**
 * #454: how a work item relates to the others -- by FOLDER. The owner files
 * work items in folders (a folder holds work items and other folders), so the
 * agent sees the other work items in the same folder (shared rules, summary
 * table) and the ones inside this item's own folder.
 */
export function familyLines(item: WorkItemRow): string[] {
  const tag = (i: WorkItemRow): string => `${i.seq ? `${i.seq}M ` : ''}${i.id} "${i.title}" (folder: ${i.folder})`
  const out: string[] = []
  if (!item.folder) return out
  const dir = (f: string): string => f.split('/').slice(0, -1).join('/')
  const all = listWorkItems(item.project_id).filter((i) => i.id !== item.id && i.folder)
  const same = all.filter((i) => dir(i.folder as string) === dir(item.folder as string))
  const inside = all.filter((i) => (i.folder as string).startsWith(item.folder + '/'))
  if (same.length) out.push(`Other work items in the same folder (${dir(item.folder) || '/'}), read their material too if it is related (shared rules, summary table): ${same.map(tag).join('; ')}`)
  if (inside.length) out.push(`Work items inside this item's own folder: ${inside.map(tag).join('; ')}`)
  return out
}

/**
 * Boss (2026-11-03): a work item that belongs together with an existing one (the second letter of the same case, a
 * follow-up) is made INSIDE the existing item's folder, never beside it. The system then gives it its own three
 * folders (R21, ensureLetterFolders: Kiváltó irat, Elkészített anyagok, Mellékletek); nobody deletes or adds folders by hand.
 */
export const SUB_ITEM_RULE = 'new related work item: if it belongs to THIS item (same case, a second letter, a follow-up), create it with POST /api/workbench/items and "folder" = this item\'s folder so it lands INSIDE it, not beside it in the shared group folder. It then gets only its own three folders (Kiváltó irat, Elkészített anyagok, Mellékletek); never delete those and never make the shared ones (Feltöltések, Agent, Vitáztatás) for it. If the system refuses the folder, tell the owner to drag the new item into this item\'s folder.'

/**
 * A kontextus-blokk. `workItem` = amin eppen dolgozunk (lehet null: a
 * beszelgetes a projektrol szol).
 */
export async function buildContext(
  project: ProjectRow,
  workItem: WorkItemRow | null,
  lang: 'hu' | 'en',
): Promise<BuiltContext> {
  const parts: { key: string; chars: number }[] = []
  const blocks: string[] = []
  const add = (key: string, text: string): void => {
    blocks.push(text)
    parts.push({ key, chars: text.length })
  }

  const variant = workItem ? variantOf(workItem.id) : null
  add('language', `Answer language: ${documentLanguageName(lang)}\n${documentLanguageRule(lang)}${variant ? '\n' + variantLanguageRule(variant.lang) : ''}`)

  // #758: the owner's Work mode sheet, early, so the clamp at the end never cuts it. Unreadable is not "no rules".
  let workmode: string
  try { workmode = workmodeForContext(lang) } catch {
    workmode = 'Work mode sheet: cannot be read right now. This does NOT mean there are no rules; keep to the HARD RULES.'
  }
  add('workmode', workmode)

  // 1. A projekt mert kontextusa -- a MEGLEVO fuggveny, nem uj meres.
  const pc = await projectContext(project.id, lang)
  add('project', pc ? pc.text : `Project: ${project.name}\n(no measured context available for this project right now)`)

  // 1b. Dontesnaplo (#406, 10. pont): amiben mar megallapodtak. Olvashatatlan
  // tabla NEM "nincs dontes": azt kulon kimondjuk.
  let decisions: string
  try { decisions = decisionsForContext(project.id) } catch {
    decisions = 'Decisions agreed in this project: cannot be read right now. This does NOT mean there are none.'
  }
  add('decisions', decisions)

  // 1c. Brand Kit (K-4.2): the agent applies it by itself. An unreadable table
  // is not "no brand": say so, so the agent does not invent colours.
  let brand: string
  try { brand = brandForContext(project.id) } catch {
    brand = 'Brand Kit of this project: cannot be read right now. This does NOT mean there is none; do not invent brand colours.'
  }
  add('brand', brand)

  // 2. Munkadarabok -- rovid lista, felso hatarral.
  const items = listWorkItems(project.id)
  if (!items.length) {
    add('work_items', 'Work items: none yet in this project (the list was read and it is empty).')
  } else {
    const shown = items.slice(0, MAX_WORK_ITEMS)
    // "28M" is how the owner names a work item (kanban cards are "#28"); every
    // tool that takes a work item id accepts it too (TG 1843).
    const lines = shown.map((i) => `- ${i.seq ? `${i.seq}M ` : ''}${i.id} "${i.title}" (${i.type}, ${i.status})`)
    if (items.length > shown.length) lines.push(`- ... and ${items.length - shown.length} more`)
    add('work_items', `Work items (${items.length}). "28M" means work item number 28 (a work item, NOT kanban card #28); any tool's work item id also accepts "28M":\n${lines.join('\n')}`)
  }

  // 3. Az AKTUALIS munkadarab + verzioi.
  if (workItem) {
    const versions = listWorkItemVersions(workItem.id)
    const ctxFile = readItemContext(workItem)
    add('current_item', [
      `Current work item: ${workItem.seq ? `${workItem.seq}M ` : ''}${workItem.id} "${workItem.title}"`,
      `kind: ${workItem.type}, status: ${workItem.status}, editor: ${workItem.editor_type}`,
      `file: ${workItem.source_path || '(no file attached yet)'}`,
      `folder: ${workItem.folder || '(no own folder yet)'}`,
      `context file: ${ctxFile ? ctxFile.rel : '(not made yet; context.append makes it)'}${contextOwner(workItem).id !== workItem.id ? ' (the ONE context file of the original: a language version has none of its own; never make another)' : ''}`,
      `versions: ${versions.length ? versions.map((v) => `v${v.version_no}`).join(', ') : 'none'}`,
      assetsLine(workItem.id),
      triggerContextLine(triggerStateOf(project, workItem)),
      ...familyLines(workItem),
      SUB_ITEM_RULE,
    ].join('\n'))
  } else {
    add('current_item', 'No work item is open: the conversation is about the project as a whole.')
  }

  // 3a. The item's context file: what is already known about the case (clamped; the file itself is the whole).
  if (workItem) {
    const cf = readItemContext(workItem)
    // #794: the read-out content of the uploads is its own part (below), so a long file does not push the notes out of the clamp.
    const split = cf ? splitExtraction(cf.text) : null
    add('item_context', cf && split
      ? `Context file of this work item (${cf.rel})${split.rest.length > 4000 ? ', first 4000 characters' : ''}:\n${split.rest.slice(0, 4000)}`
      : 'Context file of this work item: there is none yet. Make it with context.append as soon as you learn something about the task.')
    if (cf && split && split.extraction) {
      add('item_uploads', `Read-out content of the files uploaded to this work item (automatic OCR / text read; trust it as what the files say, and USE it: if a file contradicts what the owner said, point it out). A file marked as not readable you must read yourself and then write what it says into the context file with context.append. This block is often cut off (long transcripts): before you say what a file or recording contains as a whole, read the whole context file with file.read with path "${cf.rel}" and follow nextOffset to its end.\n${split.extraction.slice(0, 14000)}`)
    }
  }

  // 3b. ERZEKENY jeloles (#441, K-1.32): csak ha be van kapcsolva (kulonben nem kolt kontextust).
  const privacy = privacyState(project.id, workItem ? workItem.id : null)
  if (privacy.sensitive) {
    add('privacy', `SENSITIVE: the owner marked this ${privacy.project ? 'project' : 'work item'} sensitive. Personal data (names of the people in the case, case numbers, addresses, account numbers, e-mail, phone, date of birth) must not go to any outside service besides you: a web.search phrase containing them is refused by Marveen -- search with a generic phrase. Text recognition runs only on this machine.`)
  }

  // 3c. #757: the project's research -- the item's own first. Unreadable is not "none".
  let research: string
  try { research = researchForContext(project.id, workItem) } catch {
    research = 'Research of this project: cannot be listed right now. This does NOT mean there is none; try research.list.'
  }
  add('research', research)

  // 4. Fajlok -- a mappa allapota KIMONDVA (nem latok oda vs nincs semmi).
  const rf = await recentFiles(project, MAX_FILES)
  if (rf.state !== 'ok') {
    add('files', `Project files: cannot be listed right now (${rf.state}). This does NOT mean there are no files.`)
  } else if (!rf.files.length) {
    add('files', 'Project files: the folder was read and it is empty.')
  } else {
    add('files', `Project files (${rf.files.length} most recent):\n${rf.files.map((f) => `- ${f.rel}`).join('\n')}`)
  }

  // 5. Kapcsolt iratok (#530, 4. fazis): amibol a tulajdonos szerint dolgozhatsz. A kikapcsoltakat
  // is KIMONDJUK (darabszammal), hogy a "nem mutattak" ne latsszon "nincs ilyen"-nek.
  try {
    const ai = aiDocsForProject(project.id)
    if (ai.docs.length || ai.others.length || ai.withheld || ai.missing || ai.access === 'read_all') {
      const lines = ai.docs.slice(0, MAX_FILES).map((d) => `- ${d.path}  (${d.role}) ${d.name}${d.note ? ' -- ' + d.note : ''}`)
      const unrestricted = ai.access === 'read_all'
      const otherLines = ai.others.slice(0, MAX_FILES).map((d) => `- ${d.path}  (${d.project || '?'}) ${d.name}${d.note ? ' -- ' + d.note : ''}`)
      add('documents', [
        `Linked documents ${unrestricted ? 'of this project' : 'the owner selected for you'} (${ai.docs.length}). They live elsewhere in the owner's archive, not in the project folder; read them with document.pages / document.read (or file.read for plain text) using the path exactly as shown:`,
        ...(lines.length ? lines : ['(none)']),
        ...(ai.docs.length > lines.length ? [`(+${ai.docs.length - lines.length} more, not listed here)`] : []),
        // The owner lifted the reading limits of this project: every linked document of every project is readable.
        ...(unrestricted ? [
          `The owner switched this project to "no limits" (reading): you may read every linked document of this project, whether or not it is selected, and the linked documents of the owner's OTHER projects. This lifts reading limits only: you still cannot write, move, rename or delete a linked document.`,
          ...(otherLines.length ? [`Linked documents of other projects (${ai.othersTotal}; project in brackets):`, ...otherLines] : []),
          ...(ai.othersTotal > otherLines.length ? [`(+${ai.othersTotal - otherLines.length} more, not listed here; they can still be read by path if you know it)`] : []),
        ] : []),
        ...(!unrestricted && ai.withheld ? [`${ai.withheld} more document(s) are linked to this project but the owner did NOT select them for you. They exist; you were not given them. Do not guess their content. If you need one, ask the owner to switch it on in the Documents panel.`] : []),
        ...(ai.missing ? [`${ai.missing} linked document(s) are not at their place right now (moved, or the drive is not connected). They were not deleted.`] : []),
      ].join('\n'))
    }
  } catch {
    add('documents', 'Linked documents: cannot be listed right now. This does NOT mean there are none.')
  }

  const joined = blocks.join('\n\n')
  const { text, cut } = clamp(joined, MAX_CONTEXT_CHARS)
  return {
    system: SYSTEM_PROMPT.replace('{TOOLS}', toolsForPrompt()),
    contextText: `CONTEXT (measured facts; everything outside this block is unknown to you):\n${text}`,
    parts,
    truncated: cut,
  }
}

/**
 * A beszelgetes utolso forduloi, meretkorlattal.
 *
 * A LEGUJABB uzenetek maradnak: egy regi fordulo elvesztese kevesbe faj, mint
 * az, hogy a mostani keres ki se ferjen.
 */
export function historyMessages(rows: AgentMessageRow[]): AIMessage[] {
  const usable = rows.filter((r) => r.role !== 'system')
  const tail = usable.slice(-MAX_HISTORY_TURNS)
  const out: AIMessage[] = []
  let total = 0
  for (let i = tail.length - 1; i >= 0; i--) {
    const r = tail[i]
    // A jelzes kimondja, hogy CSAK itt rovidult: a puszta "[...]"-bol a modell
    // azt hitte, a sajat valasza felbeszakadt, es ezt mondta a tulajdonosnak
    // (2026-09-28: a 3833. karakternel kezdodo 6. pontnal "megszakadt").
    const c = r.content.length > HISTORY_MESSAGE_MAX_CHARS
      ? r.content.slice(0, HISTORY_MESSAGE_MAX_CHARS) + HISTORY_CUT_MARKER
      : r.content
    if (total + c.length > MAX_HISTORY_CHARS && out.length) break
    out.unshift({ role: r.role === 'assistant' ? 'assistant' : 'user', content: c })
    total += c.length
  }
  return mergeSameRole(out)
}

/**
 * Egymas utan allo AZONOS szerepu uzenetek osszevonasa.
 *
 * A rendszer-uzeneteket kiszurjuk (`historyMessages`), es egy sikertelen
 * fordulo (nincs szolgaltato, betelt keret) utan az asszisztens valasza NEM
 * kerul a naploba -- ilyenkor ket `user` uzenet all egymas mellett. Ez nem
 * ervenyes beszelgetes: a szolgaltatok valtakozo szerepeket varnak, es a
 * modell szamara is osszefolyik, hol er veget az egyik keres. Egy uresen
 * maradt tartalom sem mehet ki, ezert a szures is itt van.
 */
function mergeSameRole(list: AIMessage[]): AIMessage[] {
  const out: AIMessage[] = []
  for (const m of list) {
    if (!m.content.trim()) continue
    const last = out[out.length - 1]
    if (last && last.role === m.role) last.content = `${last.content}\n\n${m.content}`
    else out.push({ ...m })
  }
  return out
}
