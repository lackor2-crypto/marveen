// #1010: land-pr.sh runs with `set -euo pipefail`, and some of its reads piped a producer into a reader that quits
// early (`head -n1`, `grep -q`). The producer then dies of SIGPIPE and the pipeline "fails": the CI wait exited 141
// without a word (seen while landing #991), and the pre-push checks could answer the opposite of the truth on a large
// diff. Each section is cut out of the real script and fed more than a pipe holds.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const script = readFileSync(join(__dirname, '..', '..', 'scripts', 'land-pr.sh'), 'utf8')

function between(from: string, to: string): string {
  const a = script.indexOf(from)
  const b = script.indexOf(to, a + from.length)
  expect(a, from).toBeGreaterThan(0)
  expect(b, to).toBeGreaterThan(a)
  return script.slice(a, b)
}

// `big` prints far more than the 64 KiB pipe buffer, so an early-quitting reader always breaks the pipe.
function run(body: string) {
  const prelude = 'set -euo pipefail\nbig() { head -c 600000 /dev/zero | tr "\\0" x | fold -w 80; }\nMAIN_REF=origin/main\nBODY=""\n'
  const r = spawnSync('bash', ['-c', prelude + body], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

describe('#1010: land-pr.sh survives a large answer', () => {
  const split = () => between('  roll_rc=$?\n  set -e\n', '\n  if [ "$roll_rc" -ne 0 ]').replace('  roll_rc=$?\n  set -e\n', '')

  it('separates the PR head from a large check rollup', () => {
    const r = run(`head_and_roll="abc123"$'\\n'"$(head -c 200000 /dev/zero | tr '\\0' x)"\n${split()}\nprintf '%s %s' "$pr_head" "\${#roll}"`)
    expect(r).toMatchObject({ code: 0, out: 'abc123 200000' })
  })

  it('a one-line gh error stays the head, with an empty rollup', () => {
    const r = run(`head_and_roll="HTTP 401: Bad credentials"\n${split()}\nprintf '%s|%s' "$pr_head" "$roll"`)
    expect(r).toMatchObject({ code: 0, out: 'HTTP 401: Bad credentials|' })
  })

  it('still warns about a web/ change on a large diff', () => {
    const r = run(`git() { echo web/app.js; big; }\n${between('# #763:', '# #766:')}`)
    expect(r.code).toBe(0)
    expect(r.err).toContain('FELULET')
  })

  it('still warns about a new Vault id on a large diff', () => {
    const r = run(`git() { echo "+  getSecret('NEW_ID')"; big | sed 's/^/+/'; }\n${between('# #766:', '# #823')}`)
    expect(r.code).toBe(0)
    expect(r.err).toContain('KULSO FUGGOSEG')
  })

  it('does not refuse a fix commit that has a test among very many files', () => {
    const gate = between('NOTEST_FIXES=""', 'if [ -n "$NOTEST_FIXES" ]')
    const fake = 'git() { case "$1 $2" in "log "*) echo abc123 ;; "show --name-only") echo src/__tests__/a.test.ts; big ;; *) echo "  abc123 fix: x" ;; esac; }'
    const r = run(`${fake}\n${gate}\nprintf '[%s]' "$NOTEST_FIXES"`)
    expect(r).toMatchObject({ code: 0, out: '[]' })
  })
})
