// =============================================================================
// The tool registry — one place that knows the whole ys_* set.
// =============================================================================
// Assembles the tools, renders the `tools` array for /v1/chat/completions, and
// executes a call by name. The agent loop (2.3) talks to this and to nothing
// else in the tool layer.
//
// Two responsibilities that look small and are not:
//
// 1. ARGUMENTS ARRIVE AS A STRING AND ARE OFTEN MALFORMED. A local model emits
//    `arguments` as JSON text, and a 3B-active MoE gets that wrong regularly.
//    Parsing is centralised here so every tool gets the same treatment: an
//    empty string is "no arguments"; text JSON.parse rejects is repaired when
//    the mistake is mechanical (raw newlines in a string, a stray backslash,
//    single quotes, a trailing comma, a code fence; argument-repair.ts), and
//    otherwise gets one correctable error message.
//
// 2. DUPLICATE NAMES MUST BE LOUD. A tools array carrying two entries with one
//    name silently drops one of them, and the symptom is a tool that "sometimes
//    doesn't work". Asserted at construction, where it is a startup crash in
//    development rather than a mystery at runtime.
// =============================================================================

import { toolError, toolOk, type JsonSchema, type Tool, type ToolContext, type ToolResult } from './types.ts'
import { migrateToolName } from './approval.ts'
import { suggestTools, unknownToolText } from '../agent/agent-core.ts'
import { createReadFileTool } from './read-file.ts'
import { createNoteTool } from './notes.ts'
import { createFindSymbolTool, createOutlineTool, createReferencesTool, type SymbolProvider } from './symbols.ts'
import { listDirectoryTool } from './list-directory.ts'
import { createGlobTool } from './glob.ts'
import { createGrepTool } from './grep.ts'
import { createDiagnosticsTool, type DiagnosticsProvider } from './diagnostics.ts'
import { createEditorContextTool, type EditorStateProvider } from './editor-context.ts'
import { createEditFileTool, createWriteFileTool, nodeWriteFs, type WriteFs } from './write-file.ts'
import { runCommandTool } from './run-command.ts'
import { createDeleteFileTool, createMoveFileTool, createReplaceTool } from './file-ops.ts'
import { createProcessTool, legacyProcessCall } from './process-tools.ts'
import { repairJson, type RepairKind } from './argument-repair.ts'
import { checkWrite, stricter, type WriteVerdict } from './protected-paths.ts'
import * as fs from 'node:fs'
import type { BackgroundProcesses } from './background-processes.ts'
import { createCheckPageTool, type CheckPageDeps } from './check-page-tool.ts'

/** One entry of the OpenAI-compatible `tools` array. */
export interface ToolPayloadEntry {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: unknown
  }
}

export interface ToolRegistryOptions {
  /** Resolved once at activation; null puts the search tools in degraded mode. */
  ripgrepPath: string | null
  diagnostics: DiagnosticsProvider
  editorState: EditorStateProvider
  /** Read-only fs for the write tools' planning phase. Defaults to node:fs. */
  writeFs?: WriteFs
  /** The window's background processes. Absent: no ys_process tool. */
  processes?: BackgroundProcesses
  /** The headless browser for ys_check_page. Absent: no such tool. */
  browser?: CheckPageDeps
  /** The language server's symbols (ys_find_symbol, ys_references, and a
   *  better ys_outline). Absent: ys_outline reads the text alone. */
  symbols?: SymbolProvider
  /** Offer ys_edit_file (unified diffs) to the model. Off by default: small
   *  models get diffs wrong, and ys_replace covers the case. A call to it
   *  still runs either way, since old transcripts and habits carry it. */
  unifiedDiff?: boolean
  /** Tool names to leave out: the bench measures a task with and without
   *  a tool this way. */
  withhold?: readonly string[]
}

export interface ToolRegistry {
  readonly tools: readonly Tool[]
  readonly names: readonly string[]
  /** The `tools` array to send to the gateway. Note that sending ANY tools
   *  changes the system context the gateway injects — it only claims Nest
   *  capabilities when a request carries tools (HANDOFF.md correction 5). */
  payload(): ToolPayloadEntry[]
  get(name: string): Tool | undefined
  /** Tools that run when called by name but are not offered (ys_edit_file
   *  unless `unifiedDiff`). */
  readonly hidden: readonly Tool[]
  /** Execute by name with the raw `arguments` string from the model. */
  execute(name: string, rawArguments: string, context: ToolContext): Promise<ToolResult>
}

