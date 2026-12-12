// =============================================================================
// Checks on a whole-file overwrite (ys_write_file over an existing file).
// =============================================================================
// A model can send a write whose content stops partway: the 2026-12-08 Phoenix
// chat replaced a 2.6 KB Svelte component with its first 282 characters (an
// opened <script> and three imports), the turn ending normally. Nothing looked
// at the old file, so the stub went to the card, or straight to disk under
// "Always allow edits". These checks compare the new content with the file it
// replaces:
//
//   cutOffProblem   the new content ends with something still open (a bracket,
//                   a <script>, a {#if}) where the old file closed everything.
//                   Refused, with no override: a file meant to end that way is
//                   one that does not parse.
//   shrinkProblem   a file of 40+ lines going below half its lines. Refused
//                   unless the call says `shrink: true`, so a deliberate cut
//                   costs one resend and an accidental one costs nothing.
//   unchangedNote   most of the old lines are still there: the overwrite was an
//                   edit, and the result says ys_replace would have been cheaper.
//   shrinkWarning   the card's line for an overwrite that loses half the file,
//                   whichever tool planned it.
//
// Every check is relative to the old file, so a file that was already
// unbalanced (or a language these scanners misread) never blocks a write.
// =============================================================================

/** Below this many lines a file is too small for the shrink rule. */
export const SHRINK_MIN_LINES = 40
/** Below this many lines an overwrite is cheap enough not to comment on. */
const UNCHANGED_MIN_LINES = 20
/** The share of old lines kept that makes an overwrite "an edit". */
const UNCHANGED_SHARE = 0.7
/** The card warns from this many old lines. */
const WARNING_MIN_LINES = 10

const MARKUP = new Set(['svelte', 'vue', 'html', 'htm'])
/** Languages with regex literals, which the scanner must step over. */
const JS_LIKE = new Set(['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts'])
const C_LIKE = new Set([
  ...JS_LIKE,
  'json', 'jsonc', 'json5',
  'java', 'kt', 'kts', 'scala', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'go', 'rs', 'swift', 'dart', 'php',
  'scss', 'less',
])
/** CSS has no // comments: `url(http://x)` must not start one. */
const BLOCK_COMMENTS_ONLY = new Set(['css'])

/** The file's lines, without a final empty one from a trailing newline. */
export function linesOf(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

function extensionOf(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

// ---------------------------------------------------------------------------
// The cut-off check
// ---------------------------------------------------------------------------

/** What is still open at the end of a text, or null when nothing is. */
type OpenAtEnd = string | null
/** A scan that found a closer without its opener: the scanner misread this
 *  text, so it says nothing about it. */
const MISREAD = Symbol('misread')

/** After one of these (or at the start), a `/` begins a regex, not a division. */
const REGEX_AFTER_CHARS = new Set([...'(,=:[!&|?{};+-*%<>~^'])
const REGEX_AFTER_WORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'void', 'yield', 'await', 'delete', 'instanceof', 'new', 'throw'])

/** Where a regex literal starting at `start` (its `/`) ends, or -1 when it
 *  doesn't end on its line (then it was a division after all). */
function regexEnd(text: string, start: number): number {
  let inClass = false
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\n') return -1
    if (ch === '\\') i++
    else if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) return i + 1
  }
  return -1
}

/**
 * Brackets left open at the end of C-like source, skipping strings, comments
 * and (with `regexes`) JavaScript regex literals: `/[",]/` holds a quote that
 * is not a string. A backslash outside a string skips the next character.
 */
