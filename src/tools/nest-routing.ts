// =============================================================================
// nest: paths — the workspace's tools reach the Redstart server's files
// (client-tool placement plan §5, Phase 4).
// =============================================================================
// Yellowscript REPLACES Nest's file tools (plan D3): the model sees one tool
// per job, ys_read_file and not also Nest's read_file, so it never picks the
// wrong machine by picking the wrong tool. Nest declares each of its tools'
// job (`_meta['redstart/job']`) and hides the ones this app does from the
// completion, search_tools and call_tool. What is left is reaching Nest's own
// files at all: a project's shared files (project/<name>/) and the person's
// Documents live there, not in the workspace.
//
// The path picks the machine (D4). A path that starts with `nest:` is the
// server's; anything else is the workspace's, exactly as before:
//
//   ys_read_file      nest:project/b/notes.md  → read_file  { path: 'project/b/notes.md' }
//   ys_list_directory nest:project/b/          → list_files
//   ys_glob           path or pattern nest:…   → search_files (by name)
//   ys_view_image     nest:photos/a.png        → view_image, the picture fetched
//   ys_write_file     nest:…                   → write_file (create_directory if the folder is missing)
//   ys_replace        nest:…                   → edit_file
//   ys_delete_file    nest:…                   → delete_file
//
// Writes and the delete go through Nest's own approval (the NestToolRef's
// call is callWithApproval), never this window's diff review: the file is on
// the server, and the server decides who may change it (a project viewer is
// refused there). ys_grep has no counterpart (Nest searches by name only), so
// a nest: grep says how to do it instead. A move between machines is refused.
//
// Results say where they ran, and paths in them come back spelled with the
// prefix, so the model can feed them straight into its next call.
//
// The prefix is Nest's registry's (CLIENT_APPS 'yellowscript'.nestPaths), and
// Nest's prompt spells project paths the same way.
// =============================================================================

import { toolError, toolOk, type ToolContext, type ToolResult } from './types.ts'
import { IMAGE_TYPES, MAX_IMAGE_BYTES, sizeLabel, sniffImageType } from './view-image.ts'

/** How a path names the Redstart server's files (Nest's registry, plan U2). */
export const NEST_PATH_PREFIX = 'nest:'

/** The tools/list `_meta` key a Nest tool's job is under (Nest TOOL_JOBS). */
export const JOB_META_KEY = 'redstart/job'

/**
 * The jobs this app's tools do, as Nest's registry declares them for
 * Yellowscript (tools-definitions.mjs CLIENT_APPS, `tools`). A Nest tool whose
 * job one of these does is left out of the merge; Nest leaves it out of the
 * completion too. ys_write_file creates the folders a new file needs, so it
 * does create_directory's job as well.
 */
export const YS_TOOL_JOBS: Readonly<Record<string, readonly string[]>> = {
  ys_read_file: ['file.read'],
  ys_list_directory: ['file.list'],
  ys_glob: ['file.search'],
  ys_grep: ['file.search'],
  ys_write_file: ['file.write', 'file.mkdir'],
  ys_edit_file: ['file.edit'],
  ys_replace: ['file.edit'],
  ys_delete_file: ['file.delete'],
  ys_view_image: ['image.view'],
  // Runs code where the files are; Nest's run_python cannot see them.
  ys_run_script: ['code.run'],
}

/** Every job the named local tools do. */
export function jobsOf(names: Iterable<string>): Set<string> {
  const jobs = new Set<string>()
  for (const name of names) for (const job of YS_TOOL_JOBS[name] ?? []) jobs.add(job)
  return jobs
}

/** A Nest tool's declared job, or null (most tools have none). */
export function nestToolJob(meta: Record<string, unknown> | undefined): string | null {
  const job = meta?.[JOB_META_KEY]
  return typeof job === 'string' && job ? job : null
}

/** One call to a Nest tool, its approval included. */
export interface NestCallOutcome {
  text: string
  isError: boolean
}

/** What the router reaches Nest through. */
export interface NestRoutes {
  /** Call a Nest tool by name, or null when this Nest does not offer it. */
  call(name: string, args: Record<string, unknown>, context: ToolContext): Promise<NestCallOutcome> | null
  /** Fetch one of the caller's files on Nest (GET /files/download), for an
   *  image view_image linked. Absent: the picture is not shown, the text is. */
  fetchFile?(relativePath: string): Promise<{ bytes: Uint8Array; contentType: string } | null>
}

/** No Nest connected: a nest: path says so rather than reading the workspace. */
export const NO_NEST: NestRoutes = { call: () => null }

