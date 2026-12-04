#!/usr/bin/env node
// #1044: context watcher. Reads the Claude Code session transcripts (JSONL) and says what went up to the cloud:
// how big the context was per request, how much of it was tool results, hook text, repeated text.
// Read-only: it never changes a transcript. Pure functions are exported for the test; the CLI prints a report.
//
//   node scripts/context-watch.mjs [--dir <projects dir>] [--also <projects dir>]... [--since <ISO date>] [--json]
//
// Without --dir it looks in $CLAUDE_CONFIG_DIR/projects (or ~/.claude/projects), in every ~/.claude-*/projects, and
// in every --also folder: an agent with its own account keeps its transcripts outside the home folder.
import { readdirSync, readFileSync, statSync, existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'

const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12)

/** One session's numbers from its transcript lines (already parsed). */
export function analyzeSession(records, { since } = {}) {
  const out = {
    requests: 0, maxContext: 0, lastContext: 0, cacheCreated: 0, cacheRead: 0, output: 0,
    toolResultChars: 0, toolResults: 0, userChars: 0, bigToolResults: [],
    hooks: {}, repeatedHookChars: 0, repeatedHooks: 0,
  }
  const seenHook = new Map()
  for (const d of records) {
    if (since && d.timestamp && d.timestamp < since) continue
    if (d.type === 'assistant') {
      const u = (d.message && d.message.usage) || {}
      const ctx = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)
      if (!ctx) continue
      out.requests++
      out.maxContext = Math.max(out.maxContext, ctx)
      out.lastContext = ctx
      out.cacheCreated += u.cache_creation_input_tokens || 0
      out.cacheRead += u.cache_read_input_tokens || 0
      out.output += u.output_tokens || 0
    } else if (d.type === 'user') {
      const c = d.message && d.message.content
      if (typeof c === 'string') { out.userChars += c.length; continue }
      if (!Array.isArray(c)) continue
      for (const b of c) {
        if (b.type === 'tool_result') {
          const n = JSON.stringify(b.content == null ? '' : b.content).length
          out.toolResultChars += n; out.toolResults++
          if (n > 20000) out.bigToolResults.push(n)
        } else if (b.type === 'text') out.userChars += String(b.text || '').length
      }
    } else if (d.type === 'attachment' && d.attachment && d.attachment.type === 'hook_success') {
      const a = d.attachment
      const key = `${a.hookEvent}:${a.hookName}`
      const text = String(a.stdout || '')
      const h = out.hooks[key] || (out.hooks[key] = { runs: 0, chars: 0, distinct: 0 })
      h.runs++; h.chars += text.length
      const id = key + sha(text)
      if (!seenHook.has(id)) { seenHook.set(id, 1); h.distinct++ } else { out.repeatedHookChars += text.length; out.repeatedHooks++ }
    }
  }
  return out
}

/** Plain, human lines about what in a session's numbers is waste. Thresholds are in the report, not hidden. */
export function findings(s, name = '') {
  const lines = []
  const tok = (chars) => Math.round(chars / 4)
  if (s.maxContext > 200000) lines.push(`${name} a kontextus csúcsa ${s.maxContext} token (200 000 felett: minden kérés drága)`)
  if (s.toolResultChars > 400000) lines.push(`${name} a tool-eredmények ${Math.round(s.toolResultChars / 1000)} ezer karaktert tesznek ki (~${tok(s.toolResultChars)} token), ${s.bigToolResults.length} darab 20 ezer karakter fölötti`)
  for (const [k, h] of Object.entries(s.hooks)) {
    if (h.runs > 3 && h.distinct * 2 <= h.runs) lines.push(`${name} a(z) ${k} szabályszöveg ${h.runs}-szor ment fel, de csak ${h.distinct} különböző volt (${Math.round(h.chars / 1000)} ezer karakter)`)
  }
  return lines
}

function listTranscripts(dir) {
  const out = []
  if (!existsSync(dir)) return out
  for (const proj of readdirSync(dir)) {
    const p = join(dir, proj)
    let st
    try { st = statSync(p) } catch { continue }
    if (!st.isDirectory()) continue
    for (const f of readdirSync(p)) if (f.endsWith('.jsonl')) out.push({ proj, file: join(p, f), mtime: statSync(join(p, f)).mtimeMs })
  }
  return out
}

export function parseJsonl(text) {
  const rows = []
  for (const ln of text.split('\n')) {
    if (!ln) continue
    try { rows.push(JSON.parse(ln)) } catch { /* a half-written last line is not an error */ }
  }
  return rows
}

function projectDirs(arg, also = []) {
  if (arg) return [arg]
  const dirs = [...also]
  if (process.env.CLAUDE_CONFIG_DIR) dirs.push(join(process.env.CLAUDE_CONFIG_DIR, 'projects'))
  const home = homedir()
  for (const n of readdirSync(home)) if (n === '.claude' || n.startsWith('.claude-')) dirs.push(join(home, n, 'projects'))
  return dirs
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined }
  const since = opt('--since')
  const asJson = args.includes('--json')
  const also = args.flatMap((a, i) => (a === '--also' && args[i + 1] ? [args[i + 1]] : []))
  const rows = []
  const seen = new Set() // the same transcript can be reachable from two config folders (a link): it counts once
  for (const dir of projectDirs(opt('--dir'), also)) {
    for (const t of listTranscripts(dir)) {
      if (since && t.mtime < Date.parse(since)) continue
      const id = realpathSync(t.file)
      if (seen.has(id)) continue
      seen.add(id)
      const s = analyzeSession(parseJsonl(readFileSync(t.file, 'utf8')), { since })
      if (s.requests) rows.push({ project: t.proj, session: t.file.split('/').pop().replace('.jsonl', '').slice(0, 8), ...s })
    }
  }
  rows.sort((a, b) => b.cacheCreated - a.cacheCreated)
  if (asJson) console.log(JSON.stringify(rows, null, 1))
  else {
    console.log(`Munkamenetek: ${rows.length}`)
    for (const r of rows.slice(0, 15)) {
      console.log(`${r.project.slice(-28)} ${r.session}: ${r.requests} kérés, csúcs ${r.maxContext} token, új gyorsítótár ${r.cacheCreated}, tool-eredmény ${Math.round(r.toolResultChars / 1000)}e kar., ismételt szabályszöveg ${Math.round(r.repeatedHookChars / 1000)}e kar.`)
      for (const f of findings(r, '  -')) console.log(f)
    }
  }
}
