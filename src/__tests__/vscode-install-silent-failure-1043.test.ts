// #1043: an installer that failed without printing anything left the page saying "its own message is shown below",
// with nothing below. Both renderers (VS Code install and the helper program install) share the rule.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const SRC = readFileSync(new URL('../../web/vscode-setup.js', import.meta.url), 'utf8')

function failureNote(): (key: string, detail: string | null) => string {
  const window: Record<string, unknown> = {}
  const same = (s: string) => s
  new Function('window', 'document', 't', 'escapeHtml', 'escapeAttr', SRC)(window, { getElementById: () => null }, same, same, same)
  return (window['MarvinVsCode'] as { _failureNote(key: string, detail: string | null): string })._failureNote
}

describe('installer failure without any output (#1043)', () => {
  it('says that there was no message instead of pointing at one', () => {
    for (const key of ['vsc.fail.other', 'vsc.fail.vscode_failed', 'vsc.fail.extension_failed', 'winst.fail.other', 'winst.fail.winget', 'winst.fail.other_bridge']) {
      const out = failureNote()(key, null)
      expect(out).toContain('vsc.fail.silent')
      expect(out).not.toContain(key)
    }
  })

  it('keeps the specific sentence when there is output, or when the sentence needs none', () => {
    expect(failureNote()('winst.fail.other', 'boom')).toContain('winst.fail.other')
    expect(failureNote()('winst.fail.other', 'boom')).toContain('boom')
    expect(failureNote()('winst.fail.timeout', null)).toContain('winst.fail.timeout')
  })

  it('both languages have the sentence', () => {
    for (const lang of ['hu', 'en']) {
      expect(readFileSync(new URL(`../../web/lang/${lang}.js`, import.meta.url), 'utf8')).toContain("'vsc.fail.silent':")
    }
  })
})
