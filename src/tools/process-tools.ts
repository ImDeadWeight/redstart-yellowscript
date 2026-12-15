// =============================================================================
// ys_process — long-running commands, one tool with three actions.
// =============================================================================
// A dev server or a watcher never exits, so ys_run_command (which waits) is
// the wrong tool for it. `action: "start"` PLANS a background command: it goes
// through the same command approval as ys_run_command, and only the host's
// gate starts it. "output" and "stop" need no approval: they touch only
// processes this window started.
//
// One tool rather than three because every tool is paid for in the tool list
// on every request (PLAN-long-tasks.md item 0). Calls to the old
// ys_process_start / _output / _stop, from transcripts or a model that
// remembers them, are routed here by `legacyProcessCall`.
//
// No `vscode` import.
// =============================================================================

import { assertWorkspaceToolName, stringArg, toolError, toolOk, type PendingCommand, type Tool, type ToolContext, type ToolResult } from './types.ts'
import { PathScopeError, describeWorkspacePath, resolveWithinWorkspace } from './workspace-path.ts'
import { formatProcessList, type BackgroundProcesses } from './background-processes.ts'
import { capHeadTail } from './command-run.ts'
import { redactUrlCredentials } from './safe-commands.ts'
import { packageJsonEscapeError } from './run-command.ts'

/** What an "output" read shows of new output at most. */
export const OUTPUT_CAP_CHARS = 12_000

export const PROCESS_TOOL = 'ys_process'

const ACTIONS = ['start', 'output', 'stop', 'list'] as const
type Action = (typeof ACTIONS)[number]

const LEGACY: Record<string, Action> = {
  ys_process_start: 'start',
  ys_process_output: 'output',
  ys_process_stop: 'stop',
}

/**
 * A call to one of the three tools ys_process replaced, as a ys_process call.
 * Null for any other name.
 */
export function legacyProcessCall(name: string, args: unknown): { name: string; args: unknown } | null {
  const action = LEGACY[name.replace(/^ws_/, 'ys_')]
  if (!action) return null
  const base = typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {}
  return { name: PROCESS_TOOL, args: { ...base, action } }
}

/** True when a ys_process call (by its raw arguments) is a start. */
export function isProcessStart(rawArguments: string): boolean {
  return /"action"\s*:\s*"start"/.test(rawArguments)
}

function resolveCwd(context: ToolContext, requested: string | null): { ok: true; cwd: string } | { ok: false; error: ToolResult } {
  if (requested === null) return { ok: true, cwd: context.workspaceRoots[0]! }
  try {
    return { ok: true, cwd: resolveWithinWorkspace(context.workspaceRoots, requested) }
  } catch (err) {
    if (err instanceof PathScopeError) return { ok: false, error: toolError(`"${requested}" is outside the workspace; the command cannot run there.`) }
    return { ok: false, error: toolError(`Could not resolve "${requested}": ${err instanceof Error ? err.message : String(err)}`) }
  }
}

function planStart(processes: BackgroundProcesses, args: unknown, context: ToolContext): ToolResult {
  if (context.workspaceRoots.length === 0) return toolError('No workspace folder is open, so there is nowhere to run a command.')
  const command = stringArg(args, 'command')?.trim()
  if (!command) return toolError('ys_process start requires a "command" string, e.g. {"action": "start", "command": "npm run dev"}.')
  const where = resolveCwd(context, stringArg(args, 'cwd'))
  if (!where.ok) return where.error
  const escaped = packageJsonEscapeError(command, where.cwd, context.workspaceRoots, 'ys_process start')
  if (escaped) return escaped
  // A second dev server only fights the first for its port (and its window).
  const same = processes.runningSame(command, where.cwd)
  if (same) {
    return toolError(
      `${same.id} is already running this${same.url ? ` at ${same.url}` : ''}${same.pid ? ` (pid ${same.pid})` : ''}. ` +
        `Use it (ys_process {"action":"output","id":"${same.id}"}), or stop it first to restart it.`,
    )
  }
  const label = describeWorkspacePath(context.workspaceRoots, where.cwd)
  const rawPort = (args as { debug_port?: unknown } | null)?.debug_port
  const debugPort = rawPort === undefined || rawPort === null ? null : Number(rawPort)
  if (debugPort !== null && !(Number.isInteger(debugPort) && debugPort >= 1024 && debugPort < 65536)) {
    return toolError('"debug_port" is a port number from 1024 up, e.g. 9222.')
  }
  const pending: PendingCommand = { command, cwd: where.cwd, label, background: true, ...(debugPort !== null ? { debugPort } : {}) }
  const debugNote = debugPort !== null ? ` Its web view's DevTools will listen on 127.0.0.1:${debugPort}: ys_check_page {"target": "app:${debugPort}"}.` : ''
  return toolOk(
    `Proposed background command (awaits your approval):\n\n  ${command}\n\nin ${label}. It will NOT start until you approve it.${debugNote}`,
    `ys_process start — ${command.slice(0, 60)} (pending approval)`,
    false,
    undefined,
    pending,
  )
}

