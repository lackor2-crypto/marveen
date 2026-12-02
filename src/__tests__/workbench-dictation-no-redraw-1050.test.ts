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
