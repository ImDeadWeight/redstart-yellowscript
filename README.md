<p align="center">
  <img src="media/icon.png" alt="The Redstart bird perched on a yellow pencil" width="128" />
</p>

<p align="center">
  <a href="https://redstartdevelopment.com"><img src="https://img.shields.io/badge/Website-redstartdevelopment.com-c0392b?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Website" /></a>
  <a href="https://github.com/sponsors/ImDeadWeight"><img src="https://img.shields.io/badge/Sponsor-ImDeadWeight-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub" /></a>
  <a href="https://buymeacoffee.com/imdeadweight"><img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-imdeadweight-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a coffee" /></a>
  <a href="https://venmo.com/u/deadweight"><img src="https://img.shields.io/badge/Venmo-@deadweight-3D95CE?style=for-the-badge&logo=venmo&logoColor=white" alt="Venmo @deadweight" /></a>
</p>

# Redstart Yellowscript

A coding agent for VS Code that runs on a **Redstart Nest**, the private AI
server on your own network, instead of a cloud API. It finds the Nest by
itself, signs in with your Redstart account, and gives the model tools to
read, search, edit and run your project, with every change reviewed and
undoable.

<p align="center">
  <img src="docs/screenshots/tour.gif" alt="A tour of Yellowscript: signing in to a Nest, the agent reading and planning, a write shown as a diff to apply or reject, a question for the user, the finished task with its tests and a Revert button, and the settings page" width="620" />
</p>

<details>
<summary>The screens, full size</summary>

| | |
|---|---|
| ![Sign-in: Yellowscript found a Nest on the network and asks for a Redstart username and password](docs/screenshots/01-login.png) | ![The agent at work: it has read quote.ts and its tests, explained its approach, and keeps a four-step plan above the composer](docs/screenshots/02-working.png) |
| **Sign in.** It finds the Nest on its own. | **Work.** It reads before it writes, and keeps a plan. |
| ![A write waiting for approval: the diff to src/lib/quote.ts, with Apply, Always allow writes and Reject](docs/screenshots/03-approval.png) | ![A question card: which quotes the minimum should apply to, with three choices and a box for something else](docs/screenshots/04-question.png) |
| **Review.** Every write is a diff you apply or reject. | **Ask.** A decision that is yours comes back to you. |
| ![The finished task: npm test passing, the answer, and a summary of the two files changed with Revert this task](docs/screenshots/05-done.png) | ![The settings page: connection, agent and command settings, each with what it does](docs/screenshots/06-settings.png) |
| **Finish.** Tests run, and the whole task can be reverted. | **Settings.** For you, or for this workspace. |

</details>

The screens are the real chat panel, drawn by
[`scripts/screenshots/`](scripts/screenshots/shoot.mjs) with a scripted
conversation in the sample workspace.

**Why not point a generic client at the Nest?** Nest speaks the
OpenAI-compatible API, and that works. Yellowscript is for what that path
cannot do:

- **No setup.** It finds the Nest on the network, over HTTPS when the Nest
  serves it, and signs in with a Redstart account rather than a hand-typed
  URL and a pasted key.
- **Built for local models.** Quantized models on consumer GPUs write tool
  calls in malformed shapes, loop, and stall. Yellowscript recovers the
  calls, notices a run that is going nowhere, and caps a reply that runs
  away.
- **Real Nest integration.** It uses the Nest's own tools with their
  approval rules, your Nest projects and workflows, and web search when the
  Nest offers it.
- **Safe by default.** Every write is a reviewed diff with a checkpoint,
  commands that change things ask first, and credentials stay in VS Code's
  secret storage.

## Install

