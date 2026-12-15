// =============================================================================
// Tests for the self-update's steps, with GitHub and VS Code's install
// replaced: what is downloaded, checked, written and installed, and what is
// refused.
// =============================================================================

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, describe, it } from 'node:test'

import type { GithubRelease } from './releases.ts'
import { CHECK_EVERY_MS, checkAndInstall, checkDue, type UpdaterDeps } from './updater.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-update-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const VSIX = new TextEncoder().encode('PK the new yellowscript')
const SUM = createHash('sha256').update(VSIX).digest('hex')
const NAME = 'redstart-yellowscript-0.1.0-alpha.6.vsix'
const BASE = 'https://github.com/o/r/releases/download/v0.1.0-alpha.6'

const releases: GithubRelease[] = [
  {
    tag_name: 'v0.1.0-alpha.6',
    draft: false,
    prerelease: true,
    assets: [
      { name: NAME, browser_download_url: `${BASE}/${NAME}`, size: VSIX.byteLength },
      { name: `${NAME}.sha256`, browser_download_url: `${BASE}/${NAME}.sha256`, size: 65 },
    ],
  },
]

/** A stand-in for GitHub: the release list and the two files. */
function github(files: Record<string, ConstructorParameters<typeof Response>[0] | number>, requested: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input)
    requested.push(url)
    const body = files[url]
    if (body === undefined) return new Response('not found', { status: 404 })
    if (typeof body === 'number') return new Response('nope', { status: body })
    return new Response(body)
  }) as typeof fetch
}

const API = 'https://api.github.com/repos/o/r/releases?per_page=20'
const goodFiles = () => ({ [API]: JSON.stringify(releases), [`${BASE}/${NAME}`]: VSIX, [`${BASE}/${NAME}.sha256`]: `${SUM}\n` })

function deps(overrides: Partial<UpdaterDeps> & { fetch: typeof fetch }): UpdaterDeps & { installs: string[] } {
  const installs: string[] = []
  return {
    current: '0.1.0-alpha.5',
    repo: 'o/r',
    downloadDir: path.join(dir, `d${Math.random().toString(36).slice(2)}`),
    install: async (file) => void installs.push(file),
    installs,
    ...overrides,
  }
}

describe('checkAndInstall', () => {
  it('downloads the newer release, checks it, and installs it', async () => {
    const d = deps({ fetch: github(goodFiles()) })
    fs.mkdirSync(d.downloadDir, { recursive: true })
    fs.writeFileSync(path.join(d.downloadDir, 'redstart-yellowscript-0.1.0-alpha.4.vsix'), 'old')
    const result = await checkAndInstall(d)
    assert.equal(result.kind, 'installed')
    assert.equal(d.installs.length, 1)
    assert.equal(d.installs[0], path.join(d.downloadDir, NAME))
    assert.deepEqual(new Uint8Array(fs.readFileSync(d.installs[0]!)), VSIX)
    // An older download is cleared away.
    assert.deepEqual(fs.readdirSync(d.downloadDir), [NAME])
  })

  it('nothing to do when this is the newest', async () => {
    const requested: string[] = []
    const d = deps({ current: '0.1.0-alpha.6', fetch: github(goodFiles(), requested) })
    assert.deepEqual(await checkAndInstall(d), { kind: 'current', version: '0.1.0-alpha.6' })
    assert.deepEqual(requested, [API])
    assert.equal(d.installs.length, 0)
  })

  it('a package that does not match its checksum is not installed', async () => {
    const files = { ...goodFiles(), [`${BASE}/${NAME}`]: new TextEncoder().encode('PK something else') }
    const d = deps({ fetch: github(files) })
    const result = await checkAndInstall(d)
    assert.equal(result.kind, 'failed')
    assert.match((result as { reason: string }).reason, /does not match its checksum/)
    assert.equal(d.installs.length, 0)
    assert.equal(fs.existsSync(path.join(d.downloadDir, NAME)), false)
  })

  it('GitHub unreachable or refusing: a failure, nothing installed', async () => {
    const down = deps({ fetch: (async () => { throw new Error('ENOTFOUND') }) as typeof fetch })
    assert.match((await checkAndInstall(down) as { reason: string }).reason, /could not reach GitHub: ENOTFOUND/)
    const limited = deps({ fetch: github({ [API]: 403 }) })
    assert.match((await checkAndInstall(limited) as { reason: string }).reason, /GitHub answered 403/)
    const missing = deps({ fetch: github({ [API]: JSON.stringify(releases) }) })
    assert.match((await checkAndInstall(missing) as { reason: string }).reason, /download failed: 404/)
    assert.equal(down.installs.length + limited.installs.length + missing.installs.length, 0)
  })

  it('files named off github.com are never downloaded', async () => {
    const elsewhere = structuredClone(releases)
    elsewhere[0]!.assets[0]!.browser_download_url = 'https://example.com/x.vsix'
    const requested: string[] = []
    const d = deps({ fetch: github({ [API]: JSON.stringify(elsewhere) }, requested) })
    assert.match((await checkAndInstall(d) as { reason: string }).reason, /not on github\.com/)
    assert.deepEqual(requested, [API])
  })

  it('VS Code refusing the install is a failure', async () => {
    const d = deps({ fetch: github(goodFiles()), install: async () => { throw new Error('corrupt package') } })
    assert.match((await checkAndInstall(d) as { reason: string }).reason, /VS Code could not install it: corrupt package/)
  })
})

describe('checkDue', () => {
  it('never checked, a day on, or a clock that went back', () => {
    const now = Date.now()
    assert.equal(checkDue(undefined, now), true)
    assert.equal(checkDue(now - CHECK_EVERY_MS, now), true)
    assert.equal(checkDue(now - 60_000, now), false)
    assert.equal(checkDue(now + 60_000, now), true)
  })
})
