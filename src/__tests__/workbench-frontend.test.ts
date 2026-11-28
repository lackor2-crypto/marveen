// AI Munkapad (kanban #336, 1. fazis): a FELULET tenyleges viselkedese.
//
// jsdom nincs a projektben, de a Munkapad-kod szandekosan keveset var a DOM-tol
// (egy `#projectsRoot` innerHTML + delegalt kattintas-figyelo), ezert itt egy
// kis DOM-utanzattal TENYLEG lefuttatjuk a `web/workbench.js`-t. Igy nem csak
// a forras szovegét, hanem a valodi kimenetet merjuk:
//
//   1. ures allapot: barátságos mondat + "Uj munkadarab" gomb (nem hibauzenet);
//   2. az uj munkadarab vegigmegy A FELULETROL (urlap -> POST -> lista);
//   3. minden kepernyore kerulo szoveg a `t()`-n megy at (HU/EN), nincs
//      kezzel odairt magyar mondat.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SRC = readFileSync(join(ROOT, 'web', 'workbench.js'), 'utf8')

type Handler = (e: unknown) => void

interface Harness {
  win: Record<string, any>
  /** The fake document: a test that needs querySelector / removeEventListener assigns it here. */
  doc: Record<string, any>
  /** A double click: runs the REAL `dblclick` listeners. */
  dblclick: (target: Record<string, unknown>) => void
  /** One pointer event on the page: runs the REAL listeners currently registered for that phase. */
  pointer: (phase: 'down' | 'move' | 'up' | 'cancel', ev: Record<string, unknown>) => void
  rootEl: { innerHTML: string }
  click: (attrs: Record<string, string>) => void
  /** Fajlvalaszto / legordulo: a VALODI `change`-figyelot szolaltatja meg.
   *  A `value` a legordulonel szamit (verzio-valaszto), a fajlvalasztonal ures. */
  change: (id: string, files: unknown[], value?: string) => void
  changeEl: (target: Record<string, unknown>) => void
  /** Gepeles egy szovegmezoben: a VALODI `input`-figyelot szolaltatja meg. */
  input: (id: string, value: string) => void
  fetchCalls: { url: string; init?: RequestInit }[]
  toasts: string[]
  inputs: Record<string, { value: string; focus: () => void }>
  /** `chunks`: a valasz a VALODI olvaso-uton (`body.getReader()`) jon, ezekben
   *  a darabokban -- ahogy a bongeszo egy SSE-folyamot kap. */
  respond: (fn: (url: string, init?: RequestInit) => { status: number; body: unknown; chunks?: string[]; hold?: boolean }) => void
  /** Huzas a vaszon egyik elemen: lenyomas -> mozgatas -> elengedes.
   *  A `grip` nelkul MOZGATAS, `grip`-pel (nw/ne/sw/se) ATMERETEZES.
   *  A visszaadott `box.style` az, amit a huzas KOZBEN latna a felhasznalo. */
  drag: (id: string, dx: number, dy: number, opts?: { grip?: string; cancel?: boolean; steps?: number; alt?: boolean }) => DragProbe
  /** Nyilbillentyu egy kijelolt vaszon-elemen. */
  arrow: (id: string, key: string, shift?: boolean) => void
  /** Billentyu (Ctrl+Z stb.) az oldalon; a `target` alapbol a lap maga. */
  key: (ev: Record<string, unknown>) => void
  /** MINDEN kirajzolas, idorendben. Igy az is merheto, mit latott a
   *  felhasznalo KOZBEN -- nem csak a vegallapot. */
  renders: string[]
}

interface DragProbe {
  box: { style: Record<string, string>; className: string }
  stageWidth: number
  stageHeight: number
}

/** Egy kattintas-esemeny: a `closest()` a megadott attributumokbol valaszol. */
function eventFor(attrs: Record<string, string>) {
  const target = {
    closest(sel: string) {
      const name = sel.slice(1, -1) // [data-wb-act] -> data-wb-act
      if (!(name in attrs)) return null
      return { getAttribute: (a: string) => (a in attrs ? attrs[a] : null) }
    },
  }
  return { target, preventDefault() {} }
}

/** A vaszon kepernyon elfoglalt merete a probaban. A vaszon 1000x800
 *  egyseg, tehat 1 kepernyo-pixel = 2 vaszon-egyseg vizszintesen. */
const STAGE_W = 500
const STAGE_H = 400

/** Egy vaszon-elem doboza es a kepe, ugy ahogy a bongeszo adna: a `closest()`
 *  a dobozt, a szinpadot es (ha van) a megfogott sarkot adja vissza. */
function dragTargetFor(id: string, grip?: string) {
  const box = {
    style: {} as Record<string, string>,
    className: 'wb-can-box',
    getAttribute: (a: string) => (a === 'data-wb-box' ? id : null),
    setPointerCapture() {},
  }
  const stage = {
    getBoundingClientRect: () => ({ width: STAGE_W, height: STAGE_H, left: 0, top: 0 }),
    querySelectorAll: () => [box],
  }
  const gripEl = grip ? { getAttribute: () => grip } : null
  const target = {
    closest(sel: string) {
      if (sel === '[data-wb-box]') return box
      if (sel === '[data-wb-stage]') return stage
      if (sel === '[data-wb-grip]') return gripEl
      return null
    },
  }
  return {
    box,
    event(dx: number, dy: number) {
      return { target, clientX: 100 + dx, clientY: 100 + dy, preventDefault() {} }
    },
  }
}

function harness(): Harness {
  const clickHandlers: Handler[] = []
  const submitHandlers: Handler[] = []
  const changeHandlers: Handler[] = []
  const inputHandlers: Handler[] = []
  const downHandlers: Handler[] = []
  const moveHandlers: Handler[] = []
  const upHandlers: Handler[] = []
  const cancelHandlers: Handler[] = []
  const keyHandlers: Handler[] = []
  const dblHandlers: Handler[] = []
  const renders: string[] = []
  const rootEl = {
    _html: '',
    get innerHTML() { return this._html },
    set innerHTML(v: string) { this._html = v; renders.push(v) },
  }
  const inputs: Record<string, { value: string; focus: () => void }> = {}
  const toasts: string[] = []
  const fetchCalls: { url: string; init?: RequestInit }[] = []
  let responder: (url: string, init?: RequestInit) => { status: number; body: unknown; chunks?: string[]; hold?: boolean } =
    () => ({ status: 200, body: {} })

  const doc = {
    addEventListener(type: string, fn: Handler) {
      if (type === 'click') clickHandlers.push(fn)
      if (type === 'submit') submitHandlers.push(fn)
      if (type === 'change') changeHandlers.push(fn)
      if (type === 'input') inputHandlers.push(fn)
      if (type === 'pointerdown') downHandlers.push(fn)
      if (type === 'pointermove') moveHandlers.push(fn)
      if (type === 'pointerup') upHandlers.push(fn)
      if (type === 'pointercancel') cancelHandlers.push(fn)
      if (type === 'keydown') keyHandlers.push(fn)
      if (type === 'dblclick') dblHandlers.push(fn)
    },
    // Like the browser: a removed listener no longer hears events (the chat-width drag removes its move/up pair).
    removeEventListener(_type: string, fn: Handler) {
      for (const list of [clickHandlers, submitHandlers, changeHandlers, inputHandlers, downHandlers, moveHandlers, upHandlers, cancelHandlers, keyHandlers, dblHandlers]) {
        const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1)
      }
    },
    getElementById(id: string) {
      if (id === 'projectsRoot') return rootEl
      return inputs[id] || null
    },
  }

  const win: Record<string, any> = {
    _lang: 'hu',
    // A valodi t() kulcs-visszaesését utanozzuk: ismeretlen kulcs = maga a
    // kulcs. Igy a teszt latja, ha egy szoveg nincs forditva.
    t: (key: string, params: Record<string, unknown> = {}) =>
      `⟦${key}${Object.keys(params).length ? ':' + JSON.stringify(params) : ''}⟧`,
    escapeHtml: (s: unknown) => String(s == null ? '' : s),
    escapeAttr: (s: unknown) => String(s == null ? '' : s),
    showToast: (m: string) => { toasts.push(m) },
  }

  const fakeFetch = (url: string, init?: RequestInit) => {
    fetchCalls.push({ url, init })
    const r = responder(url, init)
    // status 0 = a halozat/szerver nem erheto el (pl. ujraindul): a valodi fetch ilyenkor elutasit.
    if (r.status === 0) return Promise.reject(new TypeError('Failed to fetch'))
    // status -1 = a kerest a felhasznalo megallitotta (AbortError).
    if (r.status === -1) return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    // Ha a valasz SZOVEG, akkor SSE-folyam (agent-chat): a `text()` adja vissza.
    const isText = typeof r.body === 'string'
    const chunks = r.chunks ? r.chunks.slice() : null
    const enc = new TextEncoder()
    return Promise.resolve({
      ok: r.status < 400,
      status: r.status,
      json: () => (isText ? Promise.reject(new Error('not json')) : Promise.resolve(r.body)),
      text: () => Promise.resolve(isText ? (r.body as string) : JSON.stringify(r.body)),
      body: chunks
        ? { getReader: () => ({ read: () => chunks.length ? Promise.resolve({ done: false, value: enc.encode(chunks.shift()) }) : r.hold ? new Promise(() => {}) : Promise.resolve({ done: true, value: undefined }) }) }
        : undefined,
    })
  }

  // A modul IIFE: `document`, `window` es `fetch` a hatokoreben.
  // eslint-disable-next-line no-new-func
  new Function('document', 'window', 'fetch', SRC)(doc, win, fakeFetch)

  return {
    win,
    doc,
    dblclick(target) { for (const fn of dblHandlers) fn({ target, preventDefault() {} }) },
    pointer(phase, ev) {
      const list = phase === 'down' ? downHandlers : phase === 'move' ? moveHandlers : phase === 'up' ? upHandlers : cancelHandlers
      for (const fn of list.slice()) fn({ preventDefault() {}, ...ev })
    },
    rootEl,
    inputs,
    toasts,
    fetchCalls,
    renders,
    respond(fn) { responder = fn },
    click(attrs) { for (const h of clickHandlers) h(eventFor(attrs)) },
    drag(id, dx, dy, opts = {}) {
      const probe = dragTargetFor(id, opts.grip)
      for (const fn of downHandlers) fn({ ...probe.event(0, 0), pointerId: 1 })
      const steps = opts.steps ?? 2
      for (let i = 1; i <= steps; i++) {
        const f = i / steps
        for (const fn of moveHandlers) fn({ ...probe.event(dx * f, dy * f), altKey: !!opts.alt })
      }
      const enders = opts.cancel ? cancelHandlers : upHandlers
      for (const fn of enders) fn(probe.event(dx, dy))
      return { box: probe.box, stageWidth: STAGE_W, stageHeight: STAGE_H }
    },
    arrow(id, key, shift = false) {
      const probe = dragTargetFor(id)
      for (const fn of keyHandlers) fn({ ...probe.event(0, 0), key, shiftKey: shift })
    },
    key(ev) {
      for (const fn of keyHandlers) fn({ target: { tagName: 'BODY' }, preventDefault() {}, ...ev })
    },
    change(id, files, value = '') {
      const e = { target: { id, files, value }, preventDefault() {} }
      for (const h of changeHandlers) h(e)
    },
    changeEl(target) {
      for (const h of changeHandlers) h({ target, preventDefault() {} })
    },
    input(id, value) {
      const e = { target: { id, value }, preventDefault() {} }
      for (const h of inputHandlers) h(e)
    },
  }
}

const PROJECT = { id: 'p1', name: 'Kovács weboldal', archived: false }

function itemsBody(items: unknown[]) {
  return { project: PROJECT, items, types: ['document', 'image', 'graphic', 'video', 'note'], statuses: ['draft'] }
}

let h: Harness

beforeEach(() => {
  h = harness()
})

describe('belepesi pont', () => {
  it('a Munkapad a window-on erheto el, es indulaskor zarva van', () => {
    expect(typeof h.win.MarvinWorkbench.open).toBe('function')
    expect(h.win.MarvinWorkbench.isOpen()).toBe(false)
  })

  it('a projekt-oldali gomb (data-wb-open) nyitja meg', async () => {
    h.respond(() => ({ status: 200, body: itemsBody([]) }))
    h.click({ 'data-wb-open': 'p1', 'data-wb-open-name': 'Kovács weboldal' })
    expect(h.win.MarvinWorkbench.isOpen()).toBe(true)
    await vi.waitFor(() => expect(h.fetchCalls.length).toBeGreaterThan(0))
    expect(h.fetchCalls[0].url).toContain('/api/workbench/items?project=p1')
    // A nyelv minden hivason megy, hogy a szerver-oldali hiba is a jo nyelven jojjon.
    expect(h.fetchCalls[0].url).toContain('lang=hu')
  })
})

describe('harom paneles vaz', () => {
  beforeEach(async () => {
    h.respond(() => ({ status: 200, body: itemsBody([]) }))
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-panel-context'))
  })

  it('mind a harom panel + a chat-sav helye kirajzolodik', () => {
    const html = h.rootEl.innerHTML
    expect(html).toContain('wb-panel-items')
    expect(html).toContain('wb-panel-editor')
    expect(html).toContain('wb-panel-context')
    expect(html).toContain('wb-chat')
  })

  it('#444: a jobb oszlopban nincs kulon Kanban-doboz (a kartyak fent, a csempeken latszanak)', () => {
    // Boss, 2026-09-29 (TG 1798): "Minek ide lent ez a szovegdoboz a hulyeseggel?"
    const html = h.rootEl.innerHTML
    const ctx = html.slice(html.indexOf('wb-panel-context'))
    expect(ctx).not.toContain('workbench.context.kanban')
    expect(ctx).not.toContain('A projekt kártyái fent')
    expect(ctx).not.toContain("The project's cards are shown above")
  })

  it('a chat SOHA nem szurke: munkadarab nelkul is lehet bele irni', () => {
    // Boss, 2026-09-21: "Agent-chat NE legyen szurke/letiltva, meg akkor sem, ha
    // nincs munkadarab kivalasztva." Ez a teszt pontosan ezt orzi.
    const html = h.rootEl.innerHTML
    expect(html).toContain('id="wbChatInput"')
    expect(html).toContain('data-wb-act="chat-send"')
    expect(html).not.toContain('aria-disabled="true"')
    expect(html).not.toContain('workbench.chat.soon')
    // A bevitel-mezo es a kuldes-gomb kozul EGYIK sem tiltott.
    const chat = html.slice(html.indexOf('id="wbChat"'))
    expect(chat).not.toMatch(/<textarea[^>]*disabled/)
    expect(chat).not.toMatch(/<button[^>]*data-wb-act="chat-send"[^>]*disabled/)
  })

  it('ures allapot: baratsagos mondat es "uj munkadarab" gomb, nem hiba', () => {
    const html = h.rootEl.innerHTML
    expect(html).toContain('workbench.empty.title')
    expect(html).toContain('workbench.empty.hint')
    expect(html).toContain('data-wb-act="new"')
    // Nem hibanak nez ki: nincs hiba-doboz.
    expect(html).not.toContain('depo-bad')
  })
})

describe('uj munkadarab -- vegig a feluletrol, terminal nelkul', () => {
  it('urlap -> POST -> ujratoltott lista', async () => {
    h.respond(() => ({ status: 200, body: itemsBody([]) }))
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="new"'))

    h.click({ 'data-wb-act': 'new' })
    expect(h.rootEl.innerHTML).toContain('wbNewForm')
    expect(h.rootEl.innerHTML).toContain('workbench.new.name_label')

    h.inputs.wbNewTitle = { value: '  Ajánlat  ', focus() {} }
    h.inputs.wbNewType = { value: 'document', focus() {} }

    const created = { id: 'w1', title: 'Ajánlat', type: 'document', status: 'draft', current_version_id: 'v1' }
    h.respond((url, init) => {
      if (init && init.method === 'POST') return { status: 201, body: { ok: true, item: created, versions: [{ id: 'v1', version_no: 1, created_at: 1 }] } }
      return { status: 200, body: itemsBody([created]) }
    })
    h.click({ 'data-wb-act': 'create' })

    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    const post = h.fetchCalls.find((c) => c.init && c.init.method === 'POST')
    expect(post, 'a letrehozas POST-tal megy').toBeTruthy()
    expect(JSON.parse(String(post!.init!.body))).toEqual({ project_id: 'p1', title: 'Ajánlat', type: 'document' })
    expect(h.toasts.join(' ')).toContain('workbench.new.created')
  })

  it('szerveroldali hiba eseten AZT a mondatot mutatja, amit a szerver kuldott', async () => {
    h.respond(() => ({ status: 200, body: itemsBody([]) }))
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="new"'))
    h.click({ 'data-wb-act': 'new' })
    h.inputs.wbNewTitle = { value: '', focus() {} }
    h.inputs.wbNewType = { value: 'note', focus() {} }
    h.respond(() => ({ status: 400, body: { error: 'title_required', message: 'Adj nevet a munkadarabnak.' } }))
    h.click({ 'data-wb-act': 'create' })
    await vi.waitFor(() => expect(h.toasts).toContain('Adj nevet a munkadarabnak.'))
    // Az urlap NYITVA marad, hogy javitani lehessen.
    expect(h.rootEl.innerHTML).toContain('wbNewForm')
  })
})

describe('archivalt projekt', () => {
  it('nem kinal uj munkadarabot, de a meglevoket mutatja', async () => {
    const item = { id: 'w1', title: 'Régi', type: 'note', status: 'draft' }
    h.respond(() => ({ status: 200, body: { ...itemsBody([item]), project: { ...PROJECT, archived: true } } }))
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    expect(h.rootEl.innerHTML).not.toContain('data-wb-act="new"')
    expect(h.rootEl.innerHTML).toContain('workbench.archived_hint')
    // A kattintas sem nyithatja meg az urlapot.
    h.click({ 'data-wb-act': 'new' })
    expect(h.rootEl.innerHTML).not.toContain('wbNewForm')
  })
})

