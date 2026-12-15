# How Yellowscript works

The detail behind the [README](../README.md): chats, the agent loop, the
tools and what asks before running, write approval, Nest's tools, and the
internals a contributor needs. The plans in this folder say why each part is
the way it is.

## Connecting

Yellowscript scans the local network for a Nest beacon on port **8765**.
`127.0.0.1` is probed first, then each host of this machine's subnets. The
beacon answers `{ "app": "redstart-nest", "running": true, "port": … }`, and
the connection URL is built from the IP that answered plus that port, never
from a URL the network supplies.

**LAN-HTTPS.** A Nest serving HTTPS behind Caddy reports port 80, which only
redirects to its https name, and adds `"origin": "https://<name>"` to the
beacon. Yellowscript uses the https name instead of `http://<ip>:80` when:

1. it is a bare https origin, from the beacon's `origin` or from where the
   plain address redirects;
2. the name resolves to the IP that answered (for `127.0.0.1`, to one of
   this machine's addresses), as Twig checks, so a spoofed beacon or
   redirect can only name a host that already points at itself;
3. it answers.

Yellowscript **never follows a redirect** from the Nest (`nestFetch` in
`src/nest/client.ts`). A cross-origin redirect drops the `Authorization`
header, so every request came back 401 and read as a sign-out; and a 308
keeps the body, so sign-in would send the password wherever the redirect
pointed. A redirect is reported instead: "The Nest at X redirects to Y.
Connect to Y instead."

Connection states: `disconnected` → `discovering` → `connecting` →
`unauthenticated` / `connected` / `error`. Auto-connect reconnects to the
last-used Nest silently when a window opens: no scan, no error popup.

**Credentials.** A password is used once: Yellowscript signs in, has Nest
issue a key for this app (surface `yellowscript`, labelled with this machine's
name), ends the session, and keeps only the key. The key survives a Nest
restart, and you can revoke it in the chat app. An `rst_` API key can be
pasted instead. Credentials live in VS Code's `SecretStorage`, keyed per
server, and never enter a setting, a log line or the model's context.

## Chats

Each chat is an **editor tab**, with its own transcript, run and prompt
queue. VS Code's tab row is the list of open chats; History has the rest.
Streaming carries on in a tab you have switched away from. Closing a tab puts
its chat in History (a blank one is deleted); a run still going carries on,
and History lists it as running. Chats are saved per workspace.

- **Streaming** has two channels: the answer, and the model's reasoning
  (collapsed).
- **Adding to a running task:** while a task runs, Enter sends your message
  into it. It shows in the turn ("You, while it worked"), and the model gets
  it at its next step (after the tool it is running), as your own message,
  and carries on with it in mind. A message sent while the model is already
  writing its final answer has no next step to join, so it is sent right
  after, as an ordinary message. A run without tools has no steps, so there
  it queues.
- **Prompt queuing:** Alt+Enter queues a message for after the task instead
  (so does a workflow, or a message with attachments). A queued message has
  **Send now**, which adds it to the running task. Stop ends the queue too,
  and the queued and not-yet-delivered text goes back into the composer.
  Stop ends only the chat it is pressed in; it says when another chat is
  still running, and **Stop All Chats** stops every one.
- **Drafts** are kept per chat, across tab switches and reloads.
- **Tool cards** show each call on its turn: status, arguments, the one-line
  result, a **Nest** tag for tools that ran on the server, and **recovered**
  when the model wrote the call as text. A finished turn with four or more
  calls folds them into one "Used N tools" row. While a call is being
  written, the bubble says "Writing the `ys_…` call · N characters".

### Projects and workflows

- **Project.** Link the workspace to one of your Nest projects with the chip
  under the message box (or **Choose Project**). Every request then names it,
  and Nest adds the project's instructions and memories. The link is per
  workspace, for the Nest and account it was made with.
- **Workflows.** Type `/` in the message box, or use the bolt icon (or **Run
  Workflow**): the saved instructions from the chat app's Workflows page.
  Nest composes the text from its own copy; one with inputs asks for them.

### Images, files and selections

- **Images:** paste or drop them into the composer (up to 4 a message,
  downscaled to 1,280px). They go to the model only when it reads images.
- **`@file`:** type `@` and part of a path. The file goes with the message, or
  its outline when it is over 300 lines. Secrets files are not offered.
- **Selections:** **Add to Yellowscript** in the editor's context menu adds
  the selected lines as a chip. **Fix with Yellowscript**, a quick fix on an
  error or warning, sends the problem with the lines around it.

### When a run needs you

When the window is not focused and a chat starts waiting (an approval, a
question, the turn limit), a notification names the chat, with **Show**, and
the status bar shows a bell until it is answered. A run of over two minutes
that finishes unwatched says so too.

A reload or a crash ends a run and stops its processes. On the next load the
chat shows **This task was interrupted** with **Continue** (and **Restart and
continue** when it had processes running) or **Dismiss**.

## The agent loop

The loop is redstart-project's `shared/agent-core/`, the same code chat-ui,
the agent bench and Nest's task runner run (see
[Development](#agent-core-is-vendored)). Yellowscript supplies its ports in
`src/agent/loop.ts`.

### What the model is told

Every request with tools starts with a short note about the workspace: the
shell commands run in, its `AGENTS.md` (or `CLAUDE.md`), the model's own notes
(`.yellowscript/NOTES.md`, kept with `ys_note`), where to keep plans and
notes, and a two-level file tree. When the run has `web_search` or
`web_fetch`, the note also says that what the model knows about a library
stops at its training, and to look up current documentation when something
does not behave as it remembers.

Across messages, only your words and the assistant's answers are sent, so
each answer carries a short log of what its run did: files changed, commands
and their exit codes, processes and their address. Logs older than the last
six answers shrink to one line.

### Questions, plans and the turn limit

Yellowscript declares to Nest that it can answer `ask_user` and
`update_plan`, so the model is offered both.

- **Questions** appear above the composer: options, a text field, Send and
  Skip. Typing in the composer while a question is open answers it.
- **The plan** is a checklist above the composer while steps are open. It is
  kept in `.yellowscript/PLAN.md` (a task list you can edit), and a new chat
  in the workspace starts with it while any step is open.
- **The turn limit** (`agent.maxTurns`, 40) asks before going on, instead of
  stopping silently.

### A run that is going nowhere

The loop watches each call and the streaming reply, and notices:

| Check | What it sees |
|---|---|
| same failure | the same error 3 times in recent rounds (numbers and paths ignored), or one command failing 3 times with other flags and nothing changed |
| oscillation | a file written back to a version it had before |
| no progress | about 6 rounds with no new error, write or file |
| reasoning loop | while a reply streams: the same sentences over and over |
| theorizing | long reasoning, or many "actually, wait" reversals, with nothing new from a tool |
| argument loop | while a tool call streams: its arguments repeating one stretch |

The first firing tells the model what was seen, with a short debugging
procedure; the second pauses the repeated action until it gathers new
evidence; the third stops the run and tells you what it tried. A reply
caught looping is dropped and asked for again with the note. Each firing is
a "Changed approach: …" line in the turn. With a web tool present, the notes
also suggest looking the failure up, and a lookup is never what is paused.
A tool call repeated with identical arguments a fourth time is not run. A
read whose answer has changed is not a repeat: `ys_process` `output` after the
process printed more, or `ys_check_page` after a dev server rebuilt.

**Every reply is capped at 16,384 tokens** (`max_tokens`). A reply cut off
there never runs its half-written call: it is asked for once more with a
note, and a second cut-off ends the run.

**Newer than the model knows.** After the model reads a `package.json`, or
runs an install or scaffold, the result notes the dependencies whose major
version is past what a model is likely to know (agent-core `lookup.mjs`),
and that their docs are a lookup away. Once per manifest per run.

**Keeping what it learned.** When a command that failed earlier now works,
the model is asked to save how with `ys_note`.

### Long runs and the context window

Tool results are sent back on every request, so a long task would overflow a
local model's window. Once a run passes 85% of the usable window, the oldest
tool results become one-line stubs (the model can call the tool again) and
old write calls lose their big arguments, down to 50%. Your messages and the
newest results are never touched. What the run found (files changed, open
errors, what reads and searches showed, notes, the open plan) is then sent
again whenever it changes. The window size comes from llama-server's
`/props`; a request refused as too large anyway is trimmed harder and sent
once more.

Every note the loop adds to a request (the plan, that summary, a recovery
note) stays where it was first sent, so each request is the last one plus
what is new. On a hybrid model (Qwen 3.5 and later) llama-server can only
rewind to a saved checkpoint, and a note that moved each request made it
re-read most of the prompt every step (`src/agent/note-ledger.ts`).

## Workspace tools (`ys_*`)

All local tools are `ys_`-prefixed, so they never collide with Nest's.
Arguments are parsed forgivingly (an empty string is `{}`; malformed JSON is
repaired where it can be, and otherwise returned as an error the model can
act on).

### Read-only

| Tool | What it does |
|---|---|
| `ys_read_file` | A file's content, truncated at 20k characters. Over 400 lines without `offset`: its outline and first 80 lines. A markdown doc under `.yellowscript/` comes with a **Possibly stale** note listing the source files it names that changed after it was last written. |
| `ys_view_image` | A PNG, JPEG, GIF or WebP image (up to 4 MB), shown to the model when it reads images. |
| `ys_outline` | A file's functions, classes and methods with line ranges. |
| `ys_find_symbol` | Where a name is defined (up to 20). |
| `ys_references` | Every use of a symbol (up to 40). |
| `ys_list_directory` | A folder's entries with sizes and types. |
| `ys_glob` | Files by glob pattern (ripgrep, with a fallback). Names matching folders when no file matches. |
| `ys_grep` | File contents by regex (ripgrep, with a fallback). |
| `ys_diagnostics` | VS Code's errors, warnings and hints, with locations. It waits (up to 2.5s) for the Problems panel to settle first, and opens a file no editor has open, since a language server reports only on open files. |
| `ys_editor_context` | The open file, cursor, selection, and open files. |
| `ys_check_page` | Loads a `localhost` URL or workspace HTML file in headless Edge/Chrome/Chromium: exceptions, console errors, failed requests, canvases and visible text, and a screenshot (to the model only if it reads images). Up to 20 `steps` act on the page (`key`, `click`, `type`, `wait_for`, `inspect`…); `eval` reads a value afterwards; a `reload` step reloads and waits for load. `YELLOWSCRIPT_BROWSER` picks the browser. `target: "app:9222"` checks a running desktop app's window in place (Tauri on WebView2, started with `ys_process` `debug_port`): its real bridge and backend, nothing navigated or closed. Only a DevTools port on 127.0.0.1, and only pages served from this machine: the person's other tabs are never shown. |

### Files on the Nest (`nest:` paths)

A project's shared files and your own files on the Nest are not in the
workspace. A path that starts with `nest:` reaches them through the same
tools: `ys_read_file nest:project/billing/notes.md` runs the Nest's
`read_file` on `project/billing/notes.md`. Any other path is the
workspace's.

| Tool | With a `nest:` path |
|---|---|
| `ys_read_file`, `ys_list_directory`, `ys_view_image` | The Nest's `read_file`, `list_files`, `view_image` (the picture is fetched and shown). |
| `ys_glob` | The Nest's `search_files`, by name. |
| `ys_write_file`, `ys_replace` | The Nest's `write_file`, `edit_file`, with the Nest's approval card, not the diff review. `replace_all` is refused. |
| `ys_delete_file` | The Nest's `delete_file`, asked about every time. |
| `ys_grep`, `ys_move_file` | Refused, with what to do instead: the Nest searches by name only, and a file is not moved between machines. |

Paths in the results come back with the prefix. The Nest leaves its own
file tools out of this window's requests, `search_tools` and `call_tool`,
because each declares its job and Yellowscript declares that its tools do
those jobs (the Nest's client-tool placement plan). The merge here leaves
them out by the same job, not by a list of names.

### Writes (reviewed, checkpointed)

| Tool | What it does |
|---|---|
| `ys_replace` | Replace exact text (`old_string` → `new_string`): the edit local models get right. |
| `ys_write_file` | Write a whole file. An overwrite is checked against the file it replaces (below). |
| `ys_edit_file` | Edit by unified diff. Only with `tools.unifiedDiff`: small models get diffs wrong. |
| `ys_delete_file` | Delete a file. Always asks. |
| `ys_move_file` | Move or rename a file. |
| `ys_note` | Replace one `## section` of `.yellowscript/NOTES.md`, which goes with every request (up to 1,500 characters). |

An applied write's result ends with the errors and warnings the language
server now reports in the files it wrote.

`ys_write_file` over an existing file (`src/tools/overwrite-check.ts`):

- **Refused when the new content ends with something still open:** a
  `<script>` or `<style>` block, a Svelte `{#if}`/`{#each}`, a tag, or a
  bracket in JS, TS, JSON or CSS (strings, comments and regex literals are
  skipped). This covers a model that sends only the start of a file. The check
  runs only when the old file passed the same check, so a file that was
  already unbalanced never blocks.
- **Refused when a file of 40 or more lines would drop below half its
  lines,** unless the call sends `"shrink": true`. The refusal says so.
- An overwrite that loses half its lines or more says so on the approval
  card. One that kept most of the old lines tells the model `ys_replace`
  would have been cheaper.

These checks are in the tool, so they apply under **Always allow edits** too.

### Commands

| Tool | What it does |
|---|---|
| `ys_run_command` | A shell command (cmd.exe on Windows, `/bin/sh` elsewhere). The result starts with its exit code. `timeout_s` up to 900. One-shot commands run with `CI=true` (`commands.nonInteractive`). On Windows a bare `node -e "…"` or `python -c "…"` runs as a `ys_run_script` script instead, since cmd.exe mangles its quotes. |
| `ys_run_script` | A short Python or Node script (`language`, `code`), fed on stdin to `python -` (`python3 -` off Windows) or `node -`, so there is no shell quoting and imports resolve from `cwd`. A Node script first runs unasked in a sandbox (Node's `--permission`, an environment with no tokens): if its code fetches, it may use the network and read no file; otherwise it may read the workspace and allowed folders with the network off. It can never write files or start programs. If the sandbox refuses something, or the code names a secrets file such as `.env`, it asks, saying what was refused. Python scripts always ask. A script that asks shows its code on the card; **Always allow** is never offered. `scripts.sandbox: false` makes every script ask. Up to 20,000 characters. |
| `ys_process` | Background commands (a dev server, a watcher): `start` waits up to 5s for the address it prints; `output` reads what it printed since, waiting `wait_s` (up to 60) for more or `until` a text appears (`"ready|error"`); `stop` ends it and its process tree. A second start of a command already running is refused; a start that finds its port taken says whose it is. `debug_port` opens a Tauri/WebView2 app's DevTools for `ys_check_page`. The task card marks what still runs, with a **Stop** button. All stop when the window closes. |

Output streams into the **Yellowscript Commands** output channel. A command
that ends on a prompt nobody can answer is reported as such, with a hint to
pass the non-interactive flag. npm, pnpm, yarn and bun are refused when the
nearest `package.json` is outside the workspace; the refusal names the
projects to pass as `cwd`.

**What runs without asking:**

- **Read-only** (`commands.builtInSafe`): listing, reading and searching
  workspace files (`dir`, `type`, `findstr`, `ls`, `cat`, `grep`, `rg`,
  `find` without `-exec` or `-delete`), versions, package facts (`npm ls`,
  `npm view`), read-only git (`status`, `diff`, `log`, `show`, `blame`), and
  `node --check`, and `echo`. Git runs with hooks, fsmonitor, external diffs
  and the pager turned off.
- **The project's own checks** (`commands.autoRunProjectChecks`): its `test`,
  `build`, `lint`, `typecheck`, `check` and `format:check` scripts (unless
  this run changed them), a `dev`, `start`, `serve` or `preview` script in
  the background, locally installed `vitest run`, `jest`, `eslint`,
  `prettier --check` and `playwright test`, and `pytest`, `ruff check`,
  `mypy`, `cargo` and `go` checks.
- **A rule you allowed** (`allowedCommands`), added by **Always allow**:
  either a command prefix, or a curl rule. `curl @local` lets curl read from
  `localhost`, `127.0.0.1` or `[::1]` on any port; `curl @host:<name>` lets
  it GET or HEAD from exactly that host. A curl rule covers only flags it
  knows: `-o` and a trailing `> file` must land in a writable workspace file
  (or `NUL`, `/dev/null`), `-b`/`-c` cookie files likewise, and a body
  (`-d`, `-F`, `--data*`, `--json`) or a method other than GET/HEAD is
  allowed against this machine only. A body read from a file (`@file`,
  `=<file`), `-T`, `-K` and any flag the rule doesn't know always ask.
  Always allow on a curl line offers the curl rule rather than the exact
  line.
- **A compound line** whose every part would run on its own. Parts are split
  on `&&`, `||`, `|`, and `&` (Windows) or `;` (elsewhere); a leading `cd`
  into a workspace folder moves where the rest is judged from (across `&&`,
  `&` and `;`, not `||` or a pipe). When parts ask, **Always allow** offers a
  rule for each one, and the card names them all. `2>&1`, `1>&2` and
  redirects to `NUL`, `/dev/null` or `$null` are ignored when a line is
  judged.

Everything else asks: a subshell, a second line, a POSIX background `&`, a
redirect into a file, `<`, an operator inside quotes, a variable
(`$HOME`, `%USERPROFILE%`, `~`), a path outside the workspace, inside
`.git`, or a secrets file, or a search of a folder that holds one. Paths are
judged where they really lead: a symlink or junction in the workspace that
points out of it counts as outside, for a path, a `cd`, and a recursive
search with such a link anywhere below it. **Always
allow** is never offered for `git push`, `git reset --hard`, `git clean`,
`git restore`, a recursive delete, or ending a process. A command's card and
output-channel line name the rule that let it run. Credentials in URLs are
masked in what the model reads.

The read tools can read outside the workspace after asking: **Allow this
time**, **Always for** the repository it is in (the outermost folder with
`.git`, not the nearest `package.json`), **Always for** the folder above that
(every sibling repository at once), or **Deny**; kept in `extraReadRoots`,
where a folder allowed drops the ones inside it.
Never writing there, and never the home folder itself, the folders above it,
`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.docker` or the system
folders.

## Write approval and checkpoints

Before any write is applied, Yellowscript commits the pre-write state of every
file it touches into a shadow git repository,
`<workspace>/.yellowscript/shadow`, separate from any git the workspace has.
It asks on a card in the chat, listing the files; each file's diff opens in
VS Code's diff editor. Commands and Nest's tools ask on the same card.

The choices are **Apply**, **Apply all in this task**, **Always allow edits**
(per workspace; never offered for a deletion), and **Reject**. Stopping the
run denies anything still waiting. The checkpoint is taken even when a write
needs no prompt. Deleting `.yellowscript/shadow` only loses the ability to
revert earlier writes; a new one is made on the next write. The shadow keeps
each file's exact bytes, line endings included, whatever `core.autocrlf` or
`.gitattributes` say.

**Revert Last Write** restores the most recent checkpoint. **Revert Last
Task** undoes every write of the last task, newest first, and removes the
files it created. A run that changed files ends with a summary: each file
(click it for its diff since the run began), the commands with their exit
codes, the processes it started, and **Revert this task** on the newest.

**Protected paths.** Writes inside `.git`, to the shadow repository, or to
Yellowscript's own `redstartYellowscript.*` settings are refused. Changes to
`.vscode/settings.json`, a `.code-workspace` file, `.vscode/tasks.json` or
`launch.json`, and to `package.json`'s `scripts`, always ask. Reading a
`.env` file, a key or a credentials file (`.npmrc`, `.netrc`, `id_rsa`) asks
first, and search skips them, since what a read returns goes to the model and
into the saved chat.

## Nest's tools (MCP)

Yellowscript lists the Nest's MCP servers from `/redstart/mcp-servers` on
every (re)connect, and speaks MCP's Streamable HTTP transport to the URL it
gives: one session per connection, reopened if Nest restarts. Nest's tools
are merged with the `ys_*` set and tagged **Nest**. Server-banned tools are
greyed out and stripped server-side; Yellowscript never re-enables them.
Nest's File System tools are left out, because they work on Nest's own
folders, not the workspace: a call to one is answered with the `ys_` tool that
does the job. So is `run_python`: its sandbox is on the Nest and cannot see
the workspace or a dev server on this machine, and `ys_run_script` does its
job here. Both are matched by the job Nest declares (`_meta['redstart/job']`,
`code.run` for scripts), not by name. An unknown tool name gets "did you mean …?".

Each Nest tool carries an approval rule in its `_meta`: reads run, writes ask
unless you chose **Always allow**, destructive tools ask every time. Nest
itself refuses an unapproved destructive call from any client; when it does,
Yellowscript posts the decision you just made to `/approvals/:id` and repeats
the call, never for a call you did not approve. **Always allow** is kept on
Nest for your account, so it applies in the chat app and Twig too. One
exception: `generate_image` asks every time here, past an Always allow, since
it pauses the chat model for everyone while it draws. The logic is in
`src/nest/approval.ts`.

## Updates

Yellowscript is not on the Marketplace, so VS Code never updates it; it
updates itself from this repository's GitHub releases
(`redstartYellowscript.update.auto`, on by default). About 20 seconds after
a window opens, and then at most once every 20 hours across windows, it asks
GitHub's API for the releases. If one is newer than the installed version
(pre-releases included; `alpha.10` is newer than `alpha.9`), it downloads
that release's `.vsix` and checks it against the `.sha256` beside it. It
installs through VS Code's own install command, and offers **Reload Window**.
It never reloads by itself, since that would stop a running chat.

It refuses:

- a release without exactly one `.vsix` and its `.sha256`;
- a file not on `https://github.com`, or larger than 64 MB;
- a download that does not match its checksum.

The checksum comes from the same release, so it proves the download arrived
whole and unaltered, not who built it: trust rests on who can publish
releases to the repository. A development copy (F5) never updates itself.
**Yellowscript: Check for Updates** checks now and says what it found. The
steps are in `src/update/`, and the VS Code side in `src/host/updater.ts`.

## Known gaps

- **The cache fix is not measured on the real model yet.** The tests check
  that every request extends the last; whether llama-server's `cache_n` now
  holds across a trimmed run on Qwen4 needs a long live run.
- **A message sent mid-run waits for the next step.** One long reply (a big
  file write) delays it; it does not interrupt the model.
- **Alt+Enter, Send now and the mid-run bubble have not been clicked in a
  real VS Code window yet**, only rendered through the view-model tests.
- **The overwrite check reads brackets and component blocks, not the
  language.** A file that ends open in a way the scanners don't know (Python,
  Markdown, an HTML element left unclosed) still goes to the card. A misread
  usually means a missed cut, but a regex literal right after a `}` (taken
  for a division) or a template string nested inside another could refuse a
  whole file; `ys_replace` still edits it. On 2,450 files from Yellowscript
  and Nest it flagged none.
- **Commands run with your rights, not in a sandbox.** The rules decide what
  asks; nothing stops a command once it runs. A redirect into a file asks
  unless it is a curl rule's own trailing `> file`.
- **Piping into another program asks.** `| more`, `| findstr`, `| python -c`
  are judged part by part, and `python -c`, `npx --yes` and `timeout` are on
  no list, so a line with one asks; in the Jetlag transcripts that was 5 of 46
  curl lines.
- **The claimed-change check is wording.** It catches "that's fixed now",
  "I've updated …" and "**The fix** (`file`)" when nothing was written; other
  phrasings get through.

## Development

### Layout

| Folder | What is there |
|---|---|
| `src/extension.ts` | Wiring only: builds one `Host` in `activate()` |
| `src/host/` | The VS Code side: sessions and editor tabs, tasks and reverts, projects and workflows, attachments, connection commands, the tool registry and MCP host |
| `src/agent/` | One chat's agent (`compose.ts`), the loop's ports (`loop.ts`), the context budget, the version note |
| `src/chat/` | The chat session, its protocol with the webview, run logs, approvals |
| `src/tools/` | The `ys_*` tools, command classification, checkpoints |
| `src/nest/` | The Nest client, discovery, MCP, approvals |
| `src/webview/` | The Svelte 5 UI; its state is a plain reducer, `view-model.ts`, tested under `node --test` |
| `src/vendor/agent-core/` | The shared loop, vendored (below) |
| `src/bench/`, `bench/` | The coding benchmark |

### agent-core is vendored

`src/vendor/agent-core/` is a copy of redstart-project's `shared/agent-core/`,
pinned to the commit in `VENDORED.json` and never edited here. `npm run check`
fails if a file differs from its recorded hash. A change to the loop goes to
redstart-project first, then comes back with a sync:

```bash
npm run sync:agent-core -- ../redstart-project origin/main   # re-sync at a ref
```

`src/agent/agent-core.ts` re-types its exports against the core's own
`types.d.ts`, so a signature change upstream is a compile error here.

### Two TypeScript projects

`tsconfig.json` is the extension host (Node types, no DOM) and
`tsconfig.webview.json` the webview (DOM, no Node types). `npm run typecheck`
runs both, plus `svelte-check`.

### The test boundary

The core modules (`connection.ts`, `nest/`, `chat/`, `tools/`, `agent/`)
import no `vscode` API, so they run under plain `node --test`. `vscode`
imports are confined to `extension.ts`, `storage.ts`, `host/` and `ui/`.
TypeScript parameter properties (`constructor(private readonly x: T)`) are
not usable under `src/`: Node's type stripping erases types but does not
transform code.

### Webview security

The webview treats model output as hostile: a strict nonce-based CSP, no
external origins, `localResourceRoots` limited to `media/` and `dist/`, a
markdown renderer that escapes before it formats, and no secrets across the
boundary.

### Against a live Nest

```bash
YELLOWSCRIPT_TEST_LIVE_NEST=https://<your-nest-name> \
YELLOWSCRIPT_TEST_TOKEN=rst_... \
npm run smoke
```

`smoke` checks the beacon, `/auth/config`, `/auth/me`,
`/redstart/mcp-servers`, `/v1/models` and that unauthenticated requests are
refused. `npm run live` (same variables) checks what needs the real model:
`/props` reports `n_ctx`, an oversized request comes back with llama-server's
numbers, a real tool round trip, and a dev server that starts, is checked
with `ys_check_page`, and stops with its whole process tree.

### The coding benchmark

```bash
YELLOWSCRIPT_TEST_LIVE_NEST=... YELLOWSCRIPT_TEST_TOKEN=rst_... \
npm run bench -- --label "qwen3.6-35b Q4_K_XL"   # the core tasks
npm run bench -- --task long-context-reads       # one task
npm run bench -- --tag milestone                 # the long ones
npm run bench -- --list                          # no Nest needed
npm run bench -- --catalog full,core,core+nest   # the tool catalog comparison
npm run bench -- --no-stagnation                 # without the stuck-run checks
npm run bench -- --no-diagnostics                # without diagnostics after writes
npm run bench:cache                              # once: node_modules for Crestline
```

Each task in `bench/tasks/<id>/` is a workspace, a prompt (`task.json`) and a
`check.mjs` that scores the result. The run is the product's own agent
(`agent/compose.ts`) against the real Nest, in a temp copy of the workspace,
with a headless host: writes apply, commands run inside the copy, `ask_user`
gets the task's scripted answers, and diagnostics come from the TypeScript
language service, or `svelte-check` in a Svelte project. Results go to
`bench/results/<stamp>-<label>/`; the last row of its `summary.md` goes in
[bench-results.md](bench-results.md). Every task also has a `reference/`
solution, and `npm test` proves each check fails on the untouched workspace
and passes on the reference.
