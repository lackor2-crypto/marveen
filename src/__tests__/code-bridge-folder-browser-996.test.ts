// #996: the folder browser of the code bridge window never showed a folder. cbFetch already returns the parsed
// body, and the poll called .json() on it again, so every good answer ended in "browsing failed".
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { PROJECT_ROOT } from '../config.js'

const app = readFileSync(join(PROJECT_ROOT, 'web', 'app.js'), 'utf8')

function fnSource(name: string): string {
  const m = new RegExp(`^( *)(?:async )?function ${name}\\(`, 'm').exec(app)
  expect(m, name).toBeTruthy()
  const rest = app.slice(m!.index)
  return rest.slice(0, rest.indexOf(`\n${m![1]}}\n`) + m![1].length + 3)
}

/** Runs the real poll with the real cbFetch over a faked network answer. */
async function poll(body: unknown, seen: { parent?: string } = {}) {
  const els = { box: { hidden: false }, list: { innerHTML: '' }, status: { textContent: 'cb.browse.waiting' } }
  const ctx = vm.createContext({
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) }),
    cbBrowseEls: () => els,
    cbBrowseStop: () => {},
    t: (k: string) => k,
    escapeHtml: (s: unknown) => String(s),
    escapeAttr: (s: unknown) => String(s),
    setTimeout: () => 0,
  })
  vm.runInContext(`let _cbBrowseTimer = null\nlet _cbBrowseParent = ''\nlet _cbBrowseRun = 0\n${fnSource('cbFetch')}\n${fnSource('cbBrowsePoll')}\ncbBrowsePoll('abc')`, ctx)
  await new Promise((r) => setImmediate(r))
  seen.parent = vm.runInContext('_cbBrowseParent', ctx)
  return els
}

const worker = readFileSync(join(PROJECT_ROOT, 'scripts', 'windows', 'marvin-code-worker.ps1'), 'utf8')

// Measured on Windows PowerShell 5.1: the list shows hidden folders (ProgramData, AppData), but opening one
// answered "Could not find item", because Get-Item skips hidden items without -Force.
describe('#996 worker: a listed hidden folder can be opened', () => {
  it('reads the opened folder and its children with -Force', () => {
    const at = worker.indexOf('function Invoke-BrowseRequests')
    const fn = worker.slice(at, worker.indexOf('function Close-RequestedSessions', at))
    const reads = fn.split('\n').filter((l) => /Get-(Item|ChildItem) -LiteralPath/.test(l))
    expect(reads).toHaveLength(2)
    for (const line of reads) expect(line).toContain('-Force')
  })
})

// While a development task runs, the main lane reports only about once a minute (after a discovery pass), so a
// browse request expired before it was picked up. The idle chat lane asks every few seconds.
describe('#996 worker: browsing works while a task runs', () => {
  it('lets both lanes answer a browse request of the claim answer', () => {
    expect(worker).toMatch(/if \(\$claim -and \$claim\.browseRequests\) \{\r?\n        Invoke-BrowseRequests/)
    expect(worker).not.toMatch(/IsChatLane\)[^\r\n]*\$claim\.browseRequests/)
  })
})
