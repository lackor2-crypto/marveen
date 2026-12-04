// #1014 (Boss, TG 8211): a programmer's window must offer the permission and the
// model ONCE, under its own settings -- "nem akarjuk mas model agent kartyajat
// itt allitani".
//
// The first fix (PR #1988) hid the shared "Mukodes" form in a programmer's window
// and had its own regression test. #1043 then removed the shared forms altogether
// and deleted that test, so nothing on main kept the guarantee: a later shared form
// pasted back into the Settings tab would bring the doubled fields back unnoticed.
// This test holds the end state, not the way it was reached: the Settings tab shows
// exactly one permission select and one model select, and no shared form exists.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const html = readFileSync(join(ROOT, 'web/index.html'), 'utf8')
const app = readFileSync(join(ROOT, 'web/app.js'), 'utf8')

/** The Settings tab panel: from its opening tag to the Channel tab's opening tag. */
function settingsPanel(): string {
  const start = html.indexOf('id="cbTabSettings"')
  const end = html.indexOf('id="cbTabChannel"')
  expect(start, 'cbTabSettings panel is in index.html').toBeGreaterThan(-1)
  expect(end, 'cbTabChannel panel follows it').toBeGreaterThan(start)
  return html.slice(start, end)
}

/** The panel without the hidden option-source block (its selects are never shown). */
function visiblePart(panel: string): { visible: string; source: string } {
  const open = panel.indexOf('id="cbOptionSource"')
  expect(open, 'the option source block is in the Settings tab').toBeGreaterThan(-1)
  const tagStart = panel.lastIndexOf('<div', open)
  const tagEnd = panel.indexOf('>', open)
  const openingTag = panel.slice(tagStart, tagEnd + 1)
  // The source block closes at the first </div> after it: it holds only selects.
  const close = panel.indexOf('</div>', tagEnd)
  expect(close).toBeGreaterThan(tagEnd)
  expect(openingTag, 'the option source block is hidden').toMatch(/\shidden[\s>]/)
  return {
    visible: panel.slice(0, tagStart) + panel.slice(close + '</div>'.length),
    source: panel.slice(tagEnd + 1, close),
  }
}

describe('#1014: the Settings tab offers the permission and the model once', () => {
  it('has exactly one visible permission select and one visible model select, both the programmer\'s own', () => {
    const { visible } = visiblePart(settingsPanel())
    const selectIds = Array.from(visible.matchAll(/<select\b[^>]*\bid="([^"]+)"/g)).map((m) => m[1])
    expect(selectIds.sort()).toEqual(['cbOwnModel', 'cbOwnPerm'])
    // No select without an id slipping past the count above.
    expect((visible.match(/<select\b/g) || []).length).toBe(2)
  })

  it('keeps the shared selects only inside the hidden option source, never in a card', () => {
    const { source } = visiblePart(settingsPanel())
    expect(source).toContain('id="cbPermMode"')
    expect(source).toContain('id="cbModel"')
    expect(source).not.toContain('class="card')
  })

  it('has no shared operation / executor / bot form left to bring the doubling back', () => {
    for (const id of ['cbOpsCard', 'cbWorkerCard', 'cbBotCard', 'cbSharedOpenBtn', 'cbSharedOpenChannelBtn']) {
      expect(html, `${id} in index.html`).not.toContain(`id="${id}"`)
      expect(app, `${id} in app.js`).not.toContain(`'${id}'`)
    }
  })
})
