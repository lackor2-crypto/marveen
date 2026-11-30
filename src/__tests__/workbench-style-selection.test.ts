// #564 (Boss TG 8950 / 8952 / 8958): the Style box (Heading 1 / 2 / 3, Normal) reaches EVERY selected paragraph and every
// chapter title inside the selection, a long paragraph made Heading 1 loses nothing (#1032: and is not split any more), and the two spacing lists name what
// they set. The selection itself needs a real browser (measured in Chromium, undo / redo included); this runs the pure
// title function and pins the wiring so the one-paragraph behaviour cannot silently come back.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { workbenchHarness } from './helpers/workbench-harness.js'

const root = join(__dirname, '..', '..', 'web')
const src = readFileSync(join(root, 'workbench.js'), 'utf8')
const hu = readFileSync(join(root, 'lang', 'hu.js'), 'utf8')
const en = readFileSync(join(root, 'lang', 'en.js'), 'utf8')

describe('Style on the whole selection (#564)', () => {
  const titleOf = (text: string) => workbenchHarness().win.MarvinWorkbench._dp.titleText(text) as string

  it('a short paragraph becomes the whole title', () => {
    expect(titleOf('  Rövid bekezdés  ')).toBe('Rövid bekezdés')
  })

  it('#1032: a long paragraph becomes the title as a whole, nothing is moved off or cut', () => {
    const text = Array.from({ length: 80 }, (_, i) => 'szo' + i).join(' ')
    expect(text.length).toBeGreaterThan(342)
    expect(titleOf(text)).toBe(text)
    const word = 'x'.repeat(5000)
    expect(titleOf(word)).toBe(word)
  })

  it('line breaks inside the paragraph become spaces in the title', () => {
    expect(titleOf('első\nmásodik')).toBe('első második')
  })

  it('the Style box goes through every selected paragraph and title, not only the one the selection started in', () => {
    expect(src).toMatch(/else if \(k === 'heading'\) dpHeadingEls\(el\)\.forEach\(function \(x\) \{ dpSetPfmt\(x, \{ h: Number\(v\) \|\| null \}\) \}\)/)
    expect(src).not.toMatch(/else if \(k === 'heading'\) dpSetPfmt\(el,/)
    // a selection over several paragraphs does not take the single-title shortcut
    expect(src).toMatch(/curTitle\.getAttribute\('data-wb-dp'\) === 'sec' && !\(WB\.dpRange && WB\.dpRange\.multi && dpHeadingEls\(curTitle\)\.length > 1\)/)
  })

  it('the whole text is used by the Heading 1 conversion', () => {
    expect(src).toContain("begin('', dpTitleText(text), n)")
    expect(src).not.toMatch(/\.slice\(0, 200\), n\)/)
  })

  it('both spacing lists name what they set (HU + EN)', () => {
    expect(src).toContain("t('workbench.dp.fmt_linesp_opt'")
    expect(src).toContain("t('workbench.dp.fmt_spaceafter_opt'")
    expect(hu).toContain('"workbench.dp.fmt_linesp_opt": "Sortávolság: {v}"')
    expect(hu).toContain('"workbench.dp.fmt_spaceafter_opt": "Bekezdés után: {v} pt"')
    expect(en).toContain('"workbench.dp.fmt_linesp_opt": "Line spacing: {v}"')
    expect(en).toContain('"workbench.dp.fmt_spaceafter_opt": "After paragraph: {v} pt"')
  })
})
