// Owner's law (2026-12-06, TG 9941, #1070/#1057): the agent marked as the one who issues the work first checks whether
// the job can be split safely, splits it across as many live agents as there are, does its own part, and speed comes
// before tokens. An agent without the mark that gets work straight from the owner does not pass it on.
// The generator hook ran for real here: before the fix it only named roles and said nothing about splitting.
import { execFile } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DISPATCHER_DECIDES_DISPATCH_EN, DISPATCHER_DECIDES_DISPATCH_HU } from '../dispatcher-decides-rule.js'
import { buildDispatcherDecidesBody } from '../web/agent-scaffold.js'

const ROOT = resolve(__dirname, '../..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf-8')

let fake = ''
function run(agent: string): Promise<string> {
  return new Promise((ok, bad) => {
    const child = execFile('python3', [join(fake, 'scripts', 'hooks', 'broker-role.py')],
      { env: { ...process.env, WEB_PORT: '1', MAIN_AGENT_ID: 'mainbot' }, timeout: 15000 },
      (err, stdout) => (err ? bad(err) : ok(stdout)))
    child.stdin!.end(JSON.stringify({ cwd: join(fake, 'agents', agent) }))
  })
}

beforeAll(() => {
  fake = mkdtempSync(join(tmpdir(), 'parallel-split-'))
  mkdirSync(join(fake, 'scripts', 'hooks'), { recursive: true })
  copyFileSync(join(ROOT, 'scripts/hooks/broker-role.py'), join(fake, 'scripts', 'hooks', 'broker-role.py'))
  mkdirSync(join(fake, 'store'))
  mkdirSync(join(fake, 'agents', 'issuer'), { recursive: true })
  mkdirSync(join(fake, 'agents', 'plain'), { recursive: true })
  writeFileSync(join(fake, 'store', 'context-broker.json'), JSON.stringify({ designated: 'issuer' }))
})
afterAll(() => { rmSync(fake, { recursive: true, force: true }) })

describe('parallel split: speed first, tokens second', () => {
  it('the issuing agent is told to check splittability first and split across every available agent', async () => {
    const out = await run('issuer')
    expect(out).toContain('PARHUZAMOSAN dolgozz')
    expect(out).toContain('GYORSASAG az elso szempont')
    expect(out).toContain('ELSO\nlepesben vizsgald meg')
    expect(out).toContain('annyi fele, ahany elerheto agens')
    expect(out).toContain('/api/agents/availability')
    expect(out).toContain('visszajelzi, hogy kesz es mit csinalt')
    expect(out).toContain('egyedul')
    expect(out).toContain('/api/context-broker/split-dispatch')
    expect(out).toContain('"parts":[{"title"')
  })
  it('an agent without the mark that got work from the owner does it all itself', async () => {
    const out = await run('plain')
    expect(out).toContain('KOZVETLENUL a tulajdonostol kaptad')
    expect(out).toContain('egyedul, vegig te csinalod meg')
  })
  it('the rule text (CLAUDE.md block, digest, every code-session prompt) says it in both languages', () => {
    for (const body of [buildDispatcherDecidesBody(), DISPATCHER_DECIDES_DISPATCH_HU]) {
      expect(body).toContain('GYORSASAG')
      expect(body).toContain('szetbonthato')
      expect(body).toContain('kette bontod')
    }
    expect(buildDispatcherDecidesBody()).toContain('NEM adja tovabb')
    expect(buildDispatcherDecidesBody()).toContain('/api/context-broker/split-dispatch')
    expect(read('seed-skills/context-broker-work-dispatch/SKILL.md')).toContain('/api/context-broker/split-dispatch')
    expect(DISPATCHER_DECIDES_DISPATCH_HU).toContain('NEM adod tovabb')
    expect(DISPATCHER_DECIDES_DISPATCH_EN).toContain('SPEED COMES FIRST')
    expect(DISPATCHER_DECIDES_DISPATCH_EN).toContain('as many parts as there are live, available agents')
    expect(DISPATCHER_DECIDES_DISPATCH_EN).toContain('you do NOT pass it on')
    expect(read('src/web/rule-digests.ts')).toContain('GYORSASAG az elso, token a masodik')
    expect(read('scripts/hooks/fresh-install-rule.py')).toContain('gyorsasag az elso (token a masodik)')
    expect(read('seed-skills/context-broker-work-dispatch/SKILL.md')).toContain('PÁRHUZAMOSÍTÁS')
  })
  it('the card help text says it on screen, in Hungarian and English', () => {
    expect(read('web/lang/hu.js')).toContain('minden új feladatnál először megvizsgálja, hogy a munka biztonságosan szétbontható-e')
    expect(read('web/lang/en.js')).toContain('first checks whether the work can be split safely')
  })
})
