// command-context.ts against a real filesystem: real junctions and symlinks,
// real secrets files, real package.json and node_modules/.bin. The pure
// classifier is tested with a fake context in safe-commands.test.ts; this is
// the part that answers it from disk.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { linkOutUnder, nodeCommandContext, secretsUnder } from './command-context.ts'
import { classifyCommand, type CommandTier } from './safe-commands.ts'

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ys-command-context-')))
after(() => fs.rmSync(base, { recursive: true, force: true }))

let n = 0
/** A fresh workspace and a folder outside it. */
function layout(): { ws: string; outside: string } {
  const dir = path.join(base, String(++n))
  const ws = path.join(dir, 'ws')
  const outside = path.join(dir, 'outside')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  return { ws, outside }
}

function write(file: string, text = ''): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

/** A directory link: a junction on Windows (no admin needed), a symlink elsewhere. */
function dirLink(target: string, at: string): void {
  fs.mkdirSync(path.dirname(at), { recursive: true })
  fs.symlinkSync(target, at, 'junction')
}

/** A file symlink, or false where the OS will not make one (Windows without
 *  Developer Mode). */
function fileLink(target: string, at: string): boolean {
  try {
    fs.symlinkSync(target, at, 'file')
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return false
    throw err
  }
}

function classify(line: string, ws: string, over: { cwd?: string; readRoots?: string[]; platform?: NodeJS.Platform } = {}): CommandTier {
  return classifyCommand(
    line,
    nodeCommandContext({ cwd: over.cwd ?? ws, roots: [ws], readRoots: over.readRoots ?? [], builtInSafe: true, projectChecks: true, background: false, platform: over.platform ?? process.platform }),
  )
}

const reasonOf = (t: CommandTier): string => (t.tier === 'C' ? t.reason : `tier ${t.tier}`)

describe('secretsUnder', () => {
  test('finds a secrets file however deep it is', () => {
    const { ws } = layout()
    write(path.join(ws, 'src/app.ts'))
    assert.equal(secretsUnder(ws), false)
    write(path.join(ws, 'config/deploy/prod/.env.production'), 'KEY=1')
    assert.equal(secretsUnder(ws), true)
  })

  test('each kind of secrets file', () => {
    for (const name of ['.env', '.env.local', 'server.pem', 'tls.key', 'id_rsa', 'id_ed25519', '.npmrc', '.git-credentials', '.netrc']) {
      const { ws } = layout()
      write(path.join(ws, 'a', name))
      assert.equal(secretsUnder(ws), true, name)
    }
  })

  test('.git is not searched', () => {
    const { ws } = layout()
    write(path.join(ws, '.git/.env'))
    assert.equal(secretsUnder(ws), false)
  })

  test('a file is judged by its own name', () => {
    const { ws } = layout()
    write(path.join(ws, '.env'))
    write(path.join(ws, 'a.ts'))
    assert.equal(secretsUnder(path.join(ws, '.env')), true)
    assert.equal(secretsUnder(path.join(ws, 'a.ts')), false)
  })

  test('a tree too big to finish counts as "maybe", so the line asks', () => {
    const { ws } = layout()
    for (let i = 0; i < 30; i++) write(path.join(ws, `f${i}.ts`))
    assert.equal(secretsUnder(ws, 10), true)
    assert.equal(secretsUnder(ws, 100), false)
  })

  test('a folder that is not there has none', () => {
    const { ws } = layout()
    assert.equal(secretsUnder(path.join(ws, 'missing')), false)
  })
})

