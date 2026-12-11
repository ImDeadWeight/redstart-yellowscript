// =============================================================================
// The write gate: checkpoint → diff review → apply/reject, and undoing it.
// =============================================================================
// Implements the `ApprovalGate` port the agent loop calls for a `PendingWrite`.
// This is the ONLY place that owns the real fs and (optionally) a real git
// checkout for the shadow checkpoint. The model never writes; the user does.
//
// THE SEQUENCE, WHY IT IS THIS ORDER:
//
//   1. CHECKPOINT the pre-write bytes of every affected file into the shadow
//      git repo. If the apply step then corrupts something, `revert` restores
//      exactly these bytes. This happens BEFORE any write — a checkpoint taken
//      after the write would snapshot the corrupted state.
//   2. SHOW each file's diff on the approval card in the chat, so the user
//      reviews the real change, not a description of it; any file opens as a
//      native diff tab (before on disk vs. the proposed after) from the card.
//   3. ASK on that card: Apply / Reject / Always-allow. Apply writes via the
//      injected `WriteBackend`. "Always allow" remembers the tool per workspace
//      and then applies. Reject writes nothing.
//
// Auto-approval: if the tool is already remembered in this workspace, steps 2–3
// are skipped and the change is checkpointed + applied directly. The checkpoint
// is still taken, because "always allow" is about not nagging, not about
// abandoning the safety net.
//
// No `vscode`: what the editor does (a warning, an error, a diff tab) comes in
// as a `GateSurface`; ui/write-approval.ts supplies the real one. That keeps
// this testable against a real git and a real disk (write-gate.test.ts).
// =============================================================================

import * as fs from 'node:fs'
import * as path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { CheckpointManager, type Checkpoint, type GitBackend, type StagedFile } from './checkpoint.ts'
import { applyPendingWrite, type WriteBackend } from './apply.ts'
import { type ApprovalStore, type TaskTrust, autoApplyReason, rememberApproval } from './approval.ts'
import type { FileChangePreview, PendingWrite, ToolEffect } from './types.ts'
import type { WriteOutcome } from '../agent/loop.ts'
import type { AskApproval } from '../chat/approvals.ts'
import { revertSteps } from '../chat/run-log.ts'

const execFileAsync = promisify(execFile)

/** A real git backend driving the shadow repo via the `git` CLI. */
export function realGitBackend(shadowRoot: string): GitBackend {
  // The shadow repo is ours alone, so we pin a committer identity locally rather
  // than depending on the user having configured git globally. Without this the
  // very first `git commit` throws "Author identity unknown" and the checkpoint
  // step — which runs BEFORE any write — blows up the whole approval gate, so
  // the model's write silently fails. The identity is scoped to this repo only
  // via `init`'s config flags; it never touches the user's global git config.
  const COMMIT_IDENTITY = ['-c', 'user.name=Yellowscript', '-c', 'user.email=yellowscript@redstart.local']
  return {
    shadowRoot,
    async run(args, cwd) {
      const withIdentity = args[0] === 'commit' ? [...COMMIT_IDENTITY, ...args] : args
      const { stdout } = await execFileAsync('git', withIdentity, {
        cwd,
        maxBuffer: 64 * 1024 * 1024,
      })
      return stdout
    },
    existsSync: (dir) => fs.existsSync(dir),
    async mkdirp(dir) {
      await fs.promises.mkdir(dir, { recursive: true })
    },
    async readFile(abs) {
      return fs.promises.readFile(abs, 'utf8')
    },
    async writeFile(abs, content) {
      await fs.promises.mkdir(path.dirname(abs), { recursive: true })
      await fs.promises.writeFile(abs, content, 'utf8')
    },
    async removeFile(abs) {
      await fs.promises.rm(abs, { force: true })
    },
  }
}

/** The real workspace filesystem, for materialising approved changes. */
export const realWriteBackend: WriteBackend = {
  async mkdirp(abs) {
    await fs.promises.mkdir(path.dirname(abs), { recursive: true })
  },
  async write(abs, content) {
    await fs.promises.writeFile(abs, content, 'utf8')
  },
  async remove(abs) {
    await fs.promises.rm(abs, { force: true })
  },
}