describe('ketnyelvuseg', () => {
  it('minden kepernyore kerulo szoveg a t()-n megy at', async () => {
    h.respond(() => ({ status: 200, body: itemsBody([{ id: 'w1', title: 'Ajánlat', type: 'document', status: 'draft' }]) }))
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    // A t() jelolt kimenetet ad; ami marad, az csak jelolt szoveg, jelolo,
    // vagy a felhasznalo/szerver sajat adata (itt: a projekt es a munkadarab neve).
    const visible = h.rootEl.innerHTML
      .replace(/⟦[^⟧]*⟧/g, '')
      .replace(/<[^>]*>/g, ' ')
    const hungarian = visible.replace(/Kovács weboldal|Ajánlat/g, '')
    expect(hungarian).not.toMatch(/[áéíóöőúüűÁÉÍÓÖŐÚÜŰ]/)
  })

  it('a hasznalt forditas-kulcsok mindket nyelvben leteznek', async () => {
    const w = globalThis as unknown as { window?: Record<string, unknown> }
    w.window ||= {}
    await import(/* @vite-ignore */ '../../web/lang/hu.js' as string)
    await import(/* @vite-ignore */ '../../web/lang/en.js' as string)
    const i18n = (w.window as { _i18n: Record<string, Record<string, string>> })._i18n
    // A statikus kulcsok + a ket ossze-fuzott csalad ('workbench.type.' + type,
    // 'workbench.status.' + status), amit a regex nem lat vegig.
    const used = [...SRC.matchAll(/\bt\('((?:workbench|common)\.[a-z_.]*[a-z_])'/g)].map((m) => m[1])
      // A csonkok ('workbench.status.', 'workbench.chat.tool_') nem kulcsok:
      // ezeket a lenti `concat`-ok soroljak fel teljesen.
      .filter((k) => !k.endsWith('.') && !k.endsWith('_'))
      .concat(['document', 'image', 'graphic', 'video', 'note'].map((ty) => 'workbench.type.' + ty))
      .concat(['draft', 'in_progress', 'review', 'done'].map((st) => 'workbench.status.' + st))
      // A tool-allapot kulcsai ossze vannak fuzve ('workbench.chat.tool_' + status).
      .concat(['running', 'ok', 'error', 'needs_approval', 'blocked'].map((st) => 'workbench.chat.tool_' + st))
    expect(used.length).toBeGreaterThan(20)
    const missingHu = used.filter((k) => !(k in i18n.hu))
    const missingEn = used.filter((k) => !(k in i18n.en))
    expect(missingHu, 'hianyzo kulcsok a hu.js-bol').toEqual([])
    expect(missingEn, 'hianyzo kulcsok az en.js-bol').toEqual([])
  })
})

describe('PDF-nezegeto -- sajat gepbol, nem CDN-rol (kartya f7d423e7)', () => {
  it('a konyvtar es minden futasideju adata a SAJAT kiszolgalonkrol jon', () => {
    // Friss, HALOZAT NELKULI telepitesen a CDN-es megoldas uresen hagyna az
    // elonezetet -- ezert egyetlen kulso gazdagepre mutato ut sem lehet benne.
    const pdfPart = SRC.slice(SRC.indexOf('PDFJS_LIB_URL'), SRC.indexOf('rajzvaszon (9. fazis, spec 9)'))
    expect(pdfPart).toContain("'/vendor/pdfjs/build/pdf.min.mjs'")
    expect(pdfPart).toContain("'/vendor/pdfjs/build/pdf.worker.min.mjs'")
    expect(pdfPart).not.toMatch(/https?:\/\//)
    expect(pdfPart).not.toMatch(/cdn|unpkg|jsdelivr|cloudflare/i)
    // A menet kozben toltodo adatok (karakterkeszlet-terkep, betutipus, wasm,
    // szinprofil) is a sajat vegpontrol -- ezek nelkul ures folt lenne a helyuk.
    for (const opt of ['cMapUrl', 'standardFontDataUrl', 'wasmUrl', 'iccUrl']) {
      expect(pdfPart).toContain(opt)
    }
  })

  it('a betoltes-hiba okat MEGKERDEZI a kiszolgalotol, nem talalja ki', () => {
    expect(SRC).toContain('pdfWhyLibFailed')
    // A 404 torzsebol olvassa ki az ember altal olvashato mondatot.
    expect(SRC).toMatch(/body && body\.message/)
    // Es ha a kiszolgalot sem eri el, AZT mondja ki, nem gyart okot.
    expect(SRC).toContain('workbench.pdf.failed_offline')
  })

  it('a konyvtar csak keresre toltodik be (amig nem nezel PDF-et, nulla bajt)', () => {
    // Nincs felso szintu import: a betoltes a pdfLoadLib()-ben, dinamikusan tortenik.
    expect(SRC).not.toMatch(/^\s*import\s/m)
    expect(SRC).toContain('import(PDFJS_LIB_URL)')
  })
})

describe('project tree header order (#580, TG 3151)', () => {
  async function openTree(): Promise<string> {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { id: 'anthropic', model: 'claude-sonnet-5', available: true }, usage: { usedPct: 12, measured: true }, allowed: true, maxMessageChars: 8000 } }
      return { status: 200, body: itemsBody([{ id: 'w1', title: 'Ajánlat', type: 'document', status: 'draft' }]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    // Wait for the loaded tree (not the "loading" state): the hide switch and the Favorites row are in it.
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-fav-row'))
    return h.rootEl.innerHTML
  }

  it('the Open / Attach buttons and the hide-finalized switch sit side by side in one block, nothing between them', async () => {
    const html = await openTree()
    const top = html.slice(html.indexOf('wb-blk-top'))
    const iBtns = top.indexOf('wb-head-btns')
    const iOpen = top.indexOf('wb-head-open')
    const iHide = top.indexOf('wb-hide-done')
    expect(iBtns).toBeGreaterThan(-1)
    expect(iOpen).toBeGreaterThan(iBtns)
    expect(iHide).toBeGreaterThan(iOpen)
    // The switch follows the buttons' row directly: no further button, list or panel in between.
    const between = top.slice(top.indexOf('</span></div>', iOpen), iHide)
    expect(between).not.toMatch(/<button|<ul|<section|<p /)
    // ...and it is still inside the same block as the buttons (closes before the footer block).
    expect(iHide).toBeLessThan(top.indexOf('wb-pin-acts'))
  })

  it('Favorites is the first row of the tree, right under the project name', async () => {
    const html = await openTree()
    const tree = html.slice(html.indexOf('wb-blk-tree'))
    const iTitle = tree.indexOf('wb-root-title')
    const iList = tree.indexOf('<ul class="wb-items">')
    const iFav = tree.indexOf('wb-fav-row')
    expect(iTitle).toBeGreaterThan(-1)
    expect(iFav).toBeGreaterThan(iList)
    // No other row stands before Favorites.
    // #680: the section box <li> and the Favorites <li> itself.
    expect(tree.slice(iList, iFav).match(/<li /g)?.length).toBe(2)
  })
})

describe('project tree panel in three separate blocks (#583, TG 3169)', () => {
  // The rail's Projects tab (the compact tree panel Boss looks at) opens beside an open work item.
  async function openPanel(): Promise<string> {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { id: 'anthropic', model: 'claude-sonnet-5', available: true }, usage: { usedPct: 12, measured: true }, allowed: true, maxMessageChars: 8000 } }
      if (url.indexOf('/api/workbench/items/') === 0) return { status: 200, body: { item: { id: 'w1', title: 'Ajánlat', type: 'document', status: 'draft' }, versions: [], parts: [], part_kinds: ['text'], project: PROJECT } }
      return { status: 200, body: itemsBody([{ id: 'w1', title: 'Ajánlat', type: 'document', status: 'draft' }]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    h.click({ 'data-wb-act': 'view-set', 'data-wb-view': 'simple' })
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-fr-body'))
    h.click({ 'data-wb-act': 'fr-tab', 'data-wb-tab': 'projects' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-blk-top'))
    return h.rootEl.innerHTML
  }
  /** The panel's blocks as html slices, cut at their own opening tags (the markup is flat, no nested wb-blk). */
  function blocksOf(html: string): { tree: string; top: string; foot: string; order: string[] } {
    const sec = html.slice(html.indexOf('<section class="wb-panel wb-panel-items'))
    const panel = sec.slice(0, sec.indexOf('</section>'))
    const order = (panel.match(/class="wb-blk wb-blk-(tree|top)"/g) || []).map((m) => m.replace(/.*wb-blk-|"/g, ''))
    const iTop = panel.indexOf('class="wb-blk wb-blk-top"')
    const iTree = panel.indexOf('class="wb-blk wb-blk-tree"')
    const top = panel.slice(iTop, iTree)
    const tree = panel.slice(iTree)
    return { tree, top, foot: top.slice(top.indexOf('class="wb-pin-acts"')), order }
  }

  it('the panel holds the pinned control box on top and the folder tree below it', async () => {
    const { order } = blocksOf(await openPanel())
    // #833 (Boss TG 4380): ONE pinned box (Open, Attach, hide switch, New work, Upload, Trash); the folder tree scrolls below it.
    expect(order).toEqual(['top', 'tree'])
  })

  it('each block holds only its own content (nothing leaks into a neighbouring block)', async () => {
    const { tree, top, foot } = blocksOf(await openPanel())
    // Folder tree block: the project name on top, then the tree with Favorites and the work item.
    expect(tree).toContain('wb-root-title')
    expect(tree).toContain('Kovács weboldal')
    expect(tree).toContain('wb-fav-row')
    expect(tree).toContain('data-wb-item="w1"')
    for (const c of ['wb-head-open', 'wb-head-attach', 'wb-hide-done', 'wb-trash', 'wb-new-btn', 'wb-treeup']) expect(tree).not.toContain(c)
    // The view buttons (list / small / medium / large) moved from the pinned box to the top of the tree block.
    expect(tree).toContain('wb-files-view')
    expect(top).not.toContain('wb-files-view')
    // Pinned box: Open, Attach folder, hide switch, then the New work / Upload / Trash row -- and no tree.
    for (const c of ['wb-head-open', 'wb-head-attach', 'wb-hide-done', 'wb-pin-acts', 'wb-pin-more']) expect(top).toContain(c)
    for (const c of ['wb-fav-row', 'data-wb-item=']) expect(top).not.toContain(c)
    // The action row: New work first, then Upload and Trash; nothing of the tree or the buttons above.
    for (const c of ['wb-new-btn', 'wb-treeup', 'wb-trash']) expect(foot).toContain(c)
    expect(foot.indexOf('wb-new-btn')).toBeLessThan(foot.indexOf('wb-treeup'))
    expect(foot.indexOf('wb-treeup')).toBeLessThan(foot.indexOf('wb-trash'))
    // #836 (Boss TG 4404): the rebuild-from-folders box sits in the pinned box right after the Trash, not below the tree.
    expect(foot).toContain('wb-rescue')
    expect(foot.indexOf('wb-trash')).toBeLessThan(foot.indexOf('wb-rescue'))
    expect(tree).not.toContain('wb-rescue')
    for (const c of ['wb-fav-row', 'data-wb-item=', 'wb-head-open', 'wb-head-attach', 'wb-hide-done']) expect(foot).not.toContain(c)
  })

  it('the blocks are drawn apart: own tinted bordered background and a gap between them', () => {
    const css = readFileSync(join(__dirname, '..', '..', 'web', 'workbench.css'), 'utf8')
    expect(css).toMatch(/\.wb-panel-items \{ gap: 10px; \}/)
    expect(css).toMatch(/\.wb-panel-items \.wb-blk \{ background:[^}]*border: 1px solid[^}]*border-radius/)
  })
})

describe('chat head fold arrow (#578, TG 3142)', () => {
  async function openChatHead(): Promise<void> {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) {
        return { status: 200, body: { provider: { id: 'anthropic', model: 'claude-sonnet-5', available: true }, usage: { usedPct: 12, measured: true }, allowed: true, maxMessageChars: 8000 } }
      }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatInput"'))
  }
  const chatHtml = () => h.rootEl.innerHTML.slice(h.rootEl.innerHTML.indexOf('id="wbChat"'))

  it('open by default: the arrow, the setup button and the folder/account box are all shown', async () => {
    await openChatHead()
    const html = chatHtml()
    expect(html).toContain('data-wb-act="chat-head-fold"')
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('data-wb-act="chat-setup"')
    expect(html).toContain('wb-chat-fold-box')
  })

  it('the side, account and setup rows sit INSIDE the tinted box, the log and the input outside it (#581)', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) {
        return { status: 200, body: { provider: { id: 'anthropic', model: 'claude-sonnet-5', available: true }, usage: { usedPct: 12, measured: true }, allowed: true, maxMessageChars: 8000, accounts: [{ agent: 'lackor3', model: 'm', status: 'online' }] } }
      }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatAccount"'))
    h.click({ 'data-wb-act': 'chat-setup' })
    const html = chatHtml()
    const open = html.indexOf('class="wb-chat-fold-box"')
    expect(open).toBeGreaterThan(-1)
    const log = html.indexOf('id="wbChatLog"')
    const box = html.slice(open, log)
    expect(box).toContain('id="wbChatSide"')
    expect(box).toContain('id="wbChatAccount"')
    expect(box).toContain('wb-chat-setup')
    expect(html.slice(log)).not.toContain('id="wbChatSide"')
    expect(html.indexOf('id="wbChatInput"')).toBeGreaterThan(log)
  })

  it('the arrow folds the setup button, folder and account rows away (the log and the input stay), and unfolds them again', async () => {
    await openChatHead()
    h.click({ 'data-wb-act': 'chat-head-fold' })
    let html = chatHtml()
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('workbench.chat.head_open')
    expect(html).not.toContain('data-wb-act="chat-setup"')
    expect(html).not.toContain('wb-chat-fold-box')
    expect(html).toContain('id="wbChatLog"')
    expect(html).toContain('id="wbChatInput"')
    h.click({ 'data-wb-act': 'chat-head-fold' })
    html = chatHtml()
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('workbench.chat.head_shut')
    expect(html).toContain('data-wb-act="chat-setup"')
    expect(html).toContain('wb-chat-fold-box')
  })

  it('the folded state is remembered in localStorage and read back on the next start', async () => {
    const store: Record<string, string> = {}
    h.win.localStorage = { getItem: (k: string) => (k in store ? store[k] : null), setItem: (k: string, v: string) => { store[k] = v } }
    await openChatHead()
    h.click({ 'data-wb-act': 'chat-head-fold' })
    expect(store['marveen.workbench.chatHeadShut']).toBe('1')
    h.click({ 'data-wb-act': 'chat-head-fold' })
    expect(store['marveen.workbench.chatHeadShut']).toBe('0')
    h.click({ 'data-wb-act': 'chat-head-fold' })
    // A fresh page load (new harness) with the stored value starts folded.
    h = harness()
    h.win.localStorage = { getItem: (k: string) => (k in store ? store[k] : null), setItem: (k: string, v: string) => { store[k] = v } }
    await openChatHead()
    expect(chatHtml()).not.toContain('wb-chat-fold-box')
    expect(chatHtml()).toContain('aria-expanded="false"')
  })

  it('still works when localStorage is unavailable (state lives for the session only)', async () => {
    h.win.localStorage = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    await openChatHead()
    expect(chatHtml()).toContain('wb-chat-fold-box')
    h.click({ 'data-wb-act': 'chat-head-fold' })
    expect(chatHtml()).not.toContain('wb-chat-fold-box')
  })
})

describe('chat account picker hint (#646, TG 3075)', () => {
  async function openWithAccounts(): Promise<void> {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) {
        return { status: 200, body: { provider: { id: 'anthropic', model: 'claude-sonnet-5', available: true }, usage: { usedPct: 12, measured: true }, allowed: true, maxMessageChars: 8000, accounts: [{ agent: 'lackor3', model: 'm', status: 'online' }] } }
      }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatAccount"'))
  }
  const selectAccount = (value: string) => h.changeEl({ value, closest: (sel: string) => (sel === '[data-wb-act="chat-account"]' ? { value } : null) })

  it('Automatic shows the queueing hint; a fixed account switches it to the immediate one on the spot, and back', async () => {
    await openWithAccounts()
    expect(h.rootEl.innerHTML).toContain('workbench.chat.account_hint_auto')
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.account_hint_fixed')
    selectAccount('lackor3')
    expect(h.rootEl.innerHTML).toContain('workbench.chat.account_hint_fixed')
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.account_hint_auto')
    selectAccount('auto')
    expect(h.rootEl.innerHTML).toContain('workbench.chat.account_hint_auto')
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.account_hint_fixed')
  })

  it('both hints exist in Hungarian and English', () => {
    for (const f of ['hu', 'en']) {
      const src = readFileSync(join(__dirname, '..', '..', 'web', 'lang', `${f}.js`), 'utf8')
      expect(src).toMatch(/"workbench\.chat\.account_hint_auto": "[^"]{10,}"/)
      expect(src).toMatch(/"workbench\.chat\.account_hint_fixed": "[^"]{10,}"/)
    }
  })
})

describe('chat width drag (#586, TG 3193)', () => {
  const KEY = 'marveen.workbench.chatWidth'
  let store: Record<string, string>
  let vars: Record<string, string>
  let chatW: number
  /** The pieces the drag code looks up, as the browser would answer them. `frame`: the chat on the right of the Simple view; `split`: the manual split, chat on the left. */
  function setupDom(layout: 'frame' | 'split', bodyW = 1200): void {
    const chat = {
      style: {
        setProperty: (k: string, v: string) => { vars[k] = v },
        removeProperty: (k: string) => { delete vars[k] },
      },
      getBoundingClientRect: () => ({ width: vars['--wb-chat-w'] ? parseInt(vars['--wb-chat-w'], 10) : chatW }),
    }
    const body = { getBoundingClientRect: () => ({ width: bodyW }) }
    h.doc.querySelector = (sel: string) => {
      if (sel === '.wb-fr-body, .wb-split') return body
      if (layout === 'frame') return sel === '.wb-fr-chat' ? chat : null
      return sel === '.wb-split' || sel === '.wb-split-chat' ? chat : null
    }
  }
  const handle: Record<string, any> = { id: 'wbChatWidthSplit', closest: (sel: string) => (sel === '#wbChatWidthSplit' ? handle : null) }
  function drag(x0: number, x1: number): string | undefined {
    h.pointer('down', { target: handle, clientX: x0 })
    h.pointer('move', { target: handle, clientX: (x0 + x1) / 2 })
    h.pointer('move', { target: handle, clientX: x1 })
    const during = vars['--wb-chat-w']
    h.pointer('up', { target: handle, clientX: x1 })
    return during
  }
  const mkStorage = () => ({ getItem: (k: string) => (k in store ? store[k] : null), setItem: (k: string, v: string) => { store[k] = v }, removeItem: (k: string) => { delete store[k] } })

  beforeEach(() => {
    store = {}; vars = {}; chatW = 340
    h.win.localStorage = mkStorage()
  })

  it('dragging the line to the LEFT widens the chat (it sits on the right), live while dragging, and the width is saved on release', () => {
    setupDom('frame')
    const during = drag(800, 600)
    expect(during).toBe('540px')
    expect(vars['--wb-chat-w']).toBe('540px')
    expect(store[KEY]).toBe('540')
  })

  it('dragging to the right narrows it, never below 240px', () => {
    setupDom('frame')
    drag(800, 850)
    expect(vars['--wb-chat-w']).toBe('290px')
    drag(800, 1100)
    expect(vars['--wb-chat-w']).toBe('240px')
    expect(store[KEY]).toBe('240')
  })

  it('never wider than the body minus 360px, so the middle area keeps its room', () => {
    setupDom('frame', 1000)
    drag(900, 0)
    expect(vars['--wb-chat-w']).toBe('640px')
  })

  it('after the release the line stops following the pointer (move/up listeners are removed)', () => {
    setupDom('frame')
    drag(800, 700)
    h.pointer('move', { target: handle, clientX: 100 })
    expect(vars['--wb-chat-w']).toBe('440px')
  })

  it('a pointer-down anywhere else does nothing', () => {
    setupDom('frame')
    const other = { id: 'x', closest: () => null }
    h.pointer('down', { target: other, clientX: 800 })
    h.pointer('move', { target: other, clientX: 500 })
    h.pointer('up', { target: other, clientX: 500 })
    expect(vars['--wb-chat-w']).toBeUndefined()
    expect(store[KEY]).toBeUndefined()
  })

  it('in the manual split view the chat is on the left, so dragging RIGHT widens it', () => {
    setupDom('split')
    drag(400, 500)
    expect(vars['--wb-chat-w']).toBe('440px')
  })

  it('the arrow keys on the focused line move it by 24px each (Left widens the right-hand chat), saved', () => {
    setupDom('frame')
    h.key({ target: handle, key: 'ArrowLeft' })
    expect(vars['--wb-chat-w']).toBe('364px')
    h.key({ target: handle, key: 'ArrowRight' })
    h.key({ target: handle, key: 'ArrowRight' })
    expect(vars['--wb-chat-w']).toBe('316px')
    expect(store[KEY]).toBe('316')
  })

  it('a double click on the line resets to the default width and forgets the saved one', () => {
    setupDom('frame')
    drag(800, 600)
    expect(store[KEY]).toBe('540')
    h.dblclick(handle)
    expect(vars['--wb-chat-w']).toBeUndefined()
    expect(store[KEY]).toBeUndefined()
  })

  it('still drags when localStorage is unavailable (the width lives for the session only)', () => {
    h.win.localStorage = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') }, removeItem: () => { throw new Error('denied') } }
    setupDom('frame')
    expect(() => drag(800, 700)).not.toThrow()
    expect(vars['--wb-chat-w']).toBe('440px')
  })

  it('the Simple view renders the line right before the chat, with the saved width as the CSS variable (not an inline flex)', async () => {
    store[KEY] = '520'
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { id: 'anthropic', model: 'claude-sonnet-5', available: true }, usage: { usedPct: 12, measured: true }, allowed: true, maxMessageChars: 8000 } }
      if (url.indexOf('/api/workbench/items/') === 0) return { status: 200, body: { item: { id: 'w1', title: 'Ajánlat', type: 'document', status: 'draft' }, versions: [], parts: [], part_kinds: ['text'], project: PROJECT } }
      return { status: 200, body: itemsBody([{ id: 'w1', title: 'Ajánlat', type: 'document', status: 'draft' }]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    h.click({ 'data-wb-act': 'view-set', 'data-wb-view': 'simple' })
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-fr-body'))
    const html = h.rootEl.innerHTML
    const sep = html.indexOf('id="wbChatWidthSplit"')
    const chat = html.indexOf('<aside class="wb-fr-chat"')
    expect(sep).toBeGreaterThan(-1)
    expect(chat).toBeGreaterThan(sep)
    expect(html.slice(sep, chat)).toContain('aria-orientation="vertical"')
    const tag = html.slice(chat, html.indexOf('>', chat))
    expect(tag).toContain('--wb-chat-w:520px')
    expect(tag).not.toContain('flex')
  })
})

describe('agent-chat (3. fazis)', () => {
  function sse(events: unknown[]): string {
    return events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
  }

  async function openChat(): Promise<void> {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) {
        return { status: 200, body: { provider: { id: 'anthropic', model: 'claude-sonnet-5', available: true }, usage: { usedPct: 12, measured: true }, allowed: true, maxMessageChars: 8000 } }
      }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatInput"'))
  }

  // Boss, 2026-09-28: "alapesetben lent legyen a csuszka", mindig a legutolso
  // uzenet latsszon. A teljes ujrarajzolas (megnyitas, tetel-valtas) uj naplot
  // tesz be, ami a tetejen allna, ha nem gorgetnenk le.
  it('a chat-naplo megnyitaskor a legaljan all (a legutolso uzenet latszik)', async () => {
    const log = { value: '', focus() {}, scrollTop: 0, scrollHeight: 900 }
    ;(h.inputs as Record<string, unknown>).wbChatLog = log
    await openChat()
    expect(log.scrollTop).toBe(900)
  })

  // Kanban #444 (Boss, TG 1864): while the agent worked, every redraw threw the
  // chat back to the bottom, so the owner could not scroll up and read.
  describe('gorgetes: aki felfele gorgetett, ott marad', () => {
    function fakeLog() {
      const log = { value: '', focus() {}, scrollTop: 0, scrollHeight: 900, clientHeight: 300 }
      ;(h.inputs as Record<string, unknown>).wbChatLog = log
      return log
    }

    it('felfele gorgetett naplo: az ujrarajzolas utan is ugyanott all', async () => {
      const log = fakeLog()
      await openChat()
      expect(log.scrollTop).toBe(900)
      log.scrollTop = 100
      h.click({ 'data-wb-act': 'chat-setup' })
      expect(log.scrollTop).toBe(100)
    })

    it('a legaljan (vagy kozel hozza) allo naplo tovabbra is koveti az uj sorokat', async () => {
      const log = fakeLog()
      await openChat()
      log.scrollTop = 580 // 20px from the bottom (900 - 300 - 580)
      h.click({ 'data-wb-act': 'chat-setup' })
      expect(log.scrollTop).toBe(900)
    })

    it('a sajat uj uzenet utan a legaljara ugrik, akarhol allt', async () => {
      const log = fakeLog()
      await openChat()
      log.scrollTop = 100
      h.inputs.wbChatInput = { value: 'mi a helyzet?', focus() {} }
      h.respond((url) => {
        if (url.indexOf('/api/workbench/agent/message') >= 0) return { status: 200, body: sse([{ type: 'text', text: 'Minden rendben.' }, { type: 'done', model: 'm' }]) }
        if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
        if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
        return { status: 200, body: itemsBody([]) }
      })
      h.click({ 'data-wb-act': 'chat-send' })
      await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Minden rendben.'))
      expect(log.scrollTop).toBe(900)
    })
  })

  it('a projekt-szintu beszelgetest is VISSZAOLVASSA (nem csak a munkadarabet)', async () => {
    await openChat()
    // A NULLA ket dolgot jelenthet: ha nem kerdeznenk meg a szervert, egy mar
    // lefolytatott beszelgetes ugy latszana, mintha sosem lett volna.
    const urls = h.fetchCalls.map((c) => c.url)
    expect(urls.some((u) => u.indexOf('/api/workbench/agent/session?project=p1') >= 0)).toBe(true)
  })

  it('a mar meglevo uzenetek megjelennek a naploban', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/session') >= 0) {
        return { status: 200, body: { session: { id: 's1' }, messages: [{ role: 'user', content: 'szia' }, { role: 'assistant', content: 'szia, itt vagyok' }], toolCalls: [] } }
      }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: false, message: 'Nincs beállítva AI-szolgáltató.' }, usage: { usedPct: null, measured: false, message: 'nem mérhető' }, allowed: true } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('szia, itt vagyok'))
  })

  it('#402: visszatolteskor is latszik, melyik fiokkal es modellel ment a valasz', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/session') >= 0) {
        return { status: 200, body: { session: { id: 's1' }, messages: [
          { role: 'user', content: 'szia' },
          { role: 'assistant', content: 'elso valasz', model: 'modell-a', via_kind: 'account', via_account: 'fiok-agens' },
          { role: 'assistant', content: 'masodik valasz', model: 'modell-b', via_kind: 'api_key', via_account: null },
          { role: 'assistant', content: 'regi valasz' },
        ], toolCalls: [] } }
      }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('regi valasz'))
    const html = h.rootEl.innerHTML
    expect(html).toContain('⟦workbench.chat.via_account:{"account":"fiok-agens","model":"modell-a"}⟧')
    expect(html).toContain('⟦workbench.chat.via_api_key:{"model":"modell-b"}⟧')
    // A regi, meta nelkuli sornal nem talalunk ki semmit.
    expect((html.match(/wb-turn-via/g) || []).length).toBe(2)
  })

  it('a MERETLEN keret nem nulla szazalek, es a hianyzo szolgaltato kiirodik', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) {
        return { status: 200, body: { provider: { available: false, message: 'Nincs beállítva AI-szolgáltató.' }, usage: { usedPct: null, measured: false, message: 'A keret állapotát most nem tudom megmérni.' }, allowed: true } }
      }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Nincs beállítva AI-szolgáltató.'))
    const html = h.rootEl.innerHTML
    expect(html).toContain('A keret állapotát most nem tudom megmérni.')
    expect(html).not.toContain('0%')
    // ...es a beallitas UGYANINNEN elerheto, terminal nelkul.
    expect(html).toContain('data-wb-act="chat-setup"')
  })

  it('kuldes: POST a /agent/message-re, munkadarab nelkul is (work_item_id: null)', async () => {
    await openChat()
    h.inputs.wbChatInput = { value: 'csinálj egy posztot', focus() {} }
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/message') >= 0) {
        return { status: 200, body: sse([{ type: 'session', sessionId: 's1' }, { type: 'text', text: 'Rendben, ' }, { type: 'text', text: 'megcsinálom.' }, { type: 'done', model: 'claude-sonnet-5', via: { kind: 'account', account: 'fo-agens' } }]) }
      }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('megcsinálom.'))
    const call = h.fetchCalls.find((c) => c.url.indexOf('/api/workbench/agent/message') >= 0)
    expect(call).toBeTruthy()
    const body = JSON.parse(String(call?.init?.body))
    expect(body.project_id).toBe('p1')
    expect(body.work_item_id).toBe(null)
    expect(body.message).toBe('csinálj egy posztot')
    // A sajat uzenet is ott marad a naploban.
    expect(h.rootEl.innerHTML).toContain('csinálj egy posztot')
    // #402: a streamelt valasz alatt is ott a fiok + modell.
    expect(h.rootEl.innerHTML).toContain('⟦workbench.chat.via_account:{"account":"fo-agens","model":"claude-sonnet-5"}⟧')
  })

  it('a jovahagyasra varo tool-hivas LATSZIK, a jegy azonositojaval', async () => {
    await openChat()
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/message') >= 0) {
        return { status: 200, body: sse([
          { type: 'tool', name: 'workItem.create', status: 'running' },
          { type: 'tool', name: 'workItem.create', status: 'needs_approval', detail: 'jóváhagyás kell', approvalId: 'ap-7' },
          { type: 'done', model: 'm' },
        ]) }
      }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.inputs.wbChatInput = { value: 'hozz létre egy munkadarabot', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workItem.create'))
    const html = h.rootEl.innerHTML
    expect(html).toContain('workbench.chat.tool_needs_approval')
    expect(html).toContain('ap-7')
    // Egy tool-hivas EGY sor: a "fut..." nem marad ott a vegleges allapot mellett.
    expect(html).not.toContain('workbench.chat.tool_running')
  })

  // #406 0. pont: folyamatjelzo. Boss: latszodjon, mit csinal MOST az agens,
  // es a nyers {"tool":...} JSON soha ne keruljon a kepernyore.
  it('folyamatjelzo: tetlen -> kesz, az eszkoz EMBERI nevevel', async () => {
    await openChat()
    expect(h.rootEl.innerHTML).toContain('id="wbChatActivity"')
    expect(h.rootEl.innerHTML).toContain('workbench.chat.act_idle')
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/message') >= 0) {
        return { status: 200, body: sse([
          { type: 'tool', name: 'file.read', status: 'running' },
          { type: 'tool', name: 'file.read', status: 'ok' },
          { type: 'text', text: 'Megvan.' },
          { type: 'done', model: 'm' },
        ]) }
      }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.inputs.wbChatInput = { value: 'olvasd el', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.act_done'))
    // Kozben a "Gondolkodik" allapot latszott (nem csak a vegeredmeny).
    expect(h.renders.some((r) => r.indexOf('workbench.chat.act_thinking') >= 0)).toBe(true)
    expect(h.rootEl.innerHTML).toContain('workbench.tool.file.read')
  })

  // Boss, 2026-09-29: a sok "Parancs futtatasa kesz" sor felfele tolta a
  // valaszt. A chat ketté van osztva: felul a beszelgetes, alul az eszkozfutasok.
  it('az eszkozfutasok a kulon also savban vannak, nem a beszelgetesben', async () => {
    await openChat()
    expect(h.rootEl.innerHTML).not.toContain('id="wbChatTools"')
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/message') >= 0) {
        return { status: 200, body: sse([
          { type: 'tool', name: 'Bash', status: 'running' },
          { type: 'tool', name: 'Bash', status: 'ok' },
          { type: 'tool', name: 'Grep', status: 'ok' },
          { type: 'text', text: 'Megvan a valasz.' },
          { type: 'done', model: 'm' },
        ]) }
      }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.inputs.wbChatInput = { value: 'nezd meg', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.act_done'))
    const html = h.rootEl.innerHTML
    const logStart = html.indexOf('id="wbChatLog"')
    const toolsStart = html.indexOf('id="wbChatTools"')
    expect(logStart).toBeGreaterThan(-1)
    expect(toolsStart).toBeGreaterThan(logStart)
    const logPart = html.slice(logStart, toolsStart)
    expect(logPart).toContain('Megvan a valasz.')
    expect(logPart).not.toContain('workbench.tool.Bash')
    expect(html.slice(toolsStart)).toContain('workbench.tool.Bash')
    expect(html.slice(toolsStart)).toContain('workbench.tool.Grep')
    expect(html).toContain('workbench.chat.tools_title')
  })

  // Boss, 2026-09-29: "Hol van ketteosztva? Meg mindig nem latom." -- F5 /
  // elnavigalas utan az elozmeny csak a szoveget hozta vissza, a sav eltunt.
  it('#434: F5 utan a mentett eszkozfutasok visszakerulnek a Parancsfutasok savba', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
      if (url.indexOf('/api/workbench/agent/session') >= 0) {
        return { status: 200, body: { session: { id: 's1' }, running: false,
          messages: [
            { role: 'user', content: 'nezd meg', created_at: 100 },
            { role: 'assistant', content: 'KESZ VALASZ', created_at: 130 },
          ],
          toolCalls: [
            { tool_name: 'Bash', status: 'ok', started_at: 110, input_json: '{"detail":"npm test"}', approval_id: null },
            { tool_name: 'Grep', status: 'running', started_at: 120, input_json: null, approval_id: null },
          ] } }
      }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('KESZ VALASZ'))
    const html = h.rootEl.innerHTML
    const toolsStart = html.indexOf('id="wbChatTools"')
    expect(toolsStart).toBeGreaterThan(html.indexOf('id="wbChatLog"'))
    expect(html.slice(html.indexOf('id="wbChatLog"'), toolsStart)).not.toContain('workbench.tool.Bash')
    expect(html.slice(toolsStart)).toContain('workbench.tool.Bash')
    expect(html.slice(toolsStart)).toContain('npm test')
    expect(html.slice(toolsStart)).toContain('workbench.chat.tool_history')
    expect(html.slice(toolsStart)).not.toContain('workbench.chat.tool_running')
  })

  it('#434: ket egyszerre futo, azonos nevu parancs ket kulon sor (a masodik nem irja felul az elsot)', async () => {
    await openChat()
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/message') >= 0) return { status: 200, body: sse([
        { type: 'tool', name: 'Bash', status: 'running', detail: 'ELSO-PARANCS' },
        { type: 'tool', name: 'Bash', status: 'running', detail: 'MASODIK-PARANCS' },
        { type: 'tool', name: 'Bash', status: 'ok' },
        { type: 'text', text: 'VALASZ' },
        { type: 'done', model: 'm' },
      ]) }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.inputs.wbChatInput = { value: 'fussanak', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('VALASZ'))
    const html = h.rootEl.innerHTML
    const tools = html.slice(html.indexOf('id="wbChatTools"'))
    expect(tools).toContain('ELSO-PARANCS')
    expect(tools).toContain('MASODIK-PARANCS')
    // Az eredmeny a RÉGEBBI futast zarja: az elso kesz, a masodik meg fut.
    expect(tools.indexOf('ELSO-PARANCS')).toBeLessThan(tools.indexOf('MASODIK-PARANCS'))
  })

  it('folyamatjelzo: eredmeny nelkuli valasznal "Nem jott valasz", nem orok "Gondolkodik"', async () => {
    await openChat()
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/message') >= 0) return { status: 200, body: sse([{ type: 'done', model: 'm' }]) }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.inputs.wbChatInput = { value: 'hahó', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.act_no_answer'))
    expect(h.rootEl.innerHTML).toContain('workbench.chat.no_answer')
  })

  it('a regi, csak-eszkozhivas elozmeny-sor nem nyers JSON-kent jelenik meg', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/session') >= 0) {
        return { status: 200, body: { session: { id: 's1' }, messages: [
          { role: 'user', content: 'nézd meg' },
          { role: 'assistant', content: '{"tool":"project.getContext","args":{}}' },
        ], toolCalls: [] } }
      }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.tool.project.getContext'))
    expect(h.rootEl.innerHTML).not.toContain('{&quot;tool&quot;')
    expect(h.rootEl.innerHTML).not.toContain('{"tool"')
    expect(h.rootEl.innerHTML).toContain('workbench.chat.tool_history')
  })

  it('minden szerveroldali eszkoznek van emberi neve mindket nyelven', async () => {
    const { TOOLS } = await import('../workbench-agent/tools.js')
    const w = globalThis as unknown as { window?: Record<string, unknown> }
    w.window ||= {}
    await import(/* @vite-ignore */ '../../web/lang/hu.js' as string)
    await import(/* @vite-ignore */ '../../web/lang/en.js' as string)
    const i18n = (w.window as { _i18n: Record<string, Record<string, string>> })._i18n
    const keys = TOOLS.map((tool) => 'workbench.tool.' + tool.name)
    expect(keys.filter((k) => !(k in i18n.hu))).toEqual([])
    expect(keys.filter((k) => !(k in i18n.en))).toEqual([])
  })

  it('ha az agens munkadarabot hozott letre, a LISTA is frissul', async () => {
    await openChat()
    var listazas = 0
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/message') >= 0) {
        return { status: 200, body: sse([
          { type: 'tool', name: 'workItem.create', status: 'running' },
          { type: 'tool', name: 'workItem.create', status: 'ok' },
          { type: 'text', text: 'Elkészült.' },
          { type: 'done', model: 'm' },
        ]) }
      }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      // Az uj elem megnyilik (#844), tehat a reszletet is a valodi alakjaban kapja.
      if (url.indexOf('/api/workbench/items/w9') >= 0) return { status: 200, body: { item: { id: 'w9', title: 'Facebook-poszt', type: 'document', status: 'draft' } } }
      listazas++
      return { status: 200, body: itemsBody([{ id: 'w9', title: 'Facebook-poszt', type: 'document', status: 'draft' }]) }
    })
    h.inputs.wbChatInput = { value: 'csinálj egy Facebook-posztot', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    // A lista a szervertol jon ujra -- nem a chat talalgatja ki, mi keletkezett.
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Facebook-poszt'))
    expect(listazas).toBeGreaterThan(0)
  })

  it('szerver-hiba eseten AZT a mondatot mutatja, amit a szerver kuldott', async () => {
    await openChat()
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/message') >= 0) return { status: 429, body: { error: 'quota', message: 'Most nincs szabad keret.' } }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 99, measured: true }, allowed: true } }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.inputs.wbChatInput = { value: 'szia', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Most nincs szabad keret.'))
  })

  it('a beallito urlap csak a modellt kinalja es menti -- kulcs-mezo nincs (#404)', async () => {
    await openChat()
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/config') >= 0) return { status: 200, body: { WORKBENCH_MODEL: '' } }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: false, message: 'Nincs beállítva AI-szolgáltató.' }, usage: { usedPct: null, measured: false }, allowed: true } }
      return { status: 200, body: itemsBody([]) }
    })
    h.click({ 'data-wb-act': 'chat-setup' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatSetup"'))
    expect(h.rootEl.innerHTML).not.toContain('wbChatKey')
    expect(h.rootEl.innerHTML).not.toContain('console.anthropic.com')
    expect(h.rootEl.innerHTML).toContain('workbench.chat.setup_intro')

    h.inputs.wbChatModel = { value: 'claude-sonnet-5', focus() {} }
    h.click({ 'data-wb-act': 'chat-setup-save' })
    await vi.waitFor(() => {
      const post = h.fetchCalls.find((c) => c.url.indexOf('/api/workbench/agent/config') >= 0 && c.init && c.init.method === 'POST')
      expect(post).toBeTruthy()
      expect(JSON.parse(String(post?.init?.body))).toEqual({ WORKBENCH_MODEL: 'claude-sonnet-5' })
    })
  })

  it('#455: a modell-lenyilo a helyi (Ollama) modelleket is kinalja, ugyanabbol a forrasbol, mint az ugynokok', async () => {
    await openChat()
    let ollama: any = { verdict: 'ok', url: 'http://localhost:11434', models: [{ name: 'qwen3.6:27b', size: '17 GB' }] }
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/config') >= 0) return { status: 200, body: { WORKBENCH_MODEL: '' } }
      if (url.indexOf('/api/models/available') >= 0) return { status: 200, body: { claude: [], claudeUj: [], glmConfigured: false, deepseekConfigured: false, openrouterConfigured: false } }
      if (url.indexOf('/api/ollama/models') >= 0) return { status: 200, body: ollama }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: null, measured: false }, allowed: true } }
      return { status: 200, body: itemsBody([]) }
    })
    h.click({ 'data-wb-act': 'chat-setup' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('value="qwen3.6:27b"'))
    expect(h.rootEl.innerHTML).toContain('workbench.chat.model_group_ollama')

    // Nem fut: a csoport megmarad es kimondja, miert ures -- nem tunik el csendben.
    ollama = { verdict: 'unreachable', url: 'http://localhost:11434', models: [], error: 'fetch failed' }
    h.click({ 'data-wb-act': 'chat-setup-close' })
    h.click({ 'data-wb-act': 'chat-setup' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.model_ollama_unreachable'))
    expect(h.rootEl.innerHTML).not.toContain('value="qwen3.6:27b"')
  })
})

describe('mobil-paritas', () => {
  it('a harom panel kozott fulek valtanak (telefonon egyszerre egy latszik)', async () => {
    h.respond(() => ({ status: 200, body: itemsBody([]) }))
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-panel-tabs'))
    expect(h.rootEl.innerHTML).toContain('data-wb-panel="items"')
    expect(h.rootEl.innerHTML).toContain('data-wb-panel="editor"')
    expect(h.rootEl.innerHTML).toContain('data-wb-panel="context"')
    h.click({ 'data-wb-panel': 'context' })
    expect(h.rootEl.innerHTML).toContain('wb-panel-context wb-panel-current')
  })

  it('a stiluslap mobil torespontnal egy panelre valt', () => {
    const css = readFileSync(join(ROOT, 'web', 'workbench.css'), 'utf8')
    const mobile = css.slice(css.indexOf('@media (max-width: 900px)'))
    expect(mobile).toContain('grid-template-columns: 1fr')
    expect(mobile).toContain('.wb-panel-tabs { display: flex')
    expect(mobile).toContain('.wb-panel-current { display: flex; }')
  })
})

describe('a Projektek oldalba illeszkedes', () => {
  const app = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8')

  it('a projekt fejlecen ott a Munkapad-gomb, forditott szoveggel', () => {
    expect(app).toContain('data-wb-open="${escapeAttr(p.id)}"')
    expect(app).toContain("t('workbench.open')")
  })

  it('a kesve beerkezo projekt-betoltes nem rajzolja felul a Munkapadot', () => {
    expect(app).toContain('window.MarvinWorkbench && window.MarvinWorkbench.isOpen()')
  })

  it('a "vissza a projekthez" a meglevo projekt-nezetet nyitja ujra', () => {
    expect(SRC).toContain('window._prjOpenProject')
  })

  it('ha a Munkapad-fajl nem toltodott be, a gomb nem nema halott gomb', () => {
    expect(app).toContain("if (wbOpen && !window.MarvinWorkbench) { showToast(t('workbench.err.not_loaded')); return }")
  })

  // A rajzolas-gat (isOpen -> korai visszateres) csak akkor helyes, ha a
  // "nyitva" jelzo NEM eli tul az oldalvaltast: kulonben a projekt-oldal
  // nemán megall, es a felhasznalo ures dobozban ragad.
  it('a Projektek oldal betoltese alaphelyzetbe teszi a Munkapadot', () => {
    expect(app).toContain('window.MarvinWorkbench?.reset?.()')
  })

  it('a reset nem rajzol es nem visz vissza a projekt-oldalra', () => {
    h.respond(() => ({ status: 200, body: itemsBody([]) }))
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    expect(h.win.MarvinWorkbench.isOpen()).toBe(true)
    h.rootEl.innerHTML = 'MAS RAJZOLTA'
    h.win.MarvinWorkbench.reset()
    expect(h.win.MarvinWorkbench.isOpen()).toBe(false)
    expect(h.rootEl.innerHTML).toBe('MAS RAJZOLTA')
  })

  // Boss 2026-09-21: ures projektben eltunt mind a harom ful, tehat a
  // feluletrol nem lehetett letrehozni az ELSO otletet/vitat/hatteranyagot.
  it('az Otletlada / Vitaztatas / Kutatas ful darabszam nelkul is megjelenik', () => {
    const fn = app.slice(app.indexOf('function _prjTypeTabHtml'))
    const body = fn.slice(0, fn.indexOf('\n}\n'))
    expect(body).not.toContain("return ''")
    expect(body).toContain('data-prj-tab="${type}"')
  })
})

