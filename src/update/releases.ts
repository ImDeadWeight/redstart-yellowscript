// =============================================================================
// Self-update, the part with no VS Code in it: which GitHub release is newer
// than the installed Yellowscript, where its .vsix and checksum are, and
// whether a download matches its checksum.
// =============================================================================
// Yellowscript is not on the Marketplace, so VS Code never updates it. Every
// release is a GitHub release with the .vsix attached (release.yml) and, from
// 0.1.0-alpha.6, a `<file>.vsix.sha256` beside it. host/updater.ts asks
// GitHub for the releases, picks with `newestUpdate`, downloads, checks with
// `sha256Matches`, and installs through VS Code.
//
// The checksum comes from the same release as the .vsix, so it proves the
// download arrived whole and unaltered in transit, not who built it. A release
// without one is never installed: an old release, or a hand-made one.
//
// No `vscode` import.
// =============================================================================

import { createHash } from 'node:crypto'

/** The fields of a GitHub release that the updater reads. */
export interface GithubRelease {
  tag_name: string
  draft: boolean
  prerelease: boolean
  html_url?: string
  assets: Array<{ name: string; browser_download_url: string; size: number }>
}

/** A release that can be installed over the running one. */
export interface Update {
  version: string
  tag: string
  vsix: { name: string; url: string; size: number }
  checksum: { name: string; url: string }
  page?: string
}

interface Version {
  core: [number, number, number]
  pre: Array<string | number>
}

/** X.Y.Z or X.Y.Z-pre.N, with or without a leading v; null otherwise. */
export function parseVersion(text: string): Version | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text.trim())
  if (!m) return null
  const pre = m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : []
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre }
}

/**
 * Semver order: negative when a is older than b. A pre-release is older than
 * its release (0.1.0-alpha.9 < 0.1.0), and alpha.10 is newer than alpha.9.
 * An unparseable version is older than any version.
 */
export function compareVersions(a: string, b: string): number {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  if (!va || !vb) return va ? 1 : vb ? -1 : 0
  for (let i = 0; i < 3; i++) if (va.core[i] !== vb.core[i]) return va.core[i]! - vb.core[i]!
  if (!va.pre.length || !vb.pre.length) return vb.pre.length - va.pre.length
  for (let i = 0; i < Math.max(va.pre.length, vb.pre.length); i++) {
    const x = va.pre[i]
    const y = vb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x - y
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x < y ? -1 : 1
  }
  return 0
}

/** The largest .vsix the updater will download. Today's is about 2 MB. */
export const MAX_VSIX_BYTES = 64 * 1024 * 1024

/**
 * The newest release newer than `current` that can be installed: not a
 * draft, a version in its tag, one .vsix and its .sha256. Null when there is
 * none. Pre-releases count: every Yellowscript release is one while it is in
 * alpha.
 */
export function newestUpdate(releases: readonly GithubRelease[], current: string): Update | null {
  let best: Update | null = null
  for (const r of releases) {
    if (r.draft) continue
    const version = r.tag_name.replace(/^v/, '')
    if (!parseVersion(version) || compareVersions(version, current) <= 0) continue
    if (best && compareVersions(version, best.version) <= 0) continue
    const vsixes = r.assets.filter((a) => a.name.endsWith('.vsix'))
    if (vsixes.length !== 1) continue
    const vsix = vsixes[0]!
    if (vsix.size > MAX_VSIX_BYTES) continue
    const sum = r.assets.find((a) => a.name === `${vsix.name}.sha256`)
    if (!sum) continue
    best = {
      version,
      tag: r.tag_name,
      vsix: { name: vsix.name, url: vsix.browser_download_url, size: vsix.size },
      checksum: { name: sum.name, url: sum.browser_download_url },
      ...(r.html_url ? { page: r.html_url } : {}),
    }
  }
  return best
}

/** The hex digest in a .sha256 file (`<hex>` or `<hex>  <file>`), or null. */
export function parseChecksum(text: string): string | null {
  const m = /^\s*([0-9a-fA-F]{64})\b/.exec(text)
  return m ? m[1]!.toLowerCase() : null
}

/** Whether `bytes` hash to the digest in the .sha256 file's text. */
export function sha256Matches(bytes: Uint8Array, checksumText: string): boolean {
  const expected = parseChecksum(checksumText)
  return expected !== null && createHash('sha256').update(bytes).digest('hex') === expected
}

/** owner/repo from package.json's repository URL, or null. */
export function githubRepo(url: string | undefined): string | null {
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url ?? '')
  return m ? `${m[1]}/${m[2]}` : null
}

/** A download URL the updater will fetch: https on GitHub only. */
export function isGithubDownload(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.hostname === 'github.com'
  } catch {
    return false
  }
}