/** Build the per-session checkpoint manager for a workspace. */
export function checkpointForWorkspace(workspaceRoot: string): CheckpointManager {
  const shadowRoot = path.join(workspaceRoot, '.yellowscript', 'shadow')
  return new CheckpointManager(realGitBackend(shadowRoot))
}

/**
 * A file's key in the shadow repo. Stable per file, so a stored effect finds
 * the file's copy again (the task summary's diff, Revert This Task). The whole
 * absolute path, flattened, so two files with one name (src/a/index.ts and
 * src/b/index.ts) cannot overwrite each other in one checkpoint.
 */
export function shadowKey(absolutePath: string): string {
  return absolutePath.replace(/^[A-Za-z]:/, (d) => d[0]!.toLowerCase()).replace(/[\\/:]+/g, '__')
}

/** What the gate needs from the editor. */
export interface GateSurface {
  /** A checkpoint failed: the write goes ahead, without a restore point. The
   *  error is for the person and the log, never the model. */
  checkpointFailed(err: unknown): void
  /** A file of an applied write could not be written. */
  writeFailed(path: string, reason: string): void
  /** Open one change as a full diff (the card's "Open diff"). */
  showDiff(change: FileChangePreview): void
}

export interface ReviewDeps {
  checkpoints: CheckpointManager
  store: ApprovalStore
  surface: GateSurface
  backend?: WriteBackend
  /** Records each successful checkpoint so the `Revert Last Write` command can
   *  restore it. Kept optional so tests/reuse needn't supply it. */
  recordCheckpoint?: (checkpoint: Checkpoint, files: readonly StagedFile[]) => void
  /** "Apply all in this task": offered when present, and honoured until the run ends. */
  task?: TaskTrust
  /** Ask on the conversation's approval card. */
  ask: AskApproval
  /** The workspace root the checkpoints belong to, returned with each one. */
  root?: string
}

/**
 * Stage pre-write content into a checkpoint, tolerating a checkpoint failure.
 *
 * The checkpoint is the safety net, not the write itself. If shadow-git cannot
 * initialise or commit (e.g. git missing, or some other environment problem),
 * we MUST NOT let that block the user's write or — worse — leak `git`'s internals
 * back to the model as if they were the tool's own output. We warn and proceed
 * without a restore point; the write still happens, it just can't be reverted.
 */
async function snapshot(deps: ReviewDeps, pending: PendingWrite): Promise<Checkpoint | null> {
  const staged: StagedFile[] = pending.changes.map((c) => ({
    workspaceAbsolute: c.absolutePath,
    relativePath: shadowKey(c.absolutePath),
    content: c.before,
    wasAbsent: c.isNew,
  }))
  try {
    const checkpoint = await deps.checkpoints.checkpoint(staged, pending.label)
    deps.recordCheckpoint?.(checkpoint, staged)
    return checkpoint
  } catch (err) {
    deps.surface.checkpointFailed(err)
    return null
  }
}

/**
 * The approval gate handed to the agent loop. Returns true when the change was
 * applied, false when rejected. Never throws for a user "no" — that is a normal
 * outcome the model is told about.
 */
