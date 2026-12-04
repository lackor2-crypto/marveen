// #1059: with the interface set to English, the status filter of the Approvals
// page (and its refresh button and reject prompt) stayed Hungarian. These must
// be translated outright, not merely listed in the known-debt baseline.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { scanHtml, scanJs } from './helpers/i18n-scan.js'

const ROOT = join(__dirname, '..', '..')
const html = join(ROOT, 'web', 'index.html')

describe('#1059 Approvals page in English', () => {
  it('has no untranslated Hungarian text in its markup', () => {
    const lines = readFileSync(html, 'utf-8').split('\n')
    const from = lines.findIndex(l => l.includes('id="approvalsPage"')) + 1
    const to = lines.findIndex(l => l.includes('id="approvalsPagination"')) + 1
    expect(from).toBeGreaterThan(0)
    expect(to).toBeGreaterThan(from)
    expect(scanHtml(html).filter(h => h.line >= from && h.line <= to).map(h => h.text)).toEqual([])
  })

  it('asks for the rejection reason in the chosen language', () => {
    const left = scanJs(join(ROOT, 'web', 'app.js')).filter(h => h.text.startsWith('Elutasítás indoka'))
    expect(left).toEqual([])
  })
})