function openBrackets(text: string, lineComments: boolean, regexes = false): OpenAtEnd | typeof MISREAD {
  const stack: { ch: string; line: number }[] = []
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
  let line = 1
  let i = 0
  const n = text.length
  // The last significant thing before `i`: a punctuation character, or a word.
  let prev = ''
  while (i < n) {
    const ch = text[i]!
    const next = text[i + 1]
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i
      while (j < n && /[A-Za-z0-9_$]/.test(text[j]!)) j++
      prev = text.slice(i, j)
      i = j
      continue
    }
    if (
      regexes && ch === '/' && next !== '/' && next !== '*' &&
      (prev === '' || REGEX_AFTER_CHARS.has(prev) || REGEX_AFTER_WORDS.has(prev))
    ) {
      const end = regexEnd(text, i)
      if (end !== -1) {
        i = end
        prev = 'regex'
        continue
      }
    }
    if (!/\s/.test(ch) && !(ch === '/' && (next === '/' || next === '*'))) prev = ch
    if (ch === '\n') {
      line++
      i++
    } else if (ch === '\\') {
      i += 2
    } else if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end === -1) return `a /* comment opened on line ${line}`
      for (let k = i; k < end; k++) if (text[k] === '\n') line++
      i = end + 2
    } else if (lineComments && ch === '/' && next === '/') {
      const end = text.indexOf('\n', i)
      i = end === -1 ? n : end
    } else if (ch === '"' || ch === "'") {
      // A quote string ends at its quote or, unterminated, at the line's end.
      i++
      while (i < n && text[i] !== ch && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1
      if (text[i] === ch) i++
    } else if (ch === '`') {
      const start = line
      i++
      while (i < n && text[i] !== '`') {
        if (text[i] === '\n') line++
        i += text[i] === '\\' ? 2 : 1
      }
      if (i >= n) return `a \` template string opened on line ${start}`
      i++
    } else if (ch === '(' || ch === '[' || ch === '{') {
      stack.push({ ch, line })
      i++
    } else if (ch === ')' || ch === ']' || ch === '}') {
      const top = stack.pop()
      if (!top || top.ch !== pairs[ch]) return MISREAD
      i++
    } else {
      i++
    }
  }
  if (stack.length === 0) return null
  const outer = stack[0]!
  return stack.length === 1
    ? `'${outer.ch}' on line ${outer.line}`
    : `${stack.length} brackets, the outermost '${outer.ch}' on line ${outer.line}`
}

function countOf(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}

/** Blocks a component file leaves open at its end. */
function openMarkup(text: string, svelte: boolean): OpenAtEnd {
  const open: string[] = []
  for (const tag of ['script', 'style']) {
    const opened = countOf(text, new RegExp(`<${tag}\\b`, 'gi'))
    const closed = countOf(text, new RegExp(`</${tag}\\s*>`, 'gi'))
    if (opened > closed) open.push(`a <${tag}> block`)
  }
  if (svelte) {
    for (const block of ['if', 'each', 'await', 'key', 'snippet']) {
      const opened = countOf(text, new RegExp(`\\{#${block}\\b`, 'g'))
      const closed = countOf(text, new RegExp(`\\{/${block}\\s*\\}`, 'g'))
      if (opened > closed) open.push(`a {#${block}} block`)
    }
  }
  // Ends inside a tag: a `<` after the last `>`.
  const trimmed = text.trimEnd()
  if (trimmed.lastIndexOf('<') > trimmed.lastIndexOf('>')) open.push('a tag')
  return open.length ? open.join(' and ') : null
}

function openAtEnd(filePath: string, text: string): OpenAtEnd | typeof MISREAD {
  const ext = extensionOf(filePath)
  if (MARKUP.has(ext)) return openMarkup(text, ext === 'svelte')
  if (C_LIKE.has(ext)) return openBrackets(text, true, JS_LIKE.has(ext))
  if (BLOCK_COMMENTS_ONLY.has(ext)) return openBrackets(text, false)
  return null
}

/**
 * Why `after` looks cut off where `before` was whole, or null. Only for a
 * language with a check, and only when the old file passed the same check.
 */
export function cutOffProblem(filePath: string, before: string, after: string): string | null {
  if (openAtEnd(filePath, before) !== null) return null
  const open = openAtEnd(filePath, after)
  if (open === null || open === MISREAD) return null
  return open
}

// ---------------------------------------------------------------------------
// Size and sameness
// ---------------------------------------------------------------------------

/** True when an overwrite takes a big file below half its lines. */
export function isBigShrink(before: string, after: string): { from: number; to: number } | null {
  const from = linesOf(before).length
  const to = linesOf(after).length
  return from >= SHRINK_MIN_LINES && to * 2 < from ? { from, to } : null
}

/** The card's warning for an overwrite that loses at least half its lines. */
export function shrinkWarning(before: string, after: string): string | null {
  const from = linesOf(before).length
  const to = linesOf(after).length
  if (from < WARNING_MIN_LINES || to * 2 > from) return null
  return `Replaces ${from} lines with ${to}.`
}

/**
 * The note for an overwrite that kept most of the old lines, or null. Lines are
 * matched as a multiset (each old line once), which is enough to tell an edit
 * from a rewrite without a full diff.
 */
export function unchangedNote(before: string, after: string): string | null {
  const old = linesOf(before).filter((l) => l.trim() !== '')
  if (old.length < UNCHANGED_MIN_LINES) return null
  const available = new Map<string, number>()
  for (const l of linesOf(after)) available.set(l, (available.get(l) ?? 0) + 1)
  let kept = 0
  for (const l of old) {
    const left = available.get(l) ?? 0
    if (left > 0) {
      kept++
      available.set(l, left - 1)
    }
  }
  if (kept / old.length < UNCHANGED_SHARE) return null
  return `${kept} of its ${old.length} non-blank lines were unchanged: next time, ys_replace edits only what changes.`
}