export function createToolRegistry(options: ToolRegistryOptions): ToolRegistry {
  const writeFs = options.writeFs ?? nodeWriteFs

  const editFile = createEditFileTool(writeFs)
  const symbols = options.symbols ?? null
  const tools: Tool[] = [
    createReadFileTool(symbols),
    listDirectoryTool,
    createGlobTool(options.ripgrepPath),
    createGrepTool(options.ripgrepPath),
    createOutlineTool(symbols),
    ...(symbols ? [createFindSymbolTool(symbols), createReferencesTool(symbols)] : []),
    createDiagnosticsTool(options.diagnostics),
    createEditorContextTool(options.editorState),
    createReplaceTool(writeFs),
    ...(options.unifiedDiff ? [editFile] : []),
    createWriteFileTool(writeFs),
    createDeleteFileTool(writeFs),
    createMoveFileTool(writeFs),
    createNoteTool(writeFs),
    runCommandTool,
    ...(options.processes
      ? [createProcessTool(options.processes)]
      : []),
    ...(options.browser ? [createCheckPageTool(options.browser)] : []),
  ]

  if (options.withhold?.length) {
    const withheld = new Set(options.withhold)
    for (let i = tools.length - 1; i >= 0; i--) if (withheld.has(tools[i]!.definition.name)) tools.splice(i, 1)
  }

  const byName = new Map<string, Tool>()
  for (const tool of tools) {
    const { name } = tool.definition
    if (byName.has(name)) {
      throw new Error(`Duplicate tool name "${name}" — one of them would be silently unreachable`)
    }
    byName.set(name, tool)
  }

  return registryOver(tools, byName, options.unifiedDiff ? [] : [editFile])
}

/**
 * The registry over a tool set. `hidden` tools are not offered to the model
 * but still run when called by name.
 */
function registryOver(tools: readonly Tool[], byName: ReadonlyMap<string, Tool>, hidden: readonly Tool[]): ToolRegistry {
  const runnable = new Map(byName)
  for (const tool of hidden) if (!runnable.has(tool.definition.name)) runnable.set(tool.definition.name, tool)

  return {
    tools,
    hidden,
    names: tools.map((tool) => tool.definition.name),

    payload(): ToolPayloadEntry[] {
      return tools.map((tool) => ({
        type: 'function' as const,
        function: {
          name: tool.definition.name,
          description: tool.definition.description,
          parameters: tool.definition.inputSchema,
        },
      }))
    },

    get(name: string): Tool | undefined {
      return byName.get(name)
    },

    async execute(name: string, rawArguments: string, context: ToolContext): Promise<ToolResult> {
      const parsed = parseToolArguments(rawArguments)
      if (!parsed.ok) {
        return toolError(
          `The arguments for ${name} were not valid JSON (${parsed.reason}). ` +
            `Send them as a JSON object, e.g. {"path": "src/index.ts"}.`,
        )
      }

      // Old transcripts replay pre-rename ws_* calls; route them to ys_*. The
      // three ys_process_* tools are now one, with an action.
      const legacy = legacyProcessCall(name, parsed.value)
      const target = legacy?.name ?? name
      const args = legacy?.args ?? parsed.value
      const tool = runnable.get(target) ?? runnable.get(migrateToolName(target))
      if (!tool) {
        // agent-core's teaching text: what happened, and the real tool for
        // the job (`read_file` → ys_read_file). Without a match, every name,
        // so the model can still correct itself.
        const names = [...byName.keys()]
        const known = suggestTools(name, names).tools.length > 0
        return toolError(`${unknownToolText(name, names)}${known ? '' : ` Available tools: ${names.join(', ')}.`}`)
      }

      // The caller's context, roots and all: a local ys_* tool handed empty
      // roots would refuse every path once Nest's tools were merged in.
      const result = guardWrite(await tool.execute(args, context), context)
      return parsed.repairs?.length ? { ...result, argumentsRepaired: parsed.repairs } : result
    },
  }
}

/** Roots as the filesystem names them, to compare with resolved paths. */
function realRoots(roots: readonly string[]): string[] {
  return roots.map((root) => {
    try {
      return fs.realpathSync.native(root)
    } catch {
      return root
    }
  })
}

/**
 * Every planned write passes here, whichever tool planned it: a change to a
 * protected path is refused, or marked to be asked about every time
 * (protected-paths.ts).
 */
