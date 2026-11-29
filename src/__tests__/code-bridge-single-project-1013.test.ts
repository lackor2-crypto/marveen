// #1013 (Boss TG 8206): a programmer's own code bridge window offered a
// "Project" dropdown that could only ever hold that one project.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8')
const HTML = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8')

function source(name: string): string {
  const start = APP.indexOf(`  function ${name}(`)
  return start < 0 ? '' : APP.slice(start, APP.indexOf('\n  }\n', start) + 4)
}

function run(values: string[]) {
  let text: { id: string; hidden: boolean; textContent: string } | null = null
  const select = {
    id: 'cbSkillProject', hidden: false, options: values.map((value) => ({ value })),
    insertAdjacentElement: (_: string, el: typeof text) => { text = el },
  }
  const document = { getElementById: () => text, createElement: () => ({ id: '', hidden: false, textContent: '' }) }
  const fn = new Function('document', `${source('cbShowOnlyProject')}\nreturn cbShowOnlyProject`)(document) as (s: typeof select) => void
  fn(select)
  return { select, text: () => text!, again: (v: string[]) => { select.options = v.map((value) => ({ value })); fn(select) } }
}

describe('a single project is stated, not offered (#1013)', () => {
  it('one project: plain text instead of the dropdown', () => {
    const r = run(['tozsde'])
    expect(r.select.hidden).toBe(true)
    expect(r.text().hidden).toBe(false)
    expect(r.text().textContent).toBe('tozsde')
  })

  it('several projects, or none yet: the dropdown stays', () => {
    const r = run(['tozsde', 'marveen'])
    expect(r.select.hidden).toBe(false)
    expect(r.text().hidden).toBe(true)
    r.again([''])
    expect(r.select.hidden).toBe(false)
  })

  it('both project selectors of the window use it', () => {
    expect(APP.split('cbShowOnlyProject(sel)').length - 1).toBe(3)
  })
})

// Found by the click-through of the same tab: "New skill" always failed, because the
// server requires a scope and this form neither asked for one nor sent it.
describe('the Skills tab form asks for the skill scope (#1013)', () => {
  const form = HTML.slice(HTML.indexOf('id="cbSkillForm"'), HTML.indexOf('id="cbSkillList"'))

  it('offers both scopes, with neither preselected', () => {
    const radios = form.match(/<input type="radio" name="cbSkillScope"[^>]*>/g) ?? []
    expect(radios.map((r) => /value="(\w+)"/.exec(r)![1])).toEqual(['personal', 'global'])
    expect(radios.some((r) => r.includes('checked'))).toBe(false)
  })

  it('refuses without a choice and sends the chosen one', () => {
    expect(APP).toContain("if (!scopePick) { if (status) status.textContent = t('skills.modal.scope_required'); return }")
    expect(APP).toContain("cbPostJson('/api/code/skills', { project, name, description: desc, skillScope: scopePick.value })")
  })
})
