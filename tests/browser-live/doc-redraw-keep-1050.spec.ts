// #1050 follow-up: a redraw may keep the document page node only while that node still shows what was drawn into it.
// Typing changes the page without a redraw, so Undo (which gives back exactly the drawn state) must put the stored text
// back on the screen -- in a real browser against a running dashboard. The other half stays: a redraw that changes
// nothing on an untouched page keeps the node (the document must not jump).
import { test, expect, type Page, type APIRequestContext } from '@playwright/test'
import { openDashboard, openProject, openItem, dismissWizard, liveIds, dashboardToken } from './helpers'

/** The seeded paragraph; the tests share one server, so each one takes what it finds as its starting text. */
async function storedText(request: APIRequestContext): Promise<string> {
  const r = await request.get('/api/workbench/items/' + liveIds().itemId + '/outline', { headers: { Authorization: 'Bearer ' + dashboardToken() } })
  const body = await r.json()
  return (body.outline.sections as { blocks: { text: string }[] }[]).flatMap((s) => s.blocks.map((b) => b.text)).join('\n')
}

const block = (page: Page) => page.locator('.wb-dp-page [data-wb-dp="block"]').first()
const undo = (page: Page) => page.locator('[data-wb-act="doc-undo"]').first().click()
const redo = (page: Page) => page.locator('[data-wb-act="doc-redo"]').first().click()
/** A button that redraws the workspace and changes nothing in the document. */
const redraw = (page: Page) => page.locator('[data-wb-act="dp-outline-toggle"]').first().click()

async function typeAtEnd(page: Page, text: string): Promise<void> {
  await block(page).click()
  await page.keyboard.press('End')
  await page.keyboard.type(text)
}

async function mark(page: Page): Promise<void> {
  await page.evaluate(() => { (document.querySelector('.wb-dp-page') as any).__kept = true })
}
const marked = (page: Page) => page.evaluate(() => !!(document.querySelector('.wb-dp-page') as any).__kept)

/** The page lines are measured on a draft PDF, which not every runner can make: the answer is given here (a break before
 *  every 20th line, two pages at least), so what is tested is what the page does with the lines. */
async function pageLines(page: Page, request: APIRequestContext): Promise<void> {
  await page.route(/\/outline\/pagebreaks/, async (route) => {
    const r = await request.get('/api/workbench/items/' + liveIds().itemId + '/outline', { headers: { Authorization: 'Bearer ' + dashboardToken() } })
    const blocks = ((await r.json()).outline.sections as { blocks: { id: string }[] }[]).flatMap((s) => s.blocks)
    const marks = blocks.filter((_b, i) => i > 0 && i % 20 === 0).map((b, n) => ({ id: b.id, page: n + 2, inside: false }))
    await route.fulfill({ json: { ok: true, marks, pages: Math.max(2, marks.length + 1) } })
  })
}

async function open(page: Page): Promise<{ errors: string[]; original: string }> {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await openDashboard(page)
  await openProject(page)
  await openItem(page)
  await dismissWizard(page)
  await expect(block(page)).toBeVisible()
  return { errors, original: (await block(page).innerText()).trim() }
}

test('Undo and Redo after typing show the stored text; an untouched page is still kept', async ({ page, request }) => {
  test.setTimeout(180_000)
  const { errors, original: ORIGINAL } = await open(page)

  await redraw(page) // the page is drawn and remembered
  await mark(page)
  await redraw(page)
  expect(await marked(page), 'a redraw that changes nothing keeps the page node').toBe(true)

  await typeAtEnd(page, ' UJSZO')
  await expect.poll(() => storedText(request), { timeout: 15_000 }).toContain(ORIGINAL + ' UJSZO')
  await undo(page)
  await expect.poll(() => storedText(request), { timeout: 15_000 }).not.toContain('UJSZO')
  await expect(block(page)).toHaveText(ORIGINAL)

  await redo(page)
  await expect(block(page)).toHaveText(ORIGINAL + ' UJSZO')
  await undo(page)
  await expect(block(page)).toHaveText(ORIGINAL)

  // the undone words must not come back with the next save
  await typeAtEnd(page, ' MASIK')
  await expect.poll(() => storedText(request), { timeout: 15_000 }).toContain('MASIK')
  expect(await storedText(request)).not.toContain('UJSZO')
  await undo(page)
  await expect(block(page)).toHaveText(ORIGINAL)

  await mark(page)
  await redraw(page)
  expect(await marked(page), 'after the undo the page is kept again').toBe(true)
  expect(errors).toEqual([])
})

