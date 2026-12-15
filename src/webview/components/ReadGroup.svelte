<script lang="ts">
  // A run of reads, searches and listings as one rail row ("Read 4 files,
  // 2 searches"), opening to the calls themselves.
  import type { ToolCardView } from '../../chat/protocol.ts'
  import Icon from './Icon.svelte'
  import ToolCard from './ToolCard.svelte'

  let { label, preview, cards }: { label: string; preview: string; cards: ToolCardView[] } = $props()
  let open = $state(false)
</script>

<div class="group">
  <button type="button" class="head" aria-expanded={open} onclick={() => (open = !open)}>
    <span class="label">{label}</span>
    {#if preview}<span class="preview" title={preview}>{preview}</span>{/if}
    <Icon name={open ? 'chevron-up' : 'chevron-down'} size={12} />
  </button>
  {#if open}
    <div class="calls">
      {#each cards as card (card.callId)}<ToolCard {card} />{/each}
    </div>
  {/if}
</div>

<style>
  .group { font-size: 0.88em; }
  .head {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 2px 6px;
    font: inherit;
    color: inherit;
    text-align: left;
    background: none;
    border: none;
    border-radius: 3px;
    cursor: pointer;
  }
  .head:hover { background: var(--vscode-toolbar-hoverBackground); }
  .label { font-weight: 600; white-space: nowrap; }
  .preview {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    opacity: 0.6;
    font-family: var(--vscode-editor-font-family);
  }
  .calls {
    display: flex;
    flex-direction: column;
    gap: 1px;
    margin: 1px 0 2px 6px;
    padding-left: 6px;
    border-left: 1px dashed var(--ys-card-border);
    /* The calls inherit the group's size; ToolCard sets its own again. */
    font-size: calc(1em / 0.88);
  }
</style>
