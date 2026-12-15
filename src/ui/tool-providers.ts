// =============================================================================
// VSCode → tool-layer adapters.
// =============================================================================
// The only file that turns editor state into the plain data the ys_* tools
// consume. Everything under src/tools/ stays free of `vscode` so its logic —
// containment, ordering, truncation, where the bugs actually are — is testable
// under `node --test` with no extension host.
//
// Keep this file dumb. If something here needs a decision, that decision
// belongs in src/tools/ where it can be tested.
// =============================================================================

import * as vscode from 'vscode'

import { locateRipgrep } from '../tools/ripgrep.ts'
import { migrateToolNames, type ApprovalStore } from '../tools/approval.ts'
import { formatWriteDiagnostics, type DiagnosticRecord, type DiagnosticSeverity } from '../tools/diagnostics.ts'
import type { EditorState, EditorPosition } from '../tools/editor-context.ts'
import type { OutlineSymbol, SymbolProvider } from '../tools/symbols.ts'

const CONFIG_SECTION = 'redstartYellowscript'

/** Absolute paths of the open workspace folders — the roots every ys_* path is
 *  contained within. Empty when no folder is open, which the tools report as a
 *  configuration state rather than an escape attempt. */
export function workspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => folder.uri.fsPath)
}

/**
 * Where VSCode keeps its bundled ripgrep.
 *
 * `env.appRoot` rather than a constant: the path is commit-hashed on current
 * builds and the package layout has changed across versions. Resolved once at
 * activation — see locateRipgrep for the layouts probed.
 */
export function resolveRipgrep(): string | null {
  try {
    return locateRipgrep(vscode.env.appRoot)
  } catch {
    // env.appRoot is unavailable in some hosts (web). Degraded mode handles it.
    return null
  }
}

const SEVERITY: Record<vscode.DiagnosticSeverity, DiagnosticSeverity> = {
  [vscode.DiagnosticSeverity.Error]: 'error',
  [vscode.DiagnosticSeverity.Warning]: 'warning',
  [vscode.DiagnosticSeverity.Information]: 'info',
  [vscode.DiagnosticSeverity.Hint]: 'hint',
}

/**
 * Every diagnostic VSCode currently holds, flattened.
 *
 * Not filtered to the workspace here: the tool does that through the
 * containment guard, so there is exactly one place that decides what is inside
 * the workspace.
 */
export function diagnosticsProvider(): DiagnosticRecord[] {
  const records: DiagnosticRecord[] = []

  for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
    if (uri.scheme !== 'file') continue
    for (const diagnostic of diagnostics) {
      const record: DiagnosticRecord = {
        file: uri.fsPath,
        // VSCode positions are 0-based; everything the model sees is 1-based,
        // matching ys_read_file's gutter and what the editor displays.
        line: diagnostic.range.start.line + 1,
        column: diagnostic.range.start.character + 1,
        severity: SEVERITY[diagnostic.severity] ?? 'info',
        message: diagnostic.message,
      }
      if (typeof diagnostic.source === 'string' && diagnostic.source.length > 0) {
        record.source = diagnostic.source
      }
      const code = normalizeCode(diagnostic.code)
      if (code !== null) record.code = code
      records.push(record)
    }
  }

  return records
}

/** `code` is a string, a number, or an object carrying both a value and a link. */
function normalizeCode(code: vscode.Diagnostic['code']): string | null {
  if (typeof code === 'string') return code
  if (typeof code === 'number') return String(code)
  if (code && typeof code === 'object' && 'value' in code) return String(code.value)
  return null
}

/** What the user is looking at right now. */
export function editorStateProvider(): EditorState {
  const editor = vscode.window.activeTextEditor

  const state: EditorState = {
    activeFile: null,
    languageId: null,
    isDirty: false,
    cursor: null,
    selection: null,
    openFiles: openFiles(),
  }

  if (!editor || editor.document.uri.scheme !== 'file') return state

  state.activeFile = editor.document.uri.fsPath
  state.languageId = editor.document.languageId
  state.isDirty = editor.document.isDirty
  state.cursor = toPosition(editor.selection.active)

  if (!editor.selection.isEmpty) {
    state.selection = {
      start: toPosition(editor.selection.start),
      end: toPosition(editor.selection.end),
      text: editor.document.getText(editor.selection),
    }
  }

  return state
}

