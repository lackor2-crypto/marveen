// #1050 (Boss TG 11460 / 11487): the Dictation button belongs to the chat. Starting or stopping it must change the
// microphone button only: no redraw of the workspace (the open document, the left panel, the chat log). A redraw
// rebuilt every part of the page and the open document jumped.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = readFileSync(join(__dirname, '..', '..', 'web', 'workbench.js'), 'utf8')

/** The text of a function: from its `function name(` to the next top-level `  function ` / `  var ` line of the same block. */
function bodyOf(name: string): string {
  const start = src.indexOf(`function ${name}(`)
  expect(start, `${name} exists`).toBeGreaterThan(-1)
  const rest = src.slice(start + 10)
  const end = rest.search(/\n  (?:function |var |\/\*\*|\/\/ ----)/)
  return src.slice(start, start + 10 + (end < 0 ? rest.length : end))
}

describe('the dictation does not redraw the workspace', () => {
  for (const fn of ['dictToggle', 'dictStop', 'dictAbortForSend']) {
    it(`${fn} does not call render()`, () => {
      expect(bodyOf(fn)).not.toMatch(/\brender\(\)/)
    })
  }

  it('the recogniser ending by itself does not call render() either', () => {
    const toggle = bodyOf('dictToggle')
    const onend = toggle.slice(toggle.indexOf('rec.onend'), toggle.indexOf('WB.dict = d'))
    expect(onend).toContain('dictPaintMics()')
    expect(onend).not.toMatch(/\brender\(\)/)
  })

  it('only the microphone buttons are repainted', () => {
    const paint = bodyOf('dictPaintMics')
    expect(paint).toContain('[data-wb-act="dict"]')
    expect(paint).toContain('wb-mic-on')
    expect(paint).not.toMatch(/innerHTML|\brender\(\)/)
  })
})

describe('a redraw that does not change the document keeps the document', () => {
  it('render() takes the page node out and puts it back when the page the model draws is the same', () => {
    const render = bodyOf('render')
    expect(render).toContain("document.querySelector('.wb-dp-wrap > .wb-dp-page')")
    expect(render).toMatch(/WB\.dpFreshHtml === dpFreshHtml/)
    expect(render).toMatch(/replaceChild\(dpKeep, dpFresh\)/)
  })

  it('never keeps the old page when a failed save left the typed page to be put back, or on another item', () => {
    const render = bodyOf('render')
    expect(render).toMatch(/rawPage == null && WB\.dpFreshHtml === dpFreshHtml && WB\.dpFreshItem === WB\.selectedId/)
  })
})

// The page node may be kept only while it still shows what was drawn into it. Typing and the picture / table handles
// change the live page without a redraw; Undo then draws exactly the remembered page, and the typed one stayed on the
// screen (and the next save wrote the undone words back). The browser code is RUN here, with the helpers stubbed.
// (Clicked through in a real browser: tests/browser-live/doc-redraw-keep-1050.spec.ts.)
const slice = (a: string, b: string) => src.slice(src.indexOf(a), src.indexOf(b))
function run(body: string, stubs: Record<string, unknown>): any {
  return new Function(...Object.keys(stubs), body)(...Object.values(stubs))
}

describe('a page that was changed since it was drawn is not kept', () => {
  it('typing or formatting (dpMarkDirty) forgets the remembered drawing', () => {
    const WB: Record<string, unknown> = { dpFreshHtml: '<div>drawn</div>', selectedId: 'i' }
    const mark = run(slice('function dpPageTouched()', 'function dpPending()') + '\nreturn dpMarkDirty', {
      WB, dpRoot: () => ({}), archived: () => false, dpPageSave: () => {}, setTimeout: () => 1, clearTimeout: () => {},
    })
    mark()
    expect(WB.dpFreshHtml).toBeNull()
  })

  it('a picture / table change (dpCall) forgets it too, also when the server refuses', () => {
    const WB: Record<string, unknown> = { dpFreshHtml: '<div>drawn</div>', selectedId: 'i', detail: {} }
    const call = run(slice('function dpPageTouched()', 'function dpMarkDirty()') + slice('function dpCall(method, sub, body)', 'function dpText(el)') + '\nreturn dpCall', {
      WB, archived: () => false, dpFlush: () => Promise.resolve(), twPicApply: () => {}, render: () => {},
      api: () => Promise.resolve({ ok: false, message: 'no' }), window: { showToast: () => {} }, twResync: () => {},
    })
    call('PATCH', '/blocks/b1', { text: 'x' })
    expect(WB.dpFreshHtml).toBeNull()
  })

  it('a typed page put back after a failed save is not remembered as the drawn one', () => {
    expect(bodyOf('render')).toMatch(/pageRoot\.innerHTML = rawPage\s*\n\s*dpPageTouched\(\)/)
  })

  it('what is typed but not on the server yet is put back also while the save is on its way', () => {
    const render = bodyOf('render')
    expect(render).toMatch(/var rawPage = dpPending\(\) && WB\.dpItem === WB\.selectedId && WB\.dpFreshItem === WB\.selectedId/)
  })

  it('switching the page lines off takes the fixed paper height off the page', () => {
    const props: Record<string, string> = { '--pg-pt': '1px', '--pg-gap': '34px', '--wb-lh': '1.4' }
    const page = {
      querySelectorAll: () => [],
      style: { minHeight: '2000px', removeProperty: (k: string) => { delete props[k] } },
    }
    const paint = run(slice('function dpPagesPaint()', '/** FIXED A4 PAGES') + '\nreturn dpPagesPaint', {
      WB: {}, dpPagesRoot: () => page, dpPagesOn: () => false, readingSpot: () => null, readingKeep: () => {}, pageFit: () => {},
    })
    paint()
    expect(page.style.minHeight).toBe('')
    expect(Object.keys(props)).toEqual(['--wb-lh'])
  })
})

