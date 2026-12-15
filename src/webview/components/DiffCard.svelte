<script lang="ts">
  // A file edit's tool card: the path and how much it changed on the line,
  // the change itself below when opened — what ys_replace, ys_write_file and
  // ys_edit_file did, drawn as a diff instead of their JSON arguments.
  import type { ToolCardView } from '../../chat/protocol.ts'
  import type { EditCardView } from '../edit-view.ts'
  import Icon from './Icon.svelte'

  let { card, edit }: { card: ToolCardView; edit: EditCardView } = $props()
  let open = $state(false)

  /** Lines drawn per file; a whole-file write can be thousands. */
  const SHOWN_LINES = 300

  const added = $derived(edit.files.reduce((n, f) => n + f.added, 0))
  const removed = $derived(edit.files.reduce((n, f) => n + f.removed, 0))
  const single = $derived(edit.files.length === 1 ? edit.files[0]! : null)
  /** One file: its change; several: "edit 3 files". */
  const verb = $derived(single ? single.change : `edit ${edit.files.length} files`)
  const title = $derived(single ? single.path : edit.files.map((f) => f.path).join(', '))
  const waiting = $derived(card.status === 'done' && edit.outcome === null && / \(pending approval\)$/.test(card.summary ?? ''))
  const sign = { add: '+', del: '−', ctx: ' ', hunk: '' } as const
</script>

<div class="card {card.status}" class:rejected={edit.outcome === 'rejected'}>
  <button type="button" class="head" aria-expanded={open} onclick={() => (open = !open)}>
    <span class="status">
      {#if card.status === 'running'}
        <Icon name="spinner" size={12} label="running" />
      {:else if card.status === 'error'}
        <Icon name="alert" size={12} label="failed" />
      {:else}
        <Icon name="file" size={12} label="done" />
      {/if}
    </span>
    <span class="badge {single?.change ?? 'edit'}">{verb}</span>
    <span class="path" title={title}>{title}</span>
    {#if edit.everyOccurrence}<span class="tag" title="Replaces every occurrence in the file">all</span>{/if}
    <span class="counts">
      {#if added > 0}<span class="plus">+{added}</span>{/if}
      {#if removed > 0}<span class="minus">−{removed}</span>{/if}
    </span>
    {#if edit.outcome === 'rejected'}
      <span class="outcome denied">rejected</span>
    {:else if edit.outcome === 'applied'}
      <span class="outcome applied">applied</span>
    {:else if waiting}
      <span class="outcome">waiting</span>
    {/if}
    {#if card.recovered}<span class="tag warn" title="The model wrote this call as text; Yellowscript recovered it">recovered</span>{/if}
    <Icon name={open ? 'chevron-up' : 'chevron-down'} size={12} />
  </button>
  {#if card.status === 'error' && card.summary}
    <div class="summary">{card.summary}</div>
  {/if}
  {#if open}
    <div class="files">
      {#each edit.files as file, i (i)}
        {#if !single}
          <div class="file-head">
            <span class="badge {file.change}">{file.change}</span>
            <span class="path">{file.path}</span>
            <span class="counts">
              {#if file.added > 0}<span class="plus">+{file.added}</span>{/if}
              {#if file.removed > 0}<span class="minus">−{file.removed}</span>{/if}
            </span>
          </div>
        {/if}
        <!-- No newline between the spans: each is a block already, and a
             newline inside <pre> would draw a blank line after every line. -->
        <pre class="diff">{#each file.lines.slice(0, SHOWN_LINES) as line, n (n)}<span class={line.kind}>{#if line.n !== undefined}<span class="gutter">{line.n}</span>{:else if line.kind !== 'hunk'}<span class="gutter sign">{sign[line.kind]}</span>{/if}{line.text || ' '}</span>{/each}</pre>
        {#if file.lines.length > SHOWN_LINES}
          <p class="more">{(file.lines.length - SHOWN_LINES).toLocaleString()} more lines</p>
        {/if}
      {/each}
      {#if card.summary && card.status !== 'error'}<div class="summary open">{card.summary}</div>{/if}
    </div>
  {/if}
</div>

<style>
  .card {
    contain: layout paint;
    border-radius: 4px;
    font-size: 0.88em;
    background: var(--ys-card);
    border: 1px solid var(--ys-card-border);
  }
  .rejected { opacity: 0.6; }
  .head {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 3px 6px;
    font: inherit;
    color: inherit;
    text-align: left;
    background: none;
    border: none;
    cursor: pointer;
  }
  .status { display: flex; opacity: 0.8; }
  .done .status { color: var(--vscode-testing-iconPassed, var(--vscode-charts-green)); }
  .error .status { color: var(--vscode-errorForeground); }
  .path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--vscode-editor-font-family);
  }
  .badge {
    flex-shrink: 0;
    padding: 0 5px;
    border-radius: 3px;
    font-size: 0.75em;
    text-transform: uppercase;
    border: 1px solid currentColor;
    opacity: 0.85;
    white-space: nowrap;
  }
  .badge.create { color: var(--vscode-gitDecoration-addedResourceForeground, #73c991); }
  .badge.edit { color: var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d); }
  .badge.overwrite { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
  .counts { display: flex; gap: 4px; font-family: var(--vscode-editor-font-family); white-space: nowrap; }
  .plus { color: var(--vscode-gitDecoration-addedResourceForeground, #73c991); }
  .minus { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
  .tag {
    padding: 0 5px;
    border-radius: 3px;
    font-size: 0.85em;
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
  }
  .tag.warn { background: var(--vscode-editorWarning-foreground); color: var(--vscode-editor-background); }
  .outcome {
    padding: 0 5px;
    border-radius: 3px;
    font-size: 0.85em;
    white-space: nowrap;
    border: 1px solid var(--ys-card-border);
    opacity: 0.8;
  }
  .outcome.applied { color: var(--vscode-gitDecoration-addedResourceForeground, #73c991); border-color: currentColor; }
  .outcome.denied { color: var(--vscode-errorForeground); border-color: currentColor; }
  .summary { padding: 0 8px 4px 24px; opacity: 0.7; overflow-wrap: anywhere; }
  .summary.open { padding: 4px 2px 0; }
  .files { display: flex; flex-direction: column; gap: 4px; padding: 0 6px 6px; }
  .file-head { display: flex; align-items: center; gap: 6px; padding-top: 4px; }
  .diff {
    margin: 0;
    padding: 4px 0;
    max-height: 320px;
    overflow: auto;
    white-space: pre;
    border-radius: 3px;
    font-family: var(--vscode-editor-font-family);
    font-size: 0.95em;
    line-height: 1.4;
    background: var(--vscode-textCodeBlock-background);
  }
  .diff > span { display: block; padding: 0 8px 0 0; min-width: max-content; }
  .diff .add { background: var(--vscode-diffEditor-insertedLineBackground, rgba(155, 185, 85, 0.2)); }
  .diff .del { background: var(--vscode-diffEditor-removedLineBackground, rgba(255, 0, 0, 0.2)); }
  .diff .hunk { padding-left: 8px; color: var(--vscode-descriptionForeground); }
  .gutter {
    display: inline-block;
    min-width: 3.2em;
    padding-right: 8px;
    text-align: right;
    opacity: 0.5;
    user-select: none;
  }
  .gutter.sign { min-width: 1.4em; padding-right: 6px; }
  .more { margin: 0; padding: 2px 4px; font-size: 0.85em; opacity: 0.7; }
</style>