function guardWrite(result: ToolResult, context: ToolContext): ToolResult {
  const pending = result.pendingWrite
  if (!pending) return result
  const roots = realRoots(context.workspaceRoots)
  let verdict: WriteVerdict = null
  for (const change of pending.changes) {
    verdict = stricter(verdict, checkWrite(roots, change.absolutePath, change))
  }
  if (verdict && 'refuse' in verdict) return toolError(`Not written: ${verdict.refuse}`)
  if (verdict) return { ...result, pendingWrite: { ...pending, alwaysAsk: verdict.ask } }
  return result
}

/**
 * A reference to a Nest-originated MCP tool, for delegation.
 */
export interface NestToolRef {
  name: string
  description: string
  inputSchema: unknown
  meta?: Record<string, unknown>
  /** The host calls this to execute the tool on the Nest via McpHost.callTool. */
  execute: (args: unknown, context: ToolContext) => Promise<string>
  /** A tool Nest defines but this host answers itself (artifact_check):
   *  run here instead of on Nest, with a full result (images included). */
  executeLocal?: (args: unknown, context: ToolContext) => Promise<ToolResult>
}

/**
 * Nest's File System tools, and the ys_* tool that does each job in the
 * workspace. Nest's work on the Nest's own folders, so a model that reaches
 * for them reads, writes or searches the wrong place: in the Crestline run
 * (2026-11-24) `read_text_file` read the Nest's `.vscode/extensions.json`,
 * not the workspace's, and the model concluded it "needs forward slashes".
 * They are left out of the merged catalog, out of search_tools' results, and
 * a call_tool that names one is answered with the local tool instead.
 *
 * The names are Nest's since unified files (2026-12-04): read_text_file,
 * list_directory and the upstream server's other tools are gone, and
 * list_files and delete_file were missing, so the model could list the
 * Nest's folders but not read them, and delete there. view_image stays: there
 * is no ys_ tool for an image yet. This table is a stopgap. The
 * client-tool placement plan moves the hiding into Nest, from jobs each tool
 * declares, and deletes it.
 */
export const SHADOWED_NEST_TOOLS: Readonly<Record<string, string>> = {
  read_file: 'ys_read_file',
  list_files: 'ys_list_directory',
  search_files: 'ys_glob (by name) or ys_grep (by content)',
  write_file: 'ys_write_file',
  edit_file: 'ys_replace',
  create_directory: 'ys_write_file (it creates the folders a new file needs)',
  delete_file: 'ys_delete_file',
}

/** What the model reads when it reaches a shadowed Nest tool through call_tool. */
export function shadowedToolText(name: string): string {
  return (
    `Not run: ${name} works on the Nest's own folders, not this workspace, so it would read or change the wrong files. ` +
    `Use ${SHADOWED_NEST_TOOLS[name]} instead.`
  )
}

/**
 * search_tools' reply with the shadowed tools taken out, so it never offers a
 * tool call_tool here refuses. The reply is Nest's JSON (search-tools-provider
 * callRows, or the categories listing). When it named a shadowed tool, a note
 * says which local tool does that job. Text that is not that JSON is
 * returned unchanged.
 */
export function withoutShadowedResults(text: string): string {
  let reply: unknown
  try { reply = JSON.parse(text) } catch { return text }
  if (!reply || typeof reply !== 'object') return text
  const r = reply as { note?: unknown; tools?: unknown; categories?: unknown }
  const dropped: string[] = []
  const keep = (name: unknown): boolean => {
    if (typeof name === 'string' && Object.hasOwn(SHADOWED_NEST_TOOLS, name)) {
      dropped.push(name)
      return false
    }
    return true
  }
  if (Array.isArray(r.tools)) {
    r.tools = r.tools.filter((t) => keep(t && typeof t === 'object' ? (t as { name?: unknown }).name : undefined))
  }
  if (Array.isArray(r.categories)) {
    r.categories = r.categories
      .map((c) => (c && typeof c === 'object' && Array.isArray((c as { tools?: unknown }).tools)
        ? { ...c, tools: ((c as { tools: unknown[] }).tools).filter(keep) }
        : c))
      .filter((c) => !(c && typeof c === 'object' && Array.isArray((c as { tools?: unknown }).tools) && (c as { tools: unknown[] }).tools.length === 0))
  }
  if (dropped.length === 0) return text
  const instead = [...new Set(dropped)].map((n) => `${n} → ${SHADOWED_NEST_TOOLS[n]}`).join('; ')
  const note = `Left out: Nest file tools, which work on the Nest's own folders, not this workspace. Use the workspace's tools instead (${instead}).`
  r.note = typeof r.note === 'string' && r.note ? `${r.note} ${note}` : note
  return JSON.stringify(r)
}

