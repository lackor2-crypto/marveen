// Found in the #991 browser run: the activity page labelled a signed-out agent "quota exhausted". The chip knew only
// "not running" and called every other reason a spent quota, so the owner waited for a reset instead of signing in.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

const web = join(__dirname, '..', '..', 'web')
const app = readFileSync(join(web, 'app.js'), 'utf8')

const from = app.indexOf('function availabilityChip(')
const source = app.slice(from, app.indexOf('\nasync function loadActivity(', from))

function dictionary(lang: 'hu' | 'en'): Record<string, string> {
  const text = readFileSync(join(web, 'lang', `${lang}.js`), 'utf8')
  return Object.fromEntries([...text.matchAll(/'(activity\.avail\.[a-z_]+)':\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => [m[1]!, m[2]!]))
}

function chip(lang: 'hu' | 'en', reason: string): string {
  const dict = dictionary(lang)
  return runInNewContext(`${source}\navailabilityChip('worker')`, {
    activityAvailability: { worker: { available: false, reason, resetsAt: null } },
    escapeHtml: (s: string) => s,
    t: (key: string) => dict[key] ?? key,
    window: { _lang: lang },
  }) as string
}

describe('the activity page names why an agent cannot work', () => {
  it.each([['hu', 'nincs bejelentkezve', 'kimerült a keret'], ['en', 'signed out', 'quota exhausted']] as const)(
    '%s: a signed-out agent is not called out of quota', (lang, signedOut, quota) => {
      const html = chip(lang, 'signed_out')
      expect(html).toContain(`>${signedOut}</span>`)
      expect(html).not.toContain(quota)
      // The tooltip says what to do about it.
      expect(html).toContain(dictionary(lang)['activity.avail.signed_out_tip'])
      expect(dictionary(lang)['activity.avail.signed_out_tip']).toBeTruthy()
    })

  it.each([['quota', 'quota exhausted'], ['stopped', 'not running']])('%s keeps its own label', (reason, label) => {
    expect(chip('en', reason)).toContain(`>${label}</span>`)
  })
})
