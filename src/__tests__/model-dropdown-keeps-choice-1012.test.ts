// #1012 (Boss TG 8194): after saving, the shared "Model" field of the code bridge
// window jumped back to "default" -- every refill of the Claude option group
// removed the selected option, and a second save would then have stored "".
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8')

/** The source of a top-level function of web/app.js, or '' when there is none. */
function source(name: string): string {
  const start = APP.search(new RegExp(`^(async )?function ${name}\\(`, 'm'))
  return start < 0 ? '' : APP.slice(start, APP.indexOf('\n}\n', start) + 2)
}

// The part of the DOM behaviour that matters: a select whose selected option
// disappears falls back to its first option, and an unknown value selects nothing.
class Option { value = ''; textContent = ''; disabled = false; className = ''; parent: Node | null = null
  classList = { contains: (c: string) => this.className === c }
  remove() { this.parent?.drop(this) } }
class Node { children: Array<Option | Node> = []; style: Record<string, string> = {}; parent: Node | null = null
  appendChild(c: Option | Node) { c.parent = this; this.children.push(c); return c }
  drop(c: Option | Node) { this.children = this.children.filter((x) => x !== c) }
  set innerHTML(_: string) { this.children = [] } }
class Select extends Node { private picked: Option | null | undefined
  get options(): Option[] { return this.children.flatMap((c) => c instanceof Option ? [c] : c.children as Option[]) }
  get value() { if (this.picked === null) return ''; const o = this.options
    return (this.picked && o.includes(this.picked) ? this.picked : o[0])?.value ?? '' }
  set value(v: string) { this.picked = this.options.find((o) => o.value === v) ?? null }
  querySelector() { return this.children.find((c) => !(c instanceof Option)) ?? null } }

function page() {
  const select = new Select()
  select.appendChild(new Option())
  const group = new Node()
  select.appendChild(group)
  const document = {
    getElementById: (id: string) => (id === 'cbModelClaudeGroup' ? group : null),
    querySelectorAll: () => [select],
    createElement: () => new Option(),
  }
  const code = ['rememberModelChoices', 'keepSelectValue', 'fillClaudeModelGroups'].map(source).join('\n')
  const api = new Function('document', 't', `${code}\nreturn { fill: fillClaudeModelGroups }`)(document, (k: string) => k) as { fill(d: unknown): void }
  return { select, ...api }
}

const list = (...ids: string[]) => ({ claude: ids.map((id) => ({ id, label: id })), claudeUj: [] })

describe('a refilled model dropdown keeps the choice (#1012)', () => {
  it('the saved model stays selected when the list is loaded again', () => {
    const p = page()
    p.fill(list('claude-opus-5-5', 'claude-sonnet-5-5'))
    p.select.value = 'claude-sonnet-5-5'
    p.fill(list('claude-opus-5-5', 'claude-sonnet-5-5'))
    expect(p.select.value).toBe('claude-sonnet-5-5')
  })

  it('a choice the new list lacks stays selected, once, and no duplicate remains later', () => {
    const p = page()
    p.fill(list('claude-sonnet-5-5'))
    p.select.value = 'claude-sonnet-5-5'
    p.fill(list('claude-opus-5-5'))
    p.fill(list('claude-opus-5-5'))
    expect(p.select.value).toBe('claude-sonnet-5-5')
    expect(p.select.options.filter((o) => o.value === 'claude-sonnet-5-5')).toHaveLength(1)
    p.fill(list('claude-opus-5-5', 'claude-sonnet-5-5'))
    expect(p.select.options.filter((o) => o.value === 'claude-sonnet-5-5')).toHaveLength(1)
  })

  it('"default" stays "default"', () => {
    const p = page()
    p.fill(list('claude-opus-5-5'))
    p.select.value = ''
    p.fill(list('claude-opus-5-5'))
    expect(p.select.value).toBe('')
  })

  it('every refill of the model groups goes through the same guard', () => {
    for (const name of ['loadAvailableModels', 'loadOllamaModels']) expect(source(name)).toContain('rememberModelChoices()')
    expect(APP).toContain("keepSelectValue(model, cfg.CODE_MODEL || '')")
  })
})