function toPosition(position: vscode.Position): EditorPosition {
  return { line: position.line + 1, column: position.character + 1 }
}

/**
 * Open editors, most recently active first.
 *
 * Read from tab groups rather than `workspace.textDocuments`, which also
 * includes documents VSCode has loaded for its own reasons and never showed
 * anyone — reporting those as "open files" would be simply wrong.
 */
function openFiles(): string[] {
  const seen = new Set<string>()
  const files: string[] = []

  const active = vscode.window.activeTextEditor?.document.uri.fsPath
  if (active) {
    seen.add(active)
    files.push(active)
  }

  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input: unknown = tab.input
      if (!(input instanceof vscode.TabInputText)) continue
      if (input.uri.scheme !== 'file') continue
      const file = input.uri.fsPath
      if (seen.has(file)) continue
      seen.add(file)
      files.push(file)
    }
  }

  return files
}

// ---------------------------------------------------------------------------
// Per-workspace approval memory (3.4).
// ---------------------------------------------------------------------------

const APPROVED_TOOLS_KEY = 'approvedWriteTools'

/**
 * The set of write tools the user has chosen to "always allow" in THIS
 * workspace. Backed by a workspace setting so it does not leak across folders
 * (an untrusted scratch folder should not inherit a trusted repo's approvals).
 */
export function approvalStore(): ApprovalStore {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION)
  return {
    getAllowedTools() {
      const value = config.get<string[]>(APPROVED_TOOLS_KEY)
      // Settings saved before the ws_ → ys_ rename still name the old tools.
      return Array.isArray(value) ? migrateToolNames(value) : []
    },
    setAllowedTools(tools: readonly string[]) {
      void config.update(
        APPROVED_TOOLS_KEY,
        [...new Set(tools)],
        vscode.ConfigurationTarget.Workspace,
      )
    },
  }
}

// ---------------------------------------------------------------------------
// Diagnostics after a write (item 8).
// ---------------------------------------------------------------------------

/** How long to wait for a language server to report on a written file. */
const DIAGNOSTICS_WAIT_MS = 2_500
/** Quiet time after the last change before the report is taken. */
const DIAGNOSTICS_SETTLE_MS = 400

/**
 * The errors and warnings in the files just written. A language server only
 * reports on files it has open, so each is opened as a document (not shown in
 * an editor), then this waits for diagnostics on them to arrive and settle,
 * or for the time limit, whichever is first.
 */
export async function diagnosticsAfterWrite(files: string[]): Promise<string | null> {
  const uris = files.map((f) => vscode.Uri.file(f))
  const wanted = new Set(uris.map((u) => u.toString()))
  let settle: ReturnType<typeof setTimeout> | undefined
  let limit: ReturnType<typeof setTimeout> | undefined
  let sub: vscode.Disposable | undefined
  const settled = new Promise<void>((resolve) => {
    limit = setTimeout(resolve, DIAGNOSTICS_WAIT_MS)
    sub = vscode.languages.onDidChangeDiagnostics((event) => {
      if (!event.uris.some((u) => wanted.has(u.toString()))) return
      if (settle) clearTimeout(settle)
      settle = setTimeout(resolve, DIAGNOSTICS_SETTLE_MS)
    })
  })
  try {
    await Promise.all(uris.map((u) => vscode.workspace.openTextDocument(u).then(() => undefined, () => undefined)))
    await settled
  } finally {
    clearTimeout(limit)
    clearTimeout(settle)
    sub?.dispose()
  }
  return formatWriteDiagnostics(diagnosticsProvider(), files, workspaceRoots())
}

/**
 * Before ys_diagnostics reads the Problems panel: let it catch up. The panel
 * trails an edit by a moment, so a read right after one could report the
 * file as it was ("Diagnostics lag", Qwen in Redstart-Blueprints, 2026-12-15).
 *
 * - A file the editor does not have open is opened first (a language server
 *   only reports on open documents, so it read as clean), then this waits
 *   for its report, as after a write.
 * - Otherwise (an open file, a folder, the workspace) it waits until no
 *   report has changed for DIAGNOSTICS_SETTLE_MS: at once when nothing is
 *   being checked, longer while a language server is still working.
 *
 * At most DIAGNOSTICS_WAIT_MS either way.
 */
