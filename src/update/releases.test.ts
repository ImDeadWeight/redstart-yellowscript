// =============================================================================
// Tests for the self-update's choices: version order, which release is
// installable, and the checksum.
// =============================================================================

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'

import { compareVersions, githubRepo, isGithubDownload, newestUpdate, parseChecksum, sha256Matches, type GithubRelease } from './releases.ts'

const release = (tag: string, extra: Partial<GithubRelease> = {}, files = true): GithubRelease => {
  const name = `redstart-yellowscript-${tag.replace(/^v/, '')}.vsix`
  return {
    tag_name: tag,
    draft: false,
    prerelease: true,
    html_url: `https://github.com/o/r/releases/tag/${tag}`,
    assets: files
      ? [
          { name, browser_download_url: `https://github.com/o/r/releases/download/${tag}/${name}`, size: 2_000_000 },
          { name: `${name}.sha256`, browser_download_url: `https://github.com/o/r/releases/download/${tag}/${name}.sha256`, size: 65 },
        ]
      : [],
    ...extra,
  }
}

describe('compareVersions', () => {
  it('orders alphas numerically, and an alpha before its release', () => {
    const sorted = ['0.1.0', '0.1.0-alpha.10', '0.2.0-alpha.0', '0.1.0-alpha.2', '0.1.0-alpha.9', 'v0.1.1'].sort(compareVersions)
    assert.deepEqual(sorted, ['0.1.0-alpha.2', '0.1.0-alpha.9', '0.1.0-alpha.10', '0.1.0', 'v0.1.1', '0.2.0-alpha.0'])
  })

  it('equal versions, with or without v', () => {
    assert.equal(compareVersions('v0.1.0-alpha.5', '0.1.0-alpha.5'), 0)
  })

  it('a version that does not parse is older than any', () => {
    assert.ok(compareVersions('nightly', '0.0.1') < 0)
    assert.ok(compareVersions('0.0.1', 'nightly') > 0)
  })
})

describe('newestUpdate', () => {
  it('the newest release newer than this one', () => {
    const update = newestUpdate([release('v0.1.0-alpha.6'), release('v0.1.0-alpha.8'), release('v0.1.0-alpha.7')], '0.1.0-alpha.5')!
    assert.equal(update.version, '0.1.0-alpha.8')
    assert.equal(update.vsix.name, 'redstart-yellowscript-0.1.0-alpha.8.vsix')
    assert.equal(update.checksum.name, 'redstart-yellowscript-0.1.0-alpha.8.vsix.sha256')
    assert.match(update.page!, /alpha\.8$/)
  })

  it('none when this one is the newest, or newer', () => {
    assert.equal(newestUpdate([release('v0.1.0-alpha.5'), release('v0.1.0-alpha.4')], '0.1.0-alpha.5'), null)
    assert.equal(newestUpdate([release('v0.1.0-alpha.5')], '0.1.0-alpha.6'), null)
  })

  it('never a draft, a release without its checksum, or one with two packages', () => {
    const noSum = release('v0.1.0-alpha.9')
    noSum.assets = noSum.assets.filter((a) => !a.name.endsWith('.sha256'))
    const two = release('v0.1.0-alpha.8')
    two.assets.push({ ...two.assets[0]!, name: 'other.vsix' })
    const releases = [release('v0.1.0-alpha.10', { draft: true }), noSum, two, release('v0.1.0-alpha.7'), release('v0.1.0-alpha.11', {}, false)]
    assert.equal(newestUpdate(releases, '0.1.0-alpha.5')!.version, '0.1.0-alpha.7')
  })

  it('never a package larger than expected, or a tag that is not a version', () => {
    const huge = release('v0.1.0-alpha.9')
    huge.assets[0]!.size = 500 * 1024 * 1024
    assert.equal(newestUpdate([huge, release('latest')], '0.1.0-alpha.5'), null)
  })
})

describe('checksum', () => {
  const bytes = new TextEncoder().encode('a vsix')
  const hex = createHash('sha256').update(bytes).digest('hex')

  it('reads a bare digest or sha256sum output', () => {
    assert.equal(parseChecksum(`${hex}\n`), hex)
    assert.equal(parseChecksum(`${hex.toUpperCase()}  redstart.vsix\n`), hex)
    assert.equal(parseChecksum('not a digest'), null)
  })

  it('matches only the same bytes', () => {
    assert.equal(sha256Matches(bytes, hex), true)
    assert.equal(sha256Matches(new TextEncoder().encode('a vsiy'), hex), false)
    assert.equal(sha256Matches(bytes, ''), false)
  })
})

describe('where releases come from', () => {
  it('owner/repo from the repository URL', () => {
    assert.equal(githubRepo('https://github.com/ImDeadWeight/redstart-yellowscript'), 'ImDeadWeight/redstart-yellowscript')
    assert.equal(githubRepo('git+https://github.com/o/r.git'), 'o/r')
    assert.equal(githubRepo('git@github.com:o/r.git'), 'o/r')
    assert.equal(githubRepo('https://gitlab.com/o/r'), null)
    assert.equal(githubRepo(undefined), null)
  })

  it('downloads only over https from github.com', () => {
    assert.equal(isGithubDownload('https://github.com/o/r/releases/download/v1/x.vsix'), true)
    assert.equal(isGithubDownload('http://github.com/o/r/releases/download/v1/x.vsix'), false)
    assert.equal(isGithubDownload('https://github.com.evil.test/x.vsix'), false)
    assert.equal(isGithubDownload('https://example.com/x.vsix'), false)
  })
})