/** The server's path a `nest:` path names, or null for a workspace path. */
export function nestPath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.toLowerCase().startsWith(NEST_PATH_PREFIX)) return null
  return trimmed.slice(NEST_PATH_PREFIX.length).replace(/^[/\\]+/, '').replace(/\\/g, '/')
}

/** `nest:<path>`, as the model should give it back. */
export function spellNest(path: string): string {
  return `${NEST_PATH_PREFIX}${path}`
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The server's own spelling of `path` in a result, rewritten with the prefix.
 * Whole paths only: a short name inside a longer word is left alone.
 */
export function respell(text: string, path: string): string {
  if (!path || path.length < 2) return text
  const re = new RegExp(`(?<![\\w/.:-])${escapeRegExp(path)}(?![\\w/.-])`, 'g')
  return text.replace(re, spellNest(path))
}

/** search_files' reply: one path per line, each given the prefix. */
export function respellPathLines(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const t = line.trim()
      if (!t || /^no matches/i.test(t) || /^[[(]/.test(t) || t.toLowerCase().startsWith(NEST_PATH_PREFIX)) return line
      return line.replace(t, spellNest(t))
    })
    .join('\n')
}

/** The dir before a glob's first wildcard: "project/b/**\/*.md" → "project/b". */
function globBase(pattern: string): { dir: string; rest: string } {
  const parts = pattern.split('/')
  const i = parts.findIndex((p) => /[*?[\]{}]/.test(p))
  if (i <= 0) return { dir: i === 0 ? '' : parts.slice(0, -1).join('/'), rest: i === 0 ? pattern : parts.at(-1) ?? '' }
  return { dir: parts.slice(0, i).join('/'), rest: parts.slice(i).join('/') }
}

const FILE_LINE = /^\[file: ([^,\]]+), ([^,\]]+), ([^\]]+)\]$/m
const ON_SERVER = '(On the Redstart server.)'

function notReachable(path: string, nestTool: string, connected: boolean): ToolResult {
  return toolError(
    connected
      ? `${spellNest(path)} is on the Redstart server, which does not offer ${nestTool} to this account, so it was not reached.`
      : `${spellNest(path)} is on the Redstart server, and this window is not connected to it, so it was not reached.`,
  )
}

/** One routed call, its result spelled for the model. */
async function viaNest(
  nest: NestRoutes,
  tool: string,
  nestTool: string,
  args: Record<string, unknown>,
  path: string,
  context: ToolContext,
  verb: string,
): Promise<ToolResult> {
  const pending = nest.call(nestTool, args, context)
  if (!pending) return notReachable(path, nestTool, nest !== NO_NEST)
  const out = await pending
  const text = `${ON_SERVER}\n${respell(out.text, path)}`
  const summary = `${verb} ${spellNest(path)} (Nest)`
  return out.isError ? { content: text, isError: true, summary, truncated: false } : toolOk(text, summary)
}

/** A string argument, or undefined. */
const str = (args: Record<string, unknown>, key: string) => (typeof args[key] === 'string' ? (args[key] as string) : undefined)

/** The folder a file's path is in, or '' at the top. */
const parentOf = (path: string) => path.split('/').slice(0, -1).join('/')

/** upstream write_file's reply when the folder is not there yet. */
const MISSING_FOLDER = /ENOENT|no such file or directory|parent directory/i

/**
 * Run `tool` on the server when its path argument is a `nest:` path. Returns
 * null for a call that is the workspace's (no prefix), which then runs as
 * before.
 */
