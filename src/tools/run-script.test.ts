// =============================================================================
// Tests for ys_run_script: what it plans, and that the runner feeds the code
// on stdin to a real `node -` (and `python -` where Python is on PATH).
// =============================================================================

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, describe, it } from 'node:test'

import { runCommandLine } from './command-run.ts'
import { MAX_SCRIPT_CHARS, runScriptTool, scriptCommand } from './run-script.ts'
import type { ToolContext } from './types.ts'

const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-script-')))
fs.mkdirSync(path.join(work, 'app'))
after(() => fs.rmSync(work, { recursive: true, force: true }))
const ctx: ToolContext = { workspaceRoots: [work] }

describe('ys_run_script plans', () => {
  it('a script on stdin, in the workspace root, never run by the tool', async () => {
    const code = "import json\nprint(json.dumps({'a': 1}))"
    const result = await runScriptTool.execute({ language: 'python', code }, ctx)
    assert.equal(result.isError, false)
    const pending = result.pendingCommand!
    assert.equal(pending.command, scriptCommand('python'))
    assert.equal(pending.stdin, code)
    assert.equal(pending.script, 'python')
    assert.equal(pending.cwd, work)
    assert.match(result.content, /python script \(2 lines\).*will NOT run until you approve/)
  })

  it('the command line per language and platform', () => {
    assert.equal(scriptCommand('python', 'win32'), 'python -')
    assert.equal(scriptCommand('python', 'linux'), 'python3 -')
    assert.equal(scriptCommand('node', 'win32'), 'node -')
  })

  it('takes the usual names for each language', async () => {
    for (const language of ['Python', 'py', 'python3']) {
      assert.equal((await runScriptTool.execute({ language, code: 'print(1)' }, ctx)).pendingCommand?.script, 'python', language)
    }
    for (const language of ['node', 'JavaScript', 'js']) {
      assert.equal((await runScriptTool.execute({ language, code: '1' }, ctx)).pendingCommand?.script, 'node', language)
    }
  })

  it('a cwd inside the workspace, and a timeout', async () => {
    const result = await runScriptTool.execute({ language: 'node', code: '1', cwd: 'app', timeout_s: 5 }, ctx)
    assert.equal(result.pendingCommand?.cwd, path.join(work, 'app'))
    assert.equal(result.pendingCommand?.timeoutMs, 5000)
  })

  it('refuses a cwd outside, another language, no code, and a program-sized script', async () => {
    assert.match((await runScriptTool.execute({ language: 'node', code: '1', cwd: '..' }, ctx)).content, /outside the workspace/)
    assert.match((await runScriptTool.execute({ language: 'ruby', code: 'p 1' }, ctx)).content, /"python" or "node"/)
    assert.match((await runScriptTool.execute({ language: 'node', code: '  ' }, ctx)).content, /needs the script/)
    const long = await runScriptTool.execute({ language: 'node', code: 'x'.repeat(MAX_SCRIPT_CHARS + 1) }, ctx)
    assert.equal(long.isError, true)
    assert.match(long.content, /ys_write_file/)
    assert.equal((await runScriptTool.execute({ language: 'node', code: '1' }, { workspaceRoots: [] })).isError, true)
  })
})

describe('the runner feeds a script on stdin', () => {
  it('node -: quotes, both module styles, and the working directory', async () => {
    fs.writeFileSync(path.join(work, 'data.json'), '{"phase": "idle", "teams": [1, 2]}')
    const code = [
      "const fs = require('node:fs')",
      "const d = JSON.parse(fs.readFileSync('data.json', 'utf8'))",
      'console.log(`phase: "${d.phase}" teams: ${d.teams.length}`)',
    ].join('\n')
    const run = await runCommandLine({ command: 'node -', cwd: work, stdin: code })
    assert.equal(run.exitCode, 0, run.stderr)
    assert.equal(run.stdout.trim(), 'phase: "idle" teams: 2')

    const esm = await runCommandLine({ command: 'node -', cwd: work, stdin: "import fs from 'node:fs'\nconsole.log(fs.existsSync('data.json'))" })
    assert.equal(esm.stdout.trim(), 'true', esm.stderr)
  })

  it('a script that fails reports its exit code and error', async () => {
    const run = await runCommandLine({ command: 'node -', cwd: work, stdin: "throw new Error('boom')" })
    assert.notEqual(run.exitCode, 0)
    assert.match(run.stderr, /boom/)
  })

  const python = scriptCommand('python').split(' ')[0]!
  const hasPython = spawnSync(python, ['--version'], { windowsHide: true }).status === 0
  it('python -: imports a workspace module, from the working directory', { skip: hasPython ? false : `${python} is not on PATH` }, async () => {
    fs.writeFileSync(path.join(work, 'helper.py'), 'def answer():\n    return 42\n')
    const run = await runCommandLine({ command: scriptCommand('python'), cwd: work, stdin: 'import helper\nprint("it\'s", helper.answer())' })
    assert.equal(run.exitCode, 0, run.stderr)
    assert.equal(run.stdout.trim(), "it's 42")
  })
})
