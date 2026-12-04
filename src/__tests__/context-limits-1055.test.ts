// #1055: defaults that fit together, a blocking streak that ends, a compaction
// ceiling for the VS Code programmers, and one registration per hook script.
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { blockStreakStart, DEFAULT_THRESHOLD_TOKENS } from '../context-restart-gate.js'
import { maxGateTokensFor } from '../context-mechanisms.js'
import { upgradeLegacyHookCommands } from '../web/agent-scaffold.js'

const ROOT = join(__dirname, '..', '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf-8')

describe('defaults on a fresh install', () => {
  it('the default gate threshold is accepted next to the default CLI setting', () => {
    const cli = Number(/env\['AUTOCOMPACT_TOKENS'\] \?\? '(\d+)'/.exec(read('src/config.ts'))![1])
    expect(cli).toBe(250_000)
    expect(read('.env.example')).toContain('AUTOCOMPACT_TOKENS=250000')
    expect(DEFAULT_THRESHOLD_TOKENS).toBe(146_000)
    expect(DEFAULT_THRESHOLD_TOKENS).toBeLessThanOrEqual(maxGateTokensFor(cli))
  })
})

describe('the blocking streak', () => {
  const T = 146_000
  const old = 1000
  const at = (reason: string, contextTokens: number | null, previous: number | null = old, paneUsageLimited = false) =>
    blockStreakStart(previous, { reason, contextTokens, paneUsageLimited }, T, 9_000_000)

  it('ends when the agent is back under the threshold', () => {
    expect(at('below-threshold (27178 < 146000)', 27_178)).toBeNull()
  })
  it('ends when the agent is not running or waits for its quota window', () => {
    expect(at('agent-not-running (no session to compact)', null)).toBeNull()
    expect(at('quota-blocked (x)', 200_000)).toBeNull()
    expect(at('pane-usage-limited (x)', 200_000, old, true)).toBeNull()
  })
  it('starts above the threshold and keeps its first time', () => {
    expect(at('pane-busy (mid-turn, not safe)', 184_000, null)).toBe(9_000_000)
    expect(at('pane-busy (mid-turn, not safe)', 184_000)).toBe(old)
    expect(at('pane-not-capturable (fail-closed)', null)).toBe(old)
    expect(at('pane-not-capturable (fail-closed)', null, null)).toBeNull()
  })
})

describe('VS Code programmer task runs', () => {
  it('get the ceiling from the dashboard, only if their claude knows the flag', () => {
    expect(read('src/web/routes/code.ts')).toContain('autocompactTokens: AUTOCOMPACT_TOKENS')
    const ps1 = read('scripts/windows/marvin-code-worker.ps1')
    expect(ps1).toContain('$claudeArgs += Get-AutocompactArg $wsl $Task.autocompactTokens')
    expect(ps1).toContain("$help.Contains('--autocompact')")
  })
})

describe('one registration per hook script', () => {
  // A script that exists: the upgrade pass refuses template commands pointing nowhere.
  const real = join(ROOT, 'scripts', 'hooks', 'settings_hook_dedupe.py')
  const wrapper = `bash -c '[ -f ${real} ] && exec python3 ${real}; exit 0'`
  const foreign = { type: 'command', command: 'echo mine' }
  const tpl = { Stop: [{ hooks: [{ type: 'command', command: wrapper }] }] }

  it('two command forms of one script end up as one', () => {
    const existing = {
      Stop: [{ hooks: [{ type: 'command', command: wrapper }, foreign, foreign] },
        { hooks: [{ type: 'command', command: '/usr/bin/python3 /home/u/.claude/hooks/settings_hook_dedupe.py' }] }],
    }
    expect(upgradeLegacyHookCommands(existing, tpl)).toBe(true)
    expect(existing.Stop).toEqual([{ hooks: [{ type: 'command', command: wrapper }, foreign, foreign] }])
    expect(upgradeLegacyHookCommands(existing, tpl)).toBe(false)
  })

  it('the installers recognise the wrapper form and drop extra copies', () => {
    const script = [
      'import json, sys',
      'sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True',
      'from settings_hook_dedupe import keep_one',
      'g = json.loads(sys.argv[2])',
      "print(json.dumps([keep_one(g, 'p.py'), g]))",
    ].join('\n')
    const first = "bash -c '[ -f /r/p.py ] && exec python3 /r/p.py; exit 0'"
    const groups = [{ hooks: [{ command: first }, { command: 'py /h/p.py' }, { command: 'py /h/p_clear.py' }] }]
    const [result, after] = JSON.parse(execFileSync('python3', ['-c', script, join(ROOT, 'scripts', 'hooks'), JSON.stringify(groups)], { encoding: 'utf-8' }))
    expect(result).toEqual([true, 1])
    expect(after).toEqual([{ hooks: [{ command: first }, { command: 'py /h/p_clear.py' }] }])
    for (const installer of ['scripts/install-telegram-progress-hook.sh', 'scripts/install-channel-image-hook.sh']) {
      expect(read(installer)).toContain('from settings_hook_dedupe import keep_one')
    }
  })
})
