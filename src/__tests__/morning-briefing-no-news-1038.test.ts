// #1038 (owner, 2026-11-30): the shipped morning briefing has no news section -- it only burned tokens.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'

const read = (p: string) => readFileSync(join(PROJECT_ROOT, p), 'utf8')

describe('morning briefing ships without a news section (#1038)', () => {
  for (const file of ['scheduled-tasks/reggeli-napindito/SKILL.md', 'templates/CLAUDE.md.template', 'scripts/morning-briefing.sh']) {
    it(`${file} asks for no news search`, () => {
      const text = read(file)
      expect(text).not.toMatch(/AI news|AI h[ií]rek: WebSearch|AI HÍREK|email, naptár, AI hírek/i)
    })
  }
})