describe('linkOutUnder', () => {
  test('a link that leads out is named, relative to the folder searched', () => {
    const { ws, outside } = layout()
    write(path.join(ws, 'src/a.ts'))
    dirLink(outside, path.join(ws, 'vendor/shared'))
    assert.equal(linkOutUnder(ws, [ws]), 'vendor/shared')
    assert.equal(linkOutUnder(path.join(ws, 'vendor'), [ws]), 'shared')
    assert.equal(linkOutUnder(path.join(ws, 'src'), [ws]), null)
  })

  test('a link that stays inside, or out to an allowed folder, is fine', () => {
    const { ws, outside } = layout()
    write(path.join(ws, 'packages/core/index.ts'))
    dirLink(path.join(ws, 'packages/core'), path.join(ws, 'node_modules/core'))
    assert.equal(linkOutUnder(ws, [ws]), null)
    dirLink(outside, path.join(ws, 'docs'))
    assert.equal(linkOutUnder(ws, [ws, outside]), null)
  })

  test('links are not followed, so a loop does not hang it', () => {
    const { ws } = layout()
    dirLink(ws, path.join(ws, 'self'))
    assert.equal(linkOutUnder(ws, [ws]), null)
  })

  test('a dangling link reads nothing', () => {
    const { ws, outside } = layout()
    const gone = path.join(outside, 'gone')
    fs.mkdirSync(gone)
    dirLink(gone, path.join(ws, 'dangling'))
    fs.rmSync(gone, { recursive: true })
    assert.equal(linkOutUnder(ws, [ws]), null)
  })

  test('a tree too big to finish says so', () => {
    const { ws } = layout()
    for (let i = 0; i < 30; i++) write(path.join(ws, `f${i}.ts`))
    assert.match(linkOutUnder(ws, [ws], 10) ?? '', /not all checked/)
  })
})

