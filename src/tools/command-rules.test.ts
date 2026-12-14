// =============================================================================
// Tests for the person's command rules (command-rules.ts): curl rules read
// curl's arguments, compound lines are judged part by part, and "Always allow"
// offers the broadest rule that is still safe. Lines are the shapes the model
// wrote in the 2026-12-08 Phoenix chats, with made-up hosts and data.
// =============================================================================

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, describe, it } from 'node:test'

import { nodeCommandContext } from './command-context.ts'
import {
  alwaysLabel,
  curlWords,
  decideCommand,
  decisionFor,
  readCurl,
  ruleAllows,
  ruleContext,
  ruleLabel,
  ruleToOffer,
  LOCAL_RULE,
} from './command-rules.ts'
import type { CommandContext } from './safe-commands.ts'

const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-rules-')))
fs.mkdirSync(path.join(work, 'app'))
fs.writeFileSync(path.join(work, '.tmp-cookies.txt'), '')
after(() => fs.rmSync(work, { recursive: true, force: true }))

const platform = process.platform
function context(cwd = work): CommandContext {
  const ctx = nodeCommandContext({ cwd, roots: [work], builtInSafe: true, projectChecks: true, background: false })
  return { ...ctx, at: (next) => context(next) }
}
const rules = ruleContext(context())
const local = (part: string) => ruleAllows(LOCAL_RULE, part, rules)

describe('curlWords', () => {
  it('removes quotes, and keeps an escaped quote inside double quotes', () => {
    assert.deepEqual(curlWords('curl -d "{\\"board\\":\\"The Zoo\\"}" http://localhost:5173', 'win32'), [
      'curl', '-d', '{"board":"The Zoo"}', 'http://localhost:5173',
    ])
    assert.deepEqual(curlWords("curl -H 'a: b' x", 'linux'), ['curl', '-H', 'a: b', 'x'])
    assert.equal(curlWords('curl "x', 'linux'), null)
  })
})

