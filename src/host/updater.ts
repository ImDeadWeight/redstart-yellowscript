// =============================================================================
// Self-update, the VS Code side: when to check, how to install, what to say.
// =============================================================================
// Checks GitHub shortly after the window opens and then about once a day
// (redstartYellowscript.update.auto), or when the person runs "Yellowscript:
// Check for Updates". A newer release is installed through VS Code's own
// install command, then the person is told and offered a reload. Nothing
// reloads by itself: a reload ends every running chat.
//
// A development copy (F5) never updates itself: it would replace the
// installed copy with a release, under the developer's feet.
// =============================================================================

import * as path from 'node:path'
import * as vscode from 'vscode'

import { config } from './config.ts'
import { compareVersions, githubRepo } from '../update/releases.ts'
import { checkAndInstall, checkDue, type UpdateResult } from '../update/updater.ts'

const LAST_CHECK = 'update.lastCheck'
/** First automatic check, after the window has settled. */
const FIRST_CHECK_MS = 20_000
/** How often to see whether a check is due. */
const POLL_MS = 60 * 60 * 1000

export interface Updater {
  /** The person asked: always checks, and always says what happened. */
  checkNow(): Promise<void>
  disposables: vscode.Disposable[]
}

export function createUpdater(deps: {
  context: vscode.ExtensionContext
  log: vscode.LogOutputChannel
  /** Chats running now: a reload would stop them. */
  running(): { title: string }[]
}): Updater {
  const { context, log } = deps
  const pkg = context.extension.packageJSON as { version: string; repository?: { url?: string } }
  const repo = githubRepo(pkg.repository?.url)
  const development = context.extensionMode !== vscode.ExtensionMode.Production
  // Installed but not yet loaded: later checks compare against this, so a
  // day without a reload does not download it again.
  let installed: string | null = null
  let checking: Promise<UpdateResult | null> | null = null

  const run = (): Promise<UpdateResult | null> => {
    if (!repo) return Promise.resolve(null)
    checking ??= (async () => {
      try {
        const current = installed && compareVersions(installed, pkg.version) > 0 ? installed : pkg.version
        const result = await checkAndInstall({
          current,
          repo,
          downloadDir: path.join(context.globalStorageUri.fsPath, 'updates'),
          install: async (file) => {
            await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file))
          },
          log: (line) => log.info(line),
        })
        await context.globalState.update(LAST_CHECK, Date.now())
        if (result.kind === 'installed') {
          installed = result.update.version
          void offerReload(result.update.version, result.update.page)
        } else if (result.kind === 'failed') {
          log.warn(`update: ${result.reason}`)
        }
        return result
      } finally {
        checking = null
      }
    })()
    return checking
  }

  const offerReload = async (version: string, page?: string) => {
    const busy = deps.running()
    const note = busy.length ? ` Reloading stops ${busy.length === 1 ? 'the running chat' : `${busy.length} running chats`}.` : ''
    const choice = await vscode.window.showInformationMessage(
      `Yellowscript ${version} is installed. Reload the window to use it.${note}`,
      'Reload Window',
      ...(page ? ['Release Notes'] : []),
    )
    if (choice === 'Reload Window') await vscode.commands.executeCommand('workbench.action.reloadWindow')
    else if (choice === 'Release Notes' && page) await vscode.env.openExternal(vscode.Uri.parse(page))
  }

  const auto = () => config().get<boolean>('update.auto') !== false
  const maybeCheck = () => {
    if (development || !auto()) return
    if (!checkDue(context.globalState.get<number>(LAST_CHECK), Date.now())) return
    void run()
  }

  const first = setTimeout(maybeCheck, FIRST_CHECK_MS)
  const poll = setInterval(maybeCheck, POLL_MS)

  return {
    async checkNow() {
      if (development) {
        void vscode.window.showInformationMessage('This is a development copy of Yellowscript (F5), which never updates itself.')
        return
      }
      if (!repo) {
        void vscode.window.showWarningMessage('Yellowscript cannot tell where its releases are: package.json has no GitHub repository.')
        return
      }
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Yellowscript: checking for updates…' },
        () => run(),
      )
      if (!result) return
      if (result.kind === 'current') {
        const pending = installed ? ` ${installed} is installed and is used after a window reload.` : ''
        void vscode.window.showInformationMessage(`Yellowscript ${pkg.version} is up to date.${pending}`)
      } else if (result.kind === 'failed') {
        void vscode.window.showWarningMessage(`Yellowscript could not update: ${result.reason}.`)
      }
      // 'installed' already offered the reload.
    },
    disposables: [{ dispose: () => (clearTimeout(first), clearInterval(poll)) }],
  }
}