export async function settleDiagnostics(scope: string | null): Promise<void> {
  let file: vscode.Uri | null = null
  if (scope !== null) {
    try {
      if ((await vscode.workspace.fs.stat(vscode.Uri.file(scope))).type & vscode.FileType.File) file = vscode.Uri.file(scope)
    } catch {
      return
    }
  }
  const closed = file !== null && !vscode.workspace.textDocuments.some((d) => d.uri.toString() === file!.toString())
  if (closed) {
    await diagnosticsAfterWrite([file!.fsPath])
    return
  }
  const prefix = scope === null ? null : vscode.Uri.file(scope).toString().toLowerCase()
  let settle: ReturnType<typeof setTimeout> | undefined
  let limit: ReturnType<typeof setTimeout> | undefined
  let sub: vscode.Disposable | undefined
  try {
    await new Promise<void>((resolve) => {
      limit = setTimeout(resolve, DIAGNOSTICS_WAIT_MS)
      settle = setTimeout(resolve, DIAGNOSTICS_SETTLE_MS)
      sub = vscode.languages.onDidChangeDiagnostics((event) => {
        if (prefix !== null && !event.uris.some((u) => u.toString().toLowerCase().startsWith(prefix))) return
        clearTimeout(settle)
        settle = setTimeout(resolve, DIAGNOSTICS_SETTLE_MS)
      })
    })
  } finally {
    clearTimeout(limit)
    clearTimeout(settle)
    sub?.dispose()
  }
}

// ---------------------------------------------------------------------------
// Symbols: VS Code's document, workspace and reference providers.
// ---------------------------------------------------------------------------

/** "Function", "Method"… as the tools print them. */
function kindName(kind: vscode.SymbolKind): string {
  return (vscode.SymbolKind[kind] ?? 'symbol').toLowerCase()
}

function fromDocumentSymbol(symbol: vscode.DocumentSymbol): OutlineSymbol {
  const out: OutlineSymbol = { name: symbol.name, kind: kindName(symbol.kind), line: symbol.range.start.line + 1, endLine: symbol.range.end.line + 1 }
  if (symbol.children.length) out.children = symbol.children.map(fromDocumentSymbol)
  return out
}

/**
 * The language servers' symbols, for ys_outline, ys_find_symbol and
 * ys_references. Each call goes through VS Code's commands, which open the
 * document if they need to; a file type with no language extension returns
 * nothing, and ys_outline falls back to its text outline.
 */
export const symbolProvider: SymbolProvider = {
  async outline(absolutePath) {
    const found = await vscode.commands.executeCommand<Array<vscode.DocumentSymbol | vscode.SymbolInformation>>(
      'vscode.executeDocumentSymbolProvider',
      vscode.Uri.file(absolutePath),
    )
    return (found ?? []).map((s) =>
      'children' in s
        ? fromDocumentSymbol(s)
        : { name: s.name, kind: kindName(s.kind), line: s.location.range.start.line + 1, endLine: s.location.range.end.line + 1 },
    )
  },
  async workspaceSymbols(query) {
    const found = await vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', query)
    return (found ?? [])
      .filter((s) => s.location.uri.scheme === 'file')
      .map((s) => ({
        name: s.name,
        kind: kindName(s.kind),
        file: s.location.uri.fsPath,
        line: s.location.range.start.line + 1,
        ...(s.containerName ? { container: s.containerName } : {}),
      }))
  },
  async references(absolutePath, line, character) {
    const found = await vscode.commands.executeCommand<vscode.Location[]>(
      'vscode.executeReferenceProvider',
      vscode.Uri.file(absolutePath),
      new vscode.Position(line - 1, character - 1),
    )
    return (found ?? [])
      .filter((l) => l.uri.scheme === 'file')
      .map((l) => ({ file: l.uri.fsPath, line: l.range.start.line + 1, character: l.range.start.character + 1 }))
  },
}
