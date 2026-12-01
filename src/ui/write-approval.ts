// =============================================================================
// Host-side write approval: the VS Code surface of the write gate.
// =============================================================================
// The gate itself (checkpoint → diff review → apply/reject, and why in that
// order) is tools/write-gate.ts, with no `vscode`, tested against a real git
// and a real disk. This file is what the editor adds: a warning when a
// checkpoint fails, an error when a file cannot be written, and a native diff
// tab for "Open diff" on the approval card.
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as vscode from 'vscode'

import type { FileChangePreview, PendingWrite } from '../tools/types.ts'
import type { WriteOutcome } from '../agent/loop.ts'
import { makeApprovalGate as makeGate, type GateSurface, type ReviewDeps } from '../tools/write-gate.ts'

export { checkpointForWorkspace, realGitBackend, realWriteBackend, shadowKey } from '../tools/write-gate.ts'

/** Open a native diff tab (before on disk vs. proposed after) for one change. */
async function showDiff(change: FileChangePreview): Promise<void> {
  const afterTmp = path.join(os.tmpdir(), `ys-after-${Date.now()}-${path.basename(change.path)}`)
  await fs.promises.writeFile(afterTmp, change.after, 'utf8')

  const beforeUri = change.isNew
    ? vscode.Uri.parse(`untitled:${change.path} (new)`)
    : vscode.Uri.file(change.absolutePath)

  await vscode.commands.executeCommand(
    'vscode.diff',
    beforeUri,
    vscode.Uri.file(afterTmp),
    `Yellowscript: ${change.isNew ? 'create' : change.isDeleted ? 'delete' : 'edit'} ${change.path}`,
    // Beside the chat when the chat is the active editor tab, so the card
    // with Apply / Reject stays on screen.
    { viewColumn: chatIsActiveEditor() ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active, preview: true },
  )
}

function chatIsActiveEditor(): boolean {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input
  return input instanceof vscode.TabInputWebview && input.viewType.includes('redstartYellowscript')
}

const vscodeSurface: GateSurface = {
  checkpointFailed(err) {
    void vscode.window.showWarningMessage(
      'Yellowscript could not create a restore checkpoint, so this write will not be revertible. ' +
        'The file will still be written.',
    )
    // Deliberately not surfaced as a tool result — it is an environment issue,
    // not something the model can act on, and the raw git text must stay out of
    // model context (ground rule 4: no secrets/leaks across the boundary).
    console.warn('[yellowscript] checkpoint failed:', err instanceof Error ? err.message : String(err))
  },
  writeFailed(file, reason) {
    void vscode.window.showErrorMessage(`Could not write ${file}: ${reason}`)
  },
  showDiff(change) {
    void showDiff(change)
  },
}

/** The approval gate handed to the agent loop, with the editor's surface. */
export function makeApprovalGate(deps: Omit<ReviewDeps, 'surface'>): (pending: PendingWrite) => Promise<WriteOutcome> {
  return makeGate({ ...deps, surface: vscodeSurface })
}
