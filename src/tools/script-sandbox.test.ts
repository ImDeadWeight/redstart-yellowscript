// =============================================================================
// Tests for the Node script sandbox: which profile a script gets, the command
// line and environment it runs with, and real `node --permission` runs that
// show what each profile may and may not do.
// =============================================================================

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, before, describe, it } from 'node:test'

import { BackgroundProcesses } from './background-processes.ts'
import { scriptCommand } from './run-script.ts'
import {
  NO_NETWORK_PRELOAD,
  ensurePreload,
  pickProfile,
  runScriptSandboxed,
  sandboxCommand,
  sandboxEnv,
  sandboxRefusal,
} from './script-sandbox.ts'
import type { PendingCommand } from './types.ts'

const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-sandbox-')))
const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-sandbox-out-')))
fs.writeFileSync(path.join(work, 'data.json'), '{"count": 3}')
fs.writeFileSync(path.join(outside, 'private.txt'), 'not yours')
after(() => {
  fs.rmSync(work, { recursive: true, force: true })
  fs.rmSync(outside, { recursive: true, force: true })
})

describe('pickProfile', () => {
  it('a script that fetches gets the network and no files', () => {
    assert.equal(pickProfile('const r = await fetch("https://registry.npmjs.org/vite")'), 'network')
    assert.equal(pickProfile('const https = require("node:https")'), 'network')
    assert.equal(pickProfile("import http from 'http'"), 'network')
    assert.equal(pickProfile('const net = await import(`net`)'), 'network')
    assert.equal(pickProfile('process.getBuiltinModule("fs")'), 'network')
  })

  it('anything else reads files with the network off', () => {
    assert.equal(pickProfile('const fs = require("fs"); console.log(fs.readFileSync("package.json", "utf8"))'), 'files')
    assert.equal(pickProfile('console.log(1 + 1)'), 'files')
    // A word that only looks like fetch is not a call.
    assert.equal(pickProfile('const prefetch = 1; console.log(prefetch)'), 'files')
  })

  it('a script that names a secrets file is not sandboxed: it asks', () => {
    for (const code of [
      'fs.readFileSync(".env")',
      'fs.readFileSync("app/.env.local")',
      'fs.readFileSync(os.homedir() + "/.ssh/id_ed25519")',
      'fs.readFileSync(".npmrc")',
      'fs.readFileSync("key.pem")',
      'fs.readFileSync("credentials.json")',
    ]) assert.equal(pickProfile(code), null, code)
    assert.equal(pickProfile('const environment = "dev"'), 'files')
  })
})

describe('sandboxCommand', () => {
  it('network: no file may be read', () => {
    assert.equal(sandboxCommand('network', ['C:\\work'], null), 'node --permission -')
  })

  it('files: each root, without a trailing separator, and the preload', () => {
    assert.equal(
      sandboxCommand('files', ['C:\\work\\', '/srv/app/'], 'C:\\tmp\\pre.cjs'),
      'node --permission --allow-fs-read="C:\\work" --allow-fs-read="/srv/app" --allow-fs-read="C:\\tmp\\pre.cjs" --require "C:\\tmp\\pre.cjs" -',
    )
  })

  it('a path the shell could misread is not sandboxed', () => {
    for (const bad of ['C:\\a"b', 'C:\\100%', 'C:\\a&b', 'C:\\a|b', 'C:\\wow!']) {
      assert.equal(sandboxCommand('files', [bad], 'C:\\tmp\\pre.cjs'), null, bad)
    }
    assert.equal(sandboxCommand('files', ['C:\\work'], null), null)
  })
})

describe('sandboxEnv', () => {
  it('keeps what starts node and drops tokens, keys and NODE_OPTIONS', () => {
    const env = sandboxEnv({
      PATH: '/usr/bin',
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      HTTPS_PROXY: 'http://proxy:8080',
      GITHUB_TOKEN: 'ghp_secret',
      ANTHROPIC_API_KEY: 'sk-secret',
      NODE_OPTIONS: '--allow-fs-write=*',
      HOME: '/home/me',
    })
    assert.deepEqual(env, { PATH: '/usr/bin', SystemRoot: 'C:\\Windows', TEMP: 'C:\\Temp', HTTPS_PROXY: 'http://proxy:8080' })
  })
})

describe('sandboxRefusal', () => {
  it('names what the permission model refused', () => {
    const stderr = [
      'node:internal/fs/utils:1:1',
      "Error: Access to this API has been restricted. Use --allow-fs-write to manage permissions.",
      "  code: 'ERR_ACCESS_DENIED',",
      "  permission: 'FileSystemWrite',",
      "  resource: 'C:\\\\work\\\\out.txt'",
    ].join('\n')
    const refused = sandboxRefusal(stderr)!
    assert.match(refused, /Access to this API has been restricted/)
    assert.match(refused, /FileSystemWrite/)
  })

  it('names the preload refusing the network', () => {
    assert.match(sandboxRefusal('Error: the network is off in this sandbox (node:https)')!, /network is off.*https/)
  })

  it('an ordinary failure is not a refusal', () => {
    assert.equal(sandboxRefusal('TypeError: x is not a function'), null)
    assert.equal(sandboxRefusal(''), null)
  })
})

