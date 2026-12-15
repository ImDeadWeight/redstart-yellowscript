// A run of look-around calls (reads, searches, listings) as one rail row:
// "Read 4 files, 2 searches". Calls that change something, fail, or are
// still running keep a row of their own, so nothing that matters folds away.

export const READ_ONLY_TOOLS: ReadonlyMap<string, 'read' | 'search' | 'list' | 'fetch' | 'check'> = new Map([
  ['ys_read_file', 'read'],
  ['ys_outline', 'read'],
  ['ys_view_image', 'read'],
  ['read_file', 'read'],
  ['artifact_read', 'read'],
  ['notebook_read', 'read'],
  ['ys_grep', 'search'],
  ['ys_glob', 'search'],
  ['ys_find_symbol', 'search'],
  ['ys_references', 'search'],
  ['search_files', 'search'],
  ['web_search', 'search'],
  ['ys_list_directory', 'list'],
  ['list_files', 'list'],
  ['web_fetch', 'fetch'],
  ['ys_diagnostics', 'check'],
  ['ys_editor_context', 'check'],
])

export type RailItem =
  | { kind: 'call'; id: string }
  | { kind: 'group'; ids: string[]; label: string; preview: string; key: string }

interface CallInfo {
  name: string
  arguments: string
  status: 'running' | 'done' | 'error'
}

/** Fewer than this many in a row stay as single rows. */
const GROUP_AT = 2

/** A tool block's calls as rail rows, read-only runs folded into one. */
export function railItems(callIds: readonly string[], cards: ReadonlyMap<string, CallInfo>): RailItem[] {
  const items: RailItem[] = []
  let run: string[] = []
  const flush = () => {
    if (run.length >= GROUP_AT) {
      const calls = run.map((id) => cards.get(id)!)
      items.push({ kind: 'group', ids: run, label: groupLabel(calls), preview: groupPreview(calls), key: `g-${run[0]}` })
    } else {
      for (const id of run) items.push({ kind: 'call', id })
    }
    run = []
  }
  for (const id of callIds) {
    const card = cards.get(id)
    if (card && card.status === 'done' && READ_ONLY_TOOLS.has(card.name)) {
      run.push(id)
    } else {
      flush()
      items.push({ kind: 'call', id })
    }
  }
  flush()
  return items
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** "Read 4 files, 2 searches, listed 1 folder". */
export function groupLabel(calls: readonly { name: string }[]): string {
  const count = { read: 0, search: 0, list: 0, fetch: 0, check: 0 }
  for (const c of calls) count[READ_ONLY_TOOLS.get(c.name) ?? 'check']++
  const parts = [
    count.read ? `read ${plural(count.read, 'file', 'files')}` : '',
    count.search ? plural(count.search, 'search', 'searches') : '',
    count.list ? `listed ${plural(count.list, 'folder', 'folders')}` : '',
    count.fetch ? `fetched ${plural(count.fetch, 'page', 'pages')}` : '',
    count.check ? plural(count.check, 'check', 'checks') : '',
  ].filter(Boolean)
  const text = parts.join(', ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** What the run looked at, briefly: file names and search patterns. */
export function groupPreview(calls: readonly { name: string; arguments: string }[], max = 4): string {
  const seen: string[] = []
  for (const c of calls) {
    let args: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(c.arguments || '{}')
      if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>
    } catch {
      continue
    }
    const pick = ['pattern', 'query', 'symbol', 'path', 'url'].map((k) => args[k]).find((v) => typeof v === 'string' && v !== '')
    if (typeof pick !== 'string') continue
    const kind = READ_ONLY_TOOLS.get(c.name)
    const shown = kind === 'search' && pick !== args.path ? `"${pick}"` : (pick.split(/[\\/]/).filter(Boolean).pop() ?? pick)
    if (!seen.includes(shown)) seen.push(shown)
  }
  const more = seen.length > max ? `, +${seen.length - max}` : ''
  return seen.slice(0, max).join(', ') + more
}
