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

// What a faithful summarizer writes: the requirement line and one numbered line per datum.
const table = (values: string[] = TOKENS) => values.map((v, i) => [i + 1, v] as const)

function verdict(rows: readonly (readonly [number, string])[], extra = '', item = ITEM): { ok: boolean; why: string } {
  return py(`
i = d["item"]
rows = "\\n".join("ADAT %s.%d = %s" % (c.item_id(i), n, v) for n, v in d["rows"])
s = "## KIKOTESEK\\nKIKOTES %s | \\"%s\\" | mit ker\\n%s\\n\\n## EGYEB\\n%s" % (c.item_id(i), c.item_quote(i), rows, d["extra"])
ok, why = c.check_constraint(i, s)
print(json.dumps({"ok": ok, "why": why}))`, { item, rows, extra })
}

describe('exact data of a requirement (#1055)', () => {
  it('finds numbers, versions, ids, ranges, names and paths', () => {
    expect(py('print(json.dumps(c.exact_tokens(d)))', ITEM)).toEqual(TOKENS)
  })

  it('accepts every datum on its own numbered line, with other dashes, spacing, case and markdown', () => {
    expect(verdict(table())).toEqual({ ok: true, why: '' })
    const other = TOKENS.map((t) => (t === 'T50-T58' ? '**T50 – T58**' : t === '123612' ? '123 612' : t === '2.0.8' ? '`2.0.8`.' : t))
    expect(verdict(table(other))).toEqual({ ok: true, why: '' })
  })

  it.each([
    ['T50-T58', 'T1-T58'], ['T50-T58', 'T50-T57'], ['T50-T58', 'T50 és T58'], ['T50-T58', '58'],
    ['2.0.7', '2.0'], ['CVE-2026-90711', 'CVE-2026-9071'], ['claim_id', 'claim azonosító'], ['29/36', '29/34'],
    ['123612', '123621'], ['409', '4090'], ['::ffff:10.0.0.0/8', '::ffff:10.0.0.0/24'],
    ['scripts/hooks/replay-verify.py', 'replay.py'],
  ])('fails when %s is changed into %s', (from, to) => {
    const r = verdict(table(TOKENS.map((t) => (t === from ? to : t))))
    expect(r.ok).toBe(false)
    expect(r.why).toContain(`${from} megvaltozott`)
  })

  it('fails when two values are swapped', () => {
    const r = verdict(table(TOKENS.map((t) => (t === '2.0.7' ? '2.0.8' : t === '2.0.8' ? '2.0.7' : t))))
    expect(r.ok).toBe(false)
    expect(r.why).toContain('2.0.7 felcserelve (2.0.8)')
    expect(r.why).toContain('2.0.8 felcserelve (2.0.7)')
  })

  it('fails when a line is missing, even if the value stands elsewhere in the summary', () => {
    const r = verdict(table().filter(([, v]) => v !== 'T50-T58'), 'T50–T58, ADAT 00000000.1 = T50-T58')
    expect(r.ok).toBe(false)
    expect(r.why).toContain('(1): 1. T50-T58 hianyzik')
  })

  it('fails when the same datum is stated twice with different values', () => {
    expect(verdict([...table(), [1, 'T1-T58'] as const]).ok).toBe(false)
  })

  it('a long message: every one of 60 ranges and versions is its own datum, losing any one fails', () => {
    const parts = Array.from({ length: 30 }, (_, i) => `a ${i + 1}. lépés a T${100 + i * 10}–T${105 + i * 10} triggereket a ${i}.4.${i + 7} verzióban kéri, `)
    const long = '[tulajdonos Telegramon] ' + parts.join('és hosszú magyarázat következik utána. '.repeat(3))
    const values = py<string[]>('print(json.dumps(c.exact_tokens(d)))', long)
    expect(values.filter((v) => /^T\d+-T\d+$/.test(v))).toHaveLength(30)
    expect(values.filter((v) => /^\d+\.4\.\d+$/.test(v))).toHaveLength(30)
    expect(verdict(table(values), '', long).ok).toBe(true)
    expect(verdict(table(values).filter(([n]) => n !== 47), '', long).why).toContain('(1): 47. ')
  })

  it('does not count the numbers of a list, but keeps a number that ends a sentence', () => {
    expect(py('print(json.dumps(c.exact_tokens(d)))', '1. Első teendő. 2. Második teendő. 3. Harmadik.')).toEqual([])
    expect(py('print(json.dumps(c.exact_tokens(d)))', 'A határ 8. Utána állj meg.')).toEqual(['8'])
  })

  it('gives the summarizer the numbered lines up front', () => {
    const rules = py<string>('print(json.dumps(c.compaction_rules([d])))', ITEM)
    TOKENS.forEach((t, i) => expect(rules).toMatch(new RegExp(`ADAT [0-9a-f]{8}\\.${i + 1} = ${t.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\n`)))
  })
})
