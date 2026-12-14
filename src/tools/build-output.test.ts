// =============================================================================
// Tests for the build-output digest (build-output.ts). The outputs are the
// shapes cargo, svelte-check and vite printed in the 2026-12-14 Blueprints
// chat, shortened.
// =============================================================================

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { buildErrors, buildScriptCause, digestBuildOutput, digestLines, isBuildCommand, MAX_PROBLEMS } from './build-output.ts'
import { formatCommandRun } from './command-run.ts'

const downloads = Array.from({ length: 150 }, (_, i) => `  Downloaded crate${i} v1.0.${i}`).join('\n')

/** The first cargo check: progress, then a build script that failed. */
const buildScriptRun = `${downloads}
   Compiling proc-macro2 v1.0.107
   Compiling redstart-blueprints-shell v0.1.0 (C:\\github-projects\\redstart-blueprints\\shell)
error: failed to run custom build command for \`redstart-blueprints-shell v0.1.0 (C:\\github-projects\\redstart-blueprints\\shell)\`

Caused by:
  process didn't exit successfully: \`c:\\x\\build_script_build\` (exit code: 1)
  --- stdout
  cargo:rerun-if-env-changed=TAURI_CONFIG
  cargo:rustc-check-cfg=cfg(desktop)
  cargo:rustc-cfg=desktop
  package.metadata does not exist
  \`c:\\github-projects\\redstart-blueprints\\shell\\icons/icon.ico\` not found; required for generating a Windows Resource file during tauri-build
warning: build failed, waiting for other jobs to finish...`

/** The next cargo check: real errors, long form. */
const rustErrors = `    Checking redstart-blueprints-shell v0.1.0 (C:\\x\\shell)
error: mismatched closing delimiter: \`}\`
   --> src\\discovery.rs:147:18
    |
147 |         && origin['https://'.len()..].chars().all(|c| {
    |                  ^ unclosed delimiter

error[E0597]: \`origin\` does not live long enough
   --> src\\discovery.rs:256:20
    |
error: could not compile \`redstart-blueprints-shell\` (bin "redstart-blueprints-shell") due to 2 previous errors`

const svelteCheck = `
> @redstart/blueprints-app@0.1.0 check
> svelte-kit sync && svelte-check --tsconfig ./tsconfig.json

Loading svelte-check in workspace: c:\\x\\app
Getting Svelte diagnostics...

c:\\x\\app\\src\\lib\\derive.ts:113:2
Error: Type '{ id: string; }[]' is not assignable to type 'Milestone[]'.
  Types of property 'projectName' are incompatible.
\tconst now = todayISO();

c:\\x\\app\\src\\lib\\stores\\connection.svelte.ts:32:14
Error: Property 'base_url' does not exist on type 'NestState'. Did you mean 'baseUrl'?
\t\tif (!state.base_url) return 'find-server';

svelte-check found 2 errors and 0 warnings in 2 files`

const viteBuilt = `vite v8.3.7 building ssr environment for production...
transforming...
✓ 777 modules transformed.
rendering chunks...
computing gzip size...
.svelte-kit/output/server/chunks/internal.js                             0.83 kB │ gzip:  0.37 kB
.svelte-kit/output/server/chunks/ProgressBar.js                          0.93 kB │ gzip:  0.52 kB
.svelte-kit/output/client/_app/immutable/assets/0.Bq1.css               18.20 kB │ gzip:  4.10 kB
✓ built in 3.12s`

describe('isBuildCommand', () => {
  it('build and check tools, however they are run', () => {
    for (const line of ['cargo check --manifest-path shell\\Cargo.toml', 'npm run build', 'npx tsc --noEmit', 'cd app && npm run check', 'pnpm vite build']) {
      assert.equal(isBuildCommand(line), true, line)
    }
    for (const line of ['dir /b', 'findstr /n cargo notes.txt', 'git log', 'node script.js']) assert.equal(isBuildCommand(line), false, line)
  })
})

