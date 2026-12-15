// =============================================================================
// Reading outside the workspace — asked once per folder, read-only.
// =============================================================================
// The read tools used to refuse any path outside the workspace. Reading a
// sibling repository (E:\redstart-project) or a global config is sometimes
// the right move, so for READS the refusal becomes a question: allow this
// time, always for this folder (redstartYellowscript.extraReadRoots), or deny.
// Writes outside the workspace stay refused with no option.
//
// Never offered, refused as before: the home directory itself and anything
// above it, the credential folders in it (~/.ssh, ~/.aws, ~/.gnupg,
// ~/.config/gh, ~/.docker, %APPDATA%\npm) and the system directories. The
// secrets-file rule (protected-paths.ts) still applies inside an extra root.
//
// No `vscode` import.
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type { ToolContext } from './types.ts'
import { PathScopeError, resolveWithinWorkspace } from './workspace-path.ts'
import { workspaceRelative } from './protected-paths.ts'

export interface Environment {
  home: string
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
}

const here = (): Environment => ({ home: os.homedir(), platform: process.platform, env: process.env })

/** Folders that are never read from outside the workspace, whatever is allowed. */
export function neverReadable(environment: Environment = here()): string[] {
  const { home, platform, env } = environment
  const inHome = ['.ssh', '.aws', '.gnupg', path.join('.config', 'gh'), '.docker', '.kube', '.azure'].map((p) => path.join(home, p))
  if (platform === 'win32') {
    const system = [env.SystemRoot ?? 'C:\\Windows', env.ProgramFiles ?? 'C:\\Program Files', env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', env.ProgramData ?? 'C:\\ProgramData']
    const appData = env.APPDATA ? [path.join(env.APPDATA, 'npm'), path.join(env.APPDATA, 'gh')] : []
    return [...inHome, ...appData, ...system]
  }
  return [...inHome, '/etc', '/usr', '/bin', '/sbin', '/var', '/proc', '/dev', '/root', '/boot', '/System', '/Library', '/private']
}

const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
const within = (parent: string, child: string) => workspaceRelative([parent], child) !== null

/** Why `absolutePath` may never be read from outside the workspace, or null. */
export function refusedOutside(absolutePath: string, environment: Environment = here()): string | null {
  const { home } = environment
  // Home itself, and every folder above it (C:\Users, C:\, /home, /).
  if (same(absolutePath, home) || within(absolutePath, home)) return 'the home folder and the folders above it are never read'
  const denied = neverReadable(environment).find((dir) => within(dir, absolutePath))
  return denied ? `${denied} is never read` : null
}

/**
 * The folder to offer "Always for this folder" on: the repository the file
 * is in (the outermost folder with .git above it), else the nearest project
 * (a folder with package.json), else its own folder; never home or above it.
 *
 * The repository, not the nearest package.json: in a monorepo
 * (redstart-project, with chat-ui, redstart-nest and redstart-twig/desktop
 * each a package) the nearest package was offered, so each sub-project asked
 * again, and the person allowed four folders before the one they meant
 * (Redstart-Blueprints settings, 2026-12-15).
 */
export function suggestReadRoot(absolutePath: string, environment: Environment = here(), exists = fs.existsSync): string {
  const own = exists(absolutePath) && fs.statSync(absolutePath).isDirectory() ? absolutePath : path.dirname(absolutePath)
  let dir = own
  let project: string | null = null
  let repository: string | null = null
  for (;;) {
    if (refusedOutside(dir, environment)) break
    if (exists(path.join(dir, '.git'))) repository = dir
    else if (project === null && exists(path.join(dir, 'package.json'))) project = dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return repository ?? project ?? own
}

/**
 * The folder one up from `folder`, for "Always for <wider>": every repository
 * side by side (C:\github-projects for redstart-project), so sibling repos
 * stop asking one by one. Null where that is home, above it, a folder that is
 * never read, or the top of the drive.
 */
export function widerReadRoot(folder: string, environment: Environment = here()): string | null {
  const parent = path.dirname(folder)
  if (parent === folder || path.dirname(parent) === parent) return null
  return refusedOutside(parent, environment) ? null : parent
}

/**
 * The extra read roots with `added` in, and every root inside it dropped:
 * allowing redstart-project leaves no redstart-project\chat-ui beside it.
 */
export function withReadRoot(roots: readonly string[], added: string): string[] {
  const kept = roots.filter((r) => !same(r, added) && !within(added, r))
  return [...kept, added]
}

/** The extra roots that are still allowed (a setting can hold anything). */
export function usableReadRoots(roots: readonly string[] | undefined, environment: Environment = here()): string[] {
  return (roots ?? []).filter((root) => path.isAbsolute(root) && !refusedOutside(root, environment))
}

function real(p: string): string {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return p
  }
}

/**
 * Resolve a path for a read tool: inside the workspace as before; outside it
 * only in an allowed folder, or after asking. Throws PathScopeError, as
 * resolveWithinWorkspace does, so the callers' messages stay the same.
 */
export async function resolveReadPath(context: ToolContext, requested: string, environment: Environment = here()): Promise<string> {
  try {
    return resolveWithinWorkspace(context.workspaceRoots, requested)
  } catch (err) {
    if (!(err instanceof PathScopeError) || err.reason !== 'escapes-workspace') throw err
  }
  const base = context.workspaceRoots[0]
  if (!base) throw new PathScopeError('no-workspace', 'No workspace folder is open')
  const absolute = real(path.resolve(base, requested))

  const refused = refusedOutside(absolute, environment)
  if (refused) throw new PathScopeError('escapes-workspace', `Path escapes the workspace: ${requested} (${refused})`)
  if (usableReadRoots(context.readRoots, environment).some((root) => within(real(root), absolute))) return absolute

  if (context.askRead) {
    const folder = suggestReadRoot(absolute, environment)
    const wider = widerReadRoot(folder, environment)
    const allowed = await context.askRead({
      absolutePath: absolute,
      label: absolute,
      reason: 'it is outside the workspace',
      outsideFolder: folder,
      ...(wider ? { widerFolder: wider } : {}),
    })
    if (allowed) return absolute
  }
  throw new PathScopeError('escapes-workspace', `Path escapes the workspace: ${requested}`)
}
