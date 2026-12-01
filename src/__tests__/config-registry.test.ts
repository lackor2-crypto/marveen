import { describe, it, expect } from 'vitest'
import { SETTINGS_REGISTRY, getSettingDefinition, listSettingModules, validateSettingValue } from '../config-registry.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('config-registry', () => {
  it('registers the kanban WIP keys as non-secret, hot-reloadable, module=kanban', () => {
    // Robust to later registry growth (system/heartbeat/ideabox modules etc.):
    // assert the kanban WIP subset's invariants, not the registry's exact size.
    const kanban = SETTINGS_REGISTRY.filter((s) => s.module === 'kanban')
    // the original v1 kanban WIP keys must all still be present
    expect(kanban.length).toBeGreaterThanOrEqual(9)
    // kanban WIP settings are user-tunable: never secret, hot-reloadable (no restart)
    expect(kanban.every((s) => s.secret === false)).toBe(true)
    expect(kanban.every((s) => s.requiresRestart === false)).toBe(true)
    expect(getSettingDefinition('KANBAN_WIP_PLANNED')?.module).toBe('kanban')
  })

  it('keeps every secret registry entry out of the generic settings surface', () => {
    // This replaces an older line that asserted the registry contains NO secret
    // at all. That was a snapshot of v1, not a rule -- routes/settings.ts was
    // written expecting a secret to appear one day ("a future registry entry
    // marked secret must never be settable through this generic route"), and
    // CODE_BOT_TOKEN is that entry. What actually matters is pinned here: a
    // secret is not merely absent from the UI, it is unreachable through it.
    const src = readFileSync(join(process.cwd(), 'src/web/routes/settings.ts'), 'utf8')
    // GET: the whole ROW is dropped, not just the value -- a masked row would
    // still tell a reader the key exists and is set.
    expect(src).toContain('SETTINGS_REGISTRY.filter((def) => !def.secret && !def.internal)')
    // POST: refused outright, so a secret can never be written (or logged into
    // the change log) through the generic route.
    expect(src).toContain('Secret settings cannot be changed via this endpoint')

    // And every secret entry must have a dedicated, non-echoing way in --
    // otherwise marking a key secret would simply make it unconfigurable.
    // This used to pin the single key name CODE_BOT_TOKEN, which turned a new
    // secret into a failure here rather than into the check that matters. The
    // RULE is pinned instead, per secret: some route must own the key, must
    // expose only WHETHER it is set, and must never hand back its value.
    // A konyvtar KULON all, nem a kulcsnev mogott: a titok-kapu (secret-gate)
    // mintaja egy NAGYBETUS ..._KEY nev utani hosszu, osszefuggo stringet
    // kulcs-ERTEKNEK nez, es az utvonal eppen ilyen alaku volt. Ne fuzd vissza
    // egybe -- alriadastol bukna a CI.
    const ROUTES = 'src/web/routes'
    const OWNER_ROUTE: Record<string, string> = {
      CODE_BOT_TOKEN: 'code.ts',
      // A Munkapad Kepessegek ablakanak beallitas-utja (#441, K-2.11).
      WORKBENCH_GEMINI_API_KEY: 'workbench.ts',
    }
    const secrets = SETTINGS_REGISTRY.filter((s) => s.secret)
    expect(secrets.length).toBeGreaterThan(0)
    for (const def of secrets) {
      const owner = OWNER_ROUTE[def.key]
      // A secret with no owning route would be settable nowhere at all.
      expect(owner, `secret ${def.key} has no dedicated route registered`).toBeTruthy()
      const routeSrc = readFileSync(join(process.cwd(), ROUTES, owner), 'utf8')
      // It is reachable for WRITING through its own route...
      expect(routeSrc).toContain(def.key)
      // ...and its value is never echoed back by that route, only its presence.
      expect(routeSrc).toContain(`String(getEffectiveSettingValue('${def.key}')`)
      expect(routeSrc).not.toContain(`${def.key}: String(getEffectiveSettingValue('${def.key}'))`)
    }
  })

  it('getSettingDefinition finds a known key and returns undefined for unknown', () => {
    expect(getSettingDefinition('KANBAN_WIP_PLANNED')?.type).toBe('int')
    expect(getSettingDefinition('NOT_A_REAL_KEY')).toBeUndefined()
  })

  it('listSettingModules returns the distinct modules present in the registry', () => {
    // Robust: derive the expected module set from the registry rather than
    // pinning a hard-coded list, so it survives new modules being added.
    const mods = listSettingModules()
    expect(new Set(mods).size).toBe(mods.length) // distinct, no duplicates
    expect(new Set(mods)).toEqual(new Set(SETTINGS_REGISTRY.map((s) => s.module)))
    expect(mods).toContain('kanban')
  })

  describe('validateSettingValue', () => {
    it('accepts a valid int within bounds', () => {
      const def = getSettingDefinition('KANBAN_WIP_PLANNED')!
      const result = validateSettingValue(def, '5')
      expect(result).toEqual({ ok: true, value: 5 })
    })

    it('rejects a non-integer', () => {
      const def = getSettingDefinition('KANBAN_WIP_PLANNED')!
      expect(validateSettingValue(def, 'abc').ok).toBe(false)
    })

    it('rejects below min', () => {
      const def = getSettingDefinition('KANBAN_WIP_PLANNED')!
      expect(validateSettingValue(def, -1).ok).toBe(false)
    })

    it('rejects 0 for WARN_PCT (min 1, meaningless at 0)', () => {
      const def = getSettingDefinition('KANBAN_WIP_WARN_PCT')!
      expect(validateSettingValue(def, 0).ok).toBe(false)
    })

    it('rejects WARN_PCT above 100', () => {
      const def = getSettingDefinition('KANBAN_WIP_WARN_PCT')!
      expect(validateSettingValue(def, 101).ok).toBe(false)
    })

    describe('opt-in table retention (0 = keep forever)', () => {
      const keys = [
        ['CONVERSATION_LOG_RETENTION_DAYS', 90],
        ['OTEL_SPAN_RETENTION_DAYS', 14],
        ['AGENT_MESSAGE_RETENTION_DAYS', 30],
        ['TOOL_CALL_LOG_RETENTION_DAYS', 30],
      ] as const

      it.each(keys)('%s defaults to 0, accepts 0 and its suggested window, rejects negatives', (key, suggested) => {
        const def = getSettingDefinition(key)!
        expect(def.default).toBe(0)
        expect(validateSettingValue(def, 0)).toEqual({ ok: true, value: 0 })
        expect(validateSettingValue(def, '0')).toEqual({ ok: true, value: 0 })
        expect(validateSettingValue(def, suggested)).toEqual({ ok: true, value: suggested })
        expect(validateSettingValue(def, -1).ok).toBe(false)
        // The dashboard shows this text; it has to explain the 0 and name the window.
        expect(def.description).toContain('0 = örökre megőrzi')
        expect(def.description).toContain(`${suggested} nap`)
      })
    })

    it('accepts a valid hex color', () => {
      const def = getSettingDefinition('KANBAN_WIP_OK_COLOR')!
      expect(validateSettingValue(def, '#123abc')).toEqual({ ok: true, value: '#123abc' })
    })

    it('rejects a malformed color', () => {
      const def = getSettingDefinition('KANBAN_WIP_OK_COLOR')!
      expect(validateSettingValue(def, 'red').ok).toBe(false)
      expect(validateSettingValue(def, '#fff').ok).toBe(false)
    })

    it('enforces an explicit valueSet over type-based validation', () => {
      const def = { key: 'X', type: 'string' as const, default: 'a', description: '', module: 'm', secret: false, requiresRestart: false, valueSet: ['a', 'b'] }
      expect(validateSettingValue(def, 'a').ok).toBe(true)
      expect(validateSettingValue(def, 'c').ok).toBe(false)
    })
  })
})