describe('the line being read stays where it is (a scroll number alone does not keep it)', () => {
  const code = slice('function readingScroller(el)', '/** The sheet the lines go on:') + '\nreturn { readingSpot, readingKeep }'
  /** A scroller whose lines are 100 px tall; `shift` is blank paper added above them. */
  function layout(scrollTop: number, windowScrolls = false) {
    const state = { shift: 0 }
    const box: any = { scrollTop, scrollHeight: 100000, clientHeight: 500, offsetWidth: 800, parentElement: null, getBoundingClientRect: () => ({ top: 0, width: 800 }) }
    const lines = Array.from({ length: 200 }, (_, i) => ({
      id: 'wbDpB_' + i, parentElement: box,
      getBoundingClientRect: () => { const top = i * 100 + state.shift - box.scrollTop; return { top, bottom: top + 100 } },
    }))
    const page = { parentElement: box, querySelectorAll: () => lines, getBoundingClientRect: () => ({ top: 0 }) }
    const api = run(code, {
      document: { querySelector: () => page, getElementById: (id: string) => lines.find((l) => l.id === id), scrollingElement: windowScrolls ? box : null },
      window: { getComputedStyle: () => ({ overflowY: windowScrolls ? 'visible' : 'auto' }) },
    })
    return { state, box, lines, page, ...api }
  }

  it('blank paper added above is scrolled past', () => {
    const l = layout(5030)
    const spot = l.readingSpot()
    expect(spot.id).toBe('wbDpB_50')
    l.state.shift = 770
    l.readingKeep(spot)
    expect(l.box.scrollTop).toBe(5800)
    expect(l.lines[50].getBoundingClientRect().top).toBe(spot.top)
  })

  it('on a narrow screen (the window scrolls) the distance is not scaled by the root element box', () => {
    const l = layout(5030, true)
    l.box.getBoundingClientRect = () => ({ top: 0, width: 400 }) // a root box that does not match its offset size
    const spot = l.readingSpot()
    l.state.shift = 770
    l.readingKeep(spot)
    expect(l.box.scrollTop).toBe(5800)
  })

  it('a toolbar that sticks only once scrolled is allowed for (a page drawn from the top)', () => {
    const l = layout(5030)
    const spot = l.readingSpot()
    const bar = { getBoundingClientRect: () => (l.box.scrollTop > 0 ? { top: 0, bottom: 200 } : { top: 300, bottom: 500 }) }
    l.page.parentElement = { querySelector: () => bar } as any
    for (const line of l.lines as any[]) line.closest = () => l.page
    l.box.scrollTop = 0
    l.readingKeep(spot)
    expect(l.lines[50].getBoundingClientRect().top - 200).toBe(spot.top)
  })

  it('at the top of the document nothing is moved', () => {
    expect(layout(0).readingSpot()).toBeNull()
  })

  it('render() and the page lines both use it', () => {
    // the type size first: on a new page node it would otherwise change after the place was measured
    expect(bodyOf('render')).toMatch(/pageFit\(\)\n\s+dpPagesAfterRender\(\)\n\s+readingKeep\(spot\)/)
    // ... and the paper margins before it: they decide the text width, so the type size follows before the place is put back
    expect(slice('function dpPagesPaint()', '/** FIXED A4 PAGES')).toMatch(/dpPagesFixLayout\(page, d\.pages\)\n(?:\s*\/\/.*\n)*\s+pageFit\(\)\n\s+readingKeep\(spot\)/)
  })

  it('a half-scrolled line keeps the same share above the edge when the sheet is drawn smaller', () => {
    const l = layout(5030) // line 50: 100 px tall, 30 px of it above the edge
    const spot = l.readingSpot()
    l.lines[50].getBoundingClientRect = () => ({ top: 2000 - l.box.scrollTop, bottom: 2040 - l.box.scrollTop }) // now 40 px tall
    l.readingKeep(spot)
    expect(l.lines[50].getBoundingClientRect().top).toBe(-12)
  })
})

