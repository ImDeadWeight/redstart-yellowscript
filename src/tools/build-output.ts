// =============================================================================
// Build and check output, digested for the model.
// =============================================================================
// A build's useful lines sit under its progress lines. In the 2026-12-14
// Blueprints chat the first `cargo check` printed some 150 "Downloaded" and
// "Compiling" lines above one build-script error; the model read it as "the
// Rust code compiled fine" (nothing had compiled), and from then on piped
// cargo through `findstr /v "Downloaded Compiling"`, which asks every time
// and hid output. A passing `vite build` sent ~6,000 characters of chunk
// sizes.
//
// So, for build and check commands only:
//
//   1. Progress lines are left out (cargo's Downloaded/Compiling/Checking…,
//      vite's chunk table and "transforming…", a build script's `cargo:` lines),
//      with a count of what was left out.
//   2. When the run failed, the errors it printed come first, as
//      "file:line:col: message", from rustc (long and short form), tsc,
//      svelte-check, esbuild and vite.
//   3. A failed build script says what it means: the crate itself was never
//      compiled, so more errors can follow.
//
// Warnings are not listed: they stay in the output, where they were.
// No `vscode` import.
// =============================================================================

import { splitLine, splitWords } from './safe-commands.ts'

/** Programs whose output is digested. */
const BUILD_PROGRAMS = new Set(['cargo', 'rustc', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'vite', 'tsc', 'svelte-check', 'svelte-kit', 'tauri'])

/** The errors listed at most. */
export const MAX_PROBLEMS = 8

const CARGO_PROGRESS =
  /^\s*(Downloaded|Downloading|Compiling|Checking|Updating|Locking|Adding|Blocking|Fresh|Documenting|Packaging|Verifying|Unpacking|Removing|Removed)\s+\S.*(\bv\d|\bcrates?\b|\bindex\b|\bregistry\b)/
const BUILD_SCRIPT_DIRECTIVE = /^\s*cargo:[a-zA-Z_-]+(=|::)/
const VITE_CHUNK = /^\s*\S+\.(js|mjs|cjs|css|html|json|svg|png|jpe?g|webp|ico|woff2?|ttf|map|wasm|txt)\s+[\d.,]+\s*kB\b/
const VITE_STEP = /^\s*(transforming|rendering chunks|computing gzip size)\.\.\.\s*$/

export interface BuildDigest {
  stdout: string
  stderr: string
  /** Progress lines left out, across both streams. */
  dropped: number
  /** The errors, "where: message", at most MAX_PROBLEMS. */
  problems: string[]
  /** All the errors found, listed or not. */
  totalProblems: number
  /** What a failure means, when it says more than the error does. */
  notes: string[]
}

/** True for a line one of whose commands is a build or check tool (npm run build, cargo check…). */
export function isBuildCommand(command: string, platform: NodeJS.Platform = process.platform): boolean {
  const parts = splitLine(command, platform) ?? [{ text: command }]
  return parts.some(({ text }) => {
    const program = splitWords(text, platform)?.[0]?.toLowerCase().replace(/\.(cmd|exe)$/, '')
    return program !== undefined && BUILD_PROGRAMS.has(program)
  })
}

/** One stream without its progress lines, and how many there were. */
function withoutProgress(text: string): { text: string; dropped: number } {
  let dropped = 0
  const kept = text.split('\n').filter((line) => {
    const noise = CARGO_PROGRESS.test(line) || BUILD_SCRIPT_DIRECTIVE.test(line) || VITE_CHUNK.test(line) || VITE_STEP.test(line)
    if (noise) dropped++
    return !noise
  })
  return { text: kept.join('\n'), dropped }
}

/** Messages that only say an error happened, not what it was. */
const ONLY_COUNTS = /^(could not compile|aborting due to|build failed|failed to run custom build command)/i