export function routeNestCall(tool: string, rawArgs: unknown, context: ToolContext, nest: NestRoutes): Promise<ToolResult> | null {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}
  switch (tool) {
    case 'ys_read_file': {
      const path = nestPath(args.path)
      if (path === null) return null
      // Nest's offset counts characters, and its cut-off note says which to
      // give; it is passed through as given. Nest has no line limit.
      const offset = typeof args.offset === 'number' ? { offset: args.offset } : {}
      return viaNest(nest, tool, 'read_file', { path, ...offset }, path, context, 'Read')
    }
    case 'ys_list_directory': {
      const path = nestPath(args.path)
      if (path === null) return null
      return viaNest(nest, tool, 'list_files', path ? { path } : {}, path, context, 'Listed').then((r) => (r.isError ? r : {
        ...r,
        content: `${r.content}\n(Give these to the next call with the prefix, e.g. ${spellNest(`${path ? `${path.replace(/\/?$/, '/')}` : ''}<name>`)}.)`,
      }))
    }
    case 'ys_glob': {
      const fromPath = nestPath(args.path)
      const fromPattern = nestPath(args.pattern)
      if (fromPath === null && fromPattern === null) return null
      let dir = fromPath ?? ''
      let pattern = fromPattern ?? (typeof args.pattern === 'string' ? args.pattern : '')
      if (fromPattern !== null && fromPath === null) ({ dir, rest: pattern } = globBase(fromPattern))
      if (!pattern) return Promise.resolve(toolError('ys_glob requires a "pattern" string argument.'))
      const pending = nest.call('search_files', { path: dir || '.', pattern }, context)
      if (!pending) return Promise.resolve(notReachable(dir, 'search_files', nest !== NO_NEST))
      return pending.then((out) => {
        const text = `${ON_SERVER}\n${out.isError ? out.text : respellPathLines(out.text)}`
        const summary = `Searched ${spellNest(dir)} for ${pattern} (Nest)`
        return out.isError ? { content: text, isError: true, summary, truncated: false } : toolOk(text, summary)
      })
    }
    case 'ys_grep': {
      const path = nestPath(args.path) ?? nestPath(args.glob)
      if (path === null) return null
      return Promise.resolve(toolError(
        'The Redstart server finds files by name, not by what is in them. Use ys_glob with a nest: path to find the files, ' +
          'then ys_read_file on the ones that matter.',
      ))
    }
    case 'ys_view_image': {
      const path = nestPath(args.path)
      if (path === null) return null
      return viaNest(nest, tool, 'view_image', { path }, path, context, 'Viewed').then((r) => withLinkedImage(r, nest))
    }
    case 'ys_write_file': {
      const path = nestPath(args.path)
      if (path === null) return null
      const content = str(args, 'content')
      if (content === undefined) return Promise.resolve(toolError('ys_write_file requires a "content" string argument.'))
      return writeOnNest(nest, path, content, context)
    }
    case 'ys_replace': {
      const path = nestPath(args.path)
      if (path === null) return null
      const oldText = str(args, 'old_string')
      const newText = str(args, 'new_string')
      if (oldText === undefined || newText === undefined) {
        return Promise.resolve(toolError('ys_replace requires "old_string" and "new_string" string arguments.'))
      }
      if (args.replace_all === true) {
        return Promise.resolve(toolError(
          'replace_all is not available for a file on the Redstart server: it changes one occurrence per call. ' +
            'Make each change with its own ys_replace, with enough surrounding text to be unique.',
        ))
      }
      return viaNest(nest, tool, 'edit_file', { path, edits: [{ oldText, newText }] }, path, context, 'Edited')
    }
    case 'ys_delete_file': {
      const path = nestPath(args.path)
      if (path === null) return null
      return viaNest(nest, tool, 'delete_file', { path }, path, context, 'Deleted')
    }
    case 'ys_move_file': {
      if (nestPath(args.from) === null && nestPath(args.to) === null) return null
      return Promise.resolve(toolError(
        'A file cannot be moved to or from the Redstart server, or within it, with ys_move_file. ' +
          'Read it and write it where it should go, then delete the old one if the user wants that.',
      ))
    }
    default:
      return null
  }
}

/** write_file, and create_directory first when the folder is not there. */
async function writeOnNest(nest: NestRoutes, path: string, content: string, context: ToolContext): Promise<ToolResult> {
  const first = await viaNest(nest, 'ys_write_file', 'write_file', { path, content }, path, context, 'Wrote')
  const parent = parentOf(path)
  if (!first.isError || !parent || !MISSING_FOLDER.test(first.content)) return first
  const made = nest.call('create_directory', { path: parent }, context)
  if (!made) return first
  const dir = await made
  if (dir.isError) return first
  return viaNest(nest, 'ys_write_file', 'write_file', { path, content }, path, context, 'Wrote')
}

/** view_image's linked picture, fetched and attached as Nest's own client does. */
async function withLinkedImage(result: ToolResult, nest: NestRoutes): Promise<ToolResult> {
  if (result.isError || !nest.fetchFile) return result
  const m = FILE_LINE.exec(result.content.split('\n').map((l) => l.trim()).join('\n'))
  const linked = m?.[1]?.trim()
  if (!linked) return result
  try {
    const file = await nest.fetchFile(linked.replace(/^nest:/i, ''))
    if (!file || file.bytes.length > MAX_IMAGE_BYTES) return result
    const type = sniffImageType(file.bytes)
    if (!type || !Object.values(IMAGE_TYPES).includes(type)) return result
    const base64 = Buffer.from(file.bytes).toString('base64')
    return { ...result, images: [`data:${type};base64,${base64}`], summary: `${result.summary}, ${sizeLabel(file.bytes.length)}` }
  } catch {
    // The model still has the text; the picture is a bonus (Nest linked-images.mjs).
    return result
  }
}
