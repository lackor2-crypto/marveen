// Boss, twice in one evening, watching his agent climb past a setting he had
// made: "nem lehet ezt megkadalyozni hogy 80 ezertol feljebb menjen?"
//
// Not from outside, not entirely: every ceiling this fork can enforce needs the
// agent to be idle, and an agent that works for an hour straight is not idle
// once in that hour. Claude Code's own --autocompact window is the one that
// acts mid-turn, so it goes underneath ours as the net.
//
// Two things must hold, and both are the kind that break silently:
//   - the value stays inside the range the CLI accepts (100k-1M), whatever is
//     in .env,
//   - EVERY launch path carries the flag. The dashboard (sub-agents,
//     main respawn, worker) and four shell scripts, and a fleet where only some agents have a ceiling
//     is exactly the split-behaviour this repo has been bitten by before.
import { describe, it, expect } from 'vitest'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { buildMainSessionRespawnCmd } from '../web/channel-monitor.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..', '..')

const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

describe('the autocompact window is clamped to what the CLI accepts', () => {
  const config = read('src/config.ts')

  it('clamps to the documented 100k-1M range', () => {
    expect(config).toContain('AUTOCOMPACT_MIN = 100_000')
    expect(config).toContain('AUTOCOMPACT_MAX = 1_000_000')
    expect(config).toMatch(/Math\.min\(AUTOCOMPACT_MAX, Math\.max\(AUTOCOMPACT_MIN,/)
  })

  it('treats 0 or a nonsense value as "no flag" rather than as a number', () => {
    expect(config).toMatch(/Number\.isFinite\(autocompactRaw\) && autocompactRaw > 0/)
    expect(config).toMatch(/:\s*0\b/)
  })

  it('is documented for the operator', () => {
    expect(read('.env.example')).toContain('AUTOCOMPACT_TOKENS')
  })
})

describe('every launch path carries the flag', () => {
  // The dashboard-started agents.
  it('the dashboard adds it to the spawn command', () => {
    const src = read('src/web/agent-process.ts')
    expect(src).toContain('autocompactFlag()')
    expect(src).toMatch(/\$\{autocompactFlag\(\)\}/)
  })

  // The shell launchers respawn agents on their own, without the dashboard.
  // The main session had no flag on three of these and reached 341000 tokens (#1063).
  for (const [script, bin] of [
    ['scripts/channels.sh', '$CLAUDE'],
    ['scripts/stuck-modal-guard.sh', '$CLAUDE_Q'],
    ['scripts/watchdog.sh', '${CLAUDE_BIN}'],
    ['scripts/channel-watchdog.sh', '$CLAUDE'],
  ]) {
    it(`${script} puts it on every launch command`, () => {
      const src = read(script)
      expect(src).toContain('lib/autocompact-flag.sh')
      const launches = src.split('\n').filter((l) => !l.trim().startsWith('#')
        && l.includes('--dangerously-skip-permissions') && l.includes(bin))
      expect(launches.length).toBeGreaterThan(0)
      for (const line of launches) expect(line).toContain('${AUTOCOMPACT_FLAG}')
    })
  }

  it('every main-session respawn in the dashboard passes it', () => {
    const src = read('src/web/channel-monitor.ts')
    const builds = src.match(/buildMainSessionRespawnCmd\(\{[\s\S]*?\n\s*\}\)/g) ?? []
    expect(builds.length).toBe(3)
    for (const b of builds) expect(b).toContain('autocompactFlag: autocompactFlag()')
  })

  it('the respawn command carries it', () => {
    const base = { claudePath: '/bin/claude', pluginId: 'telegram@x', model: 'm', continueSession: false }
    expect(buildMainSessionRespawnCmd({ ...base, autocompactFlag: '--autocompact 250000 ' }))
      .toContain('--dangerously-skip-permissions --autocompact 250000 --model')
    expect(buildMainSessionRespawnCmd(base)).not.toContain('--autocompact')
  })

  it('the background worker passes it', () => {
    expect(read('src/web/agent-worker.ts')).toContain('${autocompactFlag()}')
  })
})

describe('the shell helper follows the same rule as src/config.ts', () => {
  const run = (env: string | null, help = '  --autocompact <tokens>', fallback = '') => {
    const dir = mkdtempSync(join(tmpdir(), 'ac-'))
    try {
      if (env !== null) writeFileSync(join(dir, '.env'), env)
      const bin = join(dir, 'claude')
      writeFileSync(bin, `#!/bin/sh\necho '${help}'\n`, { mode: 0o755 })
      return execFileSync('bash', ['-c', 'set -euo pipefail; . "$1"; autocompact_flag "$2" "$3" "$4"', '_',
        join(ROOT, 'scripts/lib/autocompact-flag.sh'), dir, bin, fallback], { encoding: 'utf8' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  it('unset => 250000, a value is clamped, empty/0/nonsense => no flag', () => {
    expect(run(null)).toBe('--autocompact 250000 ')
    expect(run('OTHER=1\n')).toBe('--autocompact 250000 ')
    expect(run('AUTOCOMPACT_TOKENS="150000"\n')).toBe('--autocompact 150000 ')
    expect(run('AUTOCOMPACT_TOKENS=5\n')).toBe('--autocompact 100000 ')
    expect(run('AUTOCOMPACT_TOKENS=9000000\n')).toBe('--autocompact 1000000 ')
    for (const v of ['', '0', 'abc']) expect(run(`AUTOCOMPACT_TOKENS=${v}\n`)).toBe('')
  })
  it('the two watchdogs keep their earlier handling: unset or empty => 100000, no clamp', () => {
    const wd = (env: string | null) => run(env, '  --autocompact <tokens>', '100000')
    for (const env of [null, 'AUTOCOMPACT_TOKENS=\n']) expect(wd(env)).toBe('--autocompact 100000 ')
    expect(wd('AUTOCOMPACT_TOKENS=250000\n')).toBe('--autocompact 250000 ')
    expect(wd('AUTOCOMPACT_TOKENS=5\n')).toBe('--autocompact 5 ')
    expect(wd('AUTOCOMPACT_TOKENS=0\n')).toBe('')
    for (const s of ['scripts/watchdog.sh', 'scripts/channel-watchdog.sh']) {
      expect(read(s)).toMatch(/autocompact_flag "\$INSTALL_DIR" "\$CLAUDE(_BIN)?" 100000\)/)
    }
  })
  it('an older CLI without the option gets no flag', () => {
    expect(run(null, '  --model <m>')).toBe('')
  })
})

describe('the flag is probed, never assumed', () => {
  // An unknown flag would stop an agent from starting at all. A context-size
  // convenience must never be able to take the fleet down.
  it('the dashboard checks --help before using it', () => {
    expect(read('src/web/autocompact-flag.ts')).toMatch(/--help/)
    expect(read('src/web/autocompact-probe.ts')).toContain("includes(FLAG)")
    expect(read('src/web/autocompact-probe.ts')).toContain("const FLAG = '--autocompact'")
  })
})
