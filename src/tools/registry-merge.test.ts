// =============================================================================
// Tests for mergeNestTools — the Phase 4.3 tool-set merge (HANDOFF 4.3).
// =============================================================================
// Proves:
//  - ys_* locals and Nest tools coexist in the merged payload
//  - a Nest tool whose name starts with ys_ is rejected (collision guard)
//  - a Nest tool whose name matches a local tool is rejected
//  - executing a Nest tool delegates to the host's execute callback
// =============================================================================

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { createToolRegistry } from './registry.ts'
import { SHADOWED_NEST_TOOLS, mergeNestTools, withoutShadowedResults, type NestToolRef } from './registry.ts'

const local = createToolRegistry({
  ripgrepPath: null,
  diagnostics: () => [],
  editorState: () => ({ openFiles: [], activeFile: null, languageId: null, isDirty: false, cursor: null, selection: null }),
})

function nestTool(name: string, execute?: NestToolRef['execute']): NestToolRef {
  return {
    name,
    description: `Nest tool ${name}`,
    inputSchema: { type: 'object', properties: {}, required: [] },
    execute: execute ?? (() => Promise.resolve(`result of ${name}`)),
  }
}

describe('mergeNestTools', () => {
  it('coexists with local ys_* tools in the merged payload', () => {
    const merged = mergeNestTools(local, [nestTool('read_document'), nestTool('postgres_query')])
    const names = merged.names
    assert.ok(names.includes('ys_read_file'), 'local ys_read_file should survive')
    assert.ok(names.includes('read_document'), 'Nest read_document should be present')
    assert.ok(names.includes('postgres_query'), 'Nest postgres_query should be present')
  })

  it('rejects a Nest tool whose name starts with ys_ (same guard as local collision)', () => {
    // ys_ is the local-only namespace. A Nest tool leaking into it is the
    // exact collision the disjointness check exists to prevent — the prefix
    // guard IS the collision guard, since all local names begin with ys_.
    assert.throws(
      () => mergeNestTools(local, [nestTool('ys_read_file')]),
      /collides with the ys_ prefix/,
    )
  })

  it('rejects a duplicate Nest tool name within the same merge set', () => {
    assert.throws(
      () => mergeNestTools(local, [nestTool('read_document'), nestTool('read_document')]),
      /duplicates an existing tool name/,
    )
  })

  it('delegates execution of a Nest tool to the host callback', async () => {
    const merged = mergeNestTools(local, [nestTool('postgres_query', () => Promise.resolve('42 rows'))])
    const result = await merged.execute('postgres_query', '{"query":"SELECT 1"}', { workspaceRoots: [] })
    assert.equal(result.isError, false)
    assert.equal(result.content, '42 rows')
    assert.equal(result.summary, 'postgres_query (ran on Nest)')
  })

  it('reports unknown tools with the full merged name list', async () => {
    const merged = mergeNestTools(local, [nestTool('read_document')])
    const result = await merged.execute('nonexistent_tool', '{}', { workspaceRoots: [] })
    assert.equal(result.isError, true)
    assert.ok(result.content.includes('ys_read_file'), 'should name locals')
    assert.ok(result.content.includes('read_document'), 'should name nest tools')
  })

  it('re-running merge with a different Nest set replaces the Nest tools', () => {
    const first = mergeNestTools(local, [nestTool('read_document')])
    assert.ok(first.names.includes('read_document'))
    assert.equal(first.names.includes('postgres_query'), false)

    const second = mergeNestTools(local, [nestTool('postgres_query')])
    assert.ok(second.names.includes('postgres_query'))
    // Local tools are always present.
    assert.ok(second.names.includes('ys_read_file'))
  })

  it('preserves local tools untouched when merging zero Nest tools', () => {
    const merged = mergeNestTools(local, [])
    assert.deepEqual(merged.names, local.names)
  })

  it('hands the caller context through, to Nest tools and local ones alike', async () => {
    let seen: unknown = null
    const merged = mergeNestTools(local, [
      nestTool('postgres_query', (_args, context) => {
        seen = context.conversationId
        return Promise.resolve('ok')
      }),
    ])
    await merged.execute('postgres_query', '{}', { workspaceRoots: [], conversationId: 'conv_1' })
    assert.equal(seen, 'conv_1')
  })

  it("leaves out Nest's file tools: the workspace's own do those jobs, in the right place", () => {
    // Nest's file tools since unified files (2026-12-04), view_image aside.
    const nestFiles = ['read_file', 'list_files', 'search_files', 'write_file', 'edit_file', 'create_directory', 'delete_file']
    const merged = mergeNestTools(local, [...nestFiles, 'view_image', 'web_search'].map((n) => nestTool(n)))
    for (const n of nestFiles) assert.ok(!merged.names.includes(n), `${n} reached the model`)
    assert.ok(merged.names.includes('web_search'), 'other Nest tools stay')
    assert.ok(merged.names.includes('view_image'), 'view_image has no ys_ tool yet, so it stays')
    assert.deepEqual(Object.keys(SHADOWED_NEST_TOOLS).sort(), [...nestFiles].sort(), 'the table names tools Nest no longer serves, or misses one')
    for (const local of Object.values(SHADOWED_NEST_TOOLS)) {
      assert.match(local, /^ys_/)
      const name = local.split(' ')[0] ?? local
      assert.ok(merged.names.includes(name), `${name} is not a local tool`)
    }
  })

  it('answers a call_tool that reaches a shadowed tool with the local one, without calling the Nest', async () => {
    let called = 0
    const merged = mergeNestTools(local, [nestTool('call_tool', async () => { called++; return 'ran' })])
    const result = await merged.execute('call_tool', JSON.stringify({ name: 'read_file', arguments: { path: 'a.txt' } }), { workspaceRoots: [] })
    assert.equal(result.isError, true)
    assert.match(result.content, /read_file works on the Nest's own folders.*Use ys_read_file instead/)
    assert.equal(called, 0)
    const listed = await merged.execute('call_tool', JSON.stringify({ name: 'list_files', arguments: { path: 'project' } }), { workspaceRoots: [] })
    assert.match(listed.content, /Use ys_list_directory instead/)
    assert.equal(called, 0)
    const other = await merged.execute('call_tool', JSON.stringify({ name: 'web_search', arguments: {} }), { workspaceRoots: [] })
    assert.equal(other.content, 'ran')
  })

  it('takes shadowed tools out of search_tools results, and says which local tool does the job', async () => {
    const reply = {
      match: 'close',
      howToCall: 'call_tool({"name": <name>, "arguments": {...}})',
      tools: [{ name: 'search_files', inputSchema: {} }, { name: 'git_log', inputSchema: {} }],
    }
    const merged = mergeNestTools(local, [nestTool('search_tools', async () => JSON.stringify(reply))])
    const result = await merged.execute('search_tools', JSON.stringify({ query: 'find a file' }), { workspaceRoots: [] })
    const got = JSON.parse(result.content)
    assert.deepEqual(got.tools.map((t: { name: string }) => t.name), ['git_log'])
    assert.match(got.note, /search_files → ys_glob/)
    assert.equal(got.howToCall, reply.howToCall, 'the rest of the reply changed')
  })

  it('filters the categories listing too, and leaves a reply without shadowed tools as it was', () => {
    const cats = JSON.stringify({ match: 'categories', note: 'Nothing matched.', categories: [
      { category: 'files', tools: ['delete_file', 'write_file'] },
      { category: 'git', tools: ['git_log', 'git_status'] },
    ] })
    const got = JSON.parse(withoutShadowedResults(cats))
    assert.deepEqual(got.categories, [{ category: 'git', tools: ['git_log', 'git_status'] }], 'an emptied category stayed, or a shadowed name did')
    assert.match(got.note, /^Nothing matched\. Left out: .*delete_file → ys_delete_file/)
    const clean = JSON.stringify({ match: 'exact', tools: [{ name: 'git_log' }] })
    assert.equal(withoutShadowedResults(clean), clean)
    assert.equal(withoutShadowedResults('No tools on this server match.'), 'No tools on this server match.')
  })
})
