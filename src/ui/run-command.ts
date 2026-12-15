// =============================================================================
// Host-side command approval for ys_run_command and ys_process start.
// =============================================================================
// Implements the `CommandApprovalGate` port. The model only ever proposes a
// command; this is where it runs, and only after the person has seen it
// verbatim on the chat's approval card and said yes, or it matches a prefix they allowed for this
// workspace (`redstartYellowscript.allowedCommands`, see isCommandAllowed:
// a line that chains, pipes or redirects never matches).
//
// It runs through child_process (tools/command-run.ts), with the user's
// shell and environment, so the model gets an exit code, both streams and a
// timeout. Output streams live into the "Yellowscript Commands" output
// channel, which is where the person watches it.
//
// A background command (ys_process start) is started and left running; the
// model reads it with ys_process output.
// =============================================================================

import * as vscode from 'vscode'

import { describeKillTargets, startInBackground, type BackgroundProcesses } from '../tools/background-processes.ts'
import { alwaysLabel, decisionFor, ruleLabel, type CommandDecision } from '../tools/command-rules.ts'
import { formatCommandRun, runFailed, stripAnsi } from '../tools/command-run.ts'
import { endsProcesses } from '../tools/safe-commands.ts'
import { widerReadRoot } from '../tools/read-scope.ts'
import { runScriptSandboxed, type SandboxRun } from '../tools/script-sandbox.ts'
import type { PendingCommand } from '../tools/types.ts'
import type { CommandOutcome } from '../agent/loop.ts'
import type { AskApproval } from '../chat/approvals.ts'

const ALLOWED_KEY = 'allowedCommands'

/** The workspace's command rules (command-rules.ts): prefixes and curl rules. */
function allowedCommands(): string[] {
  const value = vscode.workspace.getConfiguration('redstartYellowscript').get<string[]>(ALLOWED_KEY)
  return Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []
}

async function allowCommands(rules: readonly string[]): Promise<void> {
  const config = vscode.workspace.getConfiguration('redstartYellowscript')
  const next = [...new Set([...allowedCommands(), ...rules])]
  await config.update(ALLOWED_KEY, next, vscode.ConfigurationTarget.Workspace)
}

export interface CommandGateDeps {
  /** Where command output is shown live. */
  channel: vscode.OutputChannel
  processes: BackgroundProcesses
  /** Ask on the conversation's approval card. */
  ask: AskApproval
  /** Safe, allowed or ask (command-rules.ts decideCommand), with the command
   *  context. Absent: only the person's prefixes, on the whole line. */
  decide?: (pending: PendingCommand, allowed: readonly string[]) => CommandDecision
  /** The conversation running it: labels its processes. */
  conversationId?: string
  /** Run one-shot commands with CI=true so CLIs skip their prompts. */
  nonInteractive?: () => boolean
  /** "Always allow reading <folder>": add it to extraReadRoots, the folders
   *  the read tools and read-only commands may read. */
  allowReadRoot: (folder: string) => Promise<void>
  /** Node scripts run sandboxed first, unasked (script-sandbox.ts). Absent:
   *  every script asks. */
  scriptSandbox?: {
    enabled: () => boolean
    /** What profile "files" may read: the workspace and extraReadRoots. */
    readRoots: () => string[]
  }
}

/**
 * Run a Node script in the sandbox. Null when it was not tried (off, Python,
 * a secret named, a path that cannot be quoted) or the sandbox refused what
 * it did: then the gate asks, as for any script, and says why.
 */
function runSandboxed(
  deps: CommandGateDeps,
  pending: PendingCommand,
  signal: AbortSignal | undefined,
): Promise<SandboxRun> {
  const sandbox = deps.scriptSandbox
  if (!sandbox?.enabled()) return Promise.resolve(null)
  return runScriptSandboxed({
    pending,
    processes: deps.processes,
    readRoots: sandbox.readRoots(),
    log: { line: (t) => deps.channel.appendLine(t), chunk: (t) => deps.channel.append(stripAnsi(t)) },
    ...(deps.conversationId ? { chat: deps.conversationId } : {}),
    ...(signal ? { signal } : {}),
  })
}


/**
 * Build the command approval gate. Resolves to the outcome for the model, or
 * null when the person declined to run it.
 */
