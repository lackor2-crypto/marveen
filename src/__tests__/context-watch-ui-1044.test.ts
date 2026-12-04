// #1044: the watcher's result is shown on the Overview -- "not measured yet", "found nothing" and the waste lines are three
// different things, and every sentence exists in both languages.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const app = readFileSync('web/app.js', 'utf8')
const from = app.indexOf('function contextWatchFindings(')
const src = app.slice(from, app.indexOf('async function renderOverviewContextWatch('))
const t = (k: string, p: Record<string, unknown> = {}) => `${k.replace('overview.ctxwatch.', '')}${JSON.stringify(p)}`
const escapeHtml = (s: unknown) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
const html = new Function('t', 'escapeHtml', `${src}; return contextWatchHtml`)(t, escapeHtml) as (s: unknown) => string

describe('context watch on the Overview', () => {
  it('tells "not measured yet" from "measured, found nothing"', () => {
    expect(html(null)).toContain('not_yet')
    expect(html({ totals: { sessions: 0 }, sessions: [] })).toContain('none')
  })
  it('lists the sessions with their waste, escaped', () => {
    const out = html({
      totals: { sessions: 1, requests: 9, cacheCreated: 5000, peakContext: 300000 },
      sessions: [{ project: '<p>', session: 's1', requests: 9, cacheCreated: 5000, maxContext: 300000, toolResultChars: 500000,
        bigToolResults: [30000], hooks: { 'UserPromptSubmit:x': { runs: 8, chars: 9000, distinct: 1 } } }],
    })
    expect(out).toContain('&lt;p>')
    for (const k of ['finding_context', 'finding_tools', 'finding_repeat']) expect(out).toContain(k)
    expect(out).not.toContain('no_waste')
  })
  it('is on the page, loaded with the Overview, and bilingual', () => {
    expect(readFileSync('web/index.html', 'utf8')).toContain('id="overviewContextWatchBody"')
    expect(app).toContain('    renderOverviewContextWatch()\n')
    const used = [...app.matchAll(/overview\.ctxwatch\.[a-z_]+/g)].map((m) => m[0])
    for (const f of ['web/lang/hu.js', 'web/lang/en.js']) {
      const lang = readFileSync(f, 'utf8')
      for (const k of used) expect(lang, `${f} ${k}`).toContain(`'${k}':`)
    }
  })
})