describe('curl @local', () => {
  it('allows the dev-server calls the model writes, any method', () => {
    for (const part of [
      'curl -s -o NUL -w "%{http_code}" http://localhost:5173',
      'curl -s -o NUL -w "%%{http_code}" http://localhost:5173/login',
      'curl -s -b .tmp-cookies.txt -X POST http://localhost:5173/api/game/roll -H "content-type: application/json" -d "{\\"board\\":\\"The Zoo\\"}"',
      'curl -s -c .tmp-cookies.txt -L -o .tmp-login.html -w "login: %{http_code}" -X POST -d "username=admin&password=pw" "http://localhost:5173/login?/login"',
      'curl -X DELETE http://127.0.0.1:8080/api/items/3',
      'curl -fsSL http://[::1]:5173/',
      'curl localhost:5173/api/state',
      'curl -sSo out.json http://LOCALHOST:5173/api/state',
      'curl --json "{}" --url http://localhost:3000/x',
    ]) {
      assert.ok(readCurl(part, rules).ok, `${part}: ${JSON.stringify(readCurl(part, rules))}`)
      assert.ok(local(part), part)
    }
  })

  it('refuses anything not this machine', () => {
    for (const part of [
      'curl http://localhost@evil.example/',
      'curl http://127.0.0.1.evil.example/',
      'curl http://evil.example/ http://localhost/',
      'curl http://{localhost,evil.example}/',
      'curl http://[1-3].example/',
      'curl file:///etc/passwd',
      'curl ftp://localhost/x',
    ]) assert.equal(local(part), false, part)
  })

  it('refuses reading a file into the request, and flags it does not know', () => {
    for (const part of [
      'curl -d @.env http://localhost/',
      'curl --data-binary @../secret http://localhost/',
      'curl --data-urlencode "k@../secret" http://localhost/',
      'curl -F "f=@id_rsa" http://localhost/',
      'curl -F "f=<notes.txt" http://localhost/',
      'curl --json @body.json http://localhost/',
      'curl -H @headers.txt http://localhost/',
      'curl -w @format.txt http://localhost/',
      'curl -T upload.bin http://localhost/',
      'curl -K curl.cfg http://localhost/',
      'curl --config curl.cfg http://localhost/',
      'curl --proxy http://evil.example http://localhost/',
      'curl -x http://evil.example http://localhost/',
      'curl --resolve localhost:80:203.0.113.9 http://localhost/',
      'curl --connect-to localhost:80:evil.example:80 http://localhost/',
      'curl --unix-socket /var/run/docker.sock http://localhost/containers/json',
      'curl -sK cfg http://localhost/',
    ]) assert.equal(local(part), false, part)
  })

  it('writes only inside the workspace, never a protected file; reads a cookie file the read tools could', () => {
    assert.ok(local('curl -o app/out.json http://localhost/'))
    assert.ok(local('curl -o /dev/null http://localhost/'))
    for (const part of [
      `curl -o ${path.join(os.tmpdir(), 'elsewhere.json')} http://localhost/`,
      'curl -o ../out.json http://localhost/',
      'curl -o package.json http://localhost/x',
      'curl -c .vscode/settings.json http://localhost/',
      'curl -o .git/config http://localhost/',
      'curl -o .env http://localhost/',
      'curl -O http://localhost/package.json',
      'curl -b ../cookies.txt http://localhost/',
    ]) assert.equal(local(part), false, part)
    assert.ok(local('curl -b "session=abc" http://localhost/'), 'a cookie string is not a file')
    assert.ok(local('curl -O http://localhost/data.csv'))
  })

  it("judges the part's own > file like -o", () => {
    assert.ok(local('curl -s -b .tmp-cookies.txt http://localhost:5173/api/state > .tmp-state.json'))
    assert.ok(local('curl -s http://localhost:5173/ >> app/log.txt'))
    assert.ok(local('curl -s http://localhost:5173/ > NUL'))
    assert.equal(local('curl -s http://localhost:5173/ > ../out.json'), false)
    assert.equal(local('curl -s http://localhost:5173/ > package.json'), false)
    assert.equal(local('curl -s http://localhost:5173/ < body.json'), false)
    assert.equal(local('curl -s http://localhost:5173/ 2> err.txt'), false)
  })

  it('refuses what the shell would expand', () => {
    assert.equal(ruleAllows(LOCAL_RULE, 'curl http://localhost/%USERPROFILE%', { ...rules, platform: 'win32' }), false)
    assert.equal(ruleAllows(LOCAL_RULE, 'curl http://localhost/$HOME', { ...rules, platform: 'linux' }), false)
    assert.equal(ruleAllows(LOCAL_RULE, 'curl http://localhost/ > ../out.txt', rules), false)
  })
})

describe('curl @host:<name>', () => {
  const host = (part: string) => ruleAllows('curl @host:api.example.com', part, rules)

  it('allows reads from exactly that host', () => {
    assert.ok(host('curl -s https://api.example.com/repos/a/b'))
    assert.ok(host('curl -sI -H "accept: application/json" https://API.example.com/x'))
    assert.ok(host('curl -X GET https://api.example.com/x'))
  })

  it('refuses a body, another method, or another host', () => {
    for (const part of [
      'curl -d "a=1" https://api.example.com/x',
      'curl -X POST https://api.example.com/x',
      'curl https://api.example.com.evil.example/x',
      'curl https://evil.example/?u=https://api.example.com',
      'curl https://api.example.com/x https://evil.example/',
    ]) assert.equal(host(part), false, part)
  })
})

describe('other rules', () => {
  it('a plain prefix allows its program and subcommand, as before', () => {
    assert.ok(ruleAllows('npm install', 'npm install left-pad', rules))
    assert.equal(ruleAllows('npm install', 'npm installer', rules), false)
  })

  it('an unknown curl @ spelling allows nothing', () => {
    assert.equal(ruleAllows('curl @everywhere', 'curl @everywhere http://x/', rules), false)
  })
})

