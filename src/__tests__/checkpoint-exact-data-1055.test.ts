// #1055: a live summary dropped "T50-T58" and the checker noticed only the loose
// "50". Every number, version, id, range and name of a requirement must now come
// back as written, in the line of that requirement.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const HOOKS = path.resolve(__dirname, '../../scripts/hooks')

function py<T>(code: string, input: unknown): T {
  const r = spawnSync('python3', ['-c',
    `import sys, json\nsys.path.insert(0, ${JSON.stringify(HOOKS)})\nimport checkpoint_parts as c\nd = json.load(sys.stdin)\n${code}`],
  { input: JSON.stringify(input), encoding: 'utf-8' })
  if (r.status !== 0) throw new Error(r.stderr)
  return JSON.parse(r.stdout) as T
}

const ITEM = '[tulajdonos Telegramon] A törléseket a T50–T58 triggerek naplózzák; a 2.0.7 helyett 2.0.8 kell '
  + '(CVE-2026-90711), a claim_id és a report_sha256 egyezzen, a 29/36-os pont marad, 123 612 token, '
  + 'a deleteProject útvonal és a scripts/hooks/replay-verify.py változatlan, ::ffff:10.0.0.0/8, --part 2, 409-es válasz.'
const TOKENS = ['T50-T58', '2.0.7', '2.0.8', 'CVE-2026-90711', 'claim_id', 'report_sha256', '29/36', '123612',
  'deleteProject', 'scripts/hooks/replay-verify.py', '::ffff:10.0.0.0/8', '--part', '2', '409']

const GOOD = 'T50–T58 triggerek; 2.0.7 -> **2.0.8**, CVE-2026-90711; `claim_id`, `report_sha256`; 29/36; 123612 token; '
  + 'deleteProject; scripts/hooks/replay-verify.py; ::ffff:10.0.0.0/8; --part 2; 409.'

function verdict(say: string, elsewhere = ''): { ok: boolean; why: string } {
  return py(`
i = d["item"]
s = "## KIKOTESEK\\nKIKOTES %s | \\"%s\\" | %s\\n\\n## EGYEB\\n%s" % (c.item_id(i), c.item_quote(i), d["say"], d["elsewhere"])
ok, why = c.check_constraint(i, s)
print(json.dumps({"ok": ok, "why": why}))`, { item: ITEM, say, elsewhere })
}

describe('exact data of a requirement (#1055)', () => {
  it('finds numbers, versions, ids, ranges, names and paths', () => {
    expect(py('print(json.dumps(c.exact_tokens(d)))', ITEM)).toEqual(TOKENS)
  })

  it('accepts a line that carries all of them, with other dashes, spacing and markdown', () => {
    expect(verdict(GOOD)).toEqual({ ok: true, why: '' })
    expect(verdict(GOOD.replace('T50–T58', 'T50 - T58').replace('123612', '123 612'))).toEqual({ ok: true, why: '' })
  })

  it.each([
    ['T50–T58', 'T1–T58', 'T50-T58'],
    ['T50–T58', 'T50–T57', 'T50-T58'],
    ['T50–T58', 'T50 és T58', 'T50-T58'],
    ['T50–T58', 'T 58', 'T50-T58'],
    ['2.0.7 ->', '2.0 ->', '2.0.7'],
    ['CVE-2026-90711', 'CVE-2026-9071', 'CVE-2026-90711'],
    ['`claim_id`', 'claim azonosító', 'claim_id'],
    ['29/36', '29/34', '29/36'],
    ['123612', '123621', '123612'],
    ['409', '4090', '409'],
    ['10.0.0.0/8', '10.0.0.0/24', '::ffff:10.0.0.0/8'],
    ['replay-verify.py', 'replay.py', 'scripts/hooks/replay-verify.py'],
  ])('rejects %s turned into %s', (from, to, lost) => {
    const r = verdict(GOOD.replace(from, to))
    expect(r.ok).toBe(false)
    expect(r.why).toContain(lost)
  })

  it('does not accept a value that stands somewhere else in the summary', () => {
    const r = verdict(GOOD.replace('T50–T58 ', ''), 'T50–T58 és 50')
    expect(r.ok).toBe(false)
    expect(r.why).toContain('(1): T50-T58')
  })

  it('does not take a value from the quoted opening words as carried over', () => {
    const r = verdict(GOOD.replace('2.0.7 -> ', ''))  // "2.0.7" is also in the quote
    expect(r.ok).toBe(false)
    expect(r.why).toContain('2.0.7')
  })

  it('does not count the numbers of a list, but keeps a number that ends a sentence', () => {
    expect(py('print(json.dumps(c.exact_tokens(d)))', '1. Első teendő. 2. Második teendő. 3. Harmadik.')).toEqual([])
    expect(py('print(json.dumps(c.exact_tokens(d)))', 'A határ 8. Utána állj meg.')).toEqual(['8'])
  })

  it('tells the summarizer up front what it must keep', () => {
    const rules = py<string>('print(json.dumps(c.compaction_rules([d])))', ITEM)
    expect(rules).toContain('JELOLESEK ')
    for (const t of TOKENS) expect(rules).toContain(t)
  })
})