test('Undo after a save that failed first (and was put back by a redraw) shows the stored text', async ({ page, request }) => {
  test.setTimeout(180_000)
  const { errors, original: ORIGINAL } = await open(page)
  // one edit that is saved, so there is a step in the history and the page below is drawn from it
  await typeAtEnd(page, ' ALAP')
  await expect.poll(() => storedText(request), { timeout: 15_000 }).toContain(ORIGINAL + ' ALAP')
  const base = ORIGINAL + ' ALAP'
  await redraw(page)
  const SAVE = /\/outline\/page(\?|$)/
  await page.route(SAVE, (route) => route.abort())
  const failed = page.waitForEvent('requestfailed', (r) => SAVE.test(r.url()))
  await typeAtEnd(page, ' HIBAS')
  await failed
  await page.waitForTimeout(500)
  await redraw(page)
  await expect(block(page)).toHaveText(base + ' HIBAS')
  await page.unroute(SAVE)
  await undo(page) // saves what is typed first, then takes it back
  await expect.poll(() => storedText(request), { timeout: 15_000 }).not.toContain('HIBAS')
  await expect(block(page)).toHaveText(base)
  expect(errors).toEqual([])
})

test('switching the page lines off leaves no fixed paper height on the kept page', async ({ page, request }) => {
  test.setTimeout(180_000)
  await pageLines(page, request)
  const { errors } = await open(page)
  const toggle = page.locator('[data-wb-act="dp-pages-toggle"]').first()
  const minHeight = () => page.evaluate(() => (document.querySelector('.wb-dp-page') as HTMLElement).style.minHeight)
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
  await expect.poll(minHeight, { timeout: 30_000 }).not.toBe('')
  await toggle.click()
  await redraw(page)
  expect(await minHeight()).toBe('')
  expect(errors).toEqual([])
})

