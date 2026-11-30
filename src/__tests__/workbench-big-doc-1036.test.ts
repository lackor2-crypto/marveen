// #1036 (Boss TG 11180): a big document works fast as ONE document. The save must not look every paragraph up by walking all of
// them.
// The browser code is RUN here (its own text, with the page's helpers stubbed), not only grepped.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const web = join(__dirname, '..', '..', 'web')
const js = readFileSync(join(web, 'workbench.js'), 'utf8')
const css = readFileSync(join(web, 'workbench.css'), 'utf8')
const slice = (a: string, b: string) => js.slice(js.indexOf(a), js.indexOf(b))

describe('saving a big page reads the stored blocks once (#1036)', () => {
  it('the work grows with the number of paragraphs, not with its square', () => {
    const N = 3000
    let reads = 0
    const blocks = Array.from({ length: N }, (_, i) => ({ get id() { reads++; return 'b' + i }, kind: 'paragraph', text: 'p' + i }))
    const WB = { detail: { outline: { sections: [{ id: 's', blocks }] } } }
    const nodes = Array.from({ length: N }, (_, i) => {
      const a: Record<string, string> = { 'data-wb-dp': 'block', 'data-wb-block': 'b' + i, 'data-wb-sec': 's' }
      return { text: i === 7 ? 'changed' : 'p' + i, getAttribute: (k: string) => a[k] ?? null }
    })
    const body = slice('function findBlock(bid)', 'function findAnnex(id)')
      + slice('function dpPageModel(rootEl)', 'var dpBlockSeq')
      + '\nreturn dpPageModel'
    const stubs: Record<string, unknown> = {
      WB, DP_BLANK: '​', t: (k: string) => k,
      dpSections: () => WB.detail.outline.sections,
      dpFmtOf: () => ({ rich: '', plain: '' }), dpText: (n: any) => n.text, dpLinesText: (n: any) => n.text,
      dpPfmtOf: () => ({}), dpNoBlankMark: (x: string) => x, dpSameObj: () => true, dpKindOf: () => 'paragraph',
      dpTitleText: (x: string) => x, dpTableParts: () => ({}), dpTableText: (x: string) => x,
    }
    const model = new Function(...Object.keys(stubs), body)(...Object.values(stubs))({ querySelectorAll: () => nodes })
    const out = model.sections[0].blocks
    expect(out).toHaveLength(N)
    expect(out[3]).toEqual({ id: 'b3' }) // unchanged: only its id goes to the server
    expect(out[7]).toMatchObject({ id: 'b7', text: 'changed' })
    expect(reads).toBeLessThan(N * 3)
  })
})

// Measured in a real browser while building #1036: with `content-visibility: auto` on the page's lines, `innerText` of a line off
// screen came back EMPTY, and the next save blanked 4985 of 5000 paragraphs. The page is read back with innerText (dpText,
// dpLinesText), so no part of the editable page may be skipped by the browser.
describe('no part of the editable page is skipped by the browser (#1036)', () => {
  it('no content-visibility on the document page, its chapters or its lines', () => {
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+\{[^{}]*content-visibility[^{}]*\}/g) ?? []
    expect(rules.filter((r) => /\.wb-(dp|tw)-/.test(r))).toEqual([])
  })
})
