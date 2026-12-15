// =============================================================================
// ys_run_script — run a short Python or Node script in the workspace.
// =============================================================================
// The model reaches for a script to glue things together: pull fields out of
// a JSON response, log in to the dev server with a cookie, look inside a data
// file. In the 2026-12-08 Phoenix chats it did that 13 times through Nest's
// run_python, whose sandbox is on the server and can see neither the
// workspace nor the user's localhost, and twice through ys_run_command
// (`python -c "…"`, `node -e "…"`), where cmd.exe's quoting broke both.
//
// So the code goes on stdin: `python -` (`python3 -` off Windows) or
// `node -`. Nothing to quote, no temp file, and imports resolve from the
// working directory (Python puts it first on sys.path; Node resolves
// require/import from it), as for a script saved in the workspace.
// Node 22+ reads either module style from stdin.
//
// Nest gives run_python the job code.run and this tool the same job in
// Yellowscript's registry entry, so the model sees one of the two
// (yellowscript-tools plan, Phase 2).
//
// Like ys_run_command it only plans: the command gate (ui/run-command.ts)
// shows the code and runs it after the person says so. A script is code, so
// it asks every time and "Always allow" is never offered for it.
// =============================================================================

import {
  assertWorkspaceToolName,
  stringArg,
  toolError,
  toolOk,
  type PendingCommand,
  type Tool,
  type ToolContext,
  type ToolResult,
} from './types.ts'
import { PathScopeError, describeWorkspacePath, resolveWithinWorkspace } from './workspace-path.ts'

/** A script longer than this is a program: write it as a file. */
export const MAX_SCRIPT_CHARS = 20_000

export type ScriptLanguage = 'python' | 'node'

/** The command line that reads a script from stdin. */
export function scriptCommand(language: ScriptLanguage, platform: NodeJS.Platform = process.platform): string {
  if (language === 'node') return 'node -'
  return platform === 'win32' ? 'python -' : 'python3 -'
}

export const runScriptTool: Tool = {
  definition: {
    name: assertWorkspaceToolName('ys_run_script'),
    description:
      'Run a short Python or Node script in the workspace, e.g. to parse JSON or call a local server. ' +
      'The code goes in as written, with no shell quoting. Node runs unasked in a sandbox (read files or fetch, not both; no writes).',
    inputSchema: {
      type: 'object',
      properties: {
        language: { type: 'string', enum: ['python', 'node'] },
        code: { type: 'string' },
        cwd: { type: 'string', description: 'Default: the workspace root.' },
        timeout_s: { type: 'number', description: 'Default 120, max 900.' },
      },
      required: ['language', 'code'],
      additionalProperties: false,
    },
  },

  async execute(args: unknown, context: ToolContext): Promise<ToolResult> {
    if (context.workspaceRoots.length === 0) {
      return toolError('No workspace folder is open, so there is nowhere to run a script.')
    }
    const language = stringArg(args, 'language')?.trim().toLowerCase()
    const lang: ScriptLanguage | null =
      language === 'python' || language === 'py' || language === 'python3' ? 'python'
        : language === 'node' || language === 'javascript' || language === 'js' ? 'node'
          : null
    if (lang === null) return toolError('ys_run_script needs "language": "python" or "node".')
    const code = stringArg(args, 'code')
    if (code === null || code.trim() === '') return toolError('ys_run_script needs the script as "code".')
    if (code.length > MAX_SCRIPT_CHARS) {
      return toolError(
        `Not run: the script is ${code.length} characters (at most ${MAX_SCRIPT_CHARS}). ` +
          'Write it to a file with ys_write_file and run that with ys_run_command.',
      )
    }

    let cwd = context.workspaceRoots[0]!
    const requestedCwd = stringArg(args, 'cwd')
    if (requestedCwd !== null) {
      try {
        cwd = resolveWithinWorkspace(context.workspaceRoots, requestedCwd)
      } catch (err) {
        if (err instanceof PathScopeError) return toolError(`"${requestedCwd}" is outside the workspace; the script cannot run there.`)
        return toolError(`Could not resolve working directory "${requestedCwd}": ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const label = describeWorkspacePath(context.workspaceRoots, cwd)
    const command = scriptCommand(lang)
    const pending: PendingCommand = { command, cwd, label, stdin: code, script: lang }
    const timeoutS = Number((args as { timeout_s?: unknown })?.timeout_s)
    if (Number.isFinite(timeoutS) && timeoutS > 0) pending.timeoutMs = Math.round(timeoutS * 1000)

    const lines = code.split('\n').length
    return toolOk(
      `Proposed ${lang} script (${lines} line${lines === 1 ? '' : 's'}), run as \`${command}\` in ${label}. ` +
        (lang === 'node' ? 'It runs in the sandbox, or asks for your approval if it needs more.' : 'It will NOT run until you approve it.'),
      `ys_run_script — ${lang}, ${lines} line${lines === 1 ? '' : 's'} (pending approval)`,
      false,
      undefined,
      pending,
    )
  },
}