async function readOutput(processes: BackgroundProcesses, args: unknown): Promise<ToolResult> {
  const id = stringArg(args, 'id')
  if (!id) return toolError('ys_process output requires an "id", e.g. {"action": "output", "id": "p1"}.')
  const untilText = stringArg(args, 'until')?.trim() || null
  let until: RegExp | undefined
  if (untilText) {
    // "ready|error" reads as alternatives; anything else that is not a valid
    // pattern is matched as plain text.
    try {
      until = new RegExp(untilText, 'i')
    } catch {
      until = new RegExp(untilText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    }
  }
  const waitS = Number((args as { wait_s?: unknown })?.wait_s ?? (until ? 30 : 0))
  const all = (args as { all?: unknown })?.all === true
  const read = await processes.output(id, { waitMs: Number.isFinite(waitS) ? waitS * 1000 : 0, all, ...(until ? { until } : {}) })
  if (!read) {
    const known = processes.list().map((p) => p.id).join(', ')
    return toolError(`There is no background process "${id}".${known ? ` Known: ${known}.` : ' None has been started.'}`)
  }
  const state = read.process.running ? 'running' : `exited with code ${read.process.exitCode ?? 'none'}`
  const missed = read.missed > 0 ? `\n[${read.missed.toLocaleString('en-US')} older characters were no longer kept]` : ''
  const text = redactUrlCredentials(read.text.trimEnd())
  const waited =
    read.matched === true
      ? ` "${untilText}" appeared.`
      : read.matched === false
        ? ` "${untilText}" did not appear${read.process.running ? ` within ${waitS}s` : ' before it ended'}.`
        : ''
  return toolOk(
    `${id} (${read.process.command}) is ${state}.${waited}${missed}\n${text ? `--- output ---\n${capHeadTail(text, OUTPUT_CAP_CHARS)}` : '(no new output)'}`,
    `ys_process output — ${id} ${state}`,
  )
}

function stop(processes: BackgroundProcesses, args: unknown): ToolResult {
  const id = stringArg(args, 'id')
  if (!id) return toolError('ys_process stop requires an "id", e.g. {"action": "stop", "id": "p1"}.')
  const stopped = processes.stop(id)
  if (!stopped) {
    const known = processes.records().map((p) => p.id).join(', ')
    return toolError(`There is no process "${id}" started by Yellowscript.${known ? ` Yours: ${known}.` : ' None has been started.'} See ys_process {"action":"list"}.`)
  }
  const pid = stopped.pid ? ` (pid ${stopped.pid})` : ''
  const result = toolOk(
    stopped.running
      ? `Stopping ${id}${pid} and everything it started (${stopped.command}).`
      : `${id}${pid} had already ended (code ${stopped.exitCode ?? 'none'}).`,
    `ys_process stop — ${id}`,
  )
  result.effect = { kind: 'stop', processId: id }
  return result
}

export function createProcessTool(processes: BackgroundProcesses): Tool {
  return {
    definition: {
      name: assertWorkspaceToolName(PROCESS_TOOL),
      description:
        'Your processes. start: a background command, e.g. a dev server (approved first; id p1). ' +
        'output: its new output (wait_s/until wait for more). list: all you started, with pids. stop: one and its children.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...ACTIONS] },
          command: { type: 'string', description: 'start: e.g. "npm run dev".' },
          cwd: { type: 'string', description: 'start: workspace directory.' },
          debug_port: { type: 'number', description: 'start: WebView2 DevTools port, for ys_check_page.' },
          id: { type: 'string', description: 'e.g. "p1"; stop also "c1".' },
          wait_s: { type: 'number', description: 'max 60' },
          until: { type: 'string', description: 'e.g. "ready|error"' },
          all: { type: 'boolean', description: 'output: all kept, not only new.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
      const action = stringArg(args, 'action')
      if (action === 'start') return planStart(processes, args, context)
      if (action === 'output') return readOutput(processes, args)
      if (action === 'stop') return stop(processes, args)
      if (action === 'list') return toolOk(formatProcessList(processes.records()), `ys_process list — ${processes.records().filter((r) => r.running).length} running`)
      return toolError(`ys_process requires "action": one of ${ACTIONS.map((a) => `"${a}"`).join(', ')}.`)
    },
  }
}