describe('a redraw gives the focus back without scrolling to it', () => {
  it('the remembered field is focused with preventScroll (on a narrow screen the chat stands under the document)', () => {
    expect(bodyOf('render')).toMatch(/cell\.focus\(\{ preventScroll: true \}\)/)
  })
})

describe('another view covers the document and brings it back', () => {
  const code = slice('function dpCovered(shown, drawn, spot)', '/** #1050: a page the server refused lives only') + '\nreturn dpCovered'
  const make = () => {
    const WB: Record<string, any> = { selectedId: 'a', dpFreshItem: 'a' }
    return { WB, covered: run(code, { WB }) }
  }
  const spot = { id: 'wbDpB_1', top: 3, height: 20 }

  it('the place being read waits through the redraws of the other view', () => {
    const { covered } = make()
    expect(covered(true, false, spot)).toBeNull()
    expect(covered(false, false, null)).toBeNull() // the other view redraws itself
    expect(covered(false, true, null)).toEqual(spot)
    expect(covered(true, true, spot)).toBeNull() // given back once
  })

  it('nothing is given back to another document', () => {
    const { WB, covered } = make()
    covered(true, false, spot)
    WB.selectedId = 'b'
    WB.dpFreshItem = 'b'
    expect(covered(false, true, null)).toBeNull()
  })

  it('render() asks for it before the old page node is looked at', () => {
    expect(bodyOf('render')).toMatch(/spot = dpCovered\(!!dpKeep, !!dpFresh, spot\) \|\| spot[\s\S]*dpKeep !== dpFresh && rawPage == null/)
  })
})

describe('a page the server refused is kept for its own item', () => {
  const code = slice('function dpUnsaved()', '/** Something on the page changed') + slice('function dpPageSave()', '/** The old per-field entry points') + '\nreturn dpPageSave'

  it('a page that now shows another item is never saved under the first item', async () => {
    const WB: Record<string, any> = { dpItem: 'a', dpFreshItem: 'b', selectedId: 'b', dpDirty: true, dpFailed: true, detail: { outline: null } }
    const sent: string[] = []
    const save = run(code, {
      WB, dpRoot: () => ({ innerHTML: '<p>b</p>' }), archived: () => false,
      api: (_m: string, url: string) => { sent.push(url); return Promise.resolve({ ok: true }) },
    })
    await save()
    expect(sent).toEqual([])
    expect(WB.dpDirty).toBe(false)
  })

  it('the refused page is remembered although another item is open when the answer comes, and forgotten once saved', async () => {
    const WB: Record<string, any> = { dpItem: 'a', dpFreshItem: 'a', selectedId: 'a', dpDirty: true, detail: { outline: null } }
    let ok = false
    const save = run(code, {
      WB, dpRoot: () => ({ innerHTML: '<p>typed</p>' }), archived: () => false, dpPageModel: () => ({ sections: [] }), dpKnownIds: () => [],
      api: () => { const answer = { ok, data: { outline: {} } }; WB.selectedId = 'b'; return Promise.resolve(answer) },
    })
    await save()
    expect(WB.dpUnsaved).toEqual({ a: '<p>typed</p>' })
    ok = true
    Object.assign(WB, { selectedId: 'a', dpDirty: true })
    await save()
    expect(WB.dpUnsaved).toEqual({})
  })

  it('render() keeps it before the screen is replaced, and puts it back when that item is drawn again', () => {
    const render = bodyOf('render')
    expect(render).toMatch(/WB\.dpFailed && dpPending\(\) && WB\.dpItem === WB\.dpFreshItem\) dpUnsaved\(\)\[WB\.dpItem\] = dpRoot\(\)\.innerHTML/)
    expect(render).toMatch(/rawPage = dpUnsaved\(\)\[WB\.selectedId\]/)
  })

  it('Undo / Redo drops it: the server state replaces the page', () => {
    expect(bodyOf('docStep')).toMatch(/delete dpUnsaved\(\)\[id\]/)
  })
})
