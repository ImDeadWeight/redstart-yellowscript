#!/usr/bin/env node
// =============================================================================
// node scripts/cache-report.mjs <workspace folder | state.vscdb> … — how well
// llama-server's prompt cache held in a workspace's saved Yellowscript chats.
// =============================================================================
// Chats are not files: they live in VS Code's workspaceState, the SQLite file
// state.vscdb in the workspace's storage folder (found by the workspace.json
// that names the folder). This copies it to the temp folder (VS Code may hold
// it open) and reads it with node:sqlite (Node 22.5+).
//
// Per assistant message: the last request's numbers (saved on every turn), and,
// on turns saved with `requests` (one entry per request, docs/PLAN-prompt-cache.md),
// every full re-read: a request that is not the turn's first, over 2,000 tokens,
// with more than 90% of its prompt read rather than taken from the cache.
// Those are the ones that cost; "(after trim)" says a trim caused it.
//
//   node scripts/cache-report.mjs c:\github-projects\redstart-blueprints
//   node scripts/cache-report.mjs path\to\state.vscdb
// =============================================================================

import { DatabaseSync } from 'node:sqlite'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

const KEY = 'redstart.redstart-yellowscript'
const FULL_MIN_TOKENS = 2_000
const FULL_SHARE = 0.9

/** VS Code's workspaceStorage folder on this machine. */
function storageRoot() {
  const home = os.homedir()
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Code', 'User', 'workspaceStorage')
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage')
  return path.join(home, '.config', 'Code', 'User', 'workspaceStorage')
}

/** The state.vscdb for a workspace folder, or the file itself. */
function findDb(target) {
  if (target.endsWith('.vscdb')) return target
  const want = pathToFileURL(path.resolve(target)).href.toLowerCase()
  const root = storageRoot()
  for (const hash of fs.readdirSync(root)) {
    try {
      const { folder } = JSON.parse(fs.readFileSync(path.join(root, hash, 'workspace.json'), 'utf8'))
      // VS Code writes c%3A for the drive's colon.
      if (decodeURIComponent(folder ?? '').toLowerCase() === decodeURIComponent(want)) return path.join(root, hash, 'state.vscdb')
    } catch {
      // No workspace.json (an empty window): not ours.
    }
  }
  throw new Error(`No VS Code storage names ${target}`)
}

function conversations(dbPath) {
  const copy = path.join(os.tmpdir(), `cache-report-${process.pid}.vscdb`)
  fs.copyFileSync(dbPath, copy)
  try {
    const db = new DatabaseSync(copy, { readOnly: true })
    const row = db.prepare('select value from ItemTable where key = ?').get(KEY)
    db.close()
    return row ? (JSON.parse(row.value)['redstartYellowscript.conversations'] ?? []) : []
  } finally {
    fs.rmSync(copy, { force: true })
  }
}

const pad = (v, n) => String(v ?? '-').padStart(n)

function report(message) {
  const s = message.stats ?? {}
  const share = s.contextTokens ? `${Math.round((100 * (s.promptTokens ?? 0)) / s.contextTokens)}%` : '-'
  console.log(`  tools ${pad(message.tools?.length ?? 0, 3)}  last request read ${pad(s.promptTokens, 6)} of ${pad(s.contextTokens, 6)} (${share})`)
  if (!message.requests?.length) return
  let full = 0
  let read = 0
  let ms = 0
  message.requests.forEach((r, i) => {
    read += r.read
    ms += r.ms ?? 0
    const whole = r.read + r.cached
    if (i > 0 && whole > FULL_MIN_TOKENS && r.read > FULL_SHARE * whole) {
      full++
      const took = r.ms ? ` in ${(r.ms / 1000).toFixed(1)}s` : ''
      console.log(`      request ${i + 1}: full re-read, ${r.read} of ${whole} tokens${took}${r.trimmed ? ' (after trim)' : ''}`)
    }
  })
  console.log(`      ${message.requests.length} requests, ${full} full re-reads, ${read} tokens read, ${(ms / 1000).toFixed(0)}s reading prompts`)
}

const targets = process.argv.slice(2)
if (!targets.length) {
  console.error('usage: node scripts/cache-report.mjs <workspace folder | state.vscdb> …')
  process.exit(1)
}
for (const target of targets) {
  const dbPath = findDb(target)
  for (const c of conversations(dbPath)) {
    console.log(`\n${c.title ?? c.id} (${c.messages.length} messages)`)
    for (const m of c.messages) if (m.role === 'assistant') report(m)
  }
}
