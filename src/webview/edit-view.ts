// What a file-editing tool card draws: the change itself, not the JSON the
// model sent. ys_replace becomes a line diff of old_string → new_string,
// ys_write_file the content it writes (numbered), ys_edit_file the unified
// diff it carries. Pure, so it is tested without a webview.

export type DiffLineKind = 'add' | 'del' | 'ctx' | 'hunk'

export interface DiffLine {
  kind: DiffLineKind
  text: string
  /** The line's number in the written file, where it is known (writes). */
  n?: number
}

export interface EditFileView {
  path: string
  /** create and overwrite come from ys_write_file; edit from the others. */
  change: 'create' | 'overwrite' | 'edit'
  lines: DiffLine[]
  added: number
  removed: number
}

export interface EditCardView {
  files: EditFileView[]
  /** How the review ended, read off the card's summary; null while it waits. */
  outcome: 'applied' | 'rejected' | null
  /** ys_replace with replace_all: the diff stands for every occurrence. */
  everyOccurrence: boolean
}

/** Past this many old × new lines the middle of a replace is not diffed line
 *  by line: it is shown as removed then added, which is still correct. */
const LCS_CELLS = 250_000

const EDIT_TOOLS = new Set(['ys_replace', 'ys_write_file', 'ys_edit_file'])

/** The edit a card shows, or null when it is not an edit tool or its
 *  arguments are not (yet) whole JSON; the card then falls back to the raw view. */
export function editView(card: { name: string; arguments: string; summary?: string }): EditCardView | null {
  if (!EDIT_TOOLS.has(card.name)) return null
  let args: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(card.arguments || '')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    args = parsed as Record<string, unknown>
  } catch {
    return null
  }
  const str = (k: string) => (typeof args[k] === 'string' ? (args[k] as string) : null)
  const summary = card.summary ?? ''
  const outcome = / — applied$/.test(summary) ? 'applied' : / — rejected$/.test(summary) ? 'rejected' : null

  let files: EditFileView[]
  if (card.name === 'ys_replace') {
    const path = str('path')
    const before = str('old_string')
    const after = str('new_string')
    if (path === null || before === null || after === null) return null
    files = [withCounts({ path, change: 'edit', lines: lineDiff(splitLines(before), splitLines(after)) })]
  } else if (card.name === 'ys_write_file') {
    const path = str('path')
    const content = str('content')
    if (path === null || content === null) return null
    // "ys_write_file — create (pending approval)" or "— replace (…)".
    const change = /ys_write_file — replace\b/.test(summary) ? 'overwrite' : 'create'
    const lines = splitLines(content).map((text, i): DiffLine => ({ kind: 'add', text, n: i + 1 }))
    files = [withCounts({ path, change, lines })]
  } else {
    const diff = str('diff')
    if (diff === null) return null
    files = parsePatch(diff)
    if (files.length === 0) return null
  }
  return { files, outcome, everyOccurrence: card.name === 'ys_replace' && args.replace_all === true }
}

function withCounts(file: Omit<EditFileView, 'added' | 'removed'>): EditFileView {
  let added = 0
  let removed = 0
  for (const l of file.lines) {
    if (l.kind === 'add') added++
    else if (l.kind === 'del') removed++
  }
  return { ...file, added, removed }
}

/** Lines of a string; a final newline does not make an empty last line. */
function splitLines(text: string): string[] {
  if (text === '') return []
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
}

/** A line diff: the shared start and end kept as context, the middle by
 *  longest common subsequence while it is small enough. */
export function lineDiff(a: readonly string[], b: readonly string[]): DiffLine[] {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const out: DiffLine[] = a.slice(0, start).map((text) => ({ kind: 'ctx', text }))
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  if (midA.length * midB.length > LCS_CELLS) {
    for (const text of midA) out.push({ kind: 'del', text })
    for (const text of midB) out.push({ kind: 'add', text })
  } else {
    out.push(...lcsDiff(midA, midB))
  }
  for (const text of a.slice(endA)) out.push({ kind: 'ctx', text })
  return out
}

function lcsDiff(a: readonly string[], b: readonly string[]): DiffLine[] {
  const m = a.length
  const n = b.length
  // len[i][j]: the LCS of a[i..] and b[j..], flattened.
  const len = new Uint32Array((m + 1) * (n + 1))
  const at = (i: number, j: number) => i * (n + 1) + j
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      len[at(i, j)] = a[i] === b[j] ? len[at(i + 1, j + 1)]! + 1 : Math.max(len[at(i + 1, j)]!, len[at(i, j + 1)]!)
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) {
      out.push({ kind: 'ctx', text: a[i]! })
      i++
      j++
    } else if (j < n && (i === m || len[at(i, j + 1)]! >= len[at(i + 1, j)]!)) {
      // Removals before additions reads better, so take an addition only
      // when skipping it keeps at least as long a common run.
      if (i < m && len[at(i + 1, j)]! === len[at(i, j + 1)]!) {
        out.push({ kind: 'del', text: a[i]! })
        i++
      } else {
        out.push({ kind: 'add', text: b[j]! })
        j++
      }
    } else {
      out.push({ kind: 'del', text: a[i]! })
      i++
    }
  }
  return out
}

/** A unified diff as files of lines. Headers name the file; hunks keep their
 *  @@ line; anything before the first header is dropped. */
export function parsePatch(diff: string): EditFileView[] {
  const files: Omit<EditFileView, 'added' | 'removed'>[] = []
  let current: Omit<EditFileView, 'added' | 'removed'> | null = null
  let fromNull = false
  const lines = diff.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k]!
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
      current = { path: m?.[2] ?? line.slice(11), change: 'edit', lines: [] }
      files.push(current)
      fromNull = false
      continue
    }
    if (line.startsWith('--- ') && lines[k + 1]?.startsWith('+++ ')) {
      fromNull = /^--- \/dev\/null\b/.test(line)
      const to = lines[k + 1]!.slice(4).replace(/\t.*$/, '').trim()
      const from = line.slice(4).replace(/\t.*$/, '').trim()
      const raw = to === '/dev/null' ? from : to
      const path = raw.replace(/^[ab]\//, '')
      // A `diff --git` line already opened this file; the headers only name it.
      if (!current || current.lines.length > 0 || current.path !== path) {
        current = { path, change: 'edit', lines: [] }
        files.push(current)
      }
      if (fromNull) current.change = 'create'
      k++
      continue
    }
    if (!current) continue
    if (line.startsWith('@@')) current.lines.push({ kind: 'hunk', text: line })
    else if (line.startsWith('+')) current.lines.push({ kind: 'add', text: line.slice(1) })
    else if (line.startsWith('-')) current.lines.push({ kind: 'del', text: line.slice(1) })
    else if (line.startsWith(' ') || line === '') current.lines.push({ kind: 'ctx', text: line.slice(1) })
    // "\ No newline at end of file", index lines and the like are not drawn.
  }
  return files.filter((f) => f.lines.length > 0 || f.change === 'create').map(withCounts)
}