Yellowscript is not on the Marketplace. Install the `.vsix` from a
[release](https://github.com/ImDeadWeight/redstart-yellowscript/releases),
or build it:

```bash
npm install
npm run package          # check, build, and redstart-yellowscript-<version>.vsix
code --install-extension redstart-yellowscript-<version>.vsix --force
```

Reload open windows (*Developer: Reload Window*). It needs VS Code 1.90 or
later, and a Redstart Nest on your network or this machine.

After that it updates itself: about once a day it installs a newer release
from this repository's Releases page, once the `.vsix` matches the `.sha256`
published with it, and offers to reload the window. It never reloads by
itself, since that would stop a running chat. **Yellowscript: Check for
Updates** checks now; `redstartYellowscript.update.auto: false` turns it off.

## First run

1. Open a folder. The agent's tools work in the open workspace, and refuse
   without one.
2. Run **Yellowscript: Connect to Nest** from the command palette, or click
   the status bar. It finds the Nest and asks you to sign in. Your password
   is used once, swapped for a key Nest issues to this app.
3. **Yellowscript: Open Chat**, and ask for something.

The agent asks before anything that changes your project: a card in the chat
shows the diff or the command, with **Apply** (or **Run**) and **Reject**.
Read-only commands and the project's own checks (its `test`, `build` and
`lint` scripts) run without asking. Everything it writes can be undone with
**Revert this task** at the end of its answer.

If discovery finds nothing, set `redstartYellowscript.serverUrl` to the
Nest's address.

## Commands