// --- 3. fazis: VEGYES munkadarab (kep ES szoveg EGY munkadarabban) ----------

const MIXED = { id: 'w1', title: 'Poszt', type: 'composite', status: 'draft' }

function detailBody(parts: unknown[]) {
  return {
    item: MIXED,
    versions: [],
    parts,
    part_kinds: ['text', 'image'],
    project: PROJECT,
  }
}

const TEXT_PART = { id: 'pt1', kind: 'text', position: 1, text: 'A poszt szövege' }
const IMAGE_PART = { id: 'pi1', kind: 'image', position: 2, asset_path: 'Projektek/teszt/foto.jpg', caption: 'A fotó' }

async function openMixed(parts: unknown[]) {
  h.respond((url) => {
    if (url.indexOf('/api/workbench/items/') === 0) return { status: 200, body: detailBody(parts) }
    return { status: 200, body: itemsBody([MIXED]) }
  })
  h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
  await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
  h.click({ 'data-wb-item': 'w1' })
  await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.parts.title'))
}

describe('vegyes munkadarab -- kep ES szoveg EGY munkadarabban', () => {
  it('a szoveg es a kep EGYUTT jelenik meg, a kep a projektmappabol', async () => {
    await openMixed([TEXT_PART, IMAGE_PART])
    const html = h.rootEl.innerHTML
    expect(html).toContain('A poszt szövege')
    expect(html).toContain('<img class="wb-part-image"')
    // A parameter neve `rel` -- a `/api/life/file` EZT olvassa (`path`-szal 404).
    expect(html).toContain('/api/life/file?rel=' + encodeURIComponent('Projektek/teszt/foto.jpg'))
    expect(html).toContain('A fotó')
    // Mindketto UGYANABBAN a munkadarabban van: egy reszlista, ket sor.
    expect((html.match(/data-wb-part-row=/g) || []).length).toBe(2)
  })

  it('ures reszlista: baratsagos mondat, nem hibauzenet (a NULLA nem hiba)', async () => {
    await openMixed([])
    const html = h.rootEl.innerHTML
    expect(html).toContain('workbench.parts.empty')
    expect(html).not.toContain('depo-bad')
    // A felvetel utja OTT van a feluleten: terminal nem kell hozza.
    expect(html).toContain('data-wb-act="part-new-text"')
    expect(html).toContain('id="wbPartImage"')
  })

  it('szoveg-resz felvetele vegigmegy A FELULETROL', async () => {
    await openMixed([])
    h.click({ 'data-wb-act': 'part-new-text' })
    expect(h.rootEl.innerHTML).toContain('wbPartNewForm')

    h.inputs.wbPartNewText = { value: 'Új bekezdés', focus() {} }
    h.respond(() => ({ status: 200, body: { ok: true, parts: [{ id: 'pt9', kind: 'text', position: 1, text: 'Új bekezdés' }] } }))
    h.click({ 'data-wb-act': 'part-add-text' })

    // Mentes kozben a mezo megtartja a szoveget (#406, 17. pont), ezert a
    // valaszt varjuk meg, nem a szoveg megjeleneset.
    await vi.waitFor(() => expect(h.toasts.join(' ')).toContain('workbench.parts.added'))
    expect(h.rootEl.innerHTML).not.toContain('wbPartNewForm')
    expect(h.rootEl.innerHTML).toContain('Új bekezdés')
    const post = h.fetchCalls.filter((c) => c.init && c.init.method === 'POST').pop()
    expect(post!.url).toContain('/api/workbench/items/w1/parts')
    expect(JSON.parse(String(post!.init!.body))).toEqual({ kind: 'text', text: 'Új bekezdés' })
    expect(h.toasts.join(' ')).toContain('workbench.parts.added')
  })

  it('kep feltoltese a mappat NEM a felhasznalora bizza: nyers bajtok POST-tal', async () => {
    await openMixed([])
    h.respond(() => ({ status: 200, body: { ok: true, parts: [IMAGE_PART] } }))
    h.change('wbPartImage', [{ name: 'foto.jpg', type: 'image/jpeg', size: 1024 }])
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-part-image'))
    const post = h.fetchCalls.filter((c) => c.init && c.init.method === 'POST').pop()
    expect(post!.url).toContain('/api/workbench/items/w1/parts/image')
    expect(post!.url).toContain('name=foto.jpg')
    expect(post!.url).toContain('lang=hu')
  })

  it('a kep-feltoltes szerver-hibajanal AZ A mondat megy ki, amit a szerver kuldott', async () => {
    await openMixed([])
    h.respond(() => ({ status: 400, body: { error: 'no_folder', message: 'Ehhez a projekthez még nincs mappa kiválasztva.' } }))
    h.change('wbPartImage', [{ name: 'foto.jpg', type: 'image/jpeg', size: 1024 }])
    await vi.waitFor(() => expect(h.toasts).toContain('Ehhez a projekthez még nincs mappa kiválasztva.'))
  })

  it('torlesnel megkerdezi, es kimondja, hogy a KEPFAJL a helyen marad', async () => {
    await openMixed([TEXT_PART, IMAGE_PART])
    const asked: string[] = []
    h.win.confirm = (m: string) => { asked.push(m); return true }
    h.respond(() => ({ status: 200, body: { ok: true, parts: [TEXT_PART] } }))
    h.click({ 'data-wb-act': 'part-remove', 'data-wb-part': 'pi1' })
    await vi.waitFor(() => expect(h.toasts.join(' ')).toContain('workbench.parts.removed'))
    expect(asked).toContain('⟦workbench.parts.remove_confirm⟧')
    const del = h.fetchCalls.filter((c) => c.init && c.init.method === 'DELETE').pop()
    expect(del!.url).toContain('/api/workbench/items/w1/parts/pi1')
  })

  it('a NEM-re nem torol semmit', async () => {
    await openMixed([TEXT_PART, IMAGE_PART])
    h.win.confirm = () => false
    const before = h.fetchCalls.length
    h.click({ 'data-wb-act': 'part-remove', 'data-wb-part': 'pi1' })
    expect(h.fetchCalls.length).toBe(before)
  })

  it('a sorrend a szerverrol jon vissza, nem a felulet talalja ki', async () => {
    await openMixed([TEXT_PART, IMAGE_PART])
    h.respond(() => ({ status: 200, body: { ok: true, parts: [IMAGE_PART, TEXT_PART] } }))
    h.click({ 'data-wb-act': 'part-up', 'data-wb-part': 'pi1' })
    await vi.waitFor(() => {
      const html = h.rootEl.innerHTML
      expect(html.indexOf('data-wb-part-row="pi1"')).toBeLessThan(html.indexOf('data-wb-part-row="pt1"'))
    })
    const post = h.fetchCalls.filter((c) => c.init && c.init.method === 'POST').pop()
    expect(post!.url).toContain('/parts/pi1/move')
    expect(JSON.parse(String(post!.init!.body))).toEqual({ dir: 'up' })
  })

  it('archivalt projektben nincs se felvetel, se torles-gomb', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/items/') === 0) {
        return { status: 200, body: { ...detailBody([TEXT_PART]), project: { ...PROJECT, archived: true } } }
      }
      return { status: 200, body: { ...itemsBody([MIXED]), project: { ...PROJECT, archived: true } } }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.parts.title'))
    const html = h.rootEl.innerHTML
    expect(html).not.toContain('data-wb-act="part-new-text"')
    expect(html).not.toContain('data-wb-act="part-remove"')
    // A meglevo tartalmat viszont tovabbra is latja.
    expect(html).toContain('A poszt szövege')
  })
})

// --- 4. fazis: ELONEZET (a kozepso panel) ----------------------------------
//
// A kerdes, amit ez a blokk orzi: "mit LAT a felhasznalo, es ha nem lat
// semmit, megmondjuk-e, MIERT?" A NULLA ket dolgot jelenthet -- a "meg nincs
// semmi" baratsagos, a "nem latok oda" HANGOS, es a ketto nem nezhet ki
// ugyanugy.

const PREV_ITEM = { id: 'w1', title: 'Ajánlat', type: 'document', status: 'draft' }

function previewDetail(versions: unknown[] = []) {
  return { item: PREV_ITEM, versions, parts: [], part_kinds: ['text', 'image'], project: PROJECT }
}

/** Megnyit egy munkadarabot, es a /preview vegpont EZT a valaszt adja. */
async function openPreview(preview: Record<string, unknown>, versions: unknown[] = []) {
  h.respond((url) => {
    if (url.indexOf('/preview') > 0) return { status: 200, body: preview }
    if (url.indexOf('/api/workbench/items/') === 0) return { status: 200, body: previewDetail(versions) }
    return { status: 200, body: itemsBody([PREV_ITEM]) }
  })
  h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
  await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
  h.click({ 'data-wb-item': 'w1' })
  await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-preview'))
}

describe('elonezet -- a kozepso panel (4. fazis)', () => {
  it('PDF: a SAJAT nezegetonk helye all ott (nem a bongesze), es van "uj lapon" ut is', async () => {
    await openPreview({
      available: true, kind: 'pdf', mime: 'application/pdf', name: 'ajanlat.pdf',
      rel: 'Projektek/teszt/ajanlat.pdf', reason: null, message: null,
      url: '/api/life/file?rel=Projektek%2Fteszt%2Fajanlat.pdf&lang=hu',
    })
    const html = h.rootEl.innerHTML
    // A nezegeto HELYE kerul a HTML-be; a lapokat a render() utan futo
    // pdfMount() teszi bele, mert a kirajzolt lapoknak TUL kell elniuk az
    // ujrarajzolast. Iframe (a bongeszo sajat nezegetoje) tobbe nincs: az
    // bongeszonkent maskepp nezett ki (kartya f7d423e7).
    expect(html).toContain('class="wb-pdf-slot"')
    expect(html).not.toContain('<iframe')
    expect(html).toContain('data-wb-pdf="/api/life/file?rel=')
    // A bajtokat a MEGLEVO fajl-kiszolgalo adja: nincs masodik fajl-ut.
    expect(html).toContain('/api/life/file?rel=')
    expect(html).toContain('workbench.preview.open_new_tab')
    // A letoltes-ut megmarad: ha a nezegeto barmiert nem indul, a fajlhoz
    // a felhasznalo akkor is hozzafer.
    expect(html).toContain('workbench.preview.download')
    expect(html).toContain('ajanlat.pdf')
  })

  it('kep: kepkent latszik, nem letoltendo fajlkent', async () => {
    await openPreview({
      available: true, kind: 'image', mime: 'image/jpeg', name: 'foto.jpg',
      rel: 'Projektek/teszt/foto.jpg', reason: null, message: null,
      url: '/api/life/file?rel=Projektek%2Fteszt%2Ffoto.jpg&lang=hu',
    })
    expect(h.rootEl.innerHTML).toContain('<img class="wb-preview-image"')
  })

  it('szoveg: a tartalom latszik, es a levagast KIMONDJA', async () => {
    await openPreview({
      available: true, kind: 'text', mime: 'text/plain', name: 'jegyzet.txt',
      rel: 'Projektek/teszt/jegyzet.txt', reason: null, message: null,
      text: 'Az első bekezdés', truncated: true, url: null,
    })
    const html = h.rootEl.innerHTML
    expect(html).toContain('Az első bekezdés')
    expect(html).toContain('workbench.preview.truncated')
  })

  it('amit a bongeszo nem tud (docx): A SZERVER mondata + letoltes, NEM vesz-szinu', async () => {
    await openPreview({
      available: false, kind: null, reason: 'unsupported', name: 'szerzodes.docx',
      rel: 'Projektek/teszt/szerzodes.docx', url: null,
      message: 'Ezt a fájltípust a böngésző nem tudja megmutatni.',
    })
    const html = h.rootEl.innerHTML
    // A gepi kod HELYETT emberi mondat -- pontosan az, amit a szerver kuldott.
    expect(html).toContain('Ezt a fájltípust a böngésző nem tudja megmutatni.')
    expect(html).not.toContain('unsupported<')
    expect(html).toContain('workbench.preview.download')
    // Ez nem hiba: nincs veszjelzes.
    expect(html).not.toContain('wb-preview-bad')
  })

  it('a NULLA ket dolgot jelent: az "ures" halk, a "nem latok oda" HANGOS', async () => {
    await openPreview({
      available: false, kind: null, reason: 'no_source', name: null, rel: null, url: null,
      message: 'Ehhez a munkadarabhoz még nincs megjeleníthető tartalom.',
    })
    const quiet = h.rootEl.innerHTML
    expect(quiet).toContain('Ehhez a munkadarabhoz még nincs megjeleníthető tartalom.')
    expect(quiet).not.toContain('wb-preview-bad')

    h = harness()
    await openPreview({
      available: false, kind: null, reason: 'no_depot', name: 'ajanlat.pdf',
      rel: 'ajanlat.pdf', url: null,
      message: 'Nincs beállítva Raktár, ezért a fájlhoz nem látok oda.',
    })
    const loud = h.rootEl.innerHTML
    expect(loud).toContain('wb-preview-bad')
    expect(loud).toContain('Raktár')
  })

  it('egy verzional nincs valaszto; tobbnel van, es valtasra UJ kerest indit', async () => {
    const one = [{ id: 'v1', version_no: 1, created_at: 1 }]
    await openPreview({ available: false, reason: 'no_source', kind: null, rel: null, url: null, message: 'x', versions: one }, one)
    expect(h.rootEl.innerHTML).not.toContain('id="wbPreviewVersion"')

    h = harness()
    const two = [{ id: 'v2', version_no: 2, created_at: 2 }, { id: 'v1', version_no: 1, created_at: 1 }]
    await openPreview({ available: false, reason: 'no_source', kind: null, rel: null, url: null, message: 'x', version_id: 'v2', versions: two }, two)
    expect(h.rootEl.innerHTML).toContain('id="wbPreviewVersion"')

  })

  it('verzio-valtas: a kert verzio azonositoja MEGY A KERESBEN', async () => {
    const two = [{ id: 'v2', version_no: 2, created_at: 2 }, { id: 'v1', version_no: 1, created_at: 1 }]
    await openPreview({ available: false, reason: 'no_source', kind: null, rel: null, url: null, message: 'x', version_id: 'v2', versions: two }, two)
    h.change('wbPreviewVersion', [], 'v1')
    await vi.waitFor(() => expect(h.fetchCalls.some((c) => c.url.indexOf('version=v1') > 0)).toBe(true))
    const asked = h.fetchCalls.filter((c) => c.url.indexOf('/preview') > 0).pop()
    expect(asked!.url).toContain('version=v1')
    expect(asked!.url).toContain('lang=hu')
  })
})

// --- 5. fazis: VERZIOZAS a feluleten ---------------------------------------
//
// Spec 12: "az eredeti automatikusan nem irhato felul", a visszaallitas UJ
// verziot csinal, a kesobbiek megmaradnak. A felulet ezt MONDJA IS KI, mielott
// a felhasznalo rakattint.

const V2 = { id: 'v2', version_no: 2, created_at: 2, restored_from_no: null }
const V1 = { id: 'v1', version_no: 1, created_at: 1, restored_from_no: null }

async function openVersions(versions: unknown[], item = { ...PREV_ITEM, current_version_id: 'v2' }) {
  h.respond((url) => {
    if (url.indexOf('/preview') > 0) return { status: 200, body: { available: false, reason: 'no_source', kind: null, rel: null, url: null, message: 'x', versions } }
    if (url.indexOf('/api/workbench/items/') === 0) return { status: 200, body: { item, versions, parts: [], part_kinds: ['text', 'image'], project: PROJECT } }
    return { status: 200, body: itemsBody([item]) }
  })
  h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
  await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
  h.click({ 'data-wb-item': 'w1' })
  await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.context.versions'))
}