/** The errors in a build's output, in order, "where: message". */
export function buildErrors(output: string): string[] {
  const lines = output.split('\n').map((l) => l.replace(/\r$/, ''))
  const found: string[] = []
  const add = (entry: string) => {
    if (!found.includes(entry)) found.push(entry)
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    let m: RegExpExecArray | null
    // rustc, short form: src\x.rs:262:46: error[E0382]: use of moved value
    if ((m = /^(\S.*?:\d+:\d+): (error(?:\[E\d+\])?): (.+)$/.exec(line))) {
      add(`${m[1]}: ${m[2]}: ${m[3]}`)
      continue
    }
    // rustc, long form: "error[E0382]: …" then " --> src\x.rs:262:46" within a few lines.
    if ((m = /^(error(?:\[E\d+\])?): (.+)$/.exec(line))) {
      if (ONLY_COUNTS.test(m[2]!)) continue
      const at = lines.slice(i + 1, i + 4).map((l) => /^\s*-->\s*(.+)$/.exec(l)?.[1]).find(Boolean)
      add(at ? `${at}: ${m[1]}: ${m[2]}` : `${m[1]}: ${m[2]}`)
      continue
    }
    // tsc: file(12,5): error TS2322: …  or  file:12:5 - error TS2322: …
    if ((m = /^(\S.*?)\((\d+),(\d+)\): error (TS\d+): (.+)$/.exec(line))) {
      add(`${m[1]}:${m[2]}:${m[3]}: ${m[4]}: ${m[5]}`)
      continue
    }
    if ((m = /^(\S.*?:\d+:\d+) - error (TS\d+): (.+)$/.exec(line))) {
      add(`${m[1]}: ${m[2]}: ${m[3]}`)
      continue
    }
    // svelte-check: "c:\…\derive.ts:113:2" then "Error: Type … is not assignable…"
    if ((m = /^(\S.*?:\d+:\d+)\s*$/.exec(line))) {
      const next = /^Error: (.+)$/.exec(lines[i + 1] ?? '')
      if (next) {
        add(`${m[1]}: ${next[1]!.trim()}`)
        i++
      }
      continue
    }
    // esbuild: "✘ [ERROR] Expected ";" but found ")"" (its location follows, indented)
    if ((m = /^\s*[✘xX]\s*\[ERROR\]\s*(.+)$/.exec(line))) {
      const at = lines.slice(i + 1, i + 4).map((l) => /^\s+(\S+:\d+:\d+):/.exec(l)?.[1]).find(Boolean)
      add(at ? `${at}: ${m[1]}` : m[1]!)
      continue
    }
    // vite: "error during build:" then the error on the next line that says something.
    if (/^error during build:\s*$/i.test(line)) {
      const next = lines.slice(i + 1, i + 4).find((l) => l.trim())
      if (next) add(next.trim())
    }
  }
  return found
}

/**
 * Why a build script failed: the last line it printed that says something,
 * between cargo's "failed to run custom build command" and the next
 * warning or error. Its `cargo:` directives and cargo's own framing are skipped.
 */
export function buildScriptCause(output: string): string | null {
  const lines = output.split('\n').map((l) => l.replace(/\r$/, ''))
  const start = lines.findIndex((l) => /failed to run custom build command/i.test(l))
  if (start === -1) return null
  let cause: string | null = null
  for (const line of lines.slice(start + 1)) {
    if (/^(warning|error)(\[|:)/.test(line)) break
    const text = line.trim()
    if (!text || BUILD_SCRIPT_DIRECTIVE.test(text) || /^--- (stdout|stderr)$/.test(text) || /^Caused by:$/.test(text)) continue
    if (/process didn't exit successfully|^package\.metadata does not exist/i.test(text)) continue
    cause = text
  }
  return cause
}

/**
 * The output of a build or check command, digested; any other command's
 * output comes back unchanged (and with nothing found).
 */
export function digestBuildOutput(command: string | undefined, stdout: string, stderr: string, failed: boolean): BuildDigest {
  const plain: BuildDigest = { stdout, stderr, dropped: 0, problems: [], totalProblems: 0, notes: [] }
  if (command === undefined || !isBuildCommand(command)) return plain
  const out = withoutProgress(stdout)
  const err = withoutProgress(stderr)
  const digest: BuildDigest = { ...plain, stdout: out.text, stderr: err.text, dropped: out.dropped + err.dropped }
  if (!failed) return digest
  const all = `${stdout}\n${stderr}`
  const cause = buildScriptCause(all)
  const errors = [...(cause ? [`build script: ${cause}`] : []), ...buildErrors(all)]
  digest.problems = errors.slice(0, MAX_PROBLEMS)
  digest.totalProblems = errors.length
  if (/failed to run custom build command/i.test(all)) {
    digest.notes.push(
      "A build script (build.rs) failed, so the crate's own code was not compiled: this run says nothing about " +
        'whether it compiles, and more errors can appear once this one is fixed.',
    )
  }
  return digest
}

/** The digest's lines for the result's head; empty when there is nothing to say. */
export function digestLines(digest: BuildDigest): string[] {
  const lines: string[] = []
  if (digest.problems.length) {
    const count = digest.totalProblems === 1 ? '1 error' : `${digest.totalProblems} errors`
    lines.push(`Errors (${count}, from the output below):`)
    for (const p of digest.problems) lines.push(`- ${p}`)
    if (digest.totalProblems > digest.problems.length) lines.push(`- and ${digest.totalProblems - digest.problems.length} more`)
  }
  lines.push(...digest.notes)
  if (digest.dropped) {
    lines.push(`[${digest.dropped} progress line${digest.dropped === 1 ? '' : 's'} (Downloaded, Compiling, chunk sizes…) left out of the output below]`)
  }
  return lines
}
