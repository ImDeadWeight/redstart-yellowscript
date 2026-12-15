// =============================================================================
// Docs the model keeps about the code, checked against the code they describe.
// =============================================================================
// A model keeps reference docs in .yellowscript/ (NOTES.md, and docs of its
// own such as .yellowscript/docs/gateway.md): what an API returns, how a
// module is wired. Verified once, such a claim rots when the code under it
// changes, and nothing says so: "GET /notebook/:page returns { page }" was
// wrong, the doc was trusted, and the bug shipped (Qwen in
// Redstart-Blueprints, 2026-12-15: "there's no 're-verify this doc claim'
// affordance").
//
// So when one of those docs is read, the source files it names are checked:
// any changed after the doc was last written are listed with the doc, as
// claims to re-check. No format to follow: a path the doc mentions (in
// backticks or not, with or without :line) is enough. The doc's own
// modification time stands in for "when it was verified", so editing the doc
// (fixing the claim) clears the note.
//
// No `vscode` import.
// =============================================================================

import * as fsp from 'node:fs/promises'
import * as path from 'node:path'

/** Path-like words with a source extension, optionally :line or :line:col. */
const PATH_LIKE = /(?<![\w/\\.-])((?:[\w@.+\[\]-]+[/\\])*[\w@.+\[\]-]+\.(?:ts|tsx|js|jsx|mjs|cjs|svelte|vue|rs|py|go|java|kt|cs|rb|php|json|toml|yaml|yml|sql|css|scss|html))(?::\d+(?::\d+)?)?(?![\w/\\])/g

/** Most names checked per doc, and listed in the note. */
const MAX_CHECKED = 60
const MAX_LISTED = 8
/** A save a second after the doc is the same moment, not a change since. */
const SLACK_MS = 1_000

/** True for a doc this applies to: markdown in a .yellowscript folder. */
export function isKeptDoc(absolute: string): boolean {
  return /\.(md|markdown)$/i.test(absolute) && absolute.split(/[\\/]/).includes('.yellowscript')
}

/** The distinct path-like names in a doc, in order. */
export function namedPaths(text: string): string[] {
  const seen = new Set<string>()
  for (const m of text.matchAll(PATH_LIKE)) {
    const p = m[1]!.replace(/\\/g, '/').replace(/^\.\//, '')
    if (/^https?:/i.test(p) || p.includes('://')) continue
    seen.add(p)
    if (seen.size >= MAX_CHECKED) break
  }
  return [...seen]
}

/**
 * The note for a kept doc whose named files changed after it was written, or
 * null. `roots` are where a named path is looked for (the workspace roots,
 * then the folders it may read): the first that has it counts.
 */
export async function staleDocNote(absolute: string, text: string, docMtimeMs: number, roots: readonly string[]): Promise<string | null> {
  if (!isKeptDoc(absolute)) return null
  const names = namedPaths(text)
  if (names.length === 0) return null
  // A name is often relative to a project one folder down (src/lib/api.ts
  // for app/src/lib/api.ts): those folders are looked in after each root.
  const bases: string[] = []
  for (const root of roots) {
    bases.push(root)
    const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== 'target') bases.push(path.join(root, e.name))
    }
  }
  const changed: { name: string; mtimeMs: number }[] = []
  for (const name of names) {
    for (const root of bases.slice(0, 40)) {
      const candidate = path.resolve(root, name)
      // Only inside the root it was joined to: a ../ name is not followed out.
      const rel = path.relative(root, candidate)
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue
      const stat = await fsp.stat(candidate).catch(() => null)
      if (!stat?.isFile()) continue
      if (stat.mtimeMs > docMtimeMs + SLACK_MS) changed.push({ name, mtimeMs: stat.mtimeMs })
      break
    }
  }
  if (changed.length === 0) return null
  changed.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const shown = changed.slice(0, MAX_LISTED).map((c) => `${c.name} (${new Date(c.mtimeMs).toISOString().slice(0, 16).replace('T', ' ')})`)
  const more = changed.length > MAX_LISTED ? `, and ${changed.length - MAX_LISTED} more` : ''
  const written = new Date(docMtimeMs).toISOString().slice(0, 16).replace('T', ' ')
  return (
    `[Possibly stale: ${changed.length} file(s) this doc names changed after it was last written (${written}): ` +
    `${shown.join(', ')}${more}. Re-check what it says about them against the code before relying on it, and correct the doc if it is wrong.]`
  )
}