/** The tool a call_tool call names, when it is a shadowed Nest file tool. */
function shadowedTarget(args: unknown): string | null {
  const target = args && typeof args === 'object' ? (args as { name?: unknown }).name : undefined
  return typeof target === 'string' && Object.hasOwn(SHADOWED_NEST_TOOLS, target.trim()) ? target.trim() : null
}

/**
 * Merge local ys_* tools with live Nest MCP tools, enforcing the disjointness
 * invariant (HANDOFF 4.3 / correction 1): no Nest tool name may begin with `ys_`,
 * and the two sets must not overlap at all.
 *
 * Nest tools are wrapped as `Tool` implementations that delegate to the supplied
 * `execute` callback. The merge is a pure function — it reads the current set of
 * local tools from the registry and the Nest tools from the caller, so it can
 * be re-run on every re-list without rebuilding the locals.
 */
export function mergeNestTools(
  local: ToolRegistry,
  nestTools: readonly NestToolRef[],
): ToolRegistry {
  const merged: Tool[] = [...local.tools]
  const byName = new Map(local.tools.map((t) => [t.definition.name, t] as const))

  for (const nest of nestTools) {
    // The workspace's own tools do these jobs, in the right place.
    if (Object.hasOwn(SHADOWED_NEST_TOOLS, nest.name)) continue
    // The ys_ namespace is the local tool contract (HANDOFF correction 1). A
    // Nest tool leaking in here is the silent, dangerous failure this prevents:
    // the model calls `write_file` intending a workspace write and hits Nest's
    // configured rootDir instead.
    if (nest.name.startsWith('ys_')) {
      throw new Error(
        `Nest tool "${nest.name}" collides with the ys_ prefix — refusing to merge`,
      )
    }
    if (byName.has(nest.name)) {
      throw new Error(
        `Nest tool "${nest.name}" duplicates an existing tool name — refusing to merge`,
      )
    }

    const wrapped: Tool = {
      definition: {
        name: nest.name,
        description: nest.description,
        inputSchema: nest.inputSchema as JsonSchema,
      },
      execute: (args: unknown) => {
        return Promise.resolve(toolOk('', `${nest.name} (ran on Nest)`, false))
      },
    }
    // Wire the real execution delegate: calls back into McpHost.callTool.
    const ref = nest
    wrapped.execute = (args: unknown, context: ToolContext) => {
      if (ref.executeLocal) return ref.executeLocal(args, context)
      // Nest's catalog dispatcher can still reach a shadowed tool by name.
      const shadowed = ref.name === 'call_tool' ? shadowedTarget(args) : null
      if (shadowed) return Promise.resolve(toolError(shadowedToolText(shadowed)))
      return ref.execute(args, context).then((content) => ({
        // search_tools must not offer what call_tool above refuses.
        content: ref.name === 'search_tools' ? withoutShadowedResults(content) : content,
        isError: false,
        summary: `${ref.name} (ran on Nest)`,
        truncated: false,
      }))
    }

    merged.push(wrapped)
    byName.set(nest.name, wrapped)
  }

  return registryOver(merged, byName, local.hidden)
}

export type ParsedArguments = { ok: true; value: unknown; repairs?: RepairKind[] } | { ok: false; reason: string }

/**
 * Read the model's `arguments` string.
 *
 * Deliberately forgiving about the shapes a small model actually produces:
 * an empty string means "no arguments" rather than a parse error, and a bare
 * JSON value is passed through for the tool's own validation to reject with a
 * message about the missing field. Only genuinely unparseable text is an error
 * here — the tools themselves are better placed to say what was wrong.
 * Text JSON.parse rejects is tried once more after `repairJson`, and the
 * repairs made are returned so the bench can count them.
 */
export function parseToolArguments(raw: string): ParsedArguments {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  // A tool with no required arguments is called with "" or "{}" constantly.
  if (trimmed === '') return { ok: true, value: {} }

  let reason: string
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch (err) {
    reason = err instanceof Error ? err.message : 'unparseable'
  }

  const repaired = repairJson(trimmed)
  if (repaired.repairs.length === 0) return { ok: false, reason }
  try {
    return { ok: true, value: JSON.parse(repaired.text), repairs: repaired.repairs }
  } catch {
    return { ok: false, reason }
  }
}