export function makeApprovalGate(deps: ReviewDeps): (pending: PendingWrite) => Promise<WriteOutcome> {
  const backend = deps.backend ?? realWriteBackend
  const applied = (checkpoint: Checkpoint | null): WriteOutcome =>
    checkpoint && deps.root ? { applied: true, checkpoint: { revision: checkpoint.revision, root: deps.root } } : { applied: true }

  return async (pending: PendingWrite): Promise<WriteOutcome> => {
    // Auto-approve path: checkpoint still taken, but no prompt. Never for a
    // deletion (autoApplyReason).
    const toolName = pending.changes[0]?.path ? autoToolFor(pending) : ''
    const deletes = pending.changes.some((c) => c.isDeleted)
    const alwaysAsk = pending.alwaysAsk !== undefined
    if (autoApplyReason({ toolName, deletes, alwaysAsk }, deps.store, deps.task?.trusted() ?? false)) {
      const checkpoint = await snapshot(deps, pending)
      await applyPendingWrite(pending, backend)
      return applied(checkpoint)
    }

    // Asked on the chat's card, with each file's diff inline; a file opens as
    // a full diff in the editor from there.
    const detail = [
      ...(pending.alwaysAsk ? [`Always asked: ${pending.alwaysAsk}.`] : []),
      ...pending.changes.flatMap((c) => (c.warning ? [`${c.path}: ${c.warning}`] : [])),
    ].join('\n')
    const decision = await deps.ask({
      kind: 'write',
      title: pending.changes.length > 1 ? `Change ${pending.changes.length} files` : 'Change a file',
      subject: pending.label,
      ...(detail ? { detail } : {}),
      files: pending.changes.map((c) => ({
        path: c.path,
        change: c.isNew ? 'create' : c.isDeleted ? 'delete' : 'edit',
        diff: c.diff,
      })),
      options: [
        { id: 'apply', label: 'Apply', kind: 'allow' },
        // Offered only when the host scopes a task; deletions still always ask.
        ...(deps.task && !alwaysAsk ? [{ id: 'task', label: 'Apply all in this task', kind: 'always' as const }] : []),
        ...(deletes || alwaysAsk ? [] : [{ id: 'always', label: 'Always allow edits', kind: 'always' as const }]),
        { id: 'reject', label: 'Reject', kind: 'deny' },
      ],
      openFile: (index) => {
        const change = pending.changes[index]
        if (change) deps.surface.showDiff(change)
      },
    })

    if (decision === 'reject') {
      return { applied: false }
    }

    // Checkpoint the PRE-WRITE state, then apply. Order matters (see file head).
    const checkpoint = await snapshot(deps, pending)
    const outcome = await applyPendingWrite(pending, backend)

    if (decision === 'task') deps.task?.trust()

    if (decision === 'always') {
      const tool = autoToolFor(pending)
      if (tool) rememberApproval(deps.store, tool)
    }

    // Partial success is still a success of the gate (bytes moved); the model
    // is told per-file via the result text only for whole-file outcomes.
    for (const failure of outcome.failures) deps.surface.writeFailed(failure.path, failure.reason)
    return applied(checkpoint)
  }
}

/** Best-effort recovery of the originating tool name for "always allow". */
function autoToolFor(pending: PendingWrite): string {
  // The tool name is not carried on the change; this is a placeholder so the
  // "always allow" memory keys on a stable id. ys_edit_file vs ys_write_file is
  // indistinguishable from the planned change alone, so we key on the change
  // shape: a full-file replacement of an existing file is ys_write_file, a
  // context diff is ys_edit_file. Both being remembered together is acceptable.
  return pending.changes.some((c) => !c.isNew && !c.isDeleted && c.before === '') ? 'ys_write_file' : 'ys_edit_file'
}

// ---------------------------------------------------------------------------
// Undoing
// ---------------------------------------------------------------------------

/** One checkpointed write, as the host keeps it while a task runs. */
export interface TaskCheckpoint {
  root: string
  checkpoint: Checkpoint
  files: readonly StagedFile[]
}

/** Undo a task's writes, newest first, so a file written twice ends at its
 *  state before the task. Files the task created are removed. */
export async function revertCheckpoints(checkpoints: readonly TaskCheckpoint[]): Promise<void> {
  for (const entry of [...checkpoints].reverse()) {
    await checkpointForWorkspace(entry.root).revert(entry.checkpoint, entry.files)
  }
}

/** Undo a run from its stored effects (the task summary's Revert), which
 *  works after a reload: each write effect names its checkpoint. */
export async function revertRun(run: readonly ToolEffect[]): Promise<void> {
  for (const step of revertSteps(run)) {
    await checkpointForWorkspace(step.root).revert(
      { revision: step.revision, label: '' },
      step.files.map((f) => ({ workspaceAbsolute: f.absolutePath, relativePath: shadowKey(f.absolutePath), content: '', wasAbsent: f.wasAbsent })),
    )
  }
}
