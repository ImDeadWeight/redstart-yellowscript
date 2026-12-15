<script lang="ts">
  // What a run changed, under its answer: the files (each opens its diff
  // since the run began), the commands with their exit codes, the processes
  // it started. Drawn from the turn's stored run, so a reloaded panel draws it
  // again. Revert is offered on the newest such card only: undoing an older
  // task would also undo every later change to the same files.
  //
  // Each section starts folded to one line that says enough to know whether
  // to open it, so the answer stays near the composer. Revert stays in view.
  import type { TaskSummaryView } from '../../chat/run-log.ts'
  import { post } from '../host.ts'
  import { view } from '../store.svelte.ts'
  import Icon from './Icon.svelte'

  let { turnId, summary, canRevert }: { turnId: string; summary: TaskSummaryView; canRevert: boolean } = $props()

  const fileCount = $derived(summary.files.length + summary.moves.length)
  // Live: which of the processes this task started still run (a dev server
  // left behind is the next task's port fight), each with a Stop.
  // By id AND command: ids start over at p1 after a window reload, and an
  // old card must not offer to stop a different process.
  const runningIds = $derived(
    new Set(view.current.running.filter((p) => summary.processes.some((s) => s.id === p.id && s.command === p.command)).map((p) => p.id)),
  )
  const stillRunning = $derived(summary.processes.filter((p) => runningIds.has(p.id)).length)

  let open = $state({ files: false, commands: false, processes: false })
  const base = (path: string) => path.split(/[\\/]/).pop() ?? path
  const filePeek = $derived.by(() => {
    const names = [...summary.files.map((f) => base(f.path)), ...summary.moves.map((m) => base(m.to))]
    const more = names.length > 3 ? `, +${names.length - 3}` : ''
    return names.slice(0, 3).join(', ') + more
  })
  const ranCommands = $derived(summary.commands.filter((c) => !c.rejected).length)
  const failedCommands = $derived(summary.commands.filter((c) => !c.rejected && c.failed).length)
  const notRun = $derived(summary.commands.length - ranCommands)
</script>

<section class="summary" aria-label="What this task changed">
  {#if fileCount}
    <div class="group">
      <button type="button" class="heading" aria-expanded={open.files} onclick={() => (open.files = !open.files)}>
        <Icon name={open.files ? 'chevron-down' : 'chevron-right'} size={11} />
        <Icon name="file" size={12} />{fileCount} file{fileCount === 1 ? '' : 's'} changed
        {#if !open.files}<span class="peek">{filePeek}</span>{/if}
      </button>
      {#if open.files}
        <ul>
          {#each summary.files as file (file.path)}
            <li>
              <button type="button" class="link" title="Open the diff since the task began" onclick={() => post({ type: 'openTaskDiff', turnId, path: file.path })}>
                {file.path}
              </button>
              <span class="tag {file.change}">{file.change}</span>
            </li>
          {/each}
          {#each summary.moves as move (move.to)}
            <li>
              <button type="button" class="link" title="Open the diff since the task began" onclick={() => post({ type: 'openTaskDiff', turnId, path: move.to })}>
                {move.from} → {move.to}
              </button>
              <span class="tag">moved</span>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
  {#if summary.rejectedFiles.length}
    <div class="group muted">Not written (rejected): {summary.rejectedFiles.join(', ')}</div>
  {/if}
  {#if summary.commands.length}
    <div class="group">
      <button type="button" class="heading" aria-expanded={open.commands} onclick={() => (open.commands = !open.commands)}>
        <Icon name={open.commands ? 'chevron-down' : 'chevron-right'} size={11} />
        <Icon name="terminal" size={12} />Commands
        {#if !open.commands}
          <span class="peek">{ranCommands} ran{#if failedCommands}, <span class="failed">{failedCommands} failed</span>{/if}{#if notRun}, {notRun} not run{/if}</span>
        {/if}
      </button>
      {#if open.commands}
        <ul>
          {#each summary.commands as command, i (i)}
            <li>
              <code>{command.command}</code>
              {#if command.rejected}
                <span class="tag">not run</span>
              {:else}
                <span class="tag" class:failed={command.failed}>{command.exitCode === null ? 'no exit code' : `exit ${command.exitCode}`}</span>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
  {#if summary.processes.length}
    <div class="group">
      <button type="button" class="heading" aria-expanded={open.processes} onclick={() => (open.processes = !open.processes)}>
        <Icon name={open.processes ? 'chevron-down' : 'chevron-right'} size={11} />
        <Icon name="server" size={12} />Started {summary.processes.length}
        {#if stillRunning}<span class="peek running">{stillRunning} still running</span>{/if}
      </button>
      {#if open.processes}
        <ul>
          {#each summary.processes as proc (proc.id)}
            <li>
              <code>{proc.id} {proc.command}</code>
              {#if proc.exited !== undefined}
                <span class="tag failed">exited {proc.exited}</span>
              {:else if runningIds.has(proc.id)}
                {#if proc.url}<span class="tag">{proc.url}</span>{/if}
                <span class="tag running">running</span>
                <button type="button" class="link stop" title="Stop it and everything it started" onclick={() => post({ type: 'stopProcess', id: proc.id })}>Stop</button>
              {:else}
                <span class="tag">ended</span>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
  {#if canRevert && summary.revertible}
    <div class="actions">
      <button type="button" class="revert" onclick={() => post({ type: 'revertTask', turnId })}>
        <Icon name="refresh" size={12} />Revert this task
      </button>
    </div>
  {/if}
</section>

<style>
  .summary {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px 6px;
    font-size: 0.88em;
    border-radius: 4px;
    background: var(--ys-card);
    border: 1px solid var(--ys-card-border);
  }
  .heading {
    display: flex;
    align-items: center;
    gap: 5px;
    width: 100%;
    min-width: 0;
    padding: 1px 2px;
    font: inherit;
    font-weight: 600;
    color: inherit;
    text-align: left;
    background: none;
    border: none;
    border-radius: 3px;
    cursor: pointer;
  }
  .heading:hover { background: var(--vscode-toolbar-hoverBackground); }
  .peek {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: normal;
    opacity: 0.7;
  }
  .peek .failed { color: var(--vscode-errorForeground); }
  .peek.running { color: var(--vscode-gitDecoration-addedResourceForeground); opacity: 1; }
  ul { list-style: none; margin: 3px 0 4px; padding: 0 0 0 34px; display: flex; flex-direction: column; gap: 2px; }
  li { display: flex; align-items: center; gap: 6px; min-width: 0; }
  code { font-family: var(--vscode-editor-font-family); font-size: 0.95em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .link {
    padding: 0;
    font: inherit;
    color: var(--ys-accent-text);
    background: none;
    border: none;
    cursor: pointer;
    text-align: left;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .link:hover { text-decoration: underline; }
  .tag { flex: none; font-size: 0.85em; opacity: 0.7; }
  .tag.created { color: var(--vscode-gitDecoration-addedResourceForeground); opacity: 1; }
  .tag.deleted, .tag.failed { color: var(--vscode-errorForeground); opacity: 1; }
  .tag.running { color: var(--vscode-gitDecoration-addedResourceForeground); opacity: 1; }
  .link.stop { flex: none; font-size: 0.85em; }
  .muted { padding: 1px 2px; opacity: 0.7; }
  .actions { display: flex; margin-top: 4px; }
  .revert {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    font: inherit;
    color: var(--vscode-button-secondaryForeground);
    background: var(--vscode-button-secondaryBackground);
    border: none;
    border-radius: 2px;
    cursor: pointer;
  }
  .revert:hover { background: var(--vscode-button-secondaryHoverBackground); }
</style>