describe('ruleToOffer and labels', () => {
  it('offers the broadest safe curl rule, else the old prefix', () => {
    assert.equal(ruleToOffer('curl -s -X POST http://localhost:5173/api', rules), LOCAL_RULE)
    assert.equal(ruleToOffer('curl -s https://api.example.com/x', rules), 'curl @host:api.example.com')
    // A remote write gets the exact line, as before; a file upload too.
    assert.equal(ruleToOffer('curl -X POST https://api.example.com/x', rules), 'curl -X POST https://api.example.com/x')
    assert.equal(ruleToOffer('curl -d @.env http://localhost/', rules), 'curl -d @.env http://localhost/')
    assert.equal(ruleToOffer('npm install left-pad', rules), 'npm install')
  })

  it('labels', () => {
    assert.equal(ruleLabel(LOCAL_RULE), 'curl to this machine')
    assert.equal(ruleLabel('curl @host:api.example.com'), 'curl GETs from api.example.com')
    assert.equal(ruleLabel('npm install'), '"npm install"')
    assert.equal(alwaysLabel([LOCAL_RULE, 'npm install']), 'Always allow curl to this machine and "npm install"')
    assert.equal(alwaysLabel([]), null)
  })
})

describe('decideCommand', () => {
  // A Windows chain the model wrote (2026-12-08), quotes around an & included.
  const chain = platform === 'win32'
    ? 'curl -s -o NUL http://localhost:5173/login & curl -s -c .tmp-cookies.txt -L -o .tmp-login.html -X POST -d "username=admin&password=pw" "http://localhost:5173/login?/login"'
    : 'curl -s -o /dev/null http://localhost:5173/login && curl -s -c .tmp-cookies.txt -L -o .tmp-login.html -X POST -d "username=admin&password=pw" "http://localhost:5173/login?/login"'

  it('a chain of local curls asks once, offering curl to this machine; with the rule, runs', () => {
    const asked = decideCommand(chain, context(), [])
    assert.deepEqual(asked, { kind: 'ask', reason: (asked as { reason: string }).reason, offer: [LOCAL_RULE] })
    assert.deepEqual(decideCommand(chain, context(), [LOCAL_RULE]), { kind: 'allowed', rules: [LOCAL_RULE] })
  })

  it('curl piped into a safe search, with output dropped, runs under the rule', () => {
    const line = platform === 'win32'
      ? 'curl -s http://localhost:5173/ 2>NUL | findstr /i "team zone"'
      : 'curl -s http://localhost:5173/ 2>/dev/null | grep -i "team zone"'
    assert.equal(decideCommand(line, context(), [LOCAL_RULE]).kind, 'allowed')
  })

  it('every part must be covered; one that is not asks, offering only what it needs', () => {
    const line = 'curl -s http://localhost:5173/ && npm install left-pad'
    const d = decideCommand(line, context(), [LOCAL_RULE])
    assert.ok(d.kind === 'ask' && d.offer.length === 1 && d.offer[0] === 'npm install', JSON.stringify(d))
    assert.equal(decideCommand(line, context(), [LOCAL_RULE, 'npm install']).kind, 'allowed')
  })

  it('a part judged after cd is judged in that folder', () => {
    // app/out.json from app is app/app/out.json: still inside, so allowed.
    assert.equal(decideCommand('cd app && curl -o out.json http://localhost/', context(), [LOCAL_RULE]).kind, 'allowed')
    // ../package.json from app is the workspace's package.json: protected.
    assert.equal(decideCommand('cd app && curl -o ../package.json http://localhost/', context(), [LOCAL_RULE]).kind, 'ask')
  })

  it('a part with no rule to offer means no "Always allow"; a line that discards work never offers', () => {
    // A redirect into a file is a write outside review: no rule covers it.
    const d = decideCommand('curl -s http://localhost/ && curl http://localhost/ > ../out.txt', context(), [])
    assert.ok(d.kind === 'ask' && d.offer.length === 0, JSON.stringify(d))
    // A curl no rule can read still gets its exact line, as before.
    const upload = decideCommand('curl -d @.env http://localhost/', context(), [LOCAL_RULE])
    assert.ok(upload.kind === 'ask' && upload.offer[0] === 'curl -d @.env http://localhost/', JSON.stringify(upload))
    const reset = decideCommand('git reset --hard', context(), ['git reset'])
    assert.ok(reset.kind === 'ask' && reset.neverAlways && reset.offer.length === 0, JSON.stringify(reset))
  })

  it('safe lines stay safe', () => {
    assert.equal(decideCommand('git status', context(), []).kind, 'safe')
  })

  it("a chain of the model's markers and local curls writing .tmp files runs under the rule", () => {
    const sep = platform === 'win32' ? '&' : ';'
    const line = `curl -s -b .tmp-cookies.txt http://localhost:5173/api/state > .tmp-state.json && echo STATE_SAVED ${sep} curl -s -o ${platform === 'win32' ? 'NUL' : '/dev/null'} http://localhost:5173/`
    assert.deepEqual(decideCommand(line, context(), [LOCAL_RULE]), { kind: 'allowed', rules: [LOCAL_RULE] })
  })
})