describe('digestBuildOutput', () => {
  it('a failed build script: progress left out, its cause listed, and that nothing was compiled', () => {
    const d = digestBuildOutput('cargo check --manifest-path shell\\Cargo.toml 2>&1', buildScriptRun, '', true)
    assert.equal(d.dropped, 155, 'Downloaded, Compiling and the cargo: directives')
    assert.doesNotMatch(d.stdout, /Downloaded|cargo:rustc/)
    assert.match(d.stdout, /failed to run custom build command/)
    assert.deepEqual(d.problems, ["build script: `c:\\github-projects\\redstart-blueprints\\shell\\icons/icon.ico` not found; required for generating a Windows Resource file during tauri-build"])
    assert.match(d.notes.join(' '), /crate's own code was not compiled/)
  })

  it('rustc errors with where they are; "could not compile" is not one of them', () => {
    assert.deepEqual(buildErrors(rustErrors), [
      'src\\discovery.rs:147:18: error: mismatched closing delimiter: `}`',
      'src\\discovery.rs:256:20: error[E0597]: `origin` does not live long enough',
    ])
    assert.deepEqual(buildErrors('src\\nest.rs:146:29: error[E0382]: borrow of moved value: `url`: value borrowed here after move'), [
      'src\\nest.rs:146:29: error[E0382]: borrow of moved value: `url`: value borrowed here after move',
    ])
  })

  it('svelte-check and tsc errors', () => {
    assert.deepEqual(buildErrors(svelteCheck), [
      "c:\\x\\app\\src\\lib\\derive.ts:113:2: Type '{ id: string; }[]' is not assignable to type 'Milestone[]'.",
      "c:\\x\\app\\src\\lib\\stores\\connection.svelte.ts:32:14: Property 'base_url' does not exist on type 'NestState'. Did you mean 'baseUrl'?",
    ])
    assert.deepEqual(buildErrors('src/a.ts(12,5): error TS2322: Type "x" is not "y".\nsrc/b.ts:3:1 - error TS2304: Cannot find name "z".'), [
      'src/a.ts:12:5: TS2322: Type "x" is not "y".',
      'src/b.ts:3:1: TS2304: Cannot find name "z".',
    ])
  })

  it('a passing vite build keeps its result, not its chunk table, and lists no errors', () => {
    const d = digestBuildOutput('npm run build', viteBuilt, '', false)
    assert.equal(d.stdout, 'vite v8.3.7 building ssr environment for production...\n✓ 777 modules transformed.\n✓ built in 3.12s')
    assert.equal(d.dropped, 6)
    assert.deepEqual(d.problems, [])
  })

  it('errors are listed only when the run failed, and at most MAX_PROBLEMS', () => {
    assert.deepEqual(digestBuildOutput('npm run check', svelteCheck, '', false).problems, [])
    const many = Array.from({ length: 12 }, (_, i) => `src/f${i}.ts(1,1): error TS1000: bad ${i}`).join('\n')
    const d = digestBuildOutput('npx tsc', many, '', true)
    assert.equal(d.problems.length, MAX_PROBLEMS)
    assert.equal(d.totalProblems, 12)
    assert.match(digestLines(d).join('\n'), /^Errors \(12 errors, from the output below\):[\s\S]*- and 4 more/)
  })

  it('any other command comes back untouched', () => {
    const text = '  Downloaded notes v1.0\nsomething'
    assert.deepEqual(digestBuildOutput('type notes.txt', text, '', true), { stdout: text, stderr: '', dropped: 0, problems: [], totalProblems: 0, notes: [] })
    assert.equal(buildScriptCause('no build here'), null)
  })
})

describe('formatCommandRun with a build', () => {
  it('the exit code, then the errors, then the output without its progress lines', () => {
    const run = { exitCode: 101, signal: null, stdout: '', stderr: `${downloads}\n${rustErrors}`, durationMs: 3_000, timedOut: false }
    const text = formatCommandRun(run, 'cargo check --manifest-path shell\\Cargo.toml')
    const lines = text.split('\n')
    assert.match(lines[0]!, /^Exit code 101 · 3\.0s$/)
    assert.equal(lines[1], 'Errors (2 errors, from the output below):')
    assert.equal(lines[2], '- src\\discovery.rs:147:18: error: mismatched closing delimiter: `}`')
    assert.match(text, /\[151 progress lines \(Downloaded, Compiling, chunk sizes…\) left out of the output below\]/)
    assert.doesNotMatch(text, /Downloaded crate/)
    assert.match(text, /--- stderr ---\n {4}Checking|--- stderr ---\nerror: mismatched/)
  })

  it('without the command, as before', () => {
    const run = { exitCode: 1, signal: null, stdout: '  Downloaded a v1.0', stderr: '', durationMs: 100, timedOut: false }
    assert.match(formatCommandRun(run), /Downloaded a v1\.0/)
  })
})