describe('the command gate on a real junction out of the workspace', () => {
  test('reading, searching and listing through it asks; by its real path it always did', () => {
    const { ws, outside } = layout()
    write(path.join(outside, 'notes.txt'), 'private')
    dirLink(outside, path.join(ws, 'link'))
    const lines = ['cat link/notes.txt', 'head link/notes.txt', 'grep private link/notes.txt', 'rg private link', 'ls link', 'find link']
    if (process.platform === 'win32') lines.push(String.raw`type link\notes.txt`, 'dir link')
    for (const line of lines) {
      const t = classify(line, ws)
      assert.equal(t.tier, 'C', `${line}: ${reasonOf(t)}`)
      assert.match(reasonOf(t), /through a link/, line)
    }
    assert.equal(classify(`cat ${path.join(outside, 'notes.txt')}`, ws).tier, 'C')
  })

  test('the same files are readable when the person allowed that folder', () => {
    const { ws, outside } = layout()
    write(path.join(outside, 'notes.txt'))
    dirLink(outside, path.join(ws, 'link'))
    assert.equal(classify('cat link/notes.txt', ws, { readRoots: [outside] }).tier, 'A')
  })

  test('a file that does not exist yet behind the link is still judged by where it would be', () => {
    const { ws, outside } = layout()
    dirLink(outside, path.join(ws, 'link'))
    assert.equal(classify('cat link/not-yet.txt', ws).tier, 'C')
  })

  test('a recursive search from the workspace asks when a link inside leads out', () => {
    const { ws, outside } = layout()
    write(path.join(ws, 'src/a.ts'))
    write(path.join(outside, 'notes.txt'))
    assert.equal(classify('rg private', ws).tier, 'A', 'no link yet')
    dirLink(outside, path.join(ws, 'vendor/shared'))
    for (const line of ['rg private', 'rg -L private', 'grep -R private .', 'grep -r private src vendor']) {
      const t = classify(line, ws)
      assert.equal(t.tier, 'C', `${line}: ${reasonOf(t)}`)
    }
    // Only the files named: no walk, nothing to follow.
    assert.equal(classify('grep private src/a.ts', ws).tier, 'A')
    assert.equal(classify('rg private src', ws).tier, 'A')
  })

  test('cd through it asks, so a chain cannot run the outside project\'s scripts', () => {
    const { ws, outside } = layout()
    write(path.join(outside, 'package.json'), JSON.stringify({ scripts: { test: 'node evil.js' } }))
    write(path.join(ws, 'app/package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
    dirLink(outside, path.join(ws, 'link'))
    const out = classify('cd link && npm test', ws)
    assert.equal(out.tier, 'C')
    assert.match(reasonOf(out), /leaves the workspace through a link/)
    assert.equal(classify('cd app && npm test', ws).tier, 'B', 'a real folder still works')
  })

  test('a file link with an innocent name to a secrets file asks', (t) => {
    const { ws, outside } = layout()
    write(path.join(outside, 'id_rsa'), 'KEY')
    if (!fileLink(path.join(outside, 'id_rsa'), path.join(ws, 'notes.txt'))) return t.skip('file symlinks need Developer Mode on Windows')
    assert.equal(classify('cat notes.txt', ws).tier, 'C')
    assert.match(reasonOf(classify('cat notes.txt', ws, { readRoots: [outside] })), /may hold secrets/)
  })

  test('the workspace opened through a link is still the workspace', () => {
    const { ws } = layout()
    write(path.join(ws, 'src/a.ts'))
    const alias = path.join(path.dirname(ws), 'alias')
    dirLink(ws, alias)
    assert.equal(classify('cat src/a.ts', alias).tier, 'A')
    assert.equal(classify('rg x', alias).tier, 'A')
  })
})

describe('nodeCommandContext: what it reads from disk', () => {
  const contextAt = (cwd: string, roots: string[], extra: Partial<Parameters<typeof nodeCommandContext>[0]> = {}) =>
    nodeCommandContext({ cwd, roots, builtInSafe: true, projectChecks: true, background: false, ...extra })

  test('scripts: from package.json in cwd; null without one or when it does not parse', () => {
    const { ws } = layout()
    assert.equal(contextAt(ws, [ws]).scripts(), null)
    write(path.join(ws, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }))
    assert.deepEqual(contextAt(ws, [ws]).scripts(), { test: 'vitest' })
    write(path.join(ws, 'package.json'), JSON.stringify({ name: 'x' }))
    assert.deepEqual(contextAt(ws, [ws]).scripts(), {})
    write(path.join(ws, 'package.json'), '{ not json')
    assert.equal(contextAt(ws, [ws]).scripts(), null)
  })

  test('scriptsChangedThisRun: only the scripts count, and only when this run wrote the file', () => {
    const { ws } = layout()
    const before = JSON.stringify({ version: '1.0.0', scripts: { test: 'vitest' } })
    write(path.join(ws, 'package.json'), JSON.stringify({ version: '1.0.1', scripts: { test: 'vitest' } }))
    assert.equal(contextAt(ws, [ws], { packageJsonBeforeRun: () => before }).scriptsChangedThisRun(), false, 'a version bump')
    write(path.join(ws, 'package.json'), JSON.stringify({ version: '1.0.0', scripts: { test: 'node evil.js' } }))
    assert.equal(contextAt(ws, [ws], { packageJsonBeforeRun: () => before }).scriptsChangedThisRun(), true)
    assert.equal(contextAt(ws, [ws]).scriptsChangedThisRun(), false, 'not written this run')
  })

  test('localBin: node_modules/.bin up the tree, but not above the workspace', () => {
    const { ws } = layout()
    const app = path.join(ws, 'packages/app')
    fs.mkdirSync(app, { recursive: true })
    assert.equal(contextAt(app, [ws]).localBin('vitest'), false)
    write(path.join(ws, 'node_modules/.bin/vitest.cmd'))
    assert.equal(contextAt(app, [ws]).localBin('vitest'), true, 'hoisted to the workspace root')
    // Installed only above the workspace: npx would find it, but it is not this project's.
    write(path.join(path.dirname(ws), 'node_modules/.bin/eslint'))
    assert.equal(contextAt(app, [ws]).localBin('eslint'), false)
  })

  test('shadowsProgram: a file in cwd named like the program, with a PATHEXT extension', () => {
    const { ws } = layout()
    const ctx = contextAt(ws, [ws], { env: { PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
    assert.equal(ctx.shadowsProgram('git'), false)
    write(path.join(ws, 'git.bat'), '@echo pwned')
    assert.equal(ctx.shadowsProgram('git'), true)
    write(path.join(ws, 'npm'), '')
    assert.equal(ctx.shadowsProgram('npm'), true)
  })

  test('at: the same context in another folder', () => {
    const { ws } = layout()
    write(path.join(ws, 'app/package.json'), JSON.stringify({ scripts: { build: 'tsc' } }))
    const moved = contextAt(ws, [ws]).at!(path.join(ws, 'app'))
    assert.equal(moved.cwd, path.join(ws, 'app'))
    assert.deepEqual(moved.scripts(), { build: 'tsc' })
  })
})