describe('ensurePreload', () => {
  it('writes the preload once and returns its path', () => {
    const file = ensurePreload(work)
    assert.equal(fs.readFileSync(file, 'utf8'), NO_NETWORK_PRELOAD)
    assert.equal(ensurePreload(work), file)
  })
})

// --- Real runs ------------------------------------------------------------

describe('runScriptSandboxed (real node --permission)', () => {
  const processes = new BackgroundProcesses()
  let server: http.Server
  let url = ''
  before(async () => {
    server = http.createServer((_req, res) => res.end('{"latest":"7.0.0"}'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  })
  after(() => server.close())

  const pending = (code: string): PendingCommand => ({
    command: scriptCommand('node'),
    cwd: work,
    label: 'test script',
    stdin: code,
    script: 'node',
  }) as PendingCommand

  const run = (code: string) => runScriptSandboxed({ pending: pending(code), processes, readRoots: [work], preloadDir: work })

  it('network: fetches, and runs without asking', async () => {
    const result = await run(`const r = await fetch(${JSON.stringify(url)}); console.log('got', (await r.json()).latest)`)
    assert.ok(result && 'outcome' in result, JSON.stringify(result))
    assert.match(result.outcome.text, /Ran without asking, sandboxed: network, no files/)
    assert.match(result.outcome.text, /got 7\.0\.0/)
    assert.equal(result.outcome.isError, false)
  })

  it('network: cannot read a file, so it asks', async () => {
    const result = await run(`await fetch(${JSON.stringify(url)}); const { readFileSync } = await import('node:fs'); console.log(readFileSync(${JSON.stringify(path.join(work, 'data.json'))}, 'utf8'))`)
    assert.ok(result && 'refused' in result, JSON.stringify(result))
    assert.match(result.refused, /FileSystemRead/)
  })

  it('files: reads the workspace, and runs without asking', async () => {
    const result = await run(`const fs = require('fs'); console.log('count', JSON.parse(fs.readFileSync('data.json', 'utf8')).count)`)
    assert.ok(result && 'outcome' in result, JSON.stringify(result))
    assert.match(result.outcome.text, /reads the workspace, no network/)
    assert.match(result.outcome.text, /count 3/)
  })

  it('files: cannot read outside the allowed folders', async () => {
    const result = await run(`console.log(require('fs').readFileSync(${JSON.stringify(path.join(outside, 'private.txt'))}, 'utf8'))`)
    assert.ok(result && 'refused' in result, JSON.stringify(result))
    assert.match(result.refused, /FileSystemRead/)
  })

  it('files: cannot write', async () => {
    const result = await run(`require('fs').writeFileSync('out.txt', 'x')`)
    assert.ok(result && 'refused' in result, JSON.stringify(result))
    assert.match(result.refused, /FileSystemWrite/)
    assert.equal(fs.existsSync(path.join(work, 'out.txt')), false)
  })

  it('files: cannot start a program', async () => {
    const result = await run(`require('child_process').execSync('echo hi')`)
    assert.ok(result && 'refused' in result, JSON.stringify(result))
  })

  it('files: the network is off however it is reached', async () => {
    // Reached without a word pickProfile knows, so the profile is "files".
    for (const code of [
      `const m = 'ht' + 'tp'; require(m).get(${JSON.stringify(url)})`,
      `const m = 'ht' + 'tps'; await import('node:' + m)`,
      `const f = globalThis['fe' + 'tch']; await f(${JSON.stringify(url)})`,
    ]) {
      const result = await run(code)
      assert.ok(result && 'refused' in result, `${code}\n${JSON.stringify(result)}`)
    }
  })

  it('sees no token from the environment', async () => {
    process.env.YS_SANDBOX_TEST_TOKEN = 'secret-value'
    try {
      const result = await run(`console.log('token=' + (process.env.YS_SANDBOX_TEST_TOKEN ?? 'none'))`)
      assert.ok(result && 'outcome' in result, JSON.stringify(result))
      assert.match(result.outcome.text, /token=none/)
    } finally {
      delete process.env.YS_SANDBOX_TEST_TOKEN
    }
  })

  it('an ordinary error is the script failing, not a refusal', async () => {
    const result = await run(`throw new Error('boom')`)
    assert.ok(result && 'outcome' in result, JSON.stringify(result))
    assert.equal(result.outcome.isError, true)
    assert.match(result.outcome.text, /boom/)
  })

  it('not tried: Python, or a secret named', async () => {
    assert.equal(await runScriptSandboxed({ pending: { ...pending('print(1)'), script: 'python' } as PendingCommand, processes, readRoots: [work] }), null)
    assert.equal(await run(`require('fs').readFileSync('.env')`), null)
  })
})
