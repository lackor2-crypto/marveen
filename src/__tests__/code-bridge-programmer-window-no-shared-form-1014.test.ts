// #1014 (Boss TG 8211/8227): one programmer's window offered the permission mode and
// the model twice -- its own, and the shared "Operation" form below it. TG 8248: the same
// for the executor and the Telegram bot, "remove it everywhere there is a duplicate".
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const APP = read('../../web/app.js')
const HTML = read('../../web/index.html')

function source(name: string): string {
  const start = APP.indexOf(`  function ${name}(`)
  return APP.slice(start, APP.indexOf('\n  }\n', start) + 4)
}

function render(mine: { project: string; workspacePath?: string } | null) {
  const els: Record<string, { hidden: boolean; textContent: string; setAttribute(): void; removeAttribute(): void }> = {}
  const el = (id: string) => (els[id] ??= { hidden: false, textContent: '', setAttribute() {}, removeAttribute() {} })
  const document = { getElementById: el, querySelectorAll: () => [] }
  const fn = new Function('document', 't', 'cbWorkspaceKind', `${source('cbRenderWindowHead')}\nreturn cbRenderWindowHead`)(
    document, (k: string) => k, () => '') as (m: typeof mine) => void
  fn(mine)
  return el
}

describe("a programmer's window has no shared permission/model form (#1014)", () => {
  it('programmer window: shared form hidden, a button leads to it', () => {
    const el = render({ project: 'tozsde' })
    expect(el('cbOpsCard').hidden).toBe(true)
    expect(el('cbSharedOpenRow').hidden).toBe(false)
  })

  it('programmer window: no shared executor or shared bot box either, both tabs have the button', () => {
    const el = render({ project: 'tozsde' })
    expect(el('cbWorkerCard').hidden).toBe(true)
    expect(el('cbBotCard').hidden).toBe(true)
    expect(el('cbSharedOpenChannelRow').hidden).toBe(false)
    expect(HTML).toContain('id="cbSharedOpenChannelBtn"')
    expect(APP).toContain("tgt.id === 'cbSharedOpenChannelBtn'")
  })

  it('general window: the shared form is there, without the button', () => {
    const el = render(null)
    expect(el('cbOpsCard').hidden).toBe(false)
    expect(el('cbSharedOpenRow').hidden).toBe(true)
    expect(el('cbWorkerCard').hidden).toBe(false)
    expect(el('cbBotCard').hidden).toBe(false)
    expect(el('cbSharedOpenChannelRow').hidden).toBe(true)
  })

  it('the button and a setup step open the general window', () => {
    expect(HTML).toContain('id="cbSharedOpenBtn"')
    expect(APP).toContain("openCodeBridgeModal('', tgt.id === 'cbSharedOpenBtn' ? 'settings' : 'channel')")
    expect(APP).toContain("if (target.hidden && window._cbModalProject) openCodeBridgeModal('', 'settings')")
  })
})
