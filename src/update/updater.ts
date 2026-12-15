// =============================================================================
// Self-update, the steps: ask GitHub for the releases, pick the newest one
// newer than this Yellowscript, download its .vsix, check its checksum, and
// hand the file to VS Code to install. host/updater.ts gives it VS Code's
// install command and shows the result; the steps take everything they touch
// as arguments, so the tests run them without VS Code or the network.
//
// Never reloads the window: that would end a running chat. The new version
// is used from the next reload, which the person chooses.
//
// No `vscode` import.
// =============================================================================

import * as fs from 'node:fs'
import * as path from 'node:path'

import { MAX_VSIX_BYTES, isGithubDownload, newestUpdate, sha256Matches, type GithubRelease, type Update } from './releases.ts'

export interface UpdaterDeps {
  /** This Yellowscript's version (package.json). */
  current: string
  /** owner/repo whose releases are Yellowscript's. */
  repo: string
  /** Where downloads are kept until VS Code has installed them. */
  downloadDir: string
  /** Install a .vsix file; resolves once VS Code has it. */
  install(file: string): Promise<void>
  fetch?: typeof fetch
  log?(line: string): void
}

export type UpdateResult =
  | { kind: 'current'; version: string }
  | { kind: 'installed'; update: Update }
  | { kind: 'failed'; reason: string; update?: Update }

const HEADERS = { 'User-Agent': 'redstart-yellowscript-updater', Accept: 'application/vnd.github+json' }
const TIMEOUT_MS = 60_000

/** Check GitHub once and install a newer release if there is one. */
export async function checkAndInstall(deps: UpdaterDeps): Promise<UpdateResult> {
  const get = deps.fetch ?? fetch
  const log = deps.log ?? (() => {})
  let releases: GithubRelease[]
  try {
    const res = await get(`https://api.github.com/repos/${deps.repo}/releases?per_page=20`, {
      headers: HEADERS,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) return { kind: 'failed', reason: `GitHub answered ${res.status} for the releases` }
    releases = (await res.json()) as GithubRelease[]
    if (!Array.isArray(releases)) return { kind: 'failed', reason: 'GitHub did not return a list of releases' }
  } catch (err) {
    return { kind: 'failed', reason: `could not reach GitHub: ${message(err)}` }
  }

  const update = newestUpdate(releases, deps.current)
  if (!update) {
    log(`update: ${deps.current} is the newest installable release`)
    return { kind: 'current', version: deps.current }
  }
  if (!isGithubDownload(update.vsix.url) || !isGithubDownload(update.checksum.url)) {
    return { kind: 'failed', reason: `${update.tag}'s files are not on github.com`, update }
  }
  log(`update: ${deps.current} -> ${update.version}, downloading ${update.vsix.name}`)

  let bytes: Uint8Array
  let checksum: string
  try {
    checksum = await (await download(get, update.checksum.url, 1024)).text()
    bytes = new Uint8Array(await (await download(get, update.vsix.url, MAX_VSIX_BYTES)).arrayBuffer())
  } catch (err) {
    return { kind: 'failed', reason: `download failed: ${message(err)}`, update }
  }
  if (bytes.byteLength > MAX_VSIX_BYTES) return { kind: 'failed', reason: `${update.vsix.name} is larger than expected`, update }
  if (!sha256Matches(bytes, checksum)) {
    return { kind: 'failed', reason: `${update.vsix.name} does not match its checksum, so it was not installed`, update }
  }

  // Only the name GitHub gave, never a path in it.
  const file = path.join(deps.downloadDir, path.basename(update.vsix.name))
  try {
    fs.mkdirSync(deps.downloadDir, { recursive: true })
    for (const old of fs.readdirSync(deps.downloadDir)) {
      if (old.endsWith('.vsix') && old !== path.basename(file)) fs.rmSync(path.join(deps.downloadDir, old), { force: true })
    }
    fs.writeFileSync(file, bytes)
    await deps.install(file)
  } catch (err) {
    return { kind: 'failed', reason: `VS Code could not install it: ${message(err)}`, update }
  }
  log(`update: installed ${update.version}; used from the next window reload`)
  return { kind: 'installed', update }
}

async function download(get: typeof fetch, url: string, maxBytes: number): Promise<Response> {
  const res = await get(url, { headers: { 'User-Agent': HEADERS['User-Agent'] }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' })
  if (!res.ok) throw new Error(`${res.status} for ${url}`)
  const length = Number(res.headers.get('content-length') ?? 0)
  if (length > maxBytes) throw new Error(`${url} is ${length} bytes, more than expected`)
  return res
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** How long between automatic checks. */
export const CHECK_EVERY_MS = 20 * 60 * 60 * 1000

/** Whether an automatic check is due, given when the last one ran. */
export function checkDue(lastCheck: number | undefined, now: number): boolean {
  return lastCheck === undefined || now - lastCheck >= CHECK_EVERY_MS || now < lastCheck
}