export function makeCommandGate(deps: CommandGateDeps): (pending: PendingCommand) => Promise<CommandOutcome | null> {
  return async (pending: PendingCommand, signal?: AbortSignal): Promise<CommandOutcome | null> => {
    // A Node script runs sandboxed first; it asks only when it needs more.
    const sandboxed = await runSandboxed(deps, pending, signal)
    if (sandboxed && 'outcome' in sandboxed) return sandboxed.outcome
    const sandboxNote = sandboxed ? `It was tried in the sandbox (${sandboxed.refused}). Run it with full access?\n\n` : ''

    // Safe (tier A/B), allowed by the person's rules part by part, or ask.
    // A ys_run_script script always asks (decisionFor).
    const decision = decisionFor(pending, allowedCommands(), deps.decide)
    const safe = decision.kind === 'safe' ? decision : null
    if (decision.kind === 'ask') {
      const readRoots = decision.readRoots ?? []
      const always = alwaysLabel(decision.offer, readRoots)
      // A line that only reads outside the workspace may allow the folder
      // above too (every sibling repository), not only its own.
      const wider = decision.offer.length === 0 && readRoots.length === 1 ? widerReadRoot(readRoots[0]!) : null
      const script = pending.script
      const where = decision.neverAlways ? `in ${pending.label}. Asked every time: ${decision.neverAlways}.` : `in ${pending.label}`
      const choice = await deps.ask({
        kind: 'command',
        title: script ? `Run a ${script === 'node' ? 'Node' : 'Python'} script` : pending.background ? 'Start a command in the background' : 'Run a command',
        subject: pending.command,
        detail: script
          ? `${sandboxNote}${where}\n\n${pending.stdin ?? ''}`
          : where +
            (endsProcesses(pending.command) ? ` ${describeKillTargets(pending.command, deps.processes)}` : '') +
            (pending.debugPort ? `, with its web view's DevTools open on 127.0.0.1:${pending.debugPort}` : ''),
        options: [
          { id: 'run', label: pending.background ? 'Start' : 'Run', kind: 'allow' },
          // Short labels: the card shows the command above them; what each one
          // grants in full is on hover.
          ...(always ? [{ id: 'always', label: 'Always allow', detail: always, kind: 'always' as const }] : []),
          ...(wider ? [{ id: 'always-wider', label: 'Always allow the folder above', detail: `Always allow reading ${wider}`, kind: 'always' as const }] : []),
          { id: 'deny', label: 'Deny', kind: 'deny' },
        ],
      })
      if (choice === 'deny') return null
      if (choice === 'always-wider' && wider) await deps.allowReadRoot(wider)
      if (choice === 'always' && always) {
        if (decision.offer.length) await allowCommands(decision.offer)
        for (const folder of readRoots) await deps.allowReadRoot(folder)
      }
    }

    const channel = deps.channel
    const allowedBy = decision.kind === 'allowed' ? `allowed: ${decision.rules.map(ruleLabel).join(', ')}` : null
    const how = safe ? `, safe: ${safe.rule}` : allowedBy ? `, ${allowedBy}` : ''
    const debug = pending.debugPort ? `, DevTools 127.0.0.1:${pending.debugPort}` : ''
    channel.appendLine(`\n$ ${pending.command}    (${pending.label}${how}${debug})`)
    const auto = safe ? { autoRule: safe.rule } : allowedBy ? { autoRule: allowedBy } : {}

    if (pending.background) {
      try {
        // Waits for its address or its exit, so the model is told which.
        return { ...(await startInBackground(deps.processes, pending.command, pending.cwd, undefined, deps.conversationId, pending.debugPort)), ...auto }
      } catch (err) {
        return { text: `Could not start the command: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
    }

    channel.show(true)
    // Through the registry: labelled, listed by ys_process list, stoppable,
    // and stopped early when it sits waiting on a prompt.
    const run = await deps.processes.run({
      // A hardened git line runs with Yellowscript's own settings added.
      command: safe?.run ?? pending.command,
      cwd: pending.cwd,
      ...(safe?.env ? { env: safe.env } : {}),
      ...(pending.timeoutMs ? { timeoutMs: pending.timeoutMs } : {}),
      ...(pending.stdin !== undefined ? { stdin: pending.stdin } : {}),
      ...(deps.conversationId ? { chat: deps.conversationId } : {}),
      nonInteractive: deps.nonInteractive?.() !== false,
      // Stop ends the command, and everything it started.
      ...(signal ? { signal } : {}),
      onOutput: (chunk) => channel.append(stripAnsi(chunk)),
    })
    const ran = safe?.run ?? pending.command
    const text = formatCommandRun(run, ran)
    channel.appendLine(`[${text.split('\n')[0]}]`)
    return { text, isError: runFailed(run, ran), exitCode: run.exitCode, ...auto }
  }
}
