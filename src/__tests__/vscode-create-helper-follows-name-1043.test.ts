// #1043: on a new install the folder chooser has no executor yet. The create form said "type a name first" and kept
// saying it after the name was typed, so the install button never appeared.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const SRC = readFileSync(new URL('../../web/vscode-setup.js', import.meta.url), 'utf8')

type Listener = (e: { target: { id: string; value: string; closest: () => null } }) => void

function mount() {
  const listeners: Record<string, Listener> = {}
  const body = { innerHTML: '', _html: '' }
  const helper = { innerHTML: '' }
  const overlay = {
    classList: { contains: () => true },
    addEventListener: (type: string, fn: Listener) => { listeners[type] = fn },
  }
  const document = {
    getElementById: (id: string) =>
      id === 'vscOverlay' ? overlay : id === 'vscBody' ? body
        : id === 'vscHelper' ? (body.innerHTML.includes('id="vscHelper"') ? helper : null) : null,
  }
  const window: Record<string, unknown> = {}
  const same = (s: string) => s
  // No executor answers the folder chooser: the state of a new install.
  const fetch = async (url: string) => ({
    ok: true,
    json: async () => url.startsWith('/api/code/browse/') ? { status: 'no_worker' }
      : url === '/api/code/browse' ? { id: 'b1' }
        : { canInstall: true, installed: true },
  })
  new Function('window', 'document', 'fetch', 't', 'escapeHtml', 'escapeAttr', 'openModal', 'closeModal', 'showToast', 'setTimeout', 'clearTimeout', SRC)(
    window, document, fetch, same, same, same, () => {}, () => {}, () => {}, () => 0, () => {})
  return { listeners, body, helper, api: window['MarvinVsCode'] as { open(): void } }
}

const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }

describe('create form without an executor (#1043)', () => {
  it('the install button appears as soon as a name is typed', async () => {
    const page = mount()
    page.api.open()
    page.listeners['click']!({ target: { id: '', value: '', closest: ((sel: string) => sel === '[data-vsc]' ? { getAttribute: () => 'create' } : null) as () => null } })
    await settle()
    expect(page.body.innerHTML).toContain('vsc.create.helper_name_first')
    page.listeners['input']!({ target: { id: 'vscName', value: 'weboldal', closest: () => null } })
    expect(page.helper.innerHTML).toContain('data-vsc="helper"')
    expect(page.helper.innerHTML).not.toContain('vsc.create.helper_name_first')
  })
})