describe('decisionFor', () => {
  it('a script always asks, past every rule', () => {
    const d = decisionFor({ command: 'python -', cwd: work, label: '.', stdin: 'print(1)', script: 'python' }, ['python', 'python -'], () => ({ kind: 'allowed', rules: ['python'] }))
    assert.ok(d.kind === 'ask' && d.offer.length === 0 && d.neverAlways === 'it runs a script', JSON.stringify(d))
  })

  it('without a context, prefixes on the whole line', () => {
    assert.deepEqual(decisionFor({ command: 'npm install x 2>&1', cwd: work, label: '.' }, ['npm install']), { kind: 'allowed', rules: ['npm install'] })
    const d = decisionFor({ command: 'npm install x', cwd: work, label: '.' }, [])
    assert.ok(d.kind === 'ask' && d.offer[0] === 'npm install')
  })
})

describe('a read outside the workspace offers its folder (2026-12-14 Blueprints chat)', () => {
  // A sibling project with a package.json: the folder the read tools offer too.
  const other = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-other-')))
  fs.writeFileSync(path.join(other, 'package.json'), '{}')
  fs.mkdirSync(path.join(other, 'daemon'))
  const file = path.join(other, 'daemon', 'routes.mjs')
  fs.writeFileSync(file, 'export const x = 1\n')
  after(() => fs.rmSync(other, { recursive: true, force: true }))
  const reading = platform === 'win32' ? 'type' : 'cat'
  const search = platform === 'win32' ? `findstr /n /c:"export" "${file}"` : `grep -n export "${file}"`
  const allowedIn = (roots: string[]): CommandContext => {
    const ctx = nodeCommandContext({ cwd: work, roots: [work], readRoots: roots, builtInSafe: true, projectChecks: true, background: false })
    return { ...ctx, at: () => ctx }
  }

  it('asks, offering to read the project folder, not the exact line', () => {
    for (const line of [search, `${reading} "${file}"`, `${platform === 'win32' ? 'dir /b' : 'ls'} "${path.join(other, 'daemon')}"`]) {
      const d = decideCommand(line, context(), [])
      assert.ok(d.kind === 'ask', line)
      assert.deepEqual(d.offer, [], line)
      assert.deepEqual(d.readRoots, [other], line)
    }
  })

  it('once the folder is allowed, the same reads run without asking', () => {
    assert.equal(decideCommand(search, allowedIn([other]), []).kind, 'safe')
  })

  it('in a chain, the folder and the other part\'s rule are offered together', () => {
    const d = decideCommand(`${reading} "${file}" && npm install left-pad`, context(), [])
    assert.ok(d.kind === 'ask' && d.offer[0] === 'npm install', JSON.stringify(d))
    assert.deepEqual(d.readRoots, [other])
    assert.equal(alwaysLabel(d.offer, d.readRoots), `Always allow reading ${other} and "npm install"`)
  })

  it('a folder that is never read gets no folder offer', () => {
    const d = decideCommand(`${reading} "${path.join(os.homedir(), '.ssh', 'config')}"`, context(), [])
    assert.ok(d.kind === 'ask' && d.readRoots === undefined, JSON.stringify(d))
  })
})