| Command | What it does |
|---|---|
| Open Chat | The chat used last, or a new one (also the status bar when connected) |
| New Chat | A new chat in its own editor tab (also the bird in the editor title bar) |
| Open History | Chats that are not open in a tab |
| Connect to Nest / Disconnect | Find the Nest (or use `serverUrl`) and connect; disconnect and stop reconnecting |
| Sign In to Nest / Sign Out | A password (swapped for an app key) or an `rst_` API key; forget it |
| Show Connection Status | Where it is connected, as whom, and the next useful step |
| Choose Project | Link this workspace to a Nest project |
| Run Workflow | One of your Nest workflows (or type `/` in the chat) |
| Add to Yellowscript | The selection as a chip in the chat (also in the editor's context menu) |
| Fix with Yellowscript | A quick fix on an error or warning: sends it with the lines around it |
| Revert Last Write / Revert Last Task | Undo the last write, or every write of the last task |
| Show the Chat Waiting for You | The chat waiting on an approval or a question (also the status bar's bell) |
| Stop All Chats | Stop every chat's run (Stop in a chat stops only that chat, and says when another is still running) |
| Open Settings | Yellowscript's settings page (also the gear in the chat) |
| Inspect Workspace Tools | Run every `ys_*` tool once and log the results |

Each chat is an editor tab: drag it, split it, move it to another window.
Chats are saved per workspace.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `redstartYellowscript.serverUrl` | `""` | The Nest's address. When set, discovery is skipped. |
| `redstartYellowscript.discovery.enabled` | `true` | Scan the local network on connect. |
| `redstartYellowscript.discovery.timeoutMs` | `400` | Per-host timeout for the scan (50–5000 ms). |
| `redstartYellowscript.autoConnect` | `true` | Reconnect to the last Nest when a window opens. |
| `redstartYellowscript.agent.maxTurns` | `40` | Model round trips per message before asking whether to go on (5–500). |
| `redstartYellowscript.commands.builtInSafe` | `true` | Run read-only commands (`git status`, `dir`, `rg`) without asking. |
| `redstartYellowscript.commands.autoRunProjectChecks` | `true` | Run the project's test, build and lint scripts, and a dev server, without asking. |
| `redstartYellowscript.commands.nonInteractive` | `true` | Run one-shot commands with `CI=true`, so tools skip their prompts and test runners skip watch mode. |
| `redstartYellowscript.allowedCommands` | `[]` | Command prefixes that run without asking in this workspace (`npm test`). Added by **Always allow**. |
| `redstartYellowscript.extraReadRoots` | `[]` | Folders outside the workspace the read tools may read. |
| `redstartYellowscript.approvedWriteTools` | `[]` | Write tools always allowed in this workspace. |
| `redstartYellowscript.tools.unifiedDiff` | `false` | Offer `ys_edit_file` (unified diffs). Small models get diffs wrong. |
| `redstartYellowscript.notifyWhenWaiting` | `true` | Notify when a chat waits for you, or a long run finishes, while the window is not focused. |
| `redstartYellowscript.editorButton` | `true` | The new-chat button in the editor title bar. |

The settings page writes the allow lists and the Nest address to this
workspace, the rest to your user settings. Credentials are never settings.

## What the agent does

- **Tools.** It reads, searches and navigates the workspace (`ys_read_file`,
  `ys_grep`, `ys_find_symbol`…), checks diagnostics and web pages
  (`ys_diagnostics`, `ys_check_page`), writes through reviewed diffs
  (`ys_replace`, `ys_write_file`…), runs commands, scripts and dev servers
  (`ys_run_command`, `ys_run_script`, `ys_process`), and keeps notes on the project in
  `.yellowscript/NOTES.md`. It also gets the Nest's tools, including web
  search, with their approval rules.
- **Plans and questions.** It keeps a checklist above the composer for
  longer tasks, and asks you when a decision is yours.
- **Recovery.** It notices a run going nowhere (the same error again, a file
  flipped back and forth, reasoning or a tool call repeating itself) and
  changes approach, then stops and tells you what it tried. Replies are
  capped at 16,384 tokens.
- **Newer than it knows.** When a project uses library versions newer than a
  model is likely to know, it is told so, and to look up their current docs.
- **Long tasks.** It fits a long run into the model's context window, and
  carries what it found when old results are trimmed.
- **Checkpoints.** Every write is committed first into a separate git
  repository in `.yellowscript/shadow`, so a task can be reverted file by
  file, after a reload too.

The details, from what runs without asking to how HTTPS discovery is
verified, are in [docs/how-it-works.md](docs/how-it-works.md).

## Development

```bash
npm install
npm run check      # agent-core hash check, typecheck (tsc + svelte-check), tests
npm test           # the tests alone: node --test over the .ts sources
npm run watch      # esbuild in watch mode (used by F5)
npm run build      # the production bundle
npm run package    # check, build and the .vsix
npm run smoke      # against a live Nest (docs/how-it-works.md)
npm run bench      # the coding benchmark (docs/how-it-works.md)
```

Press <kbd>F5</kbd> to start an Extension Development Host on
`sample-workspace/`. An installed copy and the F5 copy can both be present;
in the development host, the F5 copy wins.

The agent loop is redstart-project's `shared/agent-core`, vendored into
`src/vendor/agent-core/` and never edited here: a change goes upstream first,
then comes back with `npm run sync:agent-core`.

**CI.** `npm run check` runs on every pull request and every push to
`main` (`.github/workflows/ci.yml`).

**Releasing.** Run **Actions → Release → Run workflow** on `main`
(`.github/workflows/release.yml`). It bumps `package.json` to the next
`X.Y.Z-alpha.N`, runs the whole check, packages the `.vsix`, pushes the bump
to `main` with its tag (`vX.Y.Z-alpha.N`), and publishes a pre-release on the
[Releases](https://github.com/ImDeadWeight/redstart-yellowscript/releases)
page with the `.vsix` and its `.sha256` attached. Nothing is pushed unless
the package built. Installed copies pick the release up within a day. A
release without a `.sha256` (alpha.5 and earlier, or one made by hand) is
never installed by the updater.
To start a new minor or leave alpha, set the version by hand in a PR.

## Docs

| | |
|---|---|
| [how-it-works.md](docs/how-it-works.md) | Connecting, chats, the agent loop, tools, approvals, Nest's tools, internals |
| [bench-results.md](docs/bench-results.md) | Benchmark runs and what they showed |
| [PLAN-agent-runtime.md](docs/PLAN-agent-runtime.md) | The stuck-run checks and why |
| [PLAN-blocked-handoff.md](docs/PLAN-blocked-handoff.md) | Next: handing off a blocker the run cannot clear |
| [PLAN-long-tasks.md](docs/PLAN-long-tasks.md), [PLAN-complex-tasks.md](docs/PLAN-complex-tasks.md), [PLAN-refactor.md](docs/PLAN-refactor.md) | Earlier plans |

## Where it fits

Nest owns accounts, models, discovery, its tools and the wire format.
Yellowscript owns the IDE side: workspace context, editor integration,
diffs, approvals and the agent's experience in VS Code.