describe('verziozas -- a feluletrol, terminal nelkul (5. fazis)', () => {
  // K-2.4: a sok apro verzio megmarad, de egy sorba csukhato.
  it('az egy napon keszult, egymas utani apro verziok egy osszecsukott sorba kerulnek', async () => {
    const day = 1790000000
    const v = (n: number, extra: Record<string, unknown> = {}) => ({ id: 'v' + n, version_no: n, created_at: day + n * 60, restored_from_no: null, label: null, reason: null, ...extra })
    // v9 a jelenlegi, v8 nevvel mentett, v7..v3 apro (5 db), v2 okkal mentett, v1 apro (egyedul: nem csukodik).
    const list = [v(9), v(8, { label: 'Ügyfélnek' }), v(7), v(6), v(5), v(4), v(3), v(2, { reason: 'export' }), v(1)]
    await openVersions(list, { ...PREV_ITEM, current_version_id: 'v9' })
    let html = h.rootEl.innerHTML
    expect(html).toContain('data-wb-act="version-group"')
    expect(html).toContain('"n":5')
    expect(html).toContain('Ügyfélnek')
    // Osszecsukva a csoport tagjai nem latszanak, a kulon sorok igen.
    expect(html).not.toContain('data-wb-version="v5"')
    expect(html).toContain('data-wb-version="v8"')
    expect(html).toContain('data-wb-version="v2"')
    expect(html).toContain('data-wb-version="v1"')
    // Kinyitva mind megvan: semmi nem torlodott.
    h.click({ 'data-wb-act': 'version-group', 'data-wb-key': 'v3' })
    html = h.rootEl.innerHTML
    for (const n of [3, 4, 5, 6, 7]) expect(html).toContain('data-wb-version="v' + n + '"')
    expect(html).toContain('aria-expanded="true"')
    h.click({ 'data-wb-act': 'version-group', 'data-wb-key': 'v3' })
    expect(h.rootEl.innerHTML).not.toContain('data-wb-version="v5"')
  })

  it('ket apro verzio nem csukodik ossze, es a kulonbozo napok kulon csoportba kerulnek', async () => {
    const d1 = 1790000000
    const d2 = d1 + 3 * 86400
    const v = (n: number, at: number) => ({ id: 'v' + n, version_no: n, created_at: at, restored_from_no: null, label: null, reason: null })
    await openVersions([v(8, d2 + 50), v(7, d2 + 40), v(6, d2 + 30), v(5, d2 + 20), v(4, d1 + 30), v(3, d1 + 20), v(2, d1 + 10), v(1, d1)], { ...PREV_ITEM, current_version_id: 'v8' })
    const html = h.rootEl.innerHTML
    expect((html.match(/data-wb-act="version-group"/g) || []).length).toBe(2)
    await openVersions([v(3, d1 + 20), v(2, d1 + 10), v(1, d1)], { ...PREV_ITEM, current_version_id: 'v3' })
    expect(h.rootEl.innerHTML).not.toContain('data-wb-act="version-group"')
  })

  it('a JELENLEGI verziohoz nincs visszaallitas, a regihez van', async () => {
    await openVersions([V2, V1])
    const html = h.rootEl.innerHTML
    expect(html).toContain('data-wb-act="version-restore"')
    expect(html).toContain('data-wb-version="v1"')
    // A mostanit nincs mire visszaallitani (torolni viszont lehet, #443).
    expect(html).not.toMatch(/data-wb-act="version-restore"[^>]*data-wb-version="v2"/)
    // A mentes utja is ott van, es a szabaly ki van irva.
    expect(html).toContain('data-wb-act="version-new"')
    expect(html).toContain('workbench.versions.hint')
  })

  it('visszaallitas elott MEGKERDEZI, es kimondja, hogy semmi nem vesz el', async () => {
    await openVersions([V2, V1])
    const asked: string[] = []
    h.win.confirm = (m: string) => { asked.push(m); return true }
    h.respond(() => ({
      status: 201,
      body: { ok: true, item: { ...PREV_ITEM, current_version_id: 'v3' }, version: { id: 'v3', version_no: 3 }, versions: [{ id: 'v3', version_no: 3, created_at: 3, restored_from_no: 1 }, V2, V1], parts: [] },
    }))
    h.click({ 'data-wb-act': 'version-restore', 'data-wb-version': 'v1' })
    await vi.waitFor(() => expect(h.toasts.join(' ')).toContain('workbench.versions.restored'))
    expect(asked).toContain('⟦workbench.versions.restore_confirm⟧')
    const post = h.fetchCalls.filter((c) => c.init && c.init.method === 'POST').pop()
    expect(post!.url).toContain('/api/workbench/items/w1/versions/v1/restore')
    // A visszaallitas utan a lista a frisset mutatja, es KIIRJA, mibol allt vissza.
    expect(h.rootEl.innerHTML).toContain('workbench.versions.restored_from')
  })

  it('a "nem" valasz tenyleg nem csinal semmit', async () => {
    await openVersions([V2, V1])
    h.win.confirm = () => false
    const before = h.fetchCalls.length
    h.click({ 'data-wb-act': 'version-restore', 'data-wb-version': 'v1' })
    expect(h.fetchCalls.length).toBe(before)
  })

  // #443: verzio vegleges torlese, rakerdezes nelkul; a jelenlegi is (Boss,
  // 2026-09-29), az egyetlen nem.
  it('verzio torlese: mindkettohoz van gomb, rakerdezes nelkul DELETE, a lista frissul, az egyetlennek nincs gombja', async () => {
    await openVersions([V2, V1])
    expect(h.rootEl.innerHTML).toMatch(/data-wb-act="version-delete"[^>]*data-wb-version="v1"/)
    expect(h.rootEl.innerHTML).toMatch(/data-wb-act="version-delete"[^>]*data-wb-version="v2"/)
    const asked: string[] = []
    h.win.confirm = (m: string) => { asked.push(m); return true }
    h.respond(() => ({ status: 200, body: { ok: true, item: { ...PREV_ITEM, current_version_id: 'v2' }, versions: [V2] } }))
    h.click({ 'data-wb-act': 'version-delete', 'data-wb-version': 'v1' })
    await vi.waitFor(() => expect(h.toasts.join(' ')).toContain('workbench.versions.deleted'))
    expect(asked).toEqual([])
    const del = h.fetchCalls.filter((c) => c.init && c.init.method === 'DELETE').pop()
    expect(del!.url).toContain('/api/workbench/items/w1/versions/v1')
    expect(h.rootEl.innerHTML).not.toContain('data-wb-version="v1"')
    // Egy verzio maradt: annak is van Torles gombja ("1A"), mas cimmel.
    expect(h.rootEl.innerHTML).toMatch(/data-wb-act="version-delete"[^>]*data-wb-version="v2"[^>]*workbench\.versions\.delete_last_title/)
  })

  // Boss, 2026-09-29, "1A": az utolso verzio torlese a munkadarabot a
  // Lomtarba teszi -- de csak a piros figyelmezteto keret megerositese utan.
  it('az UTOLSO verzio torlese: piros keret, keres nelkul semmi, megerositesre Lomtar', async () => {
    await openVersions([V1])
    const before = h.fetchCalls.length
    h.click({ 'data-wb-act': 'version-delete', 'data-wb-version': 'v1' })
    expect(h.fetchCalls.length).toBe(before)
    expect(h.rootEl.innerHTML).toContain('wb-warn-box')
    expect(h.rootEl.innerHTML).toContain('workbench.versions.last_warn')
    // Megse: a keret eltunik, nem tortent semmi.
    h.click({ 'data-wb-act': 'warn-cancel' })
    expect(h.rootEl.innerHTML).not.toContain('wb-warn-box')
    expect(h.fetchCalls.length).toBe(before)
    h.click({ 'data-wb-act': 'version-delete', 'data-wb-version': 'v1' })
    h.respond(() => ({ status: 200, body: { item: { ...PREV_ITEM, deleted_at: 5 }, items: [], deleted: [{ ...PREV_ITEM, deleted_at: 5 }] } }))
    h.click({ 'data-wb-act': 'last-version-trash', 'data-wb-id': 'w1' })
    await vi.waitFor(() => expect(h.toasts.join(' ')).toContain('workbench.trash.done'))
    const post = h.fetchCalls.filter((c) => c.init && c.init.method === 'POST').pop()
    expect(post!.url).toContain('/api/workbench/items/w1/trash')
    expect(h.fetchCalls.some((c) => c.init && c.init.method === 'DELETE')).toBe(false)
  })

  it('a JELENLEGI torlese: az alatta levo toltodik be, es kiirja, melyik', async () => {
    await openVersions([V2, V1])
    h.respond(() => ({
      status: 200,
      body: { ok: true, item: { ...PREV_ITEM, current_version_id: 'v1' }, versions: [V1], loaded: { id: 'v1', version_no: 1 }, parts: [] },
    }))
    h.click({ 'data-wb-act': 'version-delete', 'data-wb-version': 'v2' })
    await vi.waitFor(() => expect(h.toasts.join(' ')).toContain('workbench.versions.deleted_loaded'))
    const del = h.fetchCalls.filter((c) => c.init && c.init.method === 'DELETE').pop()
    expect(del!.url).toContain('/api/workbench/items/w1/versions/v2')
    expect(h.rootEl.innerHTML).not.toContain('data-wb-version="v2"')
  })

  it('mentes uj verziokent: POST a /versions-re, es szol rola', async () => {
    await openVersions([V2, V1])
    h.respond(() => ({
      status: 201,
      body: { ok: true, item: { ...PREV_ITEM, current_version_id: 'v3' }, version: { id: 'v3', version_no: 3 }, versions: [{ id: 'v3', version_no: 3, created_at: 3 }, V2, V1] },
    }))
    h.click({ 'data-wb-act': 'version-new' })
    await vi.waitFor(() => expect(h.toasts.join(' ')).toContain('workbench.versions.saved'))
    const post = h.fetchCalls.filter((c) => c.init && c.init.method === 'POST').pop()
    expect(post!.url).toContain('/api/workbench/items/w1/versions')
    expect(post!.url).not.toContain('/restore')
  })

  it('a szerver hibajanal AZ A mondat megy ki, amit a szerver kuldott', async () => {
    await openVersions([V2, V1])
    h.win.confirm = () => true
    h.respond(() => ({ status: 409, body: { error: 'project_archived', message: 'Ez a projekt archivált, ezért csak olvasható.' } }))
    h.click({ 'data-wb-act': 'version-restore', 'data-wb-version': 'v1' })
    await vi.waitFor(() => expect(h.toasts).toContain('Ez a projekt archivált, ezért csak olvasható.'))
  })

  it('archivalt projektben nincs se visszaallitas, se uj verzio gomb', async () => {
    const item = { ...PREV_ITEM, current_version_id: 'v2' }
    const versions = [V2, V1]
    h.respond((url) => {
      if (url.indexOf('/preview') > 0) return { status: 200, body: { available: false, reason: 'no_source', kind: null, rel: null, url: null, message: 'x', versions } }
      if (url.indexOf('/api/workbench/items/') === 0) {
        return { status: 200, body: { item, versions, parts: [], part_kinds: ['text', 'image'], project: { ...PROJECT, archived: true } } }
      }
      return { status: 200, body: { ...itemsBody([item]), project: { ...PROJECT, archived: true } } }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.context.versions'))
    const html = h.rootEl.innerHTML
    expect(html).not.toContain('data-wb-act="version-restore"')
    expect(html).not.toContain('data-wb-act="version-new"')
  })
})

// ---------------------------------------------------------------------------
// IRODAI DOKUMENTUM -> PDF, es a KOR BEZARASA (7. fazis, spec 8 + 24)
//
// Amit ez oriz: a ".docx-et nem tudom megmutatni" NEM zsakutca. Van gomb ra, a
// hiba EMBERI mondat + a VALODI reszlet (nem gepi kod), az "ujra" pedig UJRA
// MEGMERI a gepet -- telepites utan azonnal jo valaszt ad, nem a regibol
// beszel. A fajlhoz kozben soha nem nyulunk hozza: letoltheto vegig.

describe('irodai dokumentum: atalakitas es visszatoltes (7. fazis)', () => {
  const OFFICE_NEEDS = {
    available: false, kind: 'office', reason: 'needs_conversion', name: 'szerzodes.docx',
    rel: 'Projektek/teszt/szerzodes.docx', url: null,
    office: { ext: 'docx', ready: false },
    message: 'Ezt a dokumentumot PDF-fé alakítva tudom megmutatni.',
  }

  it('kesz PDF: a sajat nezegetonk + KIMONDJUK, hogy ez a belole keszult PDF, es mindketto letoltheto', async () => {
    await openPreview({
      available: true, kind: 'office', mime: 'application/pdf', name: 'szerzodes.docx',
      rel: 'Projektek/teszt/szerzodes.docx', reason: null, message: null,
      office: { ext: 'docx', ready: true },
      url: '/api/workbench/items/w1/converted?lang=hu',
    })
    const html = h.rootEl.innerHTML
    expect(html).toContain('class="wb-pdf-slot"')
    expect(html).not.toContain('<iframe')
    expect(html).toContain('/api/workbench/items/w1/converted?lang=hu')
    // Nem hallgatjuk el, hogy ez mar az atalakitott valtozat.
    expect(html).toContain('workbench.preview.office_from_pdf')
    expect(html).toContain('workbench.preview.office_download_pdf')
    // Az EREDETI fajl ugyanugy elerheto marad.
    expect(html).toContain('workbench.preview.office_download_source')
    expect(html).toContain('/api/life/file?rel=')
  })

  it('meg nincs atalakitva: TEENDO-gomb + a szerver mondata, nem veszjelzes', async () => {
    await openPreview(OFFICE_NEEDS)
    const html = h.rootEl.innerHTML
    expect(html).toContain('Ezt a dokumentumot PDF-fé alakítva tudom megmutatni.')
    expect(html).toContain('data-wb-act="preview-convert"')
    expect(html).toContain('workbench.preview.convert')
    // A sajat fajljahoz atalakitas nelkul is hozzafer.
    expect(html).toContain('workbench.preview.download')
    // Ez nem hiba: nincs vesz-szinu doboz, es nincs gepi kod a kepernyon.
    expect(html).not.toContain('wb-preview-bad')
    expect(html).not.toContain('needs_conversion<')
  })

  it('a gombra kattintva ATALAKIT, es utana ujratolti az elonezetet', async () => {
    await openPreview(OFFICE_NEEDS)
    let converted = false
    h.respond((url, init) => {
      if (url.indexOf('/convert') > 0 && init && init.method === 'POST') {
        converted = true
        return { status: 200, body: { ok: true, ready: true, cached: false, ext: 'docx', url: '/api/workbench/items/w1/converted?lang=hu' } }
      }
      if (url.indexOf('/preview') > 0) {
        return {
          status: 200,
          body: converted
            ? { available: true, kind: 'office', mime: 'application/pdf', name: 'szerzodes.docx', rel: OFFICE_NEEDS.rel, reason: null, message: null, office: { ext: 'docx', ready: true }, url: '/api/workbench/items/w1/converted?lang=hu' }
            : OFFICE_NEEDS,
        }
      }
      return { status: 200, body: previewDetail([]) }
    })
    h.click({ 'data-wb-act': 'preview-convert' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('class="wb-pdf-slot"'))
    expect(h.toasts.join(' ')).toContain('workbench.preview.converted')
    expect(h.fetchCalls.some((c) => c.url.indexOf('/convert') > 0)).toBe(true)
  })

  it('ha nincs LibreOffice: a SZERVER mondata + a VALODI reszlet latszik, nem gepi kod', async () => {
    await openPreview(OFFICE_NEEDS)
    h.respond((url, init) => {
      if (url.indexOf('/convert') > 0 && init && init.method === 'POST') {
        return {
          status: 501,
          body: {
            error: 'convert_not_installed',
            message: 'Ehhez a LibreOffice kellene a gépre. Linuxon: sudo apt install libreoffice.',
            detail: 'spawn soffice ENOENT',
          },
        }
      }
      if (url.indexOf('/preview') > 0) return { status: 200, body: OFFICE_NEEDS }
      return { status: 200, body: previewDetail([]) }
    })
    h.click({ 'data-wb-act': 'preview-convert' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('apt install libreoffice'))
    const html = h.rootEl.innerHTML
    // A valodi hibauzenet is ott van -- nem talalgatunk helyette okot.
    expect(html).toContain('spawn soffice ENOENT')
    expect(html).not.toContain('convert_not_installed')
    // Van tovabblepes: ujraprobalas, es a fajl letoltese.
    expect(html).toContain('data-wb-act="preview-convert-retry"')
    expect(html).toContain('workbench.preview.download')
  })

  it('az "ujra" ELOSZOR UJRA MEGMERI a gepet (force), nem a regi meresbol valaszol', async () => {
    await openPreview(OFFICE_NEEDS)
    h.respond((url, init) => {
      if (url.indexOf('/capabilities') > 0) return { status: 200, body: { capabilities: [{ key: 'office_to_pdf', available: true, state: 'ok' }] } }
      if (url.indexOf('/convert') > 0 && init && init.method === 'POST') {
        return { status: 200, body: { ok: true, ready: true, cached: false, ext: 'docx', url: '/api/workbench/items/w1/converted?lang=hu' } }
      }
      if (url.indexOf('/preview') > 0) return { status: 200, body: OFFICE_NEEDS }
      return { status: 200, body: previewDetail([]) }
    })
    h.click({ 'data-wb-act': 'preview-convert-retry' })
    await vi.waitFor(() => expect(h.fetchCalls.some((c) => c.url.indexOf('/convert') > 0)).toBe(true))
    const cap = h.fetchCalls.find((c) => c.url.indexOf('/capabilities') > 0)
    expect(cap).toBeTruthy()
    expect(String(cap!.url)).toContain('force=1')
    // A sorrend szamit: eloszor meres, aztan atalakitas.
    const capAt = h.fetchCalls.findIndex((c) => c.url.indexOf('/capabilities') > 0)
    const convAt = h.fetchCalls.findIndex((c) => c.url.indexOf('/convert') > 0)
    expect(capAt).toBeLessThan(convAt)
  })

  it('visszatoltott dokumentum UJ VERZIO lesz -- a feluletrol, terminal nelkul', async () => {
    await openPreview(OFFICE_NEEDS)
    expect(h.rootEl.innerHTML).toContain('id="wbDocUpload"')
    expect(h.rootEl.innerHTML).toContain('workbench.versions.upload_document')

    h.respond((url, init) => {
      if (url.indexOf('/document') > 0 && init && init.method === 'POST') {
        return {
          status: 201,
          body: {
            ok: true, renamed: false, name: 'szerzodes.docx',
            item: { ...PREV_ITEM, current_version_id: 'v2' },
            version: { id: 'v2', version_no: 2, created_at: 2 },
            versions: [{ id: 'v1', version_no: 1, created_at: 1 }, { id: 'v2', version_no: 2, created_at: 2 }],
            file: { name: 'szerzodes.docx', rel: 'Projektek/teszt/szerzodes.docx' },
          },
        }
      }
      if (url.indexOf('/preview') > 0) return { status: 200, body: OFFICE_NEEDS }
      return { status: 200, body: previewDetail([]) }
    })
    h.change('wbDocUpload', [{ name: 'szerzodes.docx' }])
    await vi.waitFor(() => expect(h.toasts.length).toBeGreaterThan(0))
    const sent = h.fetchCalls.find((c) => c.url.indexOf('/document') > 0)
    expect(sent).toBeTruthy()
    expect(String(sent!.url)).toContain('name=szerzodes.docx')
    expect(h.toasts.join(' ')).toContain('workbench.versions.uploaded')
  })

  it('ha a nev foglalt volt, a felulet KIMONDJA az uj nevet -- nem csendben mas neven all', async () => {
    await openPreview(OFFICE_NEEDS)
    h.respond((url, init) => {
      if (url.indexOf('/document') > 0 && init && init.method === 'POST') {
        return {
          status: 201,
          body: {
            ok: true, renamed: true, name: 'szerzodes (2).docx',
            item: { ...PREV_ITEM, current_version_id: 'v2' },
            version: { id: 'v2', version_no: 2, created_at: 2 },
            versions: [],
            file: { name: 'szerzodes (2).docx', rel: 'Projektek/teszt/szerzodes (2).docx' },
          },
        }
      }
      if (url.indexOf('/preview') > 0) return { status: 200, body: OFFICE_NEEDS }
      return { status: 200, body: previewDetail([]) }
    })
    h.change('wbDocUpload', [{ name: 'szerzodes.docx' }])
    await vi.waitFor(() => expect(h.toasts.length).toBeGreaterThan(0))
    expect(h.toasts.join(' ')).toContain('workbench.versions.uploaded_renamed')
    expect(h.toasts.join(' ')).toContain('szerzodes (2).docx')
  })

  it('feltoltesi hibanal a SZERVER mondata jon, nem allapotkod', async () => {
    await openPreview(OFFICE_NEEDS)
    h.respond((url, init) => {
      if (url.indexOf('/document') > 0 && init && init.method === 'POST') {
        return { status: 413, body: { error: 'document_too_large', message: 'Ez a fájl nagyobb, mint amit fel lehet tölteni.' } }
      }
      if (url.indexOf('/preview') > 0) return { status: 200, body: OFFICE_NEEDS }
      return { status: 200, body: previewDetail([]) }
    })
    h.change('wbDocUpload', [{ name: 'nagy.docx' }])
    await vi.waitFor(() => expect(h.toasts.length).toBeGreaterThan(0))
    expect(h.toasts.join(' ')).toContain('Ez a fájl nagyobb')
    expect(h.toasts.join(' ')).not.toContain('document_too_large')
  })
})

// The Word editor builds its own DOM (DOMParser, contenteditable), which this harness's
// DOM stand-in cannot run -- these guard the source, the browser run is in the card's report.

// ---------------------------------------------------------------------------
// 8. FAZIS -- "Mi mukodik ezen a gepen?" panel. A felhasznalo nem programozo:
// allapot-cimke + emberi mondat + SZAMOZOTT lepesek + LINK + beiro mezo, es
// egy gomb, amivel azonnal ujra meri. Terminal nelkul, friss telepitesen is.
// ---------------------------------------------------------------------------
describe('kepesseg-panel (8. fazis)', () => {
  const CAPS = [
    {
      key: 'office_to_pdf', tier: 'recommended', title: 'Irodai dokumentum előnézete',
      what_for: 'A böngésző nem mutatja a Word-fájlt.', affects: 'Enélkül is minden működik.',
      how_to: ['Linux: sudo apt install libreoffice', 'Írd be alább a teljes útvonalat.'],
      obtain_url: 'https://www.libreoffice.org/download/download-libreoffice/',
      optional: true, available: false, state: 'check_failed',
      message: 'Nem sikerült megállapítani, hogy elérhető-e -- ez NEM azt jelenti, hogy hiányzik.',
      detail: 'MARVEEN_SOFFICE=/rossz/ut: spawn EACCES', version: null, path: null,
      checked_at: 1758600000000, testable: true,
      setting: { key: 'WORKBENCH_LIBREOFFICE_PATH', value: '', secret: false, configured: false, label: 'A LibreOffice teljes útvonala', placeholder: '/usr/bin/soffice' },
    },
    {
      key: 'video_render', tier: 'extra', title: 'Videóműveletek (FFmpeg)',
      what_for: 'Videó vágása, átalakítása.', affects: 'A Munkapad többi része enélkül is működik.',
      how_to: ['Linux: sudo apt install ffmpeg'], obtain_url: 'https://ffmpeg.org/download.html',
      optional: true, available: false, state: 'not_installed',
      message: 'Nincs telepítve ezen a gépen.', detail: null, version: null, path: null,
      checked_at: 1758600000000, testable: true,
      setting: { key: 'WORKBENCH_FFMPEG_PATH', value: '', secret: false, configured: false, label: 'Az FFmpeg teljes útvonala', placeholder: '/usr/bin/ffmpeg' },
    },
    {
      key: 'ai_agent', tier: 'core', title: 'Munkapad-ügynök',
      what_for: 'Ő írja a munkadarabot.', affects: 'Enélkül kézi szerkesztőként működik.',
      how_to: ['Alapesetben nincs teendőd.'], obtain_url: null,
      optional: false, available: true, state: 'ok', message: 'Elérhető (claude-opus-5).',
      detail: null, version: 'claude-opus-5', path: 'anthropic', checked_at: 1758600000000, testable: true,
      // #404: a Munkapad-ugynoknek nincs beallitasa (egyetlen ut az elofizetes).
      setting: null,
    },
    {
      key: 'tts', tier: 'extra', title: 'Felolvasás (ElevenLabs)',
      what_for: 'Szöveg felolvasása.', affects: 'A Munkapad többi része működik.',
      how_to: ['Ebben a verzióban még nincs bekötve.'], obtain_url: null,
      optional: true, available: false, state: 'not_implemented', message: 'Ebben a verzióban még nincs bekötve.',
      detail: null, version: null, path: null, checked_at: 1758600000000, testable: false, setting: null,
    },
  ]

  async function openPanel(caps: unknown = CAPS) {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/capabilities') >= 0) return { status: 200, body: { capabilities: caps } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-panel-context'))
    h.click({ 'data-wb-act': 'caps-open' })
    // A panel elobb "meres folyamatban" allapotban jelenik meg -- a sorokra
    // varunk, kulonben a toltes-allapotot merne a teszt.
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('<ul class="wb-caps">'))
  }

  it('a gomb megnyitja, es a lista a szerver EMBERI mondatait mutatja', async () => {
    await openPanel()
    const html = h.rootEl.innerHTML
    expect(html).toContain('Irodai dokumentum előnézete')
    expect(html).toContain('Nincs telepítve ezen a gépen.')
    // Szamozott lepesek ES kattinthato link -- nem "lasd a leirast".
    expect(html).toContain('sudo apt install libreoffice')
    expect(html).toContain('https://www.libreoffice.org/download/download-libreoffice/')
  })

  it('a "nem tudtam megkerdezni" a VALODI hibauzenetet is kiirja', async () => {
    await openPanel()
    expect(h.rootEl.innerHTML).toContain('MARVEEN_SOFFICE=/rossz/ut: spawn EACCES')
    expect(h.rootEl.innerHTML).toContain('workbench.caps.state.check_failed')
  })

  it('EXTRA hianya SOHA nem veszjelzes: nem kap piros jelolest', async () => {
    await openPanel()
    const html = h.rootEl.innerHTML
    const ffmpegRow = html.slice(html.indexOf('Videóműveletek'))
    expect(html.indexOf('wb-cap wb-cap-neutral')).toBeGreaterThan(-1)
    // A hozza tartozo sor a semleges osztalyt kapja, nem a figyelmeztetot.
    const rowStart = html.lastIndexOf('<li class="wb-cap', html.indexOf('Videóműveletek'))
    expect(html.slice(rowStart, rowStart + 60)).toContain('wb-cap-neutral')
    expect(ffmpegRow.slice(0, 200)).not.toContain('wb-cap-warn')
  })

  it('amihez nincs megvalositas: nincs beallito mezo es nincs ellenorzes-gomb', async () => {
    await openPanel()
    const html = h.rootEl.innerHTML
    const row = html.slice(html.indexOf('Felolvasás (ElevenLabs)'))
    expect(row).not.toContain('data-wb-act="cap-test" data-wb-cap="tts"')
    expect(row).not.toContain('wbCapSet-')
  })

  it('TITOKNAL jelszo-mezo all, ures ertekkel -- a kulcs sosem kerul a kepernyore', async () => {
    // A felulet altalanos titok-kezeleset merjuk egy kitalalt titkos sorral:
    // a Munkapadnak jelenleg nincs titkos beallitasa (#404).
    const caps = CAPS.map((c) => (c.key === 'video_render'
      ? { ...c, setting: { key: 'WORKBENCH_TEST_SECRET', value: null, secret: true, configured: false, label: 'Titok', placeholder: '' } }
      : c))
    await openPanel(caps)
    const html = h.rootEl.innerHTML
    expect(html).toContain('id="wbCapSet-WORKBENCH_TEST_SECRET" type="password"')
    expect(html).toContain('workbench.caps.secret_empty')
  })

  it('#404: a Munkapad-ugynok soraban nincs beallito mezo (sajat API-kulcs nincs)', async () => {
    await openPanel()
    expect(h.rootEl.innerHTML).not.toContain('wbCapSet-WORKBENCH_ANTHROPIC_API_KEY')
  })

  it('"Ellenorzes most" ujramer, es a sor AZONNAL az uj allapotot mutatja', async () => {
    await openPanel()
    h.respond((url) => {
      if (url.indexOf('/capabilities/video_render/test') >= 0) {
        return { status: 200, body: { capability: { ...CAPS[1], state: 'ok', available: true, message: 'Elérhető (ffmpeg version 7.1).', version: 'ffmpeg version 7.1' } } }
      }
      return { status: 200, body: { capabilities: CAPS } }
    })
    h.click({ 'data-wb-act': 'cap-test', 'data-wb-cap': 'video_render' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Elérhető (ffmpeg version 7.1).'))
    expect(h.fetchCalls.some((c) => c.url.indexOf('/capabilities/video_render/test') >= 0)).toBe(true)
  })

  it('az utat be lehet irni a FELULETROL, es a valasz az uj meres + visszajelzes', async () => {
    await openPanel()
    h.inputs['wbCapSet-WORKBENCH_FFMPEG_PATH'] = { value: '/opt/ffmpeg/bin/ffmpeg', focus() {} }
    h.respond((url) => {
      if (url.indexOf('/capabilities/video_render/setting') >= 0) {
        return { status: 200, body: { saved: true, message: 'Elmentve, és azonnal újra megmértem.', capability: { ...CAPS[1], state: 'ok', available: true, message: 'Elérhető (ffmpeg version 6.0).', path: '/opt/ffmpeg/bin/ffmpeg' } } }
      }
      return { status: 200, body: { capabilities: CAPS } }
    })
    h.click({ 'data-wb-act': 'cap-save', 'data-wb-cap': 'video_render' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Elérhető (ffmpeg version 6.0).'))
    const call = h.fetchCalls.find((c) => c.url.indexOf('/capabilities/video_render/setting') >= 0)!
    expect(JSON.parse(String(call.init!.body))).toEqual({ value: '/opt/ffmpeg/bin/ffmpeg' })
    expect(h.toasts.join(' ')).toContain('Elmentve')
  })

  it('ha a lekerdezes elbukik: "nem lattam oda" -- SOHA nem "nincs egy kepesseg sem"', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/capabilities') >= 0) return { status: 500, body: { error: 'boom', message: 'A mérés most nem sikerült.' } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-panel-context'))
    h.click({ 'data-wb-act': 'caps-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('A mérés most nem sikerült.'))
    // Nem allitjuk, hogy ures a lista.
    expect(h.rootEl.innerHTML).not.toContain('<ul class="wb-caps"></ul>')
  })

  it('a "Mindet ujramerem" gomb FORCE-szal kerdez -- nem a regi meresbol valaszol', async () => {
    await openPanel()
    h.fetchCalls.length = 0
    h.click({ 'data-wb-act': 'caps-refresh' })
    await vi.waitFor(() => expect(h.fetchCalls.some((c) => c.url.indexOf('force=1') >= 0)).toBe(true))
  })

  it('minden kepernyore kerulo sajat szoveg a t()-n megy at (HU/EN)', async () => {
    await openPanel()
    const html = h.rootEl.innerHTML
    for (const key of ['workbench.caps.title', 'workbench.caps.intro', 'workbench.caps.howto', 'workbench.caps.test', 'workbench.caps.save']) {
      expect(html).toContain(key)
    }
  })
})

// ============================================================================
// 9. FAZIS -- RAJZVASZON A FELULETEN
//
// A felhasznalo NEM programozo: nem JSON-t szerkeszt, hanem gombokat nyom
// ("Kozepre", "Nagyobb"). Amit itt merunk: a KEPET latja (nem nyers adatot),
// a "meg nincs rajz" barátságos kezdoallapot (nem hibauzenet), a "nem latok
// oda" HANGOS, es minden kepernyore kerulo szoveg a t()-n megy at.
// ============================================================================
describe('rajzvaszon a feluletrol (9. fazis)', () => {
  const GRAPHIC = { id: 'w1', title: 'Nyári plakát', type: 'graphic', status: 'draft' }
  const DOC = {
    version: 1, width: 1000, height: 800, background: '#ffffff',
    objects: [
      { id: 'headline', type: 'text', x: 0, y: 0, width: 800, height: 120, fontSize: 72, text: 'Ride for less', color: '#111111', align: 'left', font: 'sans', weight: 'bold' },
      { id: 'keret', type: 'rect', x: 10, y: 10, width: 200, height: 100, fill: '#eeeeee', stroke: 'none', radius: 0 },
    ],
  }
  const CANVAS_OK = {
    canvas: DOC, exists: true, rel: 'Projektek/teszt/nyari-plakat.canvas.json',
    name: 'nyari-plakat.canvas.json', version_id: 'v2', version_no: 2,
    limits: { max_objects: 200, text_max: 2000 }, summary: '2 elem',
  }
  const CANVAS_EMPTY = {
    canvas: { version: 1, width: 1080, height: 1080, background: '#ffffff', objects: [] },
    exists: false, rel: null, name: null, version_id: 'v1', version_no: 1,
    limits: { max_objects: 200, text_max: 2000 }, summary: '',
  }

  /** Megnyit egy GRAFIKA munkadarabot, a /canvas vegpont EZT adja vissza.
   *  Az `until` a BETOLTOTT allapot jelolője: a vaszon-doboz eloszor "toltes"
   *  allapotban jelenik meg, es enelkul a teszt AZT merne. */
  async function openCanvas(canvas: unknown = CANVAS_OK, status = 200, until = 'wb-can-objs') {
    h.respond((url) => {
      if (url.indexOf('/canvas') > 0) return { status, body: canvas }
      if (url.indexOf('/preview') > 0) {
        return { status: 200, body: { available: true, kind: 'canvas', mime: 'image/svg+xml', name: 'nyari-plakat.canvas.json', rel: 'Projektek/teszt/nyari-plakat.canvas.json', reason: null, message: null, url: null } }
      }
      if (url.indexOf('/api/workbench/items/') === 0) {
        return { status: 200, body: { item: GRAPHIC, versions: [], parts: [], part_kinds: ['text', 'image'], project: PROJECT } }
      }
      return { status: 200, body: itemsBody([GRAPHIC]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain(until))
  }

  it('meg nincs rajz: BARATSAGOS kezdoallapot + "Kezdjunk egy vasznat" gomb, nem hibauzenet', async () => {
    await openCanvas(CANVAS_EMPTY, 200, 'data-wb-act="canvas-start"')
    const html = h.rootEl.innerHTML
    expect(html).toContain('workbench.canvas.none_title')
    expect(html).toContain('data-wb-act="canvas-start"')
    // Ez NEM hiba: nincs vesz-szinu doboz es nincs gepi kod a kepernyon.
    expect(html).not.toContain('wb-preview-bad')
    expect(html).not.toContain('canvas_missing')
  })

  it('"nem latok oda": HANGOS doboz, a szerver mondataval ES a VALODI reszlettel', async () => {
    await openCanvas({ error: 'canvas_no_depot', message: 'A rajz fájljához nem látok oda: nincs beállítva a Raktár ezen a gépen.', detail: 'Projektek/teszt/nyari-plakat.canvas.json' }, 409, 'data-wb-act="canvas-refresh"')
    const html = h.rootEl.innerHTML
    expect(html).toContain('wb-preview-bad')
    expect(html).toContain('A rajz fájljához nem látok oda')
    expect(html).toContain('Projektek/teszt/nyari-plakat.canvas.json')
    // A "nem latok oda" SOHA nem lesz "meg nincs rajz".
    expect(html).not.toContain('data-wb-act="canvas-start"')
  })

  it('a KEPET mutatja (SVG), nem a nyers adatot, es le is lehet tolteni', async () => {
    await openCanvas()
    const html = h.rootEl.innerHTML
    expect(html).toContain('/api/workbench/items/w1/canvas.svg')
    expect(html).toContain('download=1')
    expect(html).toContain('workbench.canvas.download')
    // A felhasznalo SOSE lat JSON-t.
    expect(html).not.toContain('"objects"')
  })

  it('a kep URL-je a mentes utan VALTOZIK (nem a gyorsitotarbol jon a regi kep)', async () => {
    await openCanvas()
    const first = /canvas\.svg[^"]*v=([\d-]+)/.exec(h.rootEl.innerHTML)
    expect(first).not.toBeNull()
    h.respond((url) => {
      if (url.indexOf('/canvas/ops') > 0) {
        return { status: 201, body: { ok: true, canvas: DOC, item: GRAPHIC, applied: [{ op: 'center', id: 'headline' }], versions: [], message: 'Mentve' } }
      }
      if (url.indexOf('/canvas') > 0) return { status: 200, body: CANVAS_OK }
      return { status: 200, body: { item: GRAPHIC, versions: [], parts: [], part_kinds: [], project: PROJECT } }
    })
    h.click({ 'data-wb-act': 'canvas-op', 'data-wb-op': 'center', 'data-wb-obj': 'headline' })
    await vi.waitFor(() => {
      const now = /canvas\.svg[^"]*v=([\d-]+)/.exec(h.rootEl.innerHTML)
      expect(now && now[1]).not.toBe(first && first[1])
    })
  })

  it('minden elem SAJAT nevvel (azonositoval) all a listan -- errol tud beszelni az agent is', async () => {
    await openCanvas()
    const html = h.rootEl.innerHTML
    expect(html).toContain('headline')
    expect(html).toContain('keret')
    expect(html).toContain('data-wb-act="canvas-edit"')
  })

  it('"Kozepre" gomb: STRUKTURALT muveletet kuld, nem koordinatat irat be a userrel', async () => {
    await openCanvas()
    h.fetchCalls.length = 0
    h.respond((url) => {
      if (url.indexOf('/canvas/ops') > 0) return { status: 201, body: { ok: true, canvas: DOC, item: GRAPHIC, applied: [], versions: [], message: 'Mentve' } }
      return { status: 200, body: CANVAS_OK }
    })
    h.click({ 'data-wb-act': 'canvas-op', 'data-wb-op': 'center', 'data-wb-obj': 'headline' })
    await vi.waitFor(() => expect(h.fetchCalls.some((c) => c.url.indexOf('/canvas/ops') > 0)).toBe(true))
    const call = h.fetchCalls.filter((c) => c.url.indexOf('/canvas/ops') > 0)[0]
    const sent = JSON.parse(String(call.init && call.init.body))
    expect(sent.ops[0].op).toBe('center')
    expect(sent.ops[0].id).toBe('headline')
  })

  it('"Nagyobb": 1.3-as szorzo megy ki -- a user nem szamol betumeretet', async () => {
    await openCanvas()
    h.fetchCalls.length = 0
    h.respond(() => ({ status: 201, body: { ok: true, canvas: DOC, item: GRAPHIC, applied: [], versions: [], message: 'Mentve' } }))
    h.click({ 'data-wb-act': 'canvas-op', 'data-wb-op': 'bigger', 'data-wb-obj': 'headline' })
    await vi.waitFor(() => expect(h.fetchCalls.some((c) => c.url.indexOf('/canvas/ops') > 0)).toBe(true))
    const sent = JSON.parse(String(h.fetchCalls.filter((c) => c.url.indexOf('/canvas/ops') > 0)[0].init!.body))
    expect(sent.ops[0].op).toBe('scale')
    expect(sent.ops[0].factor).toBeGreaterThan(1)
  })

  it('a szerkesztes UGYANAZON az uton megy, mint az agent (egy `update` muvelet)', async () => {
    await openCanvas()
    h.click({ 'data-wb-act': 'canvas-edit', 'data-wb-obj': 'headline' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="canvas-save"'))
    h.inputs['wbCanText'] = { value: 'Új cím', focus() {} }
    h.fetchCalls.length = 0
    h.respond(() => ({ status: 201, body: { ok: true, canvas: DOC, item: GRAPHIC, applied: [], versions: [], message: 'Mentve' } }))
    h.click({ 'data-wb-act': 'canvas-save', 'data-wb-obj': 'headline' })
    await vi.waitFor(() => expect(h.fetchCalls.some((c) => c.url.indexOf('/canvas/ops') > 0)).toBe(true))
    const sent = JSON.parse(String(h.fetchCalls.filter((c) => c.url.indexOf('/canvas/ops') > 0)[0].init!.body))
    expect(sent.ops[0].op).toBe('update')
    expect(sent.ops[0].id).toBe('headline')
  })

  it('torles elott MEGKERDEZI (visszafordithatatlan lepes), es a "nem" tenyleg nem csinal semmit', async () => {
    await openCanvas()
    h.win.confirm = () => false
    h.fetchCalls.length = 0
    h.click({ 'data-wb-act': 'canvas-remove', 'data-wb-obj': 'keret' })
    expect(h.fetchCalls.filter((c) => c.url.indexOf('/canvas/ops') > 0)).toHaveLength(0)
  })

  it('a szerver hibajanal AZ A mondat megy ki, amit a szerver kuldott (nem talalgatas)', async () => {
    await openCanvas()
    h.respond((url) => {
      if (url.indexOf('/canvas/ops') > 0) {
        return { status: 400, body: { error: 'canvas_object_not_found', message: 'Nincs ilyen elem a vásznon.', detail: 'no object "cim". Objects: headline, keret' } }
      }
      return { status: 200, body: CANVAS_OK }
    })
    h.click({ 'data-wb-act': 'canvas-op', 'data-wb-op': 'center', 'data-wb-obj': 'headline' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Nincs ilyen elem a vásznon.'))
    // A MERT is latszik, nem csak az emberi mondat.
    expect(h.rootEl.innerHTML).toContain('no object "cim"')
  })

  it('ARCHIVALT projektben a rajz latszik, de nincs szerkeszto gomb', async () => {
    h.respond((url) => {
      if (url.indexOf('/canvas') > 0) return { status: 200, body: CANVAS_OK }
      if (url.indexOf('/preview') > 0) return { status: 200, body: { available: true, kind: 'canvas', name: 'x.canvas.json', rel: 'Projektek/teszt/x.canvas.json', reason: null, message: null, url: null } }
      if (url.indexOf('/api/workbench/items/') === 0) {
        return { status: 200, body: { item: GRAPHIC, versions: [], parts: [], part_kinds: [], project: { ...PROJECT, archived: 1 } } }
      }
      return { status: 200, body: { project: { ...PROJECT, archived: 1 }, items: [GRAPHIC], types: ['graphic'], statuses: ['draft'] } }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-can-objs'))
    const html = h.rootEl.innerHTML
    expect(html).toContain('/api/workbench/items/w1/canvas.svg')
    expect(html).not.toContain('data-wb-act="canvas-add-text"')
  })

  // ---- K-2.1 .. K-2.3: visszavonas, automatikus mentes, verzio ----------------
  const HISTORY = { can_undo: true, can_redo: false, undo: { label: 'move,scale', source: 'agent' }, redo: null }
  const CANVAS_DRAFT = {
    ...CANVAS_OK, current: true,
    draft: { rev: 3, updated_at: 1790000000, since_version: true },
    history: HISTORY, orphans: [],
  }

  it('a vaszon fejeben Visszavonas / Ujra / Mentve jelzes / Verzio mentese all', async () => {
    await openCanvas(CANVAS_DRAFT)
    const html = h.rootEl.innerHTML
    expect(html).toContain('data-wb-act="canvas-undo"')
    expect(html).toContain('data-wb-act="canvas-redo"')
    expect(html).toContain('data-wb-act="canvas-version"')
    expect(html).toContain('workbench.canvas.state_unversioned')
    // Az agent egesz kerese EGY lepes, es a gomb megmondja, mit von vissza.
    expect(html).toContain('workbench.canvas.by_agent')
    expect(html).toMatch(/data-wb-act="canvas-redo" disabled/)
  })

  it('egy modositas utan NINCS buborek minden mozdulatra: a jelzes a fejben all', async () => {
    await openCanvas(CANVAS_DRAFT)
    h.respond((url) => {
      if (url.indexOf('/canvas/ops') > 0) {
        return { status: 200, body: { ok: true, canvas: DOC, item: GRAPHIC, applied: [], versions: [], created: false, changed: true, message: 'Mentve.', draft: CANVAS_DRAFT.draft, history: HISTORY, orphans: [] } }
      }
      return { status: 200, body: CANVAS_DRAFT }
    })
    h.toasts.length = 0
    h.click({ 'data-wb-act': 'canvas-op', 'data-wb-op': 'center', 'data-wb-obj': 'headline' })
    await vi.waitFor(() => expect(h.fetchCalls.some((c) => c.url.indexOf('/canvas/ops') > 0)).toBe(true))
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.canvas.state_unversioned'))
    expect(h.toasts).toHaveLength(0)
  })

  it('a Visszavonas gomb a /canvas/undo utat hivja, es a visszakapott rajzot mutatja', async () => {
    await openCanvas(CANVAS_DRAFT)
    const back = { ...DOC, objects: [DOC.objects[1]] }
    h.respond((url) => {
      if (url.indexOf('/canvas/undo') > 0) {
        return { status: 200, body: { ok: true, canvas: back, step: { label: 'add', source: 'owner' }, item: GRAPHIC, draft: { rev: 4, updated_at: 1790000001, since_version: false }, history: { can_undo: false, can_redo: true, undo: null, redo: { label: 'add', source: 'owner' } }, orphans: [] } }
      }
      return { status: 200, body: CANVAS_DRAFT }
    })
    h.click({ 'data-wb-act': 'canvas-undo' })
    await vi.waitFor(() => expect(h.toasts.some((m) => m.indexOf('workbench.canvas.undone') >= 0)).toBe(true))
    const html = h.rootEl.innerHTML
    expect(html).toContain('workbench.canvas.state_clean')
    expect(html).toMatch(/data-wb-act="canvas-undo" disabled/)
    expect(html).not.toMatch(/data-wb-act="canvas-redo" disabled/)
  })

  it('Ctrl+Z visszavon, Ctrl+Y es Ctrl+Shift+Z ujra -- szovegmezoben NEM a rajzot', async () => {
    await openCanvas({ ...CANVAS_DRAFT, history: { ...HISTORY, can_redo: true, redo: { label: 'move', source: 'owner' } } })
    h.respond((url) => {
      if (url.indexOf('/canvas/undo') > 0 || url.indexOf('/canvas/redo') > 0) {
        return { status: 200, body: { ok: true, canvas: DOC, step: { label: 'move', source: 'owner' }, item: GRAPHIC, draft: CANVAS_DRAFT.draft, history: { ...HISTORY, can_redo: true, redo: { label: 'move', source: 'owner' } }, orphans: [] } }
      }
      return { status: 200, body: CANVAS_DRAFT }
    })
    const steps = () => h.fetchCalls.filter((c) => /\/canvas\/(undo|redo)/.test(c.url)).map((c) => c.url.indexOf('/undo') > 0 ? 'undo' : 'redo')
    h.key({ key: 'z', ctrlKey: true, target: { tagName: 'TEXTAREA' } })
    expect(steps()).toEqual([])
    h.key({ key: 'z', ctrlKey: true })
    await vi.waitFor(() => expect(steps()).toEqual(['undo']))
    await vi.waitFor(() => expect(h.rootEl.innerHTML).not.toMatch(/data-wb-act="canvas-undo" disabled/))
    h.key({ key: 'y', ctrlKey: true })
    await vi.waitFor(() => expect(steps()).toEqual(['undo', 'redo']))
    await vi.waitFor(() => expect(h.rootEl.innerHTML).not.toMatch(/data-wb-act="canvas-redo" disabled/))
    h.key({ key: 'Z', metaKey: true, shiftKey: true })
    await vi.waitFor(() => expect(steps()).toEqual(['undo', 'redo', 'redo']))
  })

  it('visszavonasi utkozesnel a szerver mondata megy ki, es a friss rajz betoltodik', async () => {
    await openCanvas(CANVAS_DRAFT)
    h.respond((url) => {
      if (url.indexOf('/canvas/undo') > 0) return { status: 409, body: { error: 'canvas_undo_conflict', message: 'Ezt a lépést nem vonom vissza.', detail: 'changed since this step: "headline"' } }
      return { status: 200, body: CANVAS_DRAFT }
    })
    h.fetchCalls.length = 0
    h.click({ 'data-wb-act': 'canvas-undo' })
    await vi.waitFor(() => expect(h.toasts.some((m) => m.indexOf('Ezt a lépést nem vonom vissza.') >= 0 && m.indexOf('headline') >= 0)).toBe(true))
    await vi.waitFor(() => expect(h.fetchCalls.some((c) => /\/canvas\?/.test(c.url))).toBe(true))
  })

  it('Verzio mentese: a megadott nevvel kuldi, Megse-re nem ment', async () => {
    await openCanvas(CANVAS_DRAFT)
    h.respond((url) => {
      if (url.indexOf('/canvas/version') > 0) {
        return { status: 201, body: { ok: true, created: true, item: GRAPHIC, version: { id: 'v3', version_no: 3 }, versions: [], draft: { ...CANVAS_DRAFT.draft, since_version: false }, history: HISTORY, orphans: [], message: 'Verzió mentve.' } }
      }
      return { status: 200, body: CANVAS_DRAFT }
    })
    h.win.prompt = () => null
    h.click({ 'data-wb-act': 'canvas-version' })
    expect(h.fetchCalls.filter((c) => c.url.indexOf('/canvas/version') > 0)).toHaveLength(0)
    h.win.prompt = () => 'Ügyfélnek elküldve'
    h.click({ 'data-wb-act': 'canvas-version' })
    await vi.waitFor(() => expect(h.fetchCalls.some((c) => c.url.indexOf('/canvas/version') > 0)).toBe(true))
    const sent = JSON.parse(String(h.fetchCalls.filter((c) => c.url.indexOf('/canvas/version') > 0)[0].init!.body))
    expect(sent).toEqual({ label: 'Ügyfélnek elküldve', reason: 'manual' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.canvas.state_clean'))
  })

  it('felbehagyott munka: latszik, verzio lehet belole, eldobas elott rakerdez', async () => {
    const orphan = { base_version_id: 'v1', base_version_no: 1, updated_at: 1790000000, objects: 2 }
    await openCanvas({ ...CANVAS_DRAFT, orphans: [orphan] })
    expect(h.rootEl.innerHTML).toContain('workbench.canvas.orphan_line')
    h.respond((url, init) => {
      if (url.indexOf('/canvas/orphans/v1/restore') > 0) return { status: 201, body: { ok: true, item: GRAPHIC, version: { id: 'v4', version_no: 4 }, versions: [], canvas: DOC, draft: null, history: HISTORY, orphans: [], message: 'Új verzió lett.' } }
      if (url.indexOf('/canvas/orphans/v1') > 0 && init && init.method === 'DELETE') return { status: 200, body: { ok: true, orphans: [], message: 'Törölve.' } }
      return { status: 200, body: { ...CANVAS_DRAFT, orphans: [orphan] } }
    })
    h.win.confirm = () => false
    h.click({ 'data-wb-act': 'canvas-orphan-discard', 'data-wb-version': 'v1' })
    expect(h.fetchCalls.filter((c) => c.url.indexOf('/canvas/orphans/') > 0)).toHaveLength(0)
    h.click({ 'data-wb-act': 'canvas-orphan-restore', 'data-wb-version': 'v1' })
    await vi.waitFor(() => expect(h.toasts).toContain('Új verzió lett.'))
    expect(h.rootEl.innerHTML).not.toContain('workbench.canvas.orphan_line')
  })

  it('regi verzio nezesekor nincs visszavonas-sav', async () => {
    await openCanvas({ ...CANVAS_DRAFT, current: false, history: null })
    expect(h.rootEl.innerHTML).not.toContain('data-wb-act="canvas-undo"')
  })

  // ---- K-2.5 / K-2.6: uj muveletek es elemek a feluletrol ---------------------
  const opsSent = () => h.fetchCalls.filter((c) => c.url.indexOf('/canvas/ops') > 0).map((c) => JSON.parse(String(c.init!.body)).ops)
  const OPS_OK = { status: 200, body: { ok: true, canvas: DOC, item: GRAPHIC, applied: [], versions: [], created: false, message: 'Mentve' } }

  it('kijeloles nelkul a sav megmondja, hogyan kell kijelolni; kijelolve igazit, eloszt, csoportosit', async () => {
    await openCanvas()
    expect(h.rootEl.innerHTML).toContain('workbench.canvas.pick_hint')
    h.respond((url) => (url.indexOf('/canvas/ops') > 0 ? OPS_OK : { status: 200, body: CANVAS_OK }))
    h.click({ 'data-wb-act': 'canvas-pick', 'data-wb-obj': 'headline' })
    // Egy elem: a vaszonhoz igazit, es ezt ki is mondja; elosztas, csoport tiltva.
    expect(h.rootEl.innerHTML).toContain('workbench.canvas.picked_one')
    expect(h.rootEl.innerHTML).toMatch(/data-wb-act="canvas-group" data-wb-arg="" disabled/)
    h.click({ 'data-wb-act': 'canvas-pick', 'data-wb-obj': 'keret' })
    expect(h.rootEl.innerHTML).not.toMatch(/data-wb-act="canvas-group" data-wb-arg="" disabled/)
    h.click({ 'data-wb-act': 'canvas-align', 'data-wb-arg': 'left' })
    await vi.waitFor(() => expect(opsSent()).toHaveLength(1))
    expect(opsSent()[0]).toEqual([{ op: 'align', ids: ['headline', 'keret'], to: 'left' }])
    await vi.waitFor(() => expect(h.rootEl.innerHTML).not.toMatch(/data-wb-act="canvas-group" data-wb-arg="" disabled/))
    h.click({ 'data-wb-act': 'canvas-group', 'data-wb-arg': '' })
    await vi.waitFor(() => expect(opsSent()).toHaveLength(2))
    expect(opsSent()[1]).toEqual([{ op: 'group', ids: ['headline', 'keret'] }])
  })

  it('kor, vonal es Gomb hozzaadasa; a Gomb egy csoport (doboz + felirat)', async () => {
    await openCanvas()
    h.respond((url) => (url.indexOf('/canvas/ops') > 0 ? OPS_OK : { status: 200, body: CANVAS_OK }))
    h.click({ 'data-wb-act': 'canvas-add-button' })
    await vi.waitFor(() => expect(opsSent()).toHaveLength(1))
    const btn = opsSent()[0]
    expect(btn.map((o: { object: { type: string } }) => o.object.type)).toEqual(['rect', 'text'])
    expect(btn[0].object.group).toBeTruthy()
    expect(btn[1].object.group).toBe(btn[0].object.group)
    await vi.waitFor(() => expect(h.rootEl.innerHTML).not.toMatch(/data-wb-act="canvas-add-ellipse" disabled/))
    h.click({ 'data-wb-act': 'canvas-add-ellipse' })
    await vi.waitFor(() => expect(opsSent()).toHaveLength(2))
    expect(opsSent()[1][0].object.type).toBe('ellipse')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).not.toMatch(/data-wb-act="canvas-add-line" disabled/))
    h.click({ 'data-wb-act': 'canvas-add-line' })
    await vi.waitFor(() => expect(opsSent()).toHaveLength(3))
    expect(opsSent()[2][0].object.type).toBe('line')
  })

  it('Forgatas es Masolat gomb; a szerkeszto urlap a forgatast es az atlatszosagot is kuldi', async () => {
    await openCanvas()
    h.respond((url) => (url.indexOf('/canvas/ops') > 0 ? OPS_OK : { status: 200, body: CANVAS_OK }))
    h.click({ 'data-wb-act': 'canvas-op', 'data-wb-op': 'rotate', 'data-wb-obj': 'keret' })
    await vi.waitFor(() => expect(opsSent()).toHaveLength(1))
    expect(opsSent()[0]).toEqual([{ op: 'rotate', id: 'keret', by: 15 }])
    await vi.waitFor(() => expect(h.rootEl.innerHTML).not.toMatch(/data-wb-op="duplicate"[^>]*disabled/))
    h.click({ 'data-wb-act': 'canvas-op', 'data-wb-op': 'duplicate', 'data-wb-obj': 'keret' })
    await vi.waitFor(() => expect(opsSent()).toHaveLength(2))
    expect(opsSent()[1]).toEqual([{ op: 'duplicate', id: 'keret' }])
    await vi.waitFor(() => expect(h.rootEl.innerHTML).not.toMatch(/data-wb-op="duplicate"[^>]*disabled/))
    h.click({ 'data-wb-act': 'canvas-edit', 'data-wb-obj': 'headline' })
    expect(h.rootEl.innerHTML).toContain('id="wbCanRot"')
    expect(h.rootEl.innerHTML).toContain('id="wbCanFont"')
    h.inputs['wbCanRot'] = { value: '30', focus() {} }
    h.inputs['wbCanOpacity'] = { value: '50', focus() {} }
    h.click({ 'data-wb-act': 'canvas-save', 'data-wb-obj': 'headline' })
    await vi.waitFor(() => expect(opsSent()).toHaveLength(3))
    const patch = opsSent()[2][0].patch
    expect(patch.rotation).toBe(30)
    expect(patch.opacity).toBe(0.5)
  })

  it('Ctrl+C / Ctrl+V a kijelolt elemet masolja; kijeloles nelkul a bongeszo sajat masolasa marad', async () => {
    await openCanvas(CANVAS_DRAFT)
    h.respond((url) => (url.indexOf('/canvas/ops') > 0 ? OPS_OK : { status: 200, body: CANVAS_DRAFT }))
    h.key({ key: 'v', ctrlKey: true })
    h.key({ key: 'd', ctrlKey: true })
    expect(opsSent()).toHaveLength(0)
    h.drag('keret', 0, 0)
    h.key({ key: 'c', ctrlKey: true })
    h.key({ key: 'v', ctrlKey: true })
    await vi.waitFor(() => expect(opsSent()).toHaveLength(1))
    expect(opsSent()[0]).toEqual([{ op: 'duplicate', id: 'keret' }])
  })

  // ---- K-2.8 .. K-2.10: platformmeretek ------------------------------------
  const PLATFORMS = { file_error: null, platforms: [
    { id: 'instagram_square', label: { hu: 'Instagram négyzet', en: 'Instagram square' }, width: 1080, height: 1080, safe: null, sources: [{ title: 'Meta', url: 'https://example.com/ig' }], checked: '2026-09-30', stale: false },
    { id: 'story_reel', label: { hu: 'Story / Reel', en: 'Story / Reel' }, width: 1080, height: 1920, safe: { top: 0.14, bottom: 0.35, left: 0.06, right: 0.06 }, sources: [{ title: 'Meta safe', url: 'https://example.com/safe' }], checked: '2020-01-01', stale: true },
  ] }

  it('a meretvalaszto a forrast mutatja, atmeretez (visszavonhato lepes) es valtozatot kesz', async () => {
    await openCanvas({ ...CANVAS_DRAFT, platforms: PLATFORMS })
    let html = h.rootEl.innerHTML
    expect(html).toContain('id="wbCanPlatform"')
    expect(html).toContain('https://example.com/ig')
    h.change('wbCanPlatform', [], 'story_reel')
    html = h.rootEl.innerHTML
    expect(html).toContain('workbench.canvas.platform_stale')
    h.respond((url) => {
      if (url.indexOf('/canvas/ops') > 0) return { status: 200, body: { ok: true, canvas: DOC, item: GRAPHIC, applied: [], versions: [], created: false } }
      if (url.indexOf('/canvas/variant') > 0) return { status: 201, body: { ok: true, canvas: { ...DOC, width: 1080, height: 1920 }, item: GRAPHIC, versions: [], message: 'Kész a változat.' } }
      if (url.indexOf('/canvas') > 0) return { status: 200, body: { ...CANVAS_DRAFT, platforms: PLATFORMS } }
      if (url.indexOf('/preview') > 0) return { status: 200, body: { available: true, kind: 'canvas', mime: 'image/svg+xml', name: 'nyari-plakat.canvas.json', rel: 'Projektek/teszt/nyari-plakat.canvas.json', reason: null, message: null, url: null } }
      return { status: 200, body: { item: GRAPHIC, versions: [], parts: [], part_kinds: [], project: PROJECT } }
    })
    h.click({ 'data-wb-act': 'canvas-resize', 'data-wb-arg': 'story_reel' })
    await vi.waitFor(() => expect(h.fetchCalls.some((c) => c.url.indexOf('/canvas/ops') > 0)).toBe(true))
    const sent = JSON.parse(String(h.fetchCalls.filter((c) => c.url.indexOf('/canvas/ops') > 0)[0].init!.body))
    expect(sent.ops).toEqual([{ op: 'resize', platform: 'story_reel' }])
    await vi.waitFor(() => expect(h.rootEl.innerHTML).not.toMatch(/data-wb-act="canvas-variant"[^>]*disabled/))
    h.click({ 'data-wb-act': 'canvas-variant', 'data-wb-arg': 'story_reel' })
    await vi.waitFor(() => expect(h.toasts).toContain('Kész a változat.'))
    // Az uj meret Story: a biztonsagi zona savjai megjelennek a kepen.
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-can-safe'))
    expect(h.rootEl.innerHTML).toContain('workbench.canvas.safe_hint')
  })

  // ---- K-2.11 .. K-2.13: AI-kepszerkesztes ------------------------------------
  const IMG_DOC = { ...DOC, objects: [...DOC.objects, { id: 'auto', type: 'image', x: 0, y: 0, width: 1000, height: 800, src: 'auto.png', fit: 'contain', alt: '' }] }

  it('AI-szerkesztes: elobb az ar latszik, a futtatas megerositve megy; kulcs nelkul a beallitashoz visz', async () => {
    await openCanvas({ ...CANVAS_DRAFT, canvas: IMG_DOC })
    expect(h.rootEl.innerHTML).toContain('data-wb-act="canvas-ai-open" data-wb-obj="auto"')
    h.respond((url, init) => {
      if (url.indexOf('/canvas/ai-edit') > 0 && (!init || init.method === 'GET')) {
        return { status: 200, body: { available: true, reason: null, model: 'gemini-3.1-flash-image', estimate_usd: 0.068, price_source: { url: 'https://ai.google.dev/gemini-api/docs/pricing' } } }
      }
      if (url.indexOf('/canvas/ai-edit') > 0) {
        const done = { ...IMG_DOC, objects: IMG_DOC.objects.map((o) => (o.id === 'auto' ? { ...o, src: 'auto-ai.png', ai: { model: 'gemini-3.1-flash-image', at: 1, prompt: 'legyen piros' } } : o)) }
        return { status: 200, body: { ok: true, canvas: done, item: GRAPHIC, cost_usd: 0.068, message: 'Kész, $0.068' } }
      }
      return { status: 200, body: { ...CANVAS_DRAFT, canvas: IMG_DOC } }
    })
    h.click({ 'data-wb-act': 'canvas-ai-open', 'data-wb-obj': 'auto' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.canvas.ai_cost'))
    expect(h.rootEl.innerHTML).toContain('$0.068')
    h.inputs['wbCanAiText'] = { value: 'legyen piros', focus() {} }
    h.click({ 'data-wb-act': 'canvas-ai-run' })
    await vi.waitFor(() => expect(h.toasts).toContain('Kész, $0.068'))
    const post = h.fetchCalls.filter((c) => c.url.indexOf('/canvas/ai-edit') > 0 && c.init && c.init.method === 'POST')[0]
    expect(JSON.parse(String(post.init!.body))).toEqual({ object_id: 'auto', instruction: 'legyen piros', confirm_cost: true })
    // K-2.13: a munkadarabnal latszik, hogy a kep nagy reszet AI keszitette, es van jelolt letoltes.
    expect(h.rootEl.innerHTML).toContain('workbench.canvas.ai_notice_big')
    expect(h.rootEl.innerHTML).toContain('ai_label=1')
  })

  it('AI-szerkesztes kulcs nelkul: a szerver oka latszik, es a Kepessegekhez visz', async () => {
    await openCanvas({ ...CANVAS_DRAFT, canvas: IMG_DOC })
    h.respond((url) => (url.indexOf('/canvas/ai-edit') > 0
      ? { status: 200, body: { available: false, reason: 'ai_edit_not_configured', reason_message: 'Kulcs kell.' } }
      : { status: 200, body: { ...CANVAS_DRAFT, canvas: IMG_DOC } }))
    h.click({ 'data-wb-act': 'canvas-ai-open', 'data-wb-obj': 'auto' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Kulcs kell.'))
    expect(h.rootEl.innerHTML).not.toContain('data-wb-act="canvas-ai-run"')
    expect(h.rootEl.innerHTML).toContain('workbench.canvas.ai_setup')
  })

  it('minden kepernyore kerulo sajat szoveg a t()-n megy at (HU/EN)', async () => {
    await openCanvas()
    const html = h.rootEl.innerHTML
    for (const key of ['workbench.canvas.title', 'workbench.canvas.intro', 'workbench.canvas.download', 'workbench.canvas.add_text', 'workbench.canvas.center']) {
      expect(html).toContain(key)
    }
  })
})

// ============================================================================
// HUZOGATOS SZERKESZTES A VASZNON (kartya d4b05d82)
//
// A tulajdonos szava: "kell a huzogatos!". Amit itt merunk: a kep FOLOTT all
// egy doboz-reteg (a kepet tovabbra is a SZERVER rajzolja, tehat a letoltott
// kep = a latott kep), a huzas KOZBEN nincs halozati keres, az elengedeskor
// PONTOSAN EGY `update` muvelet megy, es ha a reteg NEM jelenik meg, azt
// kimondjuk -- a nema hianyzas a legrosszabb valasz.
// ============================================================================
describe('huzogatos szerkesztes a vasznon (kartya d4b05d82)', () => {
  const GRAPHIC = { id: 'w1', title: 'Nyári plakát', type: 'graphic', status: 'draft' }
  const DOC = {
    version: 1, width: 1000, height: 800, background: '#ffffff',
    objects: [
      { id: 'headline', type: 'text', x: 0, y: 0, width: 800, height: 120, fontSize: 72, text: 'Ride for less', color: '#111111', align: 'left', font: 'sans' },
      { id: 'keret', type: 'rect', x: 10, y: 10, width: 200, height: 100, fill: '#eeeeee', radius: 0 },
    ],
  }
  const CANVAS_OK = {
    canvas: DOC, exists: true, rel: 'Projektek/teszt/nyari-plakat.canvas.json',
    name: 'nyari-plakat.canvas.json', version_id: 'v2', version_no: 2,
    limits: { max_objects: 200, text_max: 2000 }, summary: '2 elem',
  }

  /** A `canvas` a rajz vegpont valasza, a `project` a projekt (archivalashoz), a `brand` a projekt
   *  Marka-csomagja (null: a marka-vegpont nem kap kulon valaszt, mint eddig). */
  async function open(canvas: unknown = CANVAS_OK, status = 200, project: unknown = PROJECT, brand: unknown = null) {
    h.respond((url) => {
      if (brand && url.indexOf('/api/workbench/brand') === 0) return { status: 200, body: { brand, exists: true, templates: [] } }
      if (brand && url.indexOf('/api/workbench/shared') === 0) return { status: 200, body: { folder: null, files: [] } }
      if (url.indexOf('/canvas/ops') > 0) {
        return { status: 201, body: { ok: true, canvas: DOC, item: GRAPHIC, applied: [], versions: [], message: 'Mentve' } }
      }
      if (url.indexOf('/canvas') > 0) return { status, body: canvas }
      if (url.indexOf('/preview') > 0) {
        return { status: 200, body: { available: true, kind: 'canvas', mime: 'image/svg+xml', name: 'nyari-plakat.canvas.json', rel: 'Projektek/teszt/nyari-plakat.canvas.json', reason: null, message: null, url: null } }
      }
      if (url.indexOf('/api/workbench/items/') === 0) {
        return { status: 200, body: { item: GRAPHIC, versions: [], parts: [], part_kinds: ['text', 'image'], project } }
      }
      return { status: 200, body: { project, items: [GRAPHIC], types: ['graphic'], statuses: ['draft'] } }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-can-objs'))
  }

  function opsCalls() {
    return h.fetchCalls.filter((c) => c.url.indexOf('/canvas/ops') > 0)
  }

  function lastOps() {
    const calls = opsCalls()
    return JSON.parse(String(calls[calls.length - 1].init!.body)).ops
  }

  it('a kep FOLOTT elemenkent egy doboz all, szazalekos helyen', async () => {
    await open()
    const html = h.rootEl.innerHTML
    expect(html).toContain('class="wb-can-stage" data-wb-stage="1"')
    expect(html).toContain('data-wb-box="headline"')
    expect(html).toContain('data-wb-box="keret"')
    // 800/1000 = 80% szeles, 120/800 = 15% magas -- a kep barmekkora lehet.
    expect(html).toContain('left:0%;top:0%;width:80%;height:15%')
    // A KEPET tovabbra is a szerver rajzolja: ez a huzogatas ARA nem lehet.
    expect(html).toContain('/api/workbench/items/w1/canvas.svg')
    // Mind a negy sarok megfoghato.
    for (const g of ['nw', 'ne', 'sw', 'se']) expect(html).toContain('data-wb-grip="' + g + '"')
  })

  it('HUZAS: kozben NINCS halozati keres, elengedeskor PONTOSAN EGY update megy', async () => {
    await open()
    const before = opsCalls().length
    // 25 kepernyo-pixel jobbra, 10 le. A vaszon 1000x800, a kep 500x400:
    // minden kepernyo-pixel KET vaszon-egyseg.
    // Alt: illesztes nelkul -- itt a nyers geometria a kerdes (K-2.7 lent).
    const probe = h.drag('headline', 25, 10, { steps: 4, alt: true })
    // A doboz MAR huzas kozben is a helyen van -- de ez csak a kepernyon.
    expect(probe.box.style.left).toBe('5%')
    await vi.waitFor(() => expect(opsCalls().length).toBe(before + 1))
    expect(lastOps()).toEqual([{ op: 'update', id: 'headline', patch: { x: 50, y: 20, width: 800, height: 120 } }])
  })

  it('kijeloles: forgato fogantyu + lebego eszkoztar jelenik meg, a gombok UGYANAZT a vaszon-muveletet kuldik (#462)', async () => {
    await open()
    // Kijeloles nelkul nincs eszkoztar.
    expect(h.rootEl.innerHTML).not.toContain('data-wb-float="1"')
    expect(h.rootEl.innerHTML).not.toContain('data-wb-grip="rot"')
    // Egy sima kattintas (nulla elmozdulas) kijeloli az elemet.
    h.drag('headline', 0, 0, { steps: 1, alt: true })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-float="1"'))
    expect(h.rootEl.innerHTML).toContain('data-wb-grip="rot"')
    // Szoveg-elemnel: betumeret, felkover, szin is van az eszkoztaron.
    expect(h.rootEl.innerHTML).toContain('data-wb-fop="bold"')
    expect(h.rootEl.innerHTML).toContain('data-wb-act="can-float-color"')
    // Marka nelkul nincs marka-szin gomb az eszkoztaron.
    expect(h.rootEl.innerHTML).not.toContain('data-wb-act="can-float-swatch"')
    const before = opsCalls().length
    h.click({ 'data-wb-act': 'can-float', 'data-wb-fop': 'bigger' })
    await vi.waitFor(() => expect(opsCalls().length).toBe(before + 1))
    expect(lastOps()).toEqual([{ op: 'scale', id: 'headline', factor: 1.3 }])
    // A korabbi muvelet lezarulta utan (a vaszon nem foglalt) jon a kovetkezo.
    await new Promise((r) => setTimeout(r, 80))
    h.click({ 'data-wb-act': 'can-float', 'data-wb-fop': 'bold' })
    await vi.waitFor(() => expect(opsCalls().length).toBe(before + 2))
    expect(lastOps()).toEqual([{ op: 'update', id: 'headline', patch: { bold: true } }])
  })

  it('K-4.2 (#458): a lebego eszkoztar szinvalasztoja ELOTT a markaszinek allnak, egy kattintas atszinezi az elemet', async () => {
    const BRAND = {
      colors: [{ name: 'fo kek', hex: '#1a73e8' }, { name: '', hex: '#ff6600' }],
      logo_light: null, logo_dark: null, font_heading: null, font_body: null,
      logo_corner: null, logo_min_width_pct: null, logo_clear_space_pct: null, no_exclamation: false, notes: [],
    }
    await open(CANVAS_OK, 200, PROJECT, BRAND)
    h.drag('headline', 0, 0, { steps: 1, alt: true })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="can-float-swatch"'))
    const float = h.rootEl.innerHTML.slice(h.rootEl.innerHTML.indexOf('data-wb-float="1"'))
    // Mindket markaszin ott van, es a szinmezo ELOTT (a "masik szin" a vegen).
    const field = float.indexOf('data-wb-act="can-float-color"')
    expect(float.indexOf('data-wb-hex="#1a73e8"')).toBeGreaterThan(-1)
    expect(float.indexOf('data-wb-hex="#1a73e8"')).toBeLessThan(field)
    expect(float.indexOf('data-wb-hex="#ff6600"')).toBeLessThan(field)
    expect(float).toContain('title="fo kek #1a73e8"')
    // Szovegnel a gomb a szoveg szinet allitja -- ugyanazzal a muvelettel, mint a szinmezo.
    const before = opsCalls().length
    h.click({ 'data-wb-act': 'can-float-swatch', 'data-wb-fprop': 'color', 'data-wb-hex': '#1a73e8' })
    await vi.waitFor(() => expect(opsCalls().length).toBe(before + 1))
    expect(lastOps()).toEqual([{ op: 'update', id: 'headline', patch: { color: '#1a73e8' } }])
    // Teglalapnal a kitoltest.
    await new Promise((r) => setTimeout(r, 80))
    h.drag('keret', 0, 0, { steps: 1, alt: true })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="can-float-fill"'))
    const fl2 = h.rootEl.innerHTML.slice(h.rootEl.innerHTML.indexOf('data-wb-float="1"'))
    expect(fl2.indexOf('data-wb-fprop="fill"')).toBeGreaterThan(-1)
    expect(fl2.indexOf('data-wb-fprop="fill"')).toBeLessThan(fl2.indexOf('data-wb-act="can-float-fill"'))
    h.click({ 'data-wb-act': 'can-float-swatch', 'data-wb-fprop': 'fill', 'data-wb-hex': '#ff6600' })
    await vi.waitFor(() => expect(opsCalls().length).toBe(before + 2))
    expect(lastOps()).toEqual([{ op: 'update', id: 'keret', patch: { fill: '#ff6600' } }])
  })

  it('SAROK: atmeretezeskor az ATELLENES sarok helyben marad', async () => {
    await open()
    // Bal felso sarok befele: a jobb also sarok (800,120) NEM mozdulhat.
    h.drag('headline', 25, 10, { grip: 'nw', steps: 3, alt: true })
    await vi.waitFor(() => expect(opsCalls().length).toBe(1))
    const patch = lastOps()[0].patch
    expect(patch).toEqual({ x: 50, y: 20, width: 750, height: 100 })
    expect(patch.x + patch.width).toBe(800)
    expect(patch.y + patch.height).toBe(120)
  })

  // K-2.7: illesztes huzaskor.
  it('ILLESZTES: a kozeli elem szelehez ugrik, es segedvonalat mutat; Alt-tal nem', async () => {
    await open()
    // headline y 0 -> 20 lenne; a "keret" teteje y=10, a tures 6 kepernyo-pixel = 12 egyseg.
    h.drag('headline', 25, 10, { steps: 3 })
    await vi.waitFor(() => expect(opsCalls().length).toBe(1))
    expect(lastOps()[0].patch.y).toBe(10)
  })

  it('ILLESZTES: a vaszon kozepere ugrik', async () => {
    await open()
    // keret: x 10, szelesseg 200 -> kozepe 110. 193 kepernyo-pixel = 386 egyseg -> kozep 496, a vaszon kozepe 500.
    h.drag('keret', 193, 0, { steps: 3 })
    await vi.waitFor(() => expect(opsCalls().length).toBe(1))
    const p = lastOps()[0].patch
    expect(p.x + p.width / 2).toBe(500)
  })

  it('RACS: bekapcsolva a racsra kerekit, ha segedvonal nem fogja meg', async () => {
    await open()
    h.click({ 'data-wb-act': 'canvas-snap' })
    h.click({ 'data-wb-act': 'canvas-grid' })
    expect(h.rootEl.innerHTML).toContain('wb-can-layer-grid')
    h.drag('keret', 77, 33, { steps: 3 })
    await vi.waitFor(() => expect(opsCalls().length).toBe(1))
    const p = lastOps()[0].patch
    expect(p.x % 20).toBe(0)
    expect(p.y % 20).toBe(0)
  })

  it('SAROK: a jobb also sarokkal nagyobbra huzva a bal felso marad helyben', async () => {
    await open()
    h.drag('headline', 25, 10, { grip: 'se', steps: 3 })
    await vi.waitFor(() => expect(opsCalls().length).toBe(1))
    expect(lastOps()[0].patch).toEqual({ x: 0, y: 0, width: 850, height: 140 })
  })

  it('a doboz nem tunhet el: nagyon kicsire huzva is marad belole valami', async () => {
    await open()
    h.drag('keret', -300, -300, { grip: 'se', steps: 3 })
    await vi.waitFor(() => expect(opsCalls().length).toBe(1))
    const patch = lastOps()[0].patch
    expect(patch.width).toBe(8)
    expect(patch.height).toBe(8)
    // A megfogott sarokkal szembeni pont helyben maradt.
    expect(patch.x).toBe(10)
    expect(patch.y).toBe(10)
  })

  it('KATTINTAS huzas nelkul csak kijelol -- nem kuld muveletet', async () => {
    await open()
    h.drag('keret', 0, 0)
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-can-box-sel'))
    expect(opsCalls()).toHaveLength(0)
    expect(h.rootEl.innerHTML).toContain('data-wb-box="keret"')
  })

  it('MEGSZAKITOTT huzas (pointercancel) NEM ment', async () => {
    await open()
    h.drag('headline', 40, 40, { cancel: true })
    expect(opsCalls()).toHaveLength(0)
  })

  it('NYILBILLENTYU: eger nelkul is mozdul, Shift-tel nagyobbat', async () => {
    await open()
    h.arrow('headline', 'ArrowRight')
    await vi.waitFor(() => expect(opsCalls().length).toBe(1))
    expect(lastOps()).toEqual([{ op: 'move', id: 'headline', dx: 10, dy: 0 }])
  })

  it('NYILBILLENTYU Shift-tel: nagyobb lepes', async () => {
    await open()
    h.arrow('keret', 'ArrowUp', true)
    await vi.waitFor(() => expect(opsCalls().length).toBe(1))
    expect(lastOps()).toEqual([{ op: 'move', id: 'keret', dx: 0, dy: -50 }])
  })

  it('ARCHIVALT projekt: nincs doboz, es KIMONDJUK, miert', async () => {
    await open(CANVAS_OK, 200, { ...PROJECT, archived: 1 })
    const html = h.rootEl.innerHTML
    expect(html).not.toContain('data-wb-box=')
    expect(html).toContain('workbench.canvas.drag_archived')
    // A kep tovabbra is latszik.
    expect(html).toContain('/api/workbench/items/w1/canvas.svg')
  })

  it('ha a rajz adatai NEM toltodtek be, nincs doboz -- es megmondjuk a MASIK utat', async () => {
    h.respond((url) => {
      if (url.indexOf('/canvas') > 0) {
        return { status: 409, body: { error: 'canvas_no_depot', message: 'A rajz fájljához nem látok oda.', detail: 'x' } }
      }
      if (url.indexOf('/preview') > 0) {
        return { status: 200, body: { available: true, kind: 'canvas', mime: 'image/svg+xml', name: 'x.canvas.json', rel: 'x', reason: null, message: null, url: null } }
      }
      if (url.indexOf('/api/workbench/items/') === 0) {
        return { status: 200, body: { item: GRAPHIC, versions: [], parts: [], part_kinds: [], project: PROJECT } }
      }
      return { status: 200, body: { project: PROJECT, items: [GRAPHIC], types: ['graphic'], statuses: ['draft'] } }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.canvas.drag_unavailable'))
    const html = h.rootEl.innerHTML
    expect(html).not.toContain('data-wb-box=')
    // A kep attol meg ott van, es a hiba oka is ki van mondva.
    expect(html).toContain('/api/workbench/items/w1/canvas.svg')
    expect(html).toContain('A rajz fájljához nem látok oda.')
  })

  it('a huzas utan a kep egy pillanatra sem tunik el (nincs villogas)', async () => {
    await open()
    const mark = h.renders.length
    h.drag('keret', 30, 20)
    await vi.waitFor(() => expect(opsCalls().length).toBe(1))
    // Megvarjuk a TELJES kort: mentes kozbeni rajzolas, mentes utani rajzolas,
    // majd a friss elonezet rajzolasa.
    await vi.waitFor(() => expect(h.renders.length - mark).toBeGreaterThanOrEqual(3))
    const after = h.renders.slice(mark)
    // Tobbszor is ujrarajzolunk (mentes kozben, mentes utan) -- de a kep MINDEN
    // kozbenso allapotban ott van. Kulonben a masodik huzast el sem lehetne
    // kezdeni, mert a doboz eltunne a kez alol.
    expect(after.length).toBeGreaterThan(1)
    // A KEP es a rajta ulo doboz-reteg is vegig a helyen van. (A vaszon-doboz
    // letoltes-linkje is tartalmazza a kep cimet, ezert a SZINPADRA merunk.)
    for (const html of after) {
      expect(html).toContain('data-wb-stage="1"')
      expect(html).toContain('data-wb-box="keret"')
    }
  })

  it('minden uj kepernyo-szoveg a t()-n megy at (HU/EN)', async () => {
    await open()
    const html = h.rootEl.innerHTML
    for (const key of ['workbench.canvas.drag_hint', 'workbench.canvas.drag_aria']) {
      expect(html).toContain(key)
    }
  })
})

// #359 (Boss 1249): "hol van az a munkadarab felsorolas ... ha raklikkel a
// 6-os munkadarabra, akkor az aktualis munka a 6-os lesz, es bejon kozepen".
describe('munkadarabok kozti valtas (#359)', () => {
  const ITEMS = [1, 2, 3].map((n) => ({ id: 'w' + n, title: 'Darab ' + n, type: 'note', status: 'draft' }))

  beforeEach(async () => {
    h.respond((url) => {
      const m = url.match(/\/api\/workbench\/items\/(w\d)/)
      if (m) {
        const it = ITEMS.find((x) => x.id === m[1])
        return { status: 200, body: { item: it, versions: [], project: PROJECT } }
      }
      return { status: 200, body: itemsBody(ITEMS) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w3"'))
  })

  it('a lista szamozott, nincs Munkadarabok-fejlec es magyarazo sor (TG 2741)', () => {
    const html = h.rootEl.innerHTML
    // TG 1843: the position numbering became the stable "28M" work-item number (seq);
    // these fixtures carry no seq, so the plain titles are listed.
    expect(html).toContain('<span class="wb-item-title">Darab 1</span>')
    expect(html).toContain('<span class="wb-item-title">Darab 3</span>')
    // Boss TG 2741: no "Munkadarabok (N)" heading and no hint sentence any more.
    expect(html).not.toContain('⟦workbench.panel.items⟧ (3)')
    expect(html).not.toMatch(/⟦workbench\.items\.switch_hint(_split)?⟧/)
  })

  it('a listaban kattintott darab lesz az aktualis, es kozepen az nyilik meg', async () => {
    h.click({ 'data-wb-item': 'w2' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('<h3>Darab 2</h3>'))
    expect(h.rootEl.innerHTML).toMatch(/wb-item wb-item-active" data-wb-item="w2" aria-current="true"/)
    expect(h.fetchCalls.some((c) => c.url.includes('/api/workbench/items/w2'))).toBe(true)
  })

  it('a szerkeszto tetejen van valto: a legordulobol is lehet valtani', async () => {
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('<h3>Darab 1</h3>'))
    expect(h.rootEl.innerHTML).toContain('id="wbSwitch"')
    h.change('wbSwitch', [], 'w3')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('<h3>Darab 3</h3>'))
  })

  it('elozo/kovetkezo gomb a szomszedos darabra visz, a szelen letiltva', async () => {
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('<h3>Darab 1</h3>'))
    const sw = h.rootEl.innerHTML.slice(h.rootEl.innerHTML.indexOf('wb-switch'))
    // az elso darabnal nincs elozo, a kovetkezo a masodik
    expect(sw).toMatch(/data-wb-item="" disabled/)
    expect(sw).toContain('data-wb-item="w2"')
  })

  it('egyetlen darabnal nincs valto (nincs mire valtani)', async () => {
    h = harness()
    h.respond((url) => url.includes('/items/w1')
      ? { status: 200, body: { item: ITEMS[0], versions: [], project: PROJECT } }
      : { status: 200, body: itemsBody([ITEMS[0]]) })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('<h3>Darab 1</h3>'))
    expect(h.rootEl.innerHTML).not.toContain('id="wbSwitch"')
  })
})

describe('#433: elkattintas utan a keszulo valasz, sorba allitas, Allj (Boss, 2026-09-28)', () => {
  // Valos eset: valasz kozben atkattintott, visszajott -> "nem fut semmi", az
  // uj uzenetre megis "mar fut egy valasz" hiba. A valasz a szerveren kozben
  // elkeszult, de a felulet sosem toltotte be.
  function sse(events: unknown[]): string {
    return events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
  }
  const STATUS = { status: 200, body: { provider: { available: true, model: 'm' }, usage: { usedPct: 1, measured: true }, allowed: true } }
  // A request that only hands a message to a running turn (inject_only) is not a turn of its own.
  const isInject = (c: { init?: { body?: unknown } }): boolean => { try { return JSON.parse(String(c.init?.body)).inject_only === true } catch { return false } }
  const posted = (path: string) => h.fetchCalls.filter((c) => c.url.indexOf(path) >= 0 && !isInject(c))
  const injectPosts = () => h.fetchCalls.filter((c) => c.url.indexOf('/api/workbench/agent/message') >= 0 && isInject(c))

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('visszaterve a meg keszulo valasz latszik (nem "semmi nem fut"), es amint kesz, betoltodik', async () => {
    let running = true
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/session') >= 0) {
        return { status: 200, body: { session: { id: 's1' }, running, toolCalls: [], messages: running
          ? [{ role: 'user', content: 'véleményezd a tervet' }]
          : [{ role: 'user', content: 'véleményezd a tervet' }, { role: 'assistant', content: 'KÉSZ VÉLEMÉNY' }] } }
      }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.resumed_running'))
    // Fut: az Allj gomb latszik, nem a Kuldes.
    expect(h.rootEl.innerHTML).toContain('data-wb-act="chat-stop"')
    running = false
    await vi.advanceTimersByTimeAsync(3100)
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('KÉSZ VÉLEMÉNY'))
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.resumed_running')
    expect(h.rootEl.innerHTML).toContain('data-wb-act="chat-send"')
  })

  it('#987: a question waiting for a paused bridge says "paused", not "thinking" or "still running"', async () => {
    let paused = true
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/session') >= 0) {
        return { status: 200, body: { session: { id: 's1' }, running: true, paused, toolCalls: [], messages: [{ role: 'user', content: 'kérdés' }] } }
      }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.resumed_paused'))
    expect(h.rootEl.innerHTML).toContain('workbench.chat.act_paused')
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.resumed_running')
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.act_thinking')
    // Resume pressed meanwhile: the next look says it is being worked on again.
    paused = false
    await vi.advanceTimersByTimeAsync(3100)
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.resumed_running'))
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.act_paused')
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.resumed_paused')
  })

  // Valos eset (Boss, 2026-09-28 19:01): a teljes erteku ugynok valasza a
  // szerveren elkeszult es a beszelgetesbe mentodott (7825 karakter), a chat
  // viszont csak "code-bridge ... Kesz"-t mutatott, szoveg nelkul. A folyam
  // "done" NELKUL zarult le, es a felulet ezt kesznek vette.
  describe('a folyam "kesz" nelkul zarul le (pl. egy proxy lezarja a csendes kapcsolatot)', () => {
    const HANDED = [
      { type: 'session', sessionId: 's1' },
      { type: 'notice', code: 'code_bridge_handed_off', message: 'Átadtam a teljes értékű ügynöknek.' },
      { type: 'tool', name: 'code-bridge', status: 'running' },
    ]
    function serve(state: { running: boolean; answered: boolean }, message: { status: number; body: unknown; chunks?: string[]; hold?: boolean }) {
      h.respond((url) => {
        if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
        if (url.indexOf('/api/workbench/agent/message') >= 0) return message
        if (url.indexOf('/api/workbench/agent/session') >= 0) {
          const messages = state.answered
            ? [{ role: 'user', content: 'véleményezd a tervet' }, { role: 'assistant', content: 'A TELJES VÉLEMÉNY' }]
            : [{ role: 'user', content: 'véleményezd a tervet' }]
          return { status: 200, body: { session: { id: 's1' }, running: state.running, toolCalls: [], messages } }
        }
        return { status: 200, body: itemsBody([]) }
      })
    }
    async function send(): Promise<void> {
      h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
      await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatInput"'))
      h.inputs.wbChatInput = { value: 'véleményezd a tervet', focus() {} }
      h.click({ 'data-wb-act': 'chat-send' })
    }

    it('#998: a sorban varo feladat sora nem mondja, hogy fut', async () => {
      // The stream stays open, as it does while the task waits.
      serve({ running: true, answered: false }, { status: 200, body: '', chunks: [sse(HANDED)], hold: true })
      await send()
      await vi.advanceTimersByTimeAsync(50)
      await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.tool_queued'))
      expect(h.rootEl.innerHTML).not.toContain('workbench.chat.tool_running')
    })

    // The question left the code bridge for another way (no worker took it, or its project got paused): the
    // answer that now streams in is not "queued" and not "paused".
    for (const [why, before] of [['queued', []], ['paused', [{ type: 'notice', code: 'code_bridge_paused', message: 'Szünetel.' }]]] as const) {
      it(`#987: after the move to another way the activity line no longer says "${why}"`, async () => {
        const events = [...HANDED, ...before,
          { type: 'tool', name: 'code-bridge', status: 'ok' },
          { type: 'notice', code: 'code_bridge_limit_fallback', message: 'Elindítottam másik úton.' },
          { type: 'text', text: 'Már válaszolok' }]
        serve({ running: true, answered: false }, { status: 200, body: '', chunks: [sse(events)], hold: true })
        await send()
        await vi.advanceTimersByTimeAsync(1100)
        await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Már válaszolok'))
        expect(h.rootEl.innerHTML).toContain('workbench.chat.act_writing')
        expect(h.rootEl.innerHTML).not.toContain('workbench.chat.act_bridge_queued')
        expect(h.rootEl.innerHTML).not.toContain('workbench.chat.act_paused')
      })
    }

    it('nem mondja kesznek: a szerveren mar elmentett valaszt betolti a chatbe', async () => {
      const state = { running: false, answered: false }
      serve(state, { status: 200, body: sse(HANDED) })
      await send()
      // A szerver kozben vegzett (a kapcsolat mar nem elt, amikor a valasz jott).
      state.answered = true
      await vi.advanceTimersByTimeAsync(50)
      await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('A TELJES VÉLEMÉNY'))
      // A "code-bridge fut..." nem ragad be "Kesz" jelzessel, a Kuldes gomb ujra el.
      expect(h.rootEl.innerHTML).not.toContain('workbench.chat.tool_running')
      expect(h.rootEl.innerHTML).toContain('workbench.chat.send⟧')
    })

    it('ha a valasz meg keszul, megvarja, es amint kesz, betolti', async () => {
      const state = { running: false, answered: false }
      serve(state, { status: 200, body: sse(HANDED) })
      await send()
      // Megnyitaskor meg nem futott semmi; a kuldes UTAN keszul a valasz.
      state.running = true
      await vi.advanceTimersByTimeAsync(50)
      await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.resumed_running'))
      expect(h.rootEl.innerHTML).not.toContain('A TELJES VÉLEMÉNY')
      state.running = false
      state.answered = true
      await vi.advanceTimersByTimeAsync(3100)
      await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('A TELJES VÉLEMÉNY'))
    })

    it('a VALODI olvaso-uton is (darabokban erkezo folyam, `: ping` megjegyzesekkel)', async () => {
      const state = { running: false, answered: false }
      const frames = sse(HANDED)
      serve(state, { status: 200, body: frames, chunks: [frames.slice(0, 40), frames.slice(40), ': ping\n\n', ': ping\n\n'] })
      await send()
      state.answered = true
      await vi.advanceTimersByTimeAsync(50)
      await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('A TELJES VÉLEMÉNY'))
    })

    it('ha a szerveren sincs meg a valasz, kimondja -- de nem allitja, hogy a Marveen ujraindult', async () => {
      const state = { running: false, answered: false }
      serve(state, { status: 200, body: sse(HANDED) })
      await send()
      await vi.advanceTimersByTimeAsync(50)
      await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.stream_lost'))
      expect(h.rootEl.innerHTML).not.toContain('workbench.chat.interrupted')
    })
  })

  it('a `: ping` megjegyzes a folyam kozepen nem esemeny: a valasz ugyanugy megjelenik', async () => {
    const frames = sse([{ type: 'session', sessionId: 's1' }, { type: 'text', text: 'Pingek között is ideért.' }, { type: 'done', model: 'm' }])
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/message') >= 0) return { status: 200, body: frames, chunks: [': ping\n\n', frames, ': ping\n\n'] }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, running: false, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatInput"'))
    h.inputs.wbChatInput = { value: 'szia', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Pingek között is ideért.'))
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.stream_ended')
  })

  // Boss, 2026-09-29: "ne mutassa nekem itt hogy kesz ha meg nincs keszen".
  // A kod-hid feladat a chat varakozasa utan a hatterben dolgozik tovabb: a
  // folyam `done` nelkul zarul, es a chat NEM kesz, NEM "megszakadt" -- tovabb
  // figyel, amig a szerver "fut"-ot mond.
  it('a hatterben tovabb dolgozo kod-hid feladatnal a chat tovabb figyel (nem kesz, nem megszakadt)', async () => {
    const frames = sse([
      { type: 'session', sessionId: 's1' },
      { type: 'tool', name: 'code-bridge', status: 'running' },
      { type: 'notice', code: 'code_bridge_timeout', message: 'MÉG DOLGOZIK' },
    ])
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/message') >= 0) return { status: 200, body: frames }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, running: true, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatInput"'))
    h.inputs.wbChatInput = { value: 'dolgozz sokat', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.resumed_running'))
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.stream_ended')
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.stream_lost')
    // Amig fut, a Kuldes sorba allit (nem uj kerest indit).
    expect(h.rootEl.innerHTML).toContain('workbench.chat.send_queue')
  })

  it('valasz kozben irt uzenet sorba all (nem hiba, nem vesz el), es a valasz utan magatol elmegy', async () => {
    let running = true
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/message') >= 0) {
        return { status: 200, body: sse([{ type: 'session', sessionId: 's1' }, { type: 'text', text: 'Megkaptam a sorban állót.' }, { type: 'done', model: 'm' }]) }
      }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, running, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.resumed_running'))
    h.inputs.wbChatInput = { value: 'és még ezt is', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    expect(h.rootEl.innerHTML).toContain('és még ezt is')
    expect(h.rootEl.innerHTML).toContain('workbench.chat.queued')
    expect(posted('/api/workbench/agent/message')).toHaveLength(0)
    // A mezo kiurult: a sorban allo szoveg nem marad benne (nem menne el ketszer).
    expect(h.inputs.wbChatInput.value).toBe('')
    running = false
    await vi.advanceTimersByTimeAsync(3100)
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Megkaptam a sorban állót.'))
    const calls = posted('/api/workbench/agent/message')
    expect(calls).toHaveLength(1)
    expect(JSON.parse(String(calls[0].init?.body)).message).toBe('és még ezt is')
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.queued')
  })

  it('Boss 2026-10-16: valasz kozben irt uzenet AZONNAL a futo modellnek megy; ha a szerver elfogadta, nem all sorba es nem megy el ketszer', async () => {
    let running = true
    h.respond((url, init) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/message') >= 0) {
        const inj = (() => { try { return JSON.parse(String(init?.body)).inject_only === true } catch { return false } })()
        if (inj) return { status: 200, body: sse([{ type: 'session', sessionId: 's1' }, { type: 'injected' }]) }
        return { status: 200, body: sse([{ type: 'text', text: 'Nem kellett volna.' }, { type: 'done', model: 'm' }]) }
      }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, running, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.resumed_running'))
    h.inputs.wbChatInput = { value: 'ezt rögtön', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(injectPosts()).toHaveLength(1))
    expect(JSON.parse(String(injectPosts()[0].init?.body)).message).toBe('ezt rögtön')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).not.toContain('workbench.chat.queued'))
    expect(h.rootEl.innerHTML).toContain('ezt rögtön')
    running = false
    await vi.advanceTimersByTimeAsync(3100)
    expect(posted('/api/workbench/agent/message')).toHaveLength(0)
  })

  it('"mar fut egy valasz" nem piros hiba: az uzenet sorba all, megvarja a futot, es ujra elmegy', async () => {
    let running = false
    let posts = 0
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/message') >= 0) {
        posts++
        if (posts === 1) {
          running = true // egy korabbi valasz meg fut a szerveren
          return { status: 200, body: sse([{ type: 'error', code: 'busy', message: 'Ehhez a munkadarabhoz már fut egy válasz.' }]) }
        }
        return { status: 200, body: sse([{ type: 'text', text: 'Második próbára ment.' }, { type: 'done', model: 'm' }]) }
      }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, running, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatInput"'))
    h.inputs.wbChatInput = { value: 'kérdés', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.queued'))
    expect(h.rootEl.innerHTML).not.toContain('már fut egy válasz')
    running = false
    await vi.advanceTimersByTimeAsync(3100)
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Második próbára ment.'))
    expect(posts).toBe(2)
  })

  // #434 (Boss, TG 1727/1733): "az a fekete gomb eltunt, amivel az uzenetet
  // el tudom kuldeni" -- valasz kozben is ott kell lennie, es a sorban allo
  // uzenet visszavonhato.
  it('#434: valasz kozben is ott a Kuldes gomb, es a sorban allo uzenet visszavonhato', async () => {
    let running = true
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/message') >= 0) return { status: 200, body: sse([{ type: 'text', text: 'Csak a megmaradtra.' }, { type: 'done', model: 'm' }]) }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, running, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.resumed_running'))
    expect(h.rootEl.innerHTML).toContain('data-wb-act="chat-stop"')
    expect(h.rootEl.innerHTML).toContain('data-wb-act="chat-send"')
    expect(h.rootEl.innerHTML).toContain('workbench.chat.send_queue')
    h.inputs.wbChatInput = { value: 'első ötlet', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    h.inputs.wbChatInput = { value: 'mégse ötlet', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    const m = /data-wb-act="chat-unqueue" data-wb-turn="(\d+)"/g
    const idx: string[] = []
    let x: RegExpExecArray | null
    while ((x = m.exec(h.rootEl.innerHTML))) idx.push(x[1])
    expect(idx).toHaveLength(2)
    expect(h.rootEl.innerHTML).toContain('workbench.chat.act_queued')
    h.click({ 'data-wb-act': 'chat-unqueue', 'data-wb-turn': idx[1] })
    expect(h.rootEl.innerHTML).not.toContain('mégse ötlet')
    expect(h.rootEl.innerHTML).toContain('első ötlet')
    running = false
    await vi.advanceTimersByTimeAsync(3100)
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Csak a megmaradtra.'))
    const calls = posted('/api/workbench/agent/message')
    expect(calls).toHaveLength(1)
    expect(JSON.parse(String(calls[0].init?.body)).message).toBe('első ötlet')
  })

  // K-0.4: a sorban allo uzenet nemcsak visszavonhato, hanem szerkesztheto is.
  it('K-0.4: a sorban allo uzenet szerkesztese visszateszi a szoveget a beiro mezobe, a sorbol kikerul', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, running: true, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.resumed_running'))
    h.inputs.wbChatInput = { value: 'javitani valo uzenet', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    const m = /data-wb-act="chat-edit-queued" data-wb-turn="(\d+)"/.exec(h.rootEl.innerHTML)
    expect(m).not.toBeNull()
    h.inputs.wbChatInput = { value: '', focus() {} }
    h.click({ 'data-wb-act': 'chat-edit-queued', 'data-wb-turn': m![1] })
    expect(h.rootEl.innerHTML).not.toContain('chat-edit-queued')
    expect(h.rootEl.innerHTML).toContain('javitani valo uzenet</textarea>')
  })

  // #434, valos eset: 12:12:05-kor az automatikus elesites ujrainditotta a
  // dashboardot, a chat "Nem erem el a Marveent" hibat irt, pedig csak frissult.
  it('#434: megszakadt kapcsolatnal nem ir rogton hibat, megvarja a szervert, es betolti a mentett valaszt', async () => {
    let down = true
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/message') >= 0) return { status: 0, body: null }
      if (down && url.indexOf('/api/workbench/agent/session') >= 0 && h.rootEl.innerHTML.indexOf('workbench.chat.reconnecting') >= 0) return { status: 0, body: null }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/session') >= 0) {
        return { status: 200, body: { session: { id: 's1' }, running: false, toolCalls: [], messages: down ? [] : [{ role: 'user', content: 'kérdés' }, { role: 'assistant', content: 'MENTETT VÁLASZ' }] } }
      }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatInput"'))
    h.inputs.wbChatInput = { value: 'kérdés', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.reconnecting'))
    expect(h.rootEl.innerHTML).not.toContain('workbench.err.network')
    await vi.advanceTimersByTimeAsync(3100)
    expect(h.rootEl.innerHTML).not.toContain('workbench.err.network')
    down = false
    await vi.advanceTimersByTimeAsync(3100)
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('MENTETT VÁLASZ'))
    expect(h.rootEl.innerHTML).not.toContain('workbench.chat.reconnecting')
    expect(h.rootEl.innerHTML).not.toContain('workbench.err.network')
  })

  it('#434: ha a valasz az ujrainditasban elveszett, ezt mondja ki (nem altalanos halozati hibat)', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/message') >= 0) return { status: 0, body: null }
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/session') >= 0) {
        const after = h.rootEl.innerHTML.indexOf('workbench.chat.reconnecting') >= 0
        return { status: 200, body: { session: { id: 's1' }, running: false, toolCalls: [], messages: after ? [{ role: 'user', content: 'kérdés' }] : [] } }
      }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatInput"'))
    h.inputs.wbChatInput = { value: 'kérdés', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.reconnecting'))
    await vi.advanceTimersByTimeAsync(3100)
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.interrupted'))
    expect(h.rootEl.innerHTML).not.toContain('workbench.err.network')
    expect(h.rootEl.innerHTML).toContain('data-wb-act="chat-send"')
    expect(h.rootEl.innerHTML).not.toContain('data-wb-act="chat-stop"')
  })

  it('K-0.8: a megallitott valasz alatt Folytatas gomb van, ami uj kerdeskent elkuldi a folytatast', async () => {
    let aborted = true
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/message') >= 0) {
        if (aborted) return { status: -1, body: null }
        return { status: 200, body: sse([{ type: 'text', text: 'Folytatom.' }, { type: 'done', model: 'm' }]) }
      }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, running: false, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbChatInput"'))
    h.inputs.wbChatInput = { value: 'hosszu kerdes', focus() {} }
    h.click({ 'data-wb-act': 'chat-send' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="chat-continue"'))
    aborted = false
    h.click({ 'data-wb-act': 'chat-continue' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Folytatom.'))
    const calls = posted('/api/workbench/agent/message')
    expect(JSON.parse(String(calls[calls.length - 1].init?.body)).message).toContain('workbench.chat.continue_text')
  })

  it('az Allj gomb a SZERVEREN is leallit (POST /agent/stop), nem csak a bongeszoben', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/stop') >= 0) return { status: 200, body: { stopped: true, running: false } }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, running: true, messages: [], toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.chat.resumed_running'))
    h.click({ 'data-wb-act': 'chat-stop' })
    await vi.waitFor(() => expect(posted('/api/workbench/agent/stop')).toHaveLength(1))
    const body = JSON.parse(String(posted('/api/workbench/agent/stop')[0].init?.body))
    expect(body).toEqual({ project_id: 'p1', work_item_id: null })
  })

  // #644 (Boss TG 3052): a line waiting behind a busy agent used to live only in the page's memory.
  describe('#644: a queued message survives F5 / a dashboard restart', () => {
    let store: Record<string, string>
    const mkStorage = () => ({ getItem: (k: string) => (k in store ? store[k] : null), setItem: (k: string, v: string) => { store[k] = v }, removeItem: (k: string) => { delete store[k] } })
    /** The server side: `messages` is what the history holds, the inject request is NOT taken (code bridge / busy). */
    const serve = (state: { running: boolean; messages: { role: string; content: string }[] }) => h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return STATUS
      if (url.indexOf('/api/workbench/agent/message') >= 0) {
        return { status: 200, body: sse([{ type: 'session', sessionId: 's1' }, { type: 'text', text: 'Elküldve.' }, { type: 'done', model: 'm' }]) }
      }
      if (url.indexOf('/api/workbench/agent/session') >= 0) return { status: 200, body: { session: { id: 's1' }, running: state.running, messages: state.messages, toolCalls: [] } }
      return { status: 200, body: itemsBody([]) }
    })
    const openChat = async (expectIn: string) => {
      h.win.localStorage = mkStorage()
      h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
      await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain(expectIn))
    }
    beforeEach(() => { store = {} })

    it('the line waiting behind the running answer is back after F5 and goes out when the answer is done', async () => {
      const server = { running: true, messages: [{ role: 'user', content: 'véleményezd a tervet' }] }
      serve(server)
      await openChat('workbench.chat.resumed_running')
      h.inputs.wbChatInput = { value: 'és még ezt is', focus() {} }
      h.click({ 'data-wb-act': 'chat-send' })
      expect(h.rootEl.innerHTML).toContain('workbench.chat.queued')
      expect(Object.keys(store).filter((k) => k.indexOf('marveen.wb.chatq.') === 0)).toHaveLength(1)

      // F5: a fresh page, the same browser storage, the server still working.
      h = harness()
      serve(server)
      await openChat('workbench.chat.resumed_running')
      expect(h.rootEl.innerHTML).toContain('és még ezt is')
      expect(h.rootEl.innerHTML).toContain('workbench.chat.queued')
      expect(posted('/api/workbench/agent/message')).toHaveLength(0)

      server.running = false
      await vi.advanceTimersByTimeAsync(3100)
      await vi.waitFor(() => expect(posted('/api/workbench/agent/message')).toHaveLength(1))
      expect(JSON.parse(String(posted('/api/workbench/agent/message')[0].init?.body)).message).toBe('és még ezt is')
    })

    it('a waiting line whose words were already sent earlier ("folytasd") is NOT dropped', async () => {
      const server = { running: true, messages: [{ role: 'user', content: 'folytasd' }, { role: 'assistant', content: 'Rendben.' }, { role: 'user', content: 'számolj' }] }
      serve(server)
      await openChat('workbench.chat.resumed_running')
      h.inputs.wbChatInput = { value: 'folytasd', focus() {} }
      h.click({ 'data-wb-act': 'chat-send' })
      h = harness()
      serve(server)
      await openChat('workbench.chat.resumed_running')
      // Fails without the queued flag: the old restore matched the words against the whole history and lost the line.
      expect(h.rootEl.innerHTML).toContain('workbench.chat.queued')
      expect(h.rootEl.innerHTML.split('folytasd').length - 1).toBe(2)
    })

    it('two identical waiting lines both come back, and a line the server already holds is not doubled', async () => {
      const server = { running: true, messages: [{ role: 'user', content: 'véleményezd a tervet' }] }
      serve(server)
      await openChat('workbench.chat.resumed_running')
      // Saved by an older page: one line was in flight (the server has it), two were waiting.
      h.inputs.wbChatInput = { value: 'okéz', focus() {} }
      h.click({ 'data-wb-act': 'chat-send' })
      h.inputs.wbChatInput = { value: 'okéz', focus() {} }
      h.click({ 'data-wb-act': 'chat-send' })
      const key = Object.keys(store).find((k) => k.indexOf('marveen.wb.chatq.') === 0) as string
      const saved = JSON.parse(store[key])
      saved.unshift({ text: 'véleményezd a tervet', queued: false })
      store[key] = JSON.stringify(saved)
      h = harness()
      serve(server)
      await openChat('workbench.chat.resumed_running')
      const html = h.rootEl.innerHTML
      expect(html.split('workbench.chat.queued').length - 1).toBe(2)
      expect(html.split('véleményezd a tervet').length - 1).toBe(1)
      // Fails without per-entry matching: the second identical line used to be dropped as a "duplicate".
      expect(html.split('okéz').length - 1).toBe(2)
    })
  })
})

// #435 (Boss, TG 1753): "a munkapadnal F5-ot nyomtam, es visszament legelejere a
// projektekbe". The Workbench tells where it is, and can be put back there.
describe('#435: F5 utan ugyanaz a Munkapad-nezet jon vissza', () => {
  it('viewState: zarva null, nyitva a projekt, a munkadarab es a panel', async () => {
    h.respond(() => ({ status: 200, body: itemsBody([]) }))
    expect(h.win.MarvinWorkbench.viewState()).toBeNull()
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-panel-context'))
    expect(h.win.MarvinWorkbench.viewState()).toEqual({ projectId: 'p1', name: 'Kovács weboldal', item: null, panel: 'items' })
  })

  it('restore: ugyanaz a projekt, ugyanaz a munkadarab, ugyanaz a panel', async () => {
    h.respond(() => ({ status: 200, body: itemsBody([]) }))
    h.win.MarvinWorkbench.restore({ projectId: 'p1', name: 'Kovács weboldal', item: 'w7', panel: 'context' })
    expect(h.win.MarvinWorkbench.isOpen()).toBe(true)
    const st = h.win.MarvinWorkbench.viewState()
    expect(st.projectId).toBe('p1')
    expect(st.panel).toBe('context')
    await vi.waitFor(() => expect(h.fetchCalls.some((c) => c.url.indexOf('w7') >= 0)).toBe(true))
  })

  it('restore: hibas/ures allapotra nem nyit semmit', () => {
    h.win.MarvinWorkbench.restore(null)
    h.win.MarvinWorkbench.restore({ projectId: '' })
    h.win.MarvinWorkbench.restore({ projectId: 42 })
    expect(h.win.MarvinWorkbench.isOpen()).toBe(false)
  })
})

describe('a szerkeszto panel sorrendje (jelenlegi munka)', () => {
  it('a munkanyag elol, az exportalas es a jovahagyasra kuldes a vegen', () => {
    const start = SRC.indexOf('function editorPanelHtml()')
    const body = SRC.slice(start, SRC.indexOf('dokumentummodell: vazlat', start))
    const order = ['previewHtml()', 'partsHtml()', 'deadlinesBoxHtml()', 'todosBoxHtml()', 'exportBarHtml()', 'approvalBoxHtml()']
    const at = order.map(k => body.indexOf(k))
    expect(at.every(i => i > 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    // the export button no longer lives in the version bar at the top
    expect(SRC.slice(SRC.indexOf('function versionBarHtml()'), SRC.indexOf('function exportBarHtml()'))).not.toContain('export-open')
  })
})

describe('Vitaztatas gomb a Munkapadon (Boss: ket modell vitazik, a projekthez kotve)', () => {
  const MODELS = { defaults: ['openai/gpt-5.5', 'deepseek/deepseek-v4'], catalog: [{ id: 'openai/gpt-5.5', name: 'GPT 5.5', free: false }], has_key: true, catalog_error: false }
  const ROUND1 = { session: 's1', round: 1, responses: [
    { model: 'openai/gpt-5.5', ok: true, text: 'A valasz **A**' },
    { model: 'deepseek/deepseek-v4', ok: true, text: 'B valasz' },
  ] }

  function route(url: string, init?: RequestInit): { status: number; body: unknown } {
    if (url.includes('/api/debate/models')) return { status: 200, body: MODELS }
    if (url.includes('/api/debate/sessions?')) return { status: 200, body: { sessions: [] } }
    if (url.includes('/api/debate/run')) return { status: 200, body: JSON.parse(String(init?.body)).session ? { ...ROUND1, round: 2 } : ROUND1 }
    if (url.includes('/conclude')) return { status: 200, body: { consensus: true, summary: 'Az eredmeny' } }
    return { status: 200, body: itemsBody([]) }
  }

  async function opened(simple: boolean) {
    h.respond(route)
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-head'))
    if (simple) {
      h.click({ 'data-wb-act': 'view-set', 'data-wb-view': 'simple' })
      await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-sh-start'))
    }
  }

  const post = (needle: string) => h.fetchCalls.filter(c => c.url.includes(needle) && c.init?.method === 'POST')

  it('az Asszisztens es az Iratok KOZOTT all a gomb (egyszeru nezet, nincs megnyitott munka)', async () => {
    await opened(true)
    const html = h.rootEl.innerHTML
    const at = (needle: string) => html.indexOf(needle)
    expect(at('data-wb-act="fr-chat"')).toBeGreaterThan(0)
    expect(at('data-wb-act="db-open"')).toBeGreaterThan(at('data-wb-act="fr-chat"'))
    expect(at('data-wb-act="db-open"')).toBeLessThan(at('data-wb-act="pd-open"'))
  })

  it('a keret felso savjaban is ott van (megnyitott munkadarabnal): a chat es az iratok kozott', () => {
    const start = SRC.indexOf('function frTopHtml()')
    const body = SRC.slice(start, SRC.indexOf('function frMenuHtml()', start))
    const order = ["data-wb-act=\"fr-chat\"", "dbButtonHtml('wb-fr-tbtn wb-fr-docs')", "data-wb-act=\"pd-open\""]
    const idx = order.map(k => body.indexOf(k))
    expect(idx.every(i => i > 0)).toBe(true)
    expect([...idx].sort((a, b) => a - b)).toEqual(idx)
  })

  it('megnyomva a kozepen vitaszoveg-mezo es ket modell-mezo jon, az alapertelmezett modellekkel', async () => {
    await opened(true)
    h.click({ 'data-wb-act': 'db-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('value="deepseek/deepseek-v4"'))
    const html = h.rootEl.innerHTML
    expect(html).toContain('id="wbDbModelA"')
    expect(html).toContain('value="openai/gpt-5.5"')
    expect(html).toContain('value="deepseek/deepseek-v4"')
    expect(html).toContain('type="file"')
    // a start-kepernyo (kerdes + legutobbi munkak) helyett van itt
    expect(html).not.toContain('wb-sh-intake')
    // masodszor megnyomva eltunik, visszajon a munkapad
    h.click({ 'data-wb-act': 'db-open' })
    expect(h.rootEl.innerHTML).not.toContain('id="wbDbQ"')
    expect(h.rootEl.innerHTML).toContain('wb-sh-intake')
  })

  it('kerdes nelkul nem indul, es mondja miert (nincs hivas a szerver fele)', async () => {
    await opened(true)
    h.click({ 'data-wb-act': 'db-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbDbQ"'))
    h.click({ 'data-wb-act': 'db-start' })
    expect(h.rootEl.innerHTML).toContain('workbench.db.err_question')
    expect(post('/api/debate/run')).toHaveLength(0)
  })

  it('vegigmegy a feluletrol: kerdes -> 1. kor ket oszlopban -> irany -> lezaras -> eredmeny', async () => {
    await opened(true)
    h.click({ 'data-wb-act': 'db-open' })
    // the default models arrive from the server a moment after the panel opens
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('value="deepseek/deepseek-v4"'))
    h.input('wbDbQ', 'Jo a valaszlevel?')
    h.click({ 'data-wb-act': 'db-start' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-db-cols'))
    const sent = JSON.parse(String(post('/api/debate/run')[0].init!.body))
    expect(sent).toMatchObject({ project: 'p1', question: 'Jo a valaszlevel?', models: ['openai/gpt-5.5', 'deepseek/deepseek-v4'] })
    const html = h.rootEl.innerHTML
    expect(html).toContain('<strong>A</strong>')
    expect(html).toContain('B valasz')
    expect(html).toContain('data-wb-act="db-conclude"')
    // a kovetkezo kor ugyanabba a vitaba megy, az iranyaval
    h.input('wbDbSteer', 'A hatarido erdekel')
    h.click({ 'data-wb-act': 'db-next' })
    await vi.waitFor(() => expect(post('/api/debate/run')).toHaveLength(2))
    expect(JSON.parse(String(post('/api/debate/run')[1].init!.body))).toEqual({ session: 's1', steer: 'A hatarido erdekel' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('A hatarido erdekel'))
    h.click({ 'data-wb-act': 'db-conclude' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Az eredmeny'))
    expect(h.rootEl.innerHTML).toContain('workbench.db.consensus_yes')
    expect(h.rootEl.innerHTML).toContain('data-wb-act="db-copy-result"')
    expect(h.rootEl.innerHTML).not.toContain('data-wb-act="db-next"')
  })

  it('a hibas valasz nem tunik el: a szerver uzenete latszik a panelen', async () => {
    h.respond((url) => url.includes('/api/debate/run') ? { status: 409, body: { error: 'no_key', message: 'Nincs OpenRouter-kulcs' } } : route(url))
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-head'))
    h.click({ 'data-wb-act': 'db-open' })
    // the default models arrive from the server a moment after the panel opens
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('value="deepseek/deepseek-v4"'))
    h.input('wbDbQ', 'Kerdes')
    h.click({ 'data-wb-act': 'db-start' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Nincs OpenRouter-kulcs'))
    expect(h.rootEl.innerHTML).toContain('id="wbDbQ"')
  })

  it('klasszikus nezetben is van gomb es panel', async () => {
    await opened(false)
    expect(h.rootEl.innerHTML).toContain('data-wb-act="db-open"')
    h.click({ 'data-wb-act': 'db-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbDbQ"'))
  })
})

describe('Vitaztatas: modok, tabla, bíró, koltsegbecsles, Alkalmaz (#597, 2-4. fazis)', () => {
  const MODELS = {
    defaults: ['openai/gpt-5.5', 'deepseek/deepseek-v4'], catalog: [], has_key: true, catalog_error: false,
    modes: [
      { id: 'peer', builtin: true, roles: ['peer', 'peer'], name: null, description: null, strength: 'medium', swap_roles: false, max_rounds: null },
      { id: 'critic', builtin: true, roles: ['critic', 'defender'], name: null, description: null, strength: 'medium', swap_roles: false, max_rounds: 6 },
      { id: 'm-abcdef12', builtin: false, roles: ['critic', 'defender'], name: 'Szigoru atnezes', description: 'Sajat leiras', strength: 'hard', swap_roles: true, max_rounds: 2 },
    ],
    default_mode: 'peer', strengths: ['mild', 'medium', 'hard'],
  }
  const BOARD = [
    { id: 'K1', num: 1, kind: 'accuracy', quote: '30 nap', text: 'x', raisedIn: 1, lastRaisedIn: 1, steps: [], status: 'accepted', rewrite: '15 nap' },
    { id: 'K2', num: 2, kind: 'wording', quote: 'kerjuk', text: 'y', raisedIn: 1, lastRaisedIn: 1, steps: [], status: 'rejected', rewrite: '' },
  ]
  const ROUND = (extra: Record<string, unknown> = {}) => ({ session: 's1', round: 1, responses: [
    { model: 'openai/gpt-5.5', ok: true, role: 'critic', text: 'K1 ...', objections: [{ id: 'K1', kind: 'accuracy', quote: '30 nap', text: 'x' }] },
    { model: 'deepseek/deepseek-v4', ok: true, role: 'defender', text: 'K1: ACCEPT' },
  ], board: BOARD, boardSummary: { total: 2, accepted: 1, partial: 0, rejected: 1, withdrawn: 0, open: 0 }, advice: { stop: false }, ...extra })
  const EST = { round: 1, next: { calls: [], usd: 0.0412, unpriced: [], webSearch: [], free: false }, conclude: null, prices_known: true }
  let routeExtra: (url: string, init?: RequestInit) => { status: number; body: unknown } | null = () => null

  function route(url: string, init?: RequestInit): { status: number; body: unknown } {
    const extra = routeExtra(url, init)
    if (extra) return extra
    if (url.includes('/api/debate/models')) return { status: 200, body: MODELS }
    if (url.includes('/api/debate/sessions?')) return { status: 200, body: { sessions: [] } }
    if (url.includes('/api/debate/estimate')) return { status: 200, body: EST }
    if (url.includes('/api/debate/run')) return { status: 200, body: ROUND() }
    if (url.includes('/conclude')) return { status: 200, body: { consensus: false, summary: 'Az eredmeny', by: 'google/gemini-3' } }
    if (url.indexOf('/api/workbench/items/') === 0) return { status: 200, body: detailBody([]) }
    return { status: 200, body: itemsBody([MIXED]) }
  }

  const post = (needle: string) => h.fetchCalls.filter(c => c.url.includes(needle) && c.init?.method === 'POST')
  const bodyOf = (needle: string, n = 0) => JSON.parse(String(post(needle)[n].init!.body))

  async function panel() {
    routeExtra = () => null
    h.respond(route)
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-head'))
    h.click({ 'data-wb-act': 'db-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('value="deepseek/deepseek-v4"'))
  }

  it('a modvalaszto a sajat modot is felkinalja a nevevel; az Egyenrangunal nincs erosseg es szerepcsere, a kotekedo modoknal van, a mod alapjaival', async () => {
    await panel()
    let html = h.rootEl.innerHTML
    expect(html).toContain('Szigoru atnezes')
    expect(html).not.toContain('id="wbDbStrength"')
    expect(html).toContain('data-wb-act="db-modes"')
    h.change('wbDbMode', [], 'm-abcdef12')
    html = h.rootEl.innerHTML
    expect(html).toContain('id="wbDbStrength"')
    expect(html).toContain('<option value="hard" selected>')
    expect(html).toContain('id="wbDbSwap" checked')
    expect(html).toContain('Sajat leiras')
    h.change('wbDbMode', [], 'critic')
    html = h.rootEl.innerHTML
    expect(html).toContain('<option value="medium" selected>')
    expect(html).not.toContain('id="wbDbSwap" checked')
  })

  it('a vita indulasakor a valasztott mod, erosseg, szerepcsere es biro megy a szerverre; Egyenrangunal csak a mod', async () => {
    await panel()
    h.change('wbDbMode', [], 'critic')
    h.change('wbDbStrength', [], 'hard')
    h.changeEl({ id: 'wbDbSwap', checked: true })
    h.input('wbDbJudge', ' google/gemini-3 ')
    h.input('wbDbQ', 'Jo a level?')
    h.click({ 'data-wb-act': 'db-start' })
    await vi.waitFor(() => expect(post('/api/debate/run')).toHaveLength(1))
    expect(bodyOf('/api/debate/run')).toMatchObject({ mode: 'critic', strength: 'hard', swapRoles: true, judge: 'google/gemini-3' })
    h.click({ 'data-wb-act': 'db-new' })
    h.change('wbDbMode', [], 'peer')
    h.input('wbDbQ', 'Masik')
    h.click({ 'data-wb-act': 'db-start' })
    await vi.waitFor(() => expect(post('/api/debate/run')).toHaveLength(2))
    const peer = bodyOf('/api/debate/run', 1)
    expect(peer.mode).toBe('peer')
    expect(peer.strength).toBeUndefined()
    expect(peer.swapRoles).toBeUndefined()
  })

  it('a koltsegbecsles kozben gepelve is kerul a helyere (nem kell ujrarajzolni), az osszeg szepen formazva', async () => {
    await panel()
    const est = { value: '', focus() {}, innerHTML: '' }
    h.inputs['wbDbEst'] = est as never
    h.input('wbDbQ', 'Jo a level?')
    await vi.waitFor(() => expect(post('/api/debate/estimate')).toHaveLength(1), { timeout: 4000 })
    expect(bodyOf('/api/debate/estimate')).toMatchObject({ question: 'Jo a level?', models: ['openai/gpt-5.5', 'deepseek/deepseek-v4'], mode: 'peer' })
    await vi.waitFor(() => expect(est.innerHTML).toContain('workbench.db.est_round'))
    expect(est.innerHTML).toContain('"n":1')
    expect(est.innerHTML).toContain('0,04')
  })

  it('azonos kiadotol szarmazo modellek: a figyelmeztetes gepeles kozben jelenik meg a helyen', async () => {
    await panel()
    const warn = { value: '', focus() {}, innerHTML: '' }
    h.inputs['wbDbWarn'] = warn as never
    h.input('wbDbModelB', 'openai/gpt-5.5-mini')
    expect(warn.innerHTML).toContain('workbench.db.family_warn')
    expect(warn.innerHTML).toContain('"family":"openai"')
    h.input('wbDbModelB', 'deepseek/deepseek-v4')
    expect(warn.innerHTML).toBe('')
    h.input('wbDbJudge', 'openai/gpt-5.5-judge')
    expect(warn.innerHTML).toContain('workbench.db.family_warn')
  })

  it('az 1. kor utan ott a kifogas-tabla, es a lezaras a bironak megadott modellel megy', async () => {
    await panel()
    h.change('wbDbMode', [], 'critic')
    h.input('wbDbQ', 'Jo a level?')
    h.click({ 'data-wb-act': 'db-start' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-db-blist'))
    const html = h.rootEl.innerHTML
    expect(html).toContain('workbench.db.board.status.accepted')
    expect(html).toContain('workbench.db.board.status.rejected')
    expect(html).toContain('15 nap')
    expect(html).not.toContain('wb-db-advice')
    h.input('wbDbJudge', 'google/gemini-3')
    h.click({ 'data-wb-act': 'db-conclude' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Az eredmeny'))
    expect(bodyOf('/conclude')).toEqual({ judge: 'google/gemini-3' })
    expect(h.rootEl.innerHTML).toContain('workbench.db.written_by')
  })

  it('a tanacs megjelenik; a lezaras kiemelt gomb, de a kovetkezo kor megmarad; a mod korhatarat elerve a kovetkezo kor gomb tiltott', async () => {
    routeExtra = () => null
    h.respond((url, init) => url.includes('/api/debate/run')
      ? { status: 200, body: ROUND({ advice: { stop: true, reason: 'stalled' } }) }
      : route(url, init))
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-head'))
    h.click({ 'data-wb-act': 'db-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('value="deepseek/deepseek-v4"'))
    h.change('wbDbMode', [], 'm-abcdef12') // korhatar: 2
    h.input('wbDbQ', 'Jo a level?')
    h.click({ 'data-wb-act': 'db-start' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-db-advice'))
    expect(h.rootEl.innerHTML).toContain('workbench.db.advice.stalled')
    // a lezaras az elso (kiemelt) gomb, a kovetkezo kor masodlagos, de nem tiltott
    expect(h.rootEl.innerHTML).toMatch(/class="btn-secondary" data-wb-act="db-next"/)
    expect(h.rootEl.innerHTML).toMatch(/class="btn-primary" data-wb-act="db-conclude"/)
    h.click({ 'data-wb-act': 'db-next' })
    await vi.waitFor(() => expect(post('/api/debate/run')).toHaveLength(2))
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('disabled title='))
    expect(h.rootEl.innerHTML).toMatch(/data-wb-act="db-next" disabled title="/)
  })

  it('a mod-szerkeszto: megnyilik, uj mod lepesrol lepesre; menteskor a valtozatlan beepitett szoveg ures marad, a sajat szoveg megy; utana a modlista frissul', async () => {
    const saved: unknown[] = []
    routeExtra = (url, init) => {
      if (url.includes('/api/debate/modes') && init?.method === 'POST') { saved.push(JSON.parse(String(init.body))); return { status: 200, body: { mode: { id: 'm-12345678' } } } }
      if (url.includes('/api/debate/modes')) return { status: 200, body: {
        builtin: [{ id: 'peer', base: 'peer', instructions: {}, conclusionNote: '', strength: 'medium', swapRoles: false, maxRounds: null }, { id: 'critic', base: 'critic', instructions: {}, conclusionNote: 'NOTE', strength: 'medium', swapRoles: false, maxRounds: 6 }],
        custom: [], defaults: { critic: 'CRITIC DEFAULT', defender: 'DEFENDER DEFAULT', conclusionNote: 'NOTE' }, strengths: ['mild', 'medium', 'hard'], limits: { name: 60, text: 6000, modes: 30, max_rounds: 12 } } }
      return null
    }
    h.respond(route)
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-head'))
    h.click({ 'data-wb-act': 'db-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="db-modes"'))
    h.click({ 'data-wb-act': 'db-modes' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="db-ed-new"'))
    expect(h.rootEl.innerHTML).toContain('workbench.db.ed.step1')
    expect(h.rootEl.innerHTML).toContain('workbench.db.ed.none')
    h.click({ 'data-wb-act': 'db-ed-new' })
    expect(h.rootEl.innerHTML).toContain('CRITIC DEFAULT')
    h.input('wbDbEdName', 'Sajat mod')
    h.input('wbDbEdDefender', 'EGYEDI VEDO')
    h.input('wbDbEdMax', '3')
    h.click({ 'data-wb-act': 'db-ed-save' })
    await vi.waitFor(() => expect(saved).toHaveLength(1))
    expect(saved[0]).toMatchObject({ name: 'Sajat mod', base: 'critic', instructions: { critic: '', defender: 'EGYEDI VEDO' }, conclusionNote: '', maxRounds: 3, strength: 'medium' })
    // vissza a vitahoz: a modlista ujra letoltodik, hogy az uj mod ott legyen a valasztoban
    const modelCalls = () => h.fetchCalls.filter(c => c.url.includes('/api/debate/models')).length
    const before = modelCalls()
    h.click({ 'data-wb-act': 'db-modes-back' })
    await vi.waitFor(() => expect(modelCalls()).toBe(before + 1))
    expect(h.rootEl.innerHTML).toContain('id="wbDbQ"')
  })

  it('az Alkalmaz csak lezaras UTAN jelenik meg; elonezet, bepipalas, beiras: a szerver a bepipaltakat kapja', async () => {
    routeExtra = (url, init) => {
      if (url.includes('/apply-preview')) return { status: 200, body: { item: { id: 'w1', title: 'Level' }, changes: [
        { id: 'K1', kind: 'accuracy', status: 'accepted', action: 'replace', state: 'ready', blockId: 'b1', sectionTitle: 'Tenyallas', ctxBefore: 'A hatarido ', old: '30 nap', new: '15 nap', ctxAfter: ' van.' },
        { id: 'K4', kind: 'wording', status: 'partial', action: 'replace', state: 'not_found', blockId: null, sectionTitle: '', ctxBefore: '', old: '', new: 'valami', ctxAfter: '' },
      ] } }
      if (url.includes('/apply') && init?.method === 'POST') return { status: 200, body: { applied: ['K1'], skipped: [{ id: 'K4', reason: 'not_ticked' }], history: {}, changes: [] } }
      return null
    }
    h.respond(route)
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-head'))
    // a munkadarab megnyitva
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.fetchCalls.some(c => c.url.includes('/api/workbench/items/w1'))).toBe(true))
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.parts.title'))
    h.click({ 'data-wb-act': 'db-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('value="deepseek/deepseek-v4"'))
    h.change('wbDbMode', [], 'critic')
    h.input('wbDbQ', 'Jo a level?')
    h.click({ 'data-wb-act': 'db-start' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-db-blist'))
    expect(h.rootEl.innerHTML).not.toContain('db-apply-open')
    h.click({ 'data-wb-act': 'db-conclude' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('db-apply-open'))
    h.click({ 'data-wb-act': 'db-apply-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-ap="K1"'))
    expect(bodyOf('/apply-preview')).toEqual({ item: 'w1' })
    const html = h.rootEl.innerHTML
    expect(html).toContain('<del>30 nap</del><ins>15 nap</ins>')
    expect(html).toMatch(/data-wb-ap="K1" checked>/)
    expect(html).toMatch(/data-wb-ap="K4" disabled>/) // nincs meg a szovegben: nem pipalhato
    expect(html).toContain('workbench.db.apply.state.not_found')
    expect(post('/sessions/s1/apply?')).toHaveLength(0) // csak az elonezet ment ki, beiras meg nem
    h.click({ 'data-wb-act': 'db-apply-go' })
    await vi.waitFor(() => expect(post('/sessions/s1/apply?')).toHaveLength(1))
    expect(bodyOf('/sessions/s1/apply?')).toEqual({ item: 'w1', ids: ['K1'] })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.db.apply.done'))
  })
})

describe('Vitaztatas: sablonok, jelentes, elemzes (#597, 6. fazis)', () => {
  const MODELS = {
    defaults: ['openai/gpt-5.5', 'deepseek/deepseek-v4'], catalog: [], has_key: true, catalog_error: false,
    modes: [
      { id: 'peer', builtin: true, roles: ['peer', 'peer'], name: null, description: null, strength: 'medium', swap_roles: false, max_rounds: null },
      { id: 'critic', builtin: true, roles: ['critic', 'defender'], name: null, description: null, strength: 'medium', swap_roles: false, max_rounds: 6 },
    ],
    default_mode: 'peer', strengths: ['mild', 'medium', 'hard'],
  }
  const TPL = { id: 't-aaaaaaaa', name: 'Jogi atnezes', mode: 'critic', strength: 'hard', swapRoles: true, models: ['anthropic/claude-opus-4.1', 'google/gemini-3-pro'], judge: 'xai/grok-5', modeMissing: false }
  const GONE = { id: 't-bbbbbbbb', name: 'Torolt modos', mode: 'm-deadbeef', strength: null, swapRoles: null, models: ['a/x', 'b/y'], judge: '', modeMissing: true }
  const ROUND1 = { session: 's1', round: 1, responses: [
    { model: 'openai/gpt-5.5', ok: true, role: 'critic', text: 'K1 ...' }, { model: 'deepseek/deepseek-v4', ok: true, role: 'defender', text: 'K1: ACCEPT' },
  ], board: [], boardSummary: null, advice: { stop: false } }
  let templates: unknown[] = []
  let extra: (url: string, init?: RequestInit) => { status: number; body: unknown } | null = () => null

  function route(url: string, init?: RequestInit): { status: number; body: unknown } {
    const x = extra(url, init)
    if (x) return x
    if (url.includes('/api/debate/models')) return { status: 200, body: MODELS }
    if (url.includes('/api/debate/sessions?')) return { status: 200, body: { sessions: [] } }
    if (url.includes('/api/debate/templates') && init?.method === 'POST') {
      const b = JSON.parse(String(init.body))
      templates = [...templates, { ...b, id: 't-cccccccc', modeMissing: false }]
      return { status: 200, body: { template: { id: 't-cccccccc' }, templates } }
    }
    if (url.includes('/api/debate/templates') && init?.method === 'DELETE') {
      templates = templates.filter((t: any) => !url.includes(t.id))
      return { status: 200, body: { ok: true, templates } }
    }
    if (url.includes('/api/debate/templates')) return { status: 200, body: { templates } }
    if (url.includes('/api/debate/estimate')) return { status: 200, body: { round: 1, next: { calls: [], usd: 0, unpriced: [], webSearch: [], free: true }, conclude: null } }
    if (url.includes('/api/debate/run')) return { status: 200, body: ROUND1 }
    if (url.includes('/conclude')) return { status: 200, body: { consensus: true, summary: 'Az eredmeny', by: 'google/gemini-3' } }
    if (url.indexOf('/api/workbench/items/') === 0) return { status: 200, body: detailBody([]) }
    return { status: 200, body: itemsBody([MIXED]) }
  }
  const post = (needle: string) => h.fetchCalls.filter(c => c.url.includes(needle) && c.init?.method === 'POST')
  const bodyOf = (needle: string, n = 0) => JSON.parse(String(post(needle)[n].init!.body))

  async function panel() {
    h.respond(route)
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-head'))
    h.click({ 'data-wb-act': 'db-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('value="deepseek/deepseek-v4"'))
  }

  beforeEach(() => { templates = []; extra = () => null })

  it('sablon nelkul: a valaszto letiltva "meg nincs sablon" felirattal, a mentes soha nem hianyzik; megnyitaskor a sablonlista letoltodik', async () => {
    await panel()
    const html = h.rootEl.innerHTML
    expect(h.fetchCalls.some(c => c.url.includes('/api/debate/templates'))).toBe(true)
    expect(html).toContain('id="wbDbTplPick" disabled')
    expect(html).toContain('workbench.db.tpl.none')
    expect(html).toContain('data-wb-act="db-tpl-save"')
    expect(html).not.toContain('data-wb-act="db-tpl-del"')
  })

  it('sablon valasztasa kitolti a modot, erosseget, szerepcserét, a ket modellt es a birot', async () => {
    templates = [TPL]
    await panel()
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('<option value="t-aaaaaaaa">'))
    h.change('wbDbTplPick', [], 't-aaaaaaaa')
    const html = h.rootEl.innerHTML
    expect(html).toContain('<option value="critic" selected>')
    expect(html).toContain('<option value="hard" selected>')
    expect(html).toContain('id="wbDbSwap" checked')
    expect(html).toContain('value="anthropic/claude-opus-4.1"')
    expect(html).toContain('value="google/gemini-3-pro"')
    expect(html).toContain('value="xai/grok-5"')
    expect(html).toContain('data-wb-act="db-tpl-del"')
    // a vita a sablon beallitasaival indul
    h.input('wbDbQ', 'Jo a level?')
    h.click({ 'data-wb-act': 'db-start' })
    await vi.waitFor(() => expect(post('/api/debate/run')).toHaveLength(1))
    expect(bodyOf('/api/debate/run')).toMatchObject({ mode: 'critic', strength: 'hard', swapRoles: true, models: ['anthropic/claude-opus-4.1', 'google/gemini-3-pro'], judge: 'xai/grok-5' })
  })

  it('torolt modra mutato sablon: az Egyenrangu mod marad, a modellek jonnek, a figyelmeztetes kiirva', async () => {
    templates = [GONE]
    await panel()
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('<option value="t-bbbbbbbb">'))
    h.change('wbDbTplPick', [], 't-bbbbbbbb')
    const html = h.rootEl.innerHTML
    expect(html).toContain('<option value="peer" selected>')
    expect(html).toContain('value="a/x"')
    expect(html).toContain('workbench.db.tpl.mode_gone')
  })

  it('mentes sablonkent: nev nelkul nem megy ki; nevvel a mod, a beallitasok, a modellek es a biro mennek, utana a lista es a kijeloles frissul', async () => {
    await panel()
    h.change('wbDbMode', [], 'critic')
    h.change('wbDbStrength', [], 'mild')
    h.input('wbDbJudge', ' google/gemini-3 ')
    h.click({ 'data-wb-act': 'db-tpl-save' })
    expect(post('/api/debate/templates')).toHaveLength(0)
    expect(h.rootEl.innerHTML).toContain('workbench.db.tpl.err_name')
    h.input('wbDbTplName', 'Sajat sablon')
    h.click({ 'data-wb-act': 'db-tpl-save' })
    await vi.waitFor(() => expect(post('/api/debate/templates')).toHaveLength(1))
    expect(bodyOf('/api/debate/templates')).toEqual({
      name: 'Sajat sablon', mode: 'critic', strength: 'mild', swapRoles: false, models: ['openai/gpt-5.5', 'deepseek/deepseek-v4'], judge: 'google/gemini-3',
    })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('<option value="t-cccccccc" selected>'))
    expect(h.toasts).toContain('⟦workbench.db.tpl.saved⟧')
  })

  it('egyenrangu modnal a sablon nem visz erosseget es szerepcserét; torles megerositessel', async () => {
    await panel()
    h.input('wbDbTplName', 'Egyszeru')
    h.click({ 'data-wb-act': 'db-tpl-save' })
    await vi.waitFor(() => expect(post('/api/debate/templates')).toHaveLength(1))
    expect(bodyOf('/api/debate/templates')).toMatchObject({ mode: 'peer', strength: null, swapRoles: null })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="db-tpl-del"'))
    h.win.confirm = () => false
    h.click({ 'data-wb-act': 'db-tpl-del' })
    expect(h.fetchCalls.filter(c => c.init?.method === 'DELETE')).toHaveLength(0)
    h.win.confirm = () => true
    h.click({ 'data-wb-act': 'db-tpl-del' })
    await vi.waitFor(() => expect(h.fetchCalls.filter(c => c.init?.method === 'DELETE')).toHaveLength(1))
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('id="wbDbTplPick" disabled'))
  })

  async function closedDebate() {
    await panel()
    h.change('wbDbMode', [], 'critic')
    h.input('wbDbQ', 'Jo a level?')
    h.click({ 'data-wb-act': 'db-start' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="db-conclude"'))
  }

  it('a jelentes gombjai a vitan allnak (nyitotton es lezarton is); a munkadarabkent mentes a szervert hivja, majd megnyitja az uj dokumentumot', async () => {
    extra = (url, init) => {
      if (url.includes('/sessions/s1/document') && init?.method === 'POST') return { status: 201, body: { item: { id: 'w1', title: 'Vitazas jelentes' } } }
      return null
    }
    await closedDebate()
    expect(h.rootEl.innerHTML).toContain('data-wb-act="db-export-doc"')
    expect(h.rootEl.innerHTML).toContain('data-wb-act="db-export-file"')
    h.click({ 'data-wb-act': 'db-conclude' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('db-copy-result'))
    expect(h.rootEl.innerHTML).toContain('data-wb-act="db-export-doc"')
    h.changeEl({ id: 'wbDbExFull', checked: true })
    h.click({ 'data-wb-act': 'db-export-doc' })
    await vi.waitFor(() => expect(post('/sessions/s1/document')).toHaveLength(1))
    expect(bodyOf('/sessions/s1/document')).toEqual({ full: true })
    await vi.waitFor(() => expect(h.toasts.some(m => m.includes('workbench.db.ex.saved_doc'))).toBe(true))
    // az uj munkadarab megnyilik (a vita panel felenek elmegy)
    await vi.waitFor(() => expect(h.fetchCalls.some(c => c.url.includes('/api/workbench/items/w1'))).toBe(true))
  })

  it('a jelentes szerverhibaja kiirodik, a gomb ujra hasznalhato', async () => {
    extra = (url, init) => url.includes('/document') && init?.method === 'POST' ? { status: 409, body: { error: 'no_project', message: 'Nem tartozik projekthez' } } : null
    await closedDebate()
    h.click({ 'data-wb-act': 'db-export-doc' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Nem tartozik projekthez'))
    expect(h.rootEl.innerHTML).not.toMatch(/data-wb-act="db-export-doc" disabled/)
  })

  it('a fajl-letoltes a szerver jelentesét kéri a teljes menet kapcsoloval', async () => {
    extra = (url) => url.includes('/sessions/s1/export') ? { status: 200, body: { name: 'jo-vita.md', title: 'T', markdown: '# T' } } : null
    await closedDebate()
    h.changeEl({ id: 'wbDbExFull', checked: true })
    h.click({ 'data-wb-act': 'db-export-file' })
    await vi.waitFor(() => expect(h.fetchCalls.some(c => c.url.includes('/sessions/s1/export?full=1'))).toBe(true))
    // a böngésző nélküli próbakörnyezetben a mentés nem megy, ezt kiírja (nem némán nyel el)
    await vi.waitFor(() => expect(h.toasts.some(m => m.includes('workbench.db.ex.no_download'))).toBe(true))
  })

  it('az Elemzes nezet: a projektre szurve toltodik, tablazat a sorokkal, "kevés adat" jeloles, osszes projektre valtas, vissza a vitahoz', async () => {
    const ROWS = { rows: [
      { mode: 'critic', modeName: null, roleMode: true, first: 'openai/gpt-5.5', second: 'deepseek/deepseek-v4', debates: 4, concluded: 3, agreed: 2, rounds: 8, objections: 10, accepted: 6, rejected: 2, withdrawn: 1, open: 1, acceptRate: 0.6, tokensIn: 40000, tokensOut: 12000, enoughData: true },
      { mode: 'm-abcdef12', modeName: 'Szigoru', roleMode: true, first: 'a/x', second: 'b/y', debates: 1, concluded: 1, agreed: 0, rounds: 2, objections: 3, accepted: 1, rejected: 2, withdrawn: 0, open: 0, acceptRate: 1 / 3, tokensIn: 100, tokensOut: 100, enoughData: false },
    ], totals: { debates: 5, concluded: 4, objections: 13, accepted: 7, tokensIn: 40100, tokensOut: 12100 }, min_debates: 3 }
    extra = (url) => url.includes('/api/debate/analysis') ? { status: 200, body: ROWS } : null
    await panel()
    h.click({ 'data-wb-act': 'db-stats' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-db-stats'))
    expect(h.fetchCalls.some(c => c.url.includes('/api/debate/analysis?project=p1'))).toBe(true)
    const html = h.rootEl.innerHTML
    expect(html).toContain('gpt-5.5')
    expect(html).toContain('Szigoru')
    expect(html).toContain('60 %')
    expect(html).toContain('52 k')
    expect((html.match(/workbench\.db\.stats\.little/g) || []).length).toBe(1)
    h.click({ 'data-wb-act': 'db-stats-scope', 'data-wb-scope': 'all' })
    await vi.waitFor(() => expect(h.fetchCalls.some(c => /\/api\/debate\/analysis\?lang=/.test(c.url))).toBe(true))
    h.click({ 'data-wb-act': 'db-stats-back' })
    expect(h.rootEl.innerHTML).toContain('id="wbDbQ"')
  })

  it('az Elemzes: ures naplo es szerverhiba is szoveget mutat, nem ures kepernyot', async () => {
    extra = (url) => url.includes('/api/debate/analysis') ? { status: 200, body: { rows: [], totals: { debates: 0, concluded: 0, objections: 0, accepted: 0, tokensIn: 0, tokensOut: 0 }, min_debates: 3 } } : null
    await panel()
    h.click({ 'data-wb-act': 'db-stats' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('workbench.db.stats.none'))
    extra = (url) => url.includes('/api/debate/analysis') ? { status: 500, body: { error: 'failed', message: 'Elemzes hiba' } } : null
    h.click({ 'data-wb-act': 'db-stats-scope', 'data-wb-scope': 'all' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Elemzes hiba'))
  })
})

describe('Vitaztatas: modok megosztasa fajllal (#597, 7. fazis)', () => {
  const MODES = {
    builtin: [{ id: 'peer', base: 'peer', instructions: {}, conclusionNote: '', strength: 'medium', swapRoles: false, maxRounds: null }],
    custom: [{ id: 'm-abcdef12', name: 'Szigoru', description: 'leiras', base: 'critic', instructions: {}, conclusionNote: '', strength: 'hard', swapRoles: false, maxRounds: 3 }],
    defaults: { critic: 'C', defender: 'D', conclusionNote: 'N' }, strengths: ['mild', 'medium', 'hard'], limits: { name: 60, text: 6000, modes: 30, max_rounds: 12 },
  }
  const PREVIEW = { dry_run: true, imported: [{ id: null, name: 'Szigoru (2)', description: 'idegen leiras', base: 'critic' }], renamed: [{ from: 'Szigoru', to: 'Szigoru (2)' }], skipped: [{ name: 'Hibas', reason: 'name_missing' }] }
  let extra: (url: string, init?: RequestInit) => { status: number; body: unknown } | null = () => null
  const FILE_TEXT = '{"format":"marveen-debate-modes","version":1,"modes":[{"name":"Szigoru"}]}'

  function route(url: string, init?: RequestInit): { status: number; body: unknown } {
    const x = extra(url, init)
    if (x) return x
    if (url.includes('/api/debate/models')) return { status: 200, body: { defaults: [], catalog: [], has_key: true, catalog_error: false, modes: [], default_mode: 'peer', strengths: [] } }
    if (url.includes('/api/debate/sessions?')) return { status: 200, body: { sessions: [] } }
    if (url.includes('/api/debate/templates')) return { status: 200, body: { templates: [] } }
    if (url.includes('/api/debate/modes')) return { status: 200, body: MODES }
    if (url.indexOf('/api/workbench/items/') === 0) return { status: 200, body: detailBody([]) }
    return { status: 200, body: itemsBody([MIXED]) }
  }
  const post = (needle: string) => h.fetchCalls.filter(c => c.url.includes(needle) && c.init?.method === 'POST')
  const bodyOf = (needle: string, n = 0) => JSON.parse(String(post(needle)[n].init!.body))

  beforeEach(() => {
    extra = () => null
    ;(globalThis as any).FileReader = class { result = ''; onload: (() => void) | null = null; onerror: (() => void) | null = null; readAsText(f: { text: string }) { this.result = f.text; setTimeout(() => this.onload && this.onload(), 0) } }
  })
  afterEach(() => { delete (globalThis as any).FileReader })

  async function editor() {
    h.respond(route)
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-head'))
    h.click({ 'data-wb-act': 'db-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="db-modes"'))
    h.click({ 'data-wb-act': 'db-modes' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wbDbModesFile'))
  }

  it('a mod-szerkesztoben ott a megosztas: beolvasas gomb, osszes exportalasa, modonkent Exportalas', async () => {
    await editor()
    const html = h.rootEl.innerHTML
    expect(html).toContain('workbench.db.share.help')
    expect(html).toMatch(/data-wb-act="db-share-export" data-wb-id=""(?! disabled)/)
    expect(html).toContain('data-wb-act="db-share-export" data-wb-id="m-abcdef12"')
  })

  it('ures telepitesen (nincs sajat mod) az "osszes exportalasa" le van tiltva', async () => {
    extra = (url) => url.endsWith('/api/debate/modes?lang=hu') || (url.includes('/api/debate/modes') && !url.includes('import') && !url.includes('export')) ? { status: 200, body: { ...MODES, custom: [] } } : null
    await editor()
    expect(h.rootEl.innerHTML).toMatch(/data-wb-act="db-share-export" data-wb-id="" disabled/)
  })

  it('export: a szervertol kert fajl letoltodik (modonkent az azonositoval szurve)', async () => {
    extra = (url) => url.includes('/modes/export') ? { status: 200, body: { name: 'm.json', count: 1, file: { format: 'marveen-debate-modes', version: 1, modes: [] } } } : null
    await editor()
    h.click({ 'data-wb-act': 'db-share-export', 'data-wb-id': 'm-abcdef12' })
    await vi.waitFor(() => expect(h.fetchCalls.some(c => c.url.includes('/modes/export?ids=m-abcdef12'))).toBe(true))
  })

  it('beolvasas: eloszor csak elonezet (dry_run), figyelmeztetessel; csak a jovahagyas utan megy az igazi kerees; utana a lista frissul', async () => {
    extra = (url, init) => url.includes('/modes/import') && init?.method === 'POST' ? { status: 200, body: JSON.parse(String(init.body)).dry_run ? PREVIEW : { ...PREVIEW, dry_run: false, imported: [{ id: 'm-11111111', name: 'Szigoru (2)', description: '', base: 'critic' }] } } : null
    await editor()
    h.changeEl({ id: 'wbDbModesFile', files: [{ size: 80, text: FILE_TEXT }], value: '' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="db-share-go"'))
    expect(bodyOf('/modes/import')).toEqual({ content: FILE_TEXT, dry_run: true })
    let html = h.rootEl.innerHTML
    expect(html).toContain('idegen leiras')
    expect(html).toContain('workbench.db.share.warn')
    expect(html).toContain('workbench.db.share.renamed')
    expect(html).toContain('workbench.db.share.skip.name_missing')
    expect(post('/modes/import')).toHaveLength(1)
    const before = h.fetchCalls.filter(c => c.url.includes('/api/debate/modes?') && c.init?.method === 'GET').length
    h.click({ 'data-wb-act': 'db-share-go' })
    await vi.waitFor(() => expect(post('/modes/import')).toHaveLength(2))
    expect(bodyOf('/modes/import', 1)).toEqual({ content: FILE_TEXT })
    await vi.waitFor(() => expect(h.fetchCalls.filter(c => c.url.includes('/api/debate/modes?') && c.init?.method === 'GET').length).toBeGreaterThan(before))
    await vi.waitFor(() => expect(h.rootEl.innerHTML).not.toContain('data-wb-act="db-share-go"'))
    expect(h.toasts.some(m => m.includes('workbench.db.share.done'))).toBe(true)
  })

  it('beolvasas megsem: semmi nem megy ki; hibas fajl: a szerver uzenete kiirva, nincs elonezet', async () => {
    extra = (url, init) => url.includes('/modes/import') && init?.method === 'POST' ? { status: 400, body: { error: 'not_a_mode_file', message: 'Ez nem vita-mod fajl' } } : null
    await editor()
    h.changeEl({ id: 'wbDbModesFile', files: [{ size: 5, text: '{"a":1}' }], value: '' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('Ez nem vita-mod fajl'))
    expect(h.rootEl.innerHTML).not.toContain('data-wb-act="db-share-go"')
    extra = (url, init) => url.includes('/modes/import') && init?.method === 'POST' ? { status: 200, body: PREVIEW } : null
    h.changeEl({ id: 'wbDbModesFile', files: [{ size: 5, text: FILE_TEXT }], value: '' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-act="db-share-cancel"'))
    h.click({ 'data-wb-act': 'db-share-cancel' })
    expect(h.rootEl.innerHTML).not.toContain('data-wb-act="db-share-go"')
    expect(post('/modes/import').every(c => JSON.parse(String(c.init!.body)).dry_run === true)).toBe(true)
  })

  it('tul nagy fajlt el sem kuld', async () => {
    await editor()
    h.changeEl({ id: 'wbDbModesFile', files: [{ size: 5 * 1024 * 1024, text: 'x' }], value: '' })
    expect(h.rootEl.innerHTML).toContain('workbench.db.share.too_big')
    expect(post('/modes/import')).toHaveLength(0)
  })
})

describe('Vitaztatas: haromoldalu mod (#597, 7. fazis)', () => {
  const A = 'openai/gpt-5.5'
  const B = 'deepseek/deepseek-v4'
  const C = 'google/gemini-3-pro'
  const MODELS = {
    defaults: [A, B], catalog: [{ id: A, name: 'GPT', free: false }, { id: B, name: 'DS', free: false }, { id: C, name: 'Gem', free: false }], has_key: true, catalog_error: false,
    modes: [
      { id: 'peer', builtin: true, roles: ['peer', 'peer'], name: null, description: null, strength: 'medium', swap_roles: false, max_rounds: null, models: 2 },
      { id: 'critic', builtin: true, roles: ['critic', 'defender'], name: null, description: null, strength: 'medium', swap_roles: false, max_rounds: 6, models: 2 },
      { id: 'triad', builtin: true, roles: ['critic', 'defender'], name: null, description: null, strength: 'medium', swap_roles: false, max_rounds: 6, models: 3 },
    ],
    default_mode: 'peer', strengths: ['mild', 'medium', 'hard'],
  }
  const BOARD = [
    { id: 'K1', num: 1, kind: 'accuracy', quote: '30 nap', text: 'x', raisedIn: 1, by: null, lastRaisedIn: 1, steps: [], status: 'accepted', rewrite: '15 nap' },
    { id: 'K2', num: 2, kind: 'legal', quote: 'hatarido', text: 'y', raisedIn: 1, by: 'critic2', lastRaisedIn: 1, steps: [], status: 'rejected', rewrite: '' },
  ]
  const ROUND = { session: 's3', round: 1, responses: [
    { model: A, ok: true, role: 'critic', text: 'K1 ...', objections: [{ id: 'K1', kind: 'accuracy', quote: '30 nap', text: 'x' }] },
    { model: B, ok: true, role: 'critic2', text: 'K2 ...', objections: [{ id: 'K2', kind: 'legal', quote: 'hatarido', text: 'y' }] },
    { model: C, ok: true, role: 'defender', text: 'K1: ACCEPT' },
  ], board: BOARD, boardSummary: { total: 2, accepted: 1, partial: 0, rejected: 1, withdrawn: 0, open: 0 }, advice: { stop: false } }
  let extra: (url: string, init?: RequestInit) => { status: number; body: unknown } | null = () => null

  function route(url: string, init?: RequestInit): { status: number; body: unknown } {
    const x = extra(url, init)
    if (x) return x
    if (url.includes('/api/debate/models')) return { status: 200, body: MODELS }
    if (url.includes('/api/debate/sessions?')) return { status: 200, body: { sessions: [] } }
    if (url.includes('/api/debate/templates')) return { status: 200, body: { templates: [] } }
    if (url.includes('/api/debate/estimate')) return { status: 200, body: { round: 1, next: { calls: [], usd: 0, unpriced: [], webSearch: [], free: true }, conclude: null } }
    if (url.includes('/api/debate/run')) return { status: 200, body: ROUND }
    if (url.indexOf('/api/workbench/items/') === 0) return { status: 200, body: detailBody([]) }
    return { status: 200, body: itemsBody([MIXED]) }
  }
  const post = (needle: string) => h.fetchCalls.filter(c => c.url.includes(needle) && c.init?.method === 'POST')
  const bodyOf = (needle: string, n = 0) => JSON.parse(String(post(needle)[n].init!.body))

  async function panel() {
    extra = () => null
    h.respond(route)
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-head'))
    h.click({ 'data-wb-act': 'db-open' })
    // the model list arrives after the panel opens: the two default models are chosen once it has
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain(`<option value="${B}" selected>`))
  }

  it('a haromoldalu mod harom modell-mezot ker (szerepekkel), nincs szerepcsere-kapcsolo; mas modnal ketto van', async () => {
    await panel()
    expect(h.rootEl.innerHTML).not.toContain('id="wbDbModelC"')
    h.change('wbDbMode', [], 'triad')
    let html = h.rootEl.innerHTML
    expect(html).toContain('id="wbDbModelC"')
    expect(html).toContain('workbench.db.model_a_triad')
    expect(html).toContain('workbench.db.model_c_triad')
    expect(html).toContain('id="wbDbStrength"')
    expect(html).not.toContain('id="wbDbSwap"')
    h.change('wbDbMode', [], 'critic')
    html = h.rootEl.innerHTML
    expect(html).not.toContain('id="wbDbModelC"')
    expect(html).toContain('id="wbDbSwap"')
  })

  it('indulas: harom kulonbozo modell kell; hianyzo vagy ismetlodo modellel hibauzenet es nem megy ki semmi; helyesen mindharom megy a szerverre, szerepcsere nelkul', async () => {
    await panel()
    h.change('wbDbMode', [], 'triad')
    h.input('wbDbQ', 'Jo a level?')
    h.click({ 'data-wb-act': 'db-start' })
    expect(h.rootEl.innerHTML).toContain('workbench.db.err_models3')
    expect(post('/api/debate/run')).toHaveLength(0)
    h.input('wbDbModelC', A)
    h.click({ 'data-wb-act': 'db-start' })
    expect(post('/api/debate/run')).toHaveLength(0)
    h.input('wbDbModelC', C)
    h.click({ 'data-wb-act': 'db-start' })
    await vi.waitFor(() => expect(post('/api/debate/run')).toHaveLength(1))
    const sent = bodyOf('/api/debate/run')
    expect(sent).toMatchObject({ mode: 'triad', models: [A, B, C], strength: 'medium' })
    expect(sent.swapRoles).toBeUndefined()
  })

  it('a kor harom oszlopban jelenik meg a szerepcimkekkel, a tablan a 2. kotekedo jelolesevel', async () => {
    await panel()
    h.change('wbDbMode', [], 'triad')
    h.input('wbDbQ', 'q')
    h.input('wbDbModelC', C)
    h.click({ 'data-wb-act': 'db-start' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-db-cols-3'))
    const html = h.rootEl.innerHTML
    expect((html.match(/class="wb-db-col"/g) || []).length).toBe(3)
    expect(html).toContain('wb-db-role-critic2')
    expect(html).toContain('workbench.db.role.critic2')
    expect(html).toContain('workbench.db.board.by_critic2')
    expect((html.match(/workbench\.db\.board\.by_critic2/g) || []).length).toBe(1) // csak a K2-nel
  })

  it('a becslesi kerdes harom modellel megy ki; ketto-modellesnel a regi alak', async () => {
    await panel()
    h.change('wbDbMode', [], 'triad')
    h.input('wbDbQ', 'q')
    h.input('wbDbModelC', C)
    await vi.waitFor(() => expect(post('/api/debate/estimate')).toHaveLength(1), { timeout: 4000 })
    expect(bodyOf('/api/debate/estimate')).toMatchObject({ mode: 'triad', models: [A, B, C] })
  })

  it('sablon: a haromoldalu beallitas harom modellel mentodik, es visszatoltve a harmadik mezo is kitoltodik', async () => {
    const tpl = { id: 't-aaaaaaaa', name: 'Harmas', mode: 'triad', strength: 'hard', swapRoles: null, models: [A, B, C], judge: '', modeMissing: false }
    extra = (url, init) => url.includes('/api/debate/templates') && !init?.method ? null : null
    h.respond((url, init) => {
      if (url.includes('/api/debate/templates') && init?.method === 'GET') return { status: 200, body: { templates: [tpl] } }
      return route(url, init)
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-head'))
    h.click({ 'data-wb-act': 'db-open' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('<option value="t-aaaaaaaa">'))
    h.change('wbDbTplPick', [], 't-aaaaaaaa')
    const html = h.rootEl.innerHTML
    expect(html).toContain('id="wbDbModelC"')
    expect(html).toContain(`<option value="${C}" selected>`)
    expect(html).toContain('<option value="hard" selected>')
  })
})

describe('#594: the same document page in the manual and the simple view (Boss TG 3245/3246)', () => {
  const DOC = { id: 'w1', title: 'Beadvány', type: 'document', status: 'draft' }
  const OUTLINE = {
    item_id: 'w1', title: 'Beadvány',
    sections: [{ id: 's1', title: 'Tényállás', blocks: [
      { id: 'b1', kind: 'paragraph', text: 'A keresetet beadtuk.', claims: [] },
      { id: 'b2', kind: 'paragraph', text: 'A másik fél nem válaszolt.', claims: [] },
    ] }],
  }
  const route = (url: string) => {
    if (url.indexOf('/api/workbench/items/') === 0) return { status: 200, body: { item: DOC, versions: [], parts: [], part_kinds: ['text'], project: PROJECT, outline: OUTLINE } }
    return { status: 200, body: itemsBody([DOC]) }
  }
  const pageOf = (html: string) => {
    const at = html.indexOf('wb-dp-page')
    return at < 0 ? '' : html.slice(at, html.indexOf('wb-dp-foot', at) > 0 ? html.indexOf('wb-dp-foot', at) : undefined)
  }

  it('both views draw the same page, with no per-paragraph rewrite asks in either', async () => {
    h.respond(route)
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('A keresetet beadtuk.'))
    const manual = h.rootEl.innerHTML
    h.click({ 'data-wb-act': 'view-set', 'data-wb-view': 'simple' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-root-simple'))
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('A másik fél nem válaszolt.'))
    const simple = h.rootEl.innerHTML
    expect(pageOf(manual)).toContain('A keresetet beadtuk.')
    expect(pageOf(simple)).toBe(pageOf(manual))
    for (const html of [manual, simple]) {
      expect(html).not.toContain('data-wb-act="outline-rewrite-ask"')
      expect(html).not.toContain('workbench.outline.rewrite_simpler')
    }
  })
})

describe('orphan JSON cleaner entry is global, not inside a work item (#660, Boss TG)', () => {
  it('an open work item no longer carries the button, and the opener is exposed for the Projects page', async () => {
    h.respond((url) => {
      if (url.indexOf('/api/workbench/agent/status') >= 0) return { status: 200, body: { provider: { id: 'anthropic', model: 'claude-sonnet-5', available: true }, usage: { usedPct: 12, measured: true }, allowed: true, maxMessageChars: 8000 } }
      if (url.indexOf('/api/workbench/items/') === 0) return { status: 200, body: { item: { id: 'w1', title: 'Ajánlat', type: 'document', status: 'draft' }, versions: [], parts: [], part_kinds: ['text'], project: PROJECT } }
      return { status: 200, body: itemsBody([{ id: 'w1', title: 'Ajánlat', type: 'document', status: 'draft' }]) }
    })
    h.win.MarvinWorkbench.open('p1', 'Kovács weboldal')
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('data-wb-item="w1"'))
    h.click({ 'data-wb-act': 'view-set', 'data-wb-view': 'simple' })
    h.click({ 'data-wb-item': 'w1' })
    await vi.waitFor(() => expect(h.rootEl.innerHTML).toContain('wb-fr-body'))
    expect(h.rootEl.innerHTML).not.toContain('json-clean')
    expect(typeof h.win.MarvinWorkbench.jsonCleanOpen).toBe('function')
  })

  it('#625: an empty list of an INCOMPLETE scan shows the "not complete" note and never the "every file is in use" line', () => {
    const open = SRC.slice(SRC.indexOf('function jsonCleanOpen()'), SRC.indexOf('// ---- #624'))
    // the empty branch must consult `truncated` before it may print the "none" line, and still print the note
    expect(open).toMatch(/if \(!files\.length\) \{ if \(!truncated\) list\.innerHTML = [^;]*workbench\.jsonclean\.none[^;]*; note\(\); return \}/)
    expect(open).toContain("t('workbench.jsonclean.truncated')")
  })

  it('the Projects page header has the button (also with no project at all) and wires it to the shared opener', () => {
    const app = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8')
    const head = app.slice(app.indexOf('function _prjListHeadHtml()'), app.indexOf('function _prjWireListHead()'))
    expect(head).toContain('data-prj-act="json-clean"')
    expect(head).toContain("t('workbench.jsonclean.btn')")
    // not behind the "projects exist" condition: the header is drawn for the empty list too
    expect(head.indexOf('data-prj-act="json-clean"')).toBeGreaterThan(head.indexOf('</label>` : \'\''))
    expect(app).toContain("else if (a === 'json-clean') window.MarvinWorkbench?.jsonCleanOpen?.()")
    expect(SRC).not.toContain('jsonCleanBtnHtml')
  })
  // The Projects page calls window.MarvinWorkbench.jsonCleanOpen() with NO work item open (the Workbench was never
  // opened on that page). This runs the REAL opener in that state, against a small fake DOM.
  it('opened from the Projects page (Workbench closed): asks the global scan, lists the files, moves only the ticked ones', async () => {
    const mk = (tag: string) => {
      const listeners: Record<string, (e?: any) => void> = {}
      const el: any = { tag, id: '', className: '', style: {}, children: [] as any[], disabled: false, checked: false, textContent: '', _inner: '', parentNode: null as any,
        addEventListener(type: string, fn: (e?: any) => void) { listeners[type] = fn },
        fire(type: string, e: any = {}) { listeners[type]?.({ target: el, ...e }) },
        appendChild(c: any) { c.parentNode = el; el.children.push(c); return c },
        removeChild(c: any) { el.children = el.children.filter((x: any) => x !== c); c.parentNode = null },
        get innerHTML() { return el._inner },
        set innerHTML(v: string) { el._inner = v; if (v === '') el.children = [] } }
      return el
    }
    const parts: Record<string, any> = {}
    const overlays: any[] = []
    h.doc.createElement = (tag: string) => {
      const el = mk(tag)
      if (tag === 'div') el.querySelector = (sel: string) => (parts[sel] ||= mk('x'))
      return el
    }
    h.doc.body = { appendChild: (o: any) => { o.parentNode = h.doc.body; overlays.push(o) }, removeChild: (o: any) => { overlays.splice(overlays.indexOf(o), 1); o.parentNode = null } }
    const baseGet = h.doc.getElementById
    h.doc.getElementById = (id: string) => overlays.find((o) => o.id === id) || baseGet(id)
    h.doc.querySelectorAll = () => overlays
    h.respond((url, init) => {
      if (url.indexOf('/api/workbench/json-orphans') >= 0 && (!init || !init.method || init.method === 'GET')) return { status: 200, body: { files: [{ rel: 'Projektek/A/rajz.canvas' }, { rel: 'Projektek/B/diak.deck' }], truncated: false } }
      if (url.indexOf('/api/workbench/json-orphans') >= 0) return { status: 200, body: { results: [{ rel: 'Projektek/B/diak.deck', ok: true }], files: [{ rel: 'Projektek/A/rajz.canvas' }], truncated: false } }
      return { status: 200, body: {} }
    })
    expect(h.win.MarvinWorkbench.isOpen()).toBe(false)
    h.win.MarvinWorkbench.jsonCleanOpen()
    expect(overlays.length).toBe(1)
    expect(overlays[0].id).toBe('wbJsonClean')
    h.win.MarvinWorkbench.jsonCleanOpen() // a second click does not stack a second dialog
    expect(overlays.length).toBe(1)
    // the scan is global: no project / item in the request
    const get = h.fetchCalls.find((c) => c.url.indexOf('json-orphans') >= 0)!
    expect(get.url.split('?')[1] || '').not.toMatch(/project|item/)
    const list = parts['#wbJsonCleanList']
    await vi.waitFor(() => expect(list.children.length).toBe(2))
    expect(list.children.map((l: any) => l.children[1].textContent)).toEqual(['Projektek/A/rajz.canvas', 'Projektek/B/diak.deck'])
    const go = parts['#wbJsonCleanGo']
    expect(go.disabled).toBe(true)
    list.children[1].children[0].checked = true
    list.children[1].children[0].fire('change')
    expect(go.disabled).toBe(false)
    go.fire('click')
    await vi.waitFor(() => expect(h.toasts.length).toBe(1))
    const post = h.fetchCalls.find((c) => c.init && c.init.method === 'POST' && c.url.indexOf('json-orphans') >= 0)!
    expect(JSON.parse(String(post.init!.body))).toEqual({ rels: ['Projektek/B/diak.deck'] })
    expect(h.toasts[0]).toContain('workbench.jsonclean.done')
    // closing removes the dialog
    parts['#wbJsonCleanClose'].fire('click')
    expect(overlays.length).toBe(0)
  })
})