test('the line being read stays in place when the page lines or the headings column are switched', async ({ page, request }) => {
  test.setTimeout(240_000)
  await pageLines(page, request)
  const { errors } = await open(page)
  const auth = { Authorization: 'Bearer ' + dashboardToken() }
  const url = '/api/workbench/items/' + liveIds().itemId + '/outline'
  const sec = (await (await request.get(url, { headers: auth })).json()).outline.sections[0]
  const blocks: unknown[] = sec.blocks.map((b: { id: string }) => ({ id: b.id }))
  for (let i = 0; i < 200; i++) blocks.push({ text: 'Hosszu ' + i + ' ' + 'szoveg '.repeat(20), kind: 'paragraph' })
  const saved = await request.post(url + '/page', { headers: auth, data: { sections: [{ id: sec.id, title: sec.title, blocks }], known: [sec.id, ...sec.blocks.map((b: { id: string }) => b.id)] } })
  expect(saved.status()).toBeLessThan(300)
  await openItem(page)

  const toggle = (act: string) => page.locator(`[data-wb-act="${act}"]`).first().evaluate((e: HTMLElement) => e.click())
  const pages = page.locator('[data-wb-act="dp-pages-toggle"]').first()
  if (await pages.getAttribute('aria-pressed') !== 'true') await toggle('dp-pages-toggle')
  await expect.poll(() => page.locator('.wb-dp-pagebreak').count(), { timeout: 60_000 }).toBeGreaterThan(3)
  // The line in the middle of the document goes right under the toolbar: that is "where I am reading". Only the document's
  // own window is scrolled (as a wheel would), and the place is measured against what can be seen of it.
  const reading = (scrollThere: boolean) => page.evaluate((go) => {
    const el = Array.from(document.querySelectorAll('.wb-dp-page .wb-dp-block')).find((e) => (e.textContent || '').startsWith('Hosszu 120 ')) as HTMLElement
    let box = el.parentElement as HTMLElement
    while (box && !(box.scrollHeight - box.clientHeight > 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement as HTMLElement
    const bar = document.querySelector('.wb-dp-toolbar') as HTMLElement | null
    const edge = () => {
      const top = box.getBoundingClientRect().top
      const r = bar && bar.isConnected ? bar.getBoundingClientRect() : (document.querySelector('.wb-dp-toolbar') as HTMLElement).getBoundingClientRect()
      return r.bottom > top && r.top <= top + 40 ? r.bottom : top
    }
    if (go) { for (let n = 0; n < 3; n++) box.scrollTop += el.getBoundingClientRect().top - edge() - 4 }
    return Math.round(el.getBoundingClientRect().top - edge())
  }, scrollThere)
  const where = () => reading(false)
  await reading(true)
  await page.waitForTimeout(2500)
  await reading(true)
  await page.waitForTimeout(1000)
  for (const act of ['dp-pages-toggle', 'dp-pages-toggle', 'dp-outline-toggle', 'dp-outline-toggle']) {
    const before = await where()
    await toggle(act)
    await page.waitForTimeout(3000)
    expect(Math.abs((await where()) - before), act + ' moved the line being read').toBeLessThanOrEqual(4)
  }
  // after an edit the next redraw builds a NEW page node: its type size and page lines arrive only then
  await page.evaluate(() => {
    const el = Array.from(document.querySelectorAll('.wb-dp-page .wb-dp-block')).find((e) => (e.textContent || '').startsWith('Hosszu 120 ')) as HTMLElement
    el.focus()
    const range = document.createRange()
    range.selectNodeContents(el)
    range.collapse(false)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    document.execCommand('insertText', false, ' UJ')
  })
  await page.waitForTimeout(5000)
  for (const act of ['dp-outline-toggle', 'dp-outline-toggle']) {
    const before = await where()
    await toggle(act)
    await page.waitForTimeout(3000)
    expect(Math.abs((await where()) - before), act + ' after an edit moved the line being read').toBeLessThanOrEqual(4)
  }
  expect(errors).toEqual([])
})

// On a narrow screen the chat stands under the document and the window scrolls: a redraw that gives the focus back to the
// chat field must not take the window there.
test('narrow screen: a redraw while the chat field has the focus does not jump to the chat', async ({ page }) => {
  test.setTimeout(180_000)
  await page.setViewportSize({ width: 390, height: 844 })
  const { errors } = await open(page)
  await page.locator('#wbChatInput').first().focus()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.locator('.wb-dp-page').first().evaluate((e) => e.scrollIntoView({ block: 'start' }))
  await page.waitForTimeout(500)
  const before = await page.evaluate(() => window.scrollY)
  await page.locator('[data-wb-act="dp-outline-toggle"]').first().evaluate((e: HTMLElement) => e.click())
  await page.waitForTimeout(1500)
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('wbChatInput')
  expect(Math.abs((await page.evaluate(() => window.scrollY)) - before)).toBeLessThanOrEqual(80)
  expect(errors).toEqual([])
})

// A long document, the page lines on, "Bulk 120" right under the toolbar: that is where the owner is reading.
async function readingInLongDocument(page: Page, request: APIRequestContext) {
  await pageLines(page, request)
  const opened = await open(page)
  const auth = { Authorization: 'Bearer ' + dashboardToken() }
  const url = '/api/workbench/items/' + liveIds().itemId + '/outline'
  const sec = (await (await request.get(url, { headers: auth })).json()).outline.sections[0]
  if (!sec.blocks.some((b: { text: string }) => b.text.startsWith('Bulk 120 '))) {
    const blocks: unknown[] = sec.blocks.map((b: { id: string }) => ({ id: b.id }))
    for (let i = 0; i < 200; i++) blocks.push({ text: 'Bulk ' + i + ' ' + 'szoveg '.repeat(20), kind: 'paragraph' })
    const saved = await request.post(url + '/page', { headers: auth, data: { sections: [{ id: sec.id, title: sec.title, blocks }], known: [sec.id, ...sec.blocks.map((b: { id: string }) => b.id)] } })
    expect(saved.status()).toBeLessThan(300)
    await openItem(page)
  }
  const pages = page.locator('[data-wb-act="dp-pages-toggle"]').first()
  if (await pages.getAttribute('aria-pressed') !== 'true') await pages.evaluate((e: HTMLElement) => e.click())
  await expect.poll(() => page.locator('.wb-dp-pagebreak').count(), { timeout: 60_000 }).toBeGreaterThan(3)
  /** Distance of the line from the top of what can be seen of the document; null while another view covers it. */
  const reading = (scrollThere: boolean) => page.evaluate((go) => {
    const el = Array.from(document.querySelectorAll('.wb-dp-page .wb-dp-block')).find((e) => (e.textContent || '').startsWith('Bulk 120 ')) as HTMLElement | undefined
    if (!el) return null
    let box = el.parentElement as HTMLElement
    while (box && !(box.scrollHeight - box.clientHeight > 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement as HTMLElement
    const edge = () => {
      const top = box.getBoundingClientRect().top
      const r = (document.querySelector('.wb-dp-toolbar') as HTMLElement).getBoundingClientRect()
      return r.bottom > top && r.top <= top + 40 ? r.bottom : top
    }
    if (go) { for (let n = 0; n < 3; n++) box.scrollTop += el.getBoundingClientRect().top - edge() - 4 }
    return Math.round(el.getBoundingClientRect().top - edge())
  }, scrollThere)
  const settle = async () => {
    await reading(true)
    await page.waitForTimeout(2500)
    await reading(true)
    await page.waitForTimeout(1000)
    return (await reading(false)) as number
  }
  const press = async (selector: string) => {
    await page.locator(selector).first().click()
    await page.waitForTimeout(2500)
  }
  return { ...opened, reading, settle, press }
}

for (const [name, act] of [['the debate', 'db-open'], ['the technical details', 'sh-more']] as const) {
  test(`coming back from ${name} shows the line that was being read`, async ({ page, request }) => {
    test.setTimeout(240_000)
    const { errors, reading, settle, press } = await readingInLongDocument(page, request)
    const before = await settle()
    await press(`[data-wb-act="${act}"]`)
    expect(await reading(false), 'the other view covers the document').toBeNull()
    await press(`[data-wb-act="${act}"]`)
    const after = await reading(false)
    expect(after).not.toBeNull()
    expect(Math.abs((after as number) - before)).toBeLessThanOrEqual(6)
    expect(errors).toEqual([])
  })
}

test('hiding and showing the chat, and switching the view and back, keep the line being read', async ({ page, request }) => {
  test.setTimeout(240_000)
  const { errors, reading, settle, press } = await readingInLongDocument(page, request)
  // The page is drawn narrower or wider (the whole sheet scales), so "the same place" is: the line is still at the top.
  const before = await settle()
  for (const [away, back] of [
    ['[data-wb-act="fr-chat"]', '[data-wb-act="fr-chat"]'],
    ['[data-wb-act="view-set"][data-wb-view="manual"]', '[data-wb-act="view-set"][data-wb-view="simple"]'],
  ]) {
    await press(away)
    expect(Math.abs((await reading(false)) as number), away + ' lost the line').toBeLessThanOrEqual(60)
    await press(back)
    expect(Math.abs(((await reading(false)) as number) - before), back + ' did not bring the line back').toBeLessThanOrEqual(8)
  }
  expect(errors).toEqual([])
})

test('words the server refused are still on the page after another view covered it', async ({ page, request }) => {
  test.setTimeout(180_000)
  const { errors, original: ORIGINAL } = await open(page)
  const SAVE = /\/outline\/page(\?|$)/
  await page.route(SAVE, (route) => route.abort())
  const failed = page.waitForEvent('requestfailed', (r) => SAVE.test(r.url()))
  await typeAtEnd(page, ' MEGMARAD')
  await failed
  await page.waitForTimeout(500)
  await page.locator('[data-wb-act="db-open"]').first().click()
  await expect(block(page)).toHaveCount(0)
  await page.locator('[data-wb-act="db-open"]').first().click()
  await expect(block(page)).toHaveText(ORIGINAL + ' MEGMARAD')
  await page.unroute(SAVE)
  await typeAtEnd(page, ' IS')
  await expect.poll(() => storedText(request), { timeout: 15_000 }).toContain(ORIGINAL + ' MEGMARAD IS')
  await undo(page)
  expect(errors).toEqual([])
})

test('words the server refused survive a visit to another work item, and never land in it', async ({ page, request }) => {
  test.setTimeout(180_000)
  const { errors, original: ORIGINAL } = await open(page)
  const { letterId } = liveIds()
  const letter = async () => JSON.stringify((await (await request.get('/api/workbench/items/' + letterId + '/outline', { headers: { Authorization: 'Bearer ' + dashboardToken() } })).json()).outline.sections)
  const letterBefore = await letter()
  const SAVE = /\/outline\/page(\?|$)/
  await page.route(SAVE, (route) => route.abort())
  const failed = page.waitForEvent('requestfailed', (r) => SAVE.test(r.url()))
  await typeAtEnd(page, ' ATVALT')
  await failed
  await page.waitForTimeout(500)
  await page.locator('[data-wb-act="fr-tab"][data-wb-tab="projects"]').first().click()
  const item = (name: RegExp) => page.locator('.wb-fr-panel .wb-item', { hasText: name }).last()
  await item(/Hivatalos level/).click()
  await expect(page.locator('.wb-dp-page').first()).toContainText('Minijob-Zentrale')
  await page.unroute(SAVE)
  await item(/◆\s*Level/).click()
  await expect(block(page)).toHaveText(ORIGINAL + ' ATVALT')
  await typeAtEnd(page, ' VEGE')
  await expect.poll(() => storedText(request), { timeout: 15_000 }).toContain(ORIGINAL + ' ATVALT VEGE')
  expect(await letter()).toBe(letterBefore)
  await undo(page)
  await expect.poll(() => storedText(request), { timeout: 15_000 }).not.toContain('VEGE')
  expect(errors).toEqual([])
})
