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
import { mergeNestTools, type NestToolRef } from './registry.ts'
import { JOB_META_KEY, YS_TOOL_JOBS } from './nest-routing.ts'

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

  // Nest's file tools since unified files, with the job each declares on
  // tools/list (Nest tools-definitions.mjs TOOL_JOBS).
  const NEST_JOBS: Record<string, string> = {
    read_file: 'file.read', list_files: 'file.list', search_files: 'file.search', write_file: 'file.write',
    edit_file: 'file.edit', create_directory: 'file.mkdir', delete_file: 'file.delete', view_image: 'image.view',
    run_python: 'code.run',
  }
  const withJob = (name: string): NestToolRef => ({ ...nestTool(name), meta: { [JOB_META_KEY]: NEST_JOBS[name] } })

  it("leaves out every Nest tool whose declared job a workspace tool does, by the job, not a table of names", () => {
    const merged = mergeNestTools(local, [...Object.keys(NEST_JOBS).map(withJob), nestTool('web_search')])
    for (const n of Object.keys(NEST_JOBS)) assert.ok(!merged.names.includes(n), `${n} reached the model`)
    assert.ok(merged.names.includes('web_search'), 'other Nest tools stay')
    assert.ok(merged.names.includes('ys_view_image'), 'the workspace now has its own image tool')
    // A Nest tool with no job is never left out, whatever its name.
    assert.ok(mergeNestTools(local, [nestTool('read_file')]).names.includes('read_file'), 'a name alone hid a tool')
  })

  it('keeps a Nest tool whose job no workspace tool here does (one withheld)', () => {
    const withoutImages = createToolRegistry({
      ripgrepPath: null,
      diagnostics: () => [],
      editorState: () => ({ openFiles: [], activeFile: null, languageId: null, isDirty: false, cursor: null, selection: null }),
      withhold: ['ys_view_image'],
    })
    const merged = mergeNestTools(withoutImages, [withJob('view_image'), withJob('read_file')])
    assert.ok(merged.names.includes('view_image'), 'view_image hidden with no ys_ tool for its job')
    assert.ok(!merged.names.includes('read_file'))
  })

  it('keeps run_python when ys_run_script is withheld: its sandbox is then the only runner', () => {
    const noScripts = createToolRegistry({
      ripgrepPath: null,
      diagnostics: () => [],
      editorState: () => ({ openFiles: [], activeFile: null, languageId: null, isDirty: false, cursor: null, selection: null }),
      withhold: ['ys_run_script'],
    })
    assert.ok(mergeNestTools(noScripts, [withJob('run_python')]).names.includes('run_python'))
    assert.ok(!mergeNestTools(local, [withJob('run_python')]).names.includes('run_python'))
  })

  it("declares the jobs Nest's registry declares for Yellowscript, for tools that exist here", () => {
    for (const [name, jobs] of Object.entries(YS_TOOL_JOBS)) {
      assert.ok(local.names.includes(name) || local.hidden.some((t) => t.definition.name === name), `${name} is not a local tool`)
      for (const job of jobs) assert.ok(Object.values(NEST_JOBS).includes(job), `${name} declares ${job}, a job Nest has no tool for`)
    }
  })

  it('passes call_tool and search_tools through: Nest answers a hidden target itself, for this declared session', async () => {
    let seen: unknown = null
    const merged = mergeNestTools(local, [nestTool('call_tool', async (args) => { seen = args; return 'Not run: read_file is not available in this app.' })])
    const result = await merged.execute('call_tool', JSON.stringify({ name: 'read_file', arguments: { path: 'a.txt' } }), { workspaceRoots: [] })
    assert.deepEqual(seen, { name: 'read_file', arguments: { path: 'a.txt' } })
    assert.match(result.content, /Not run: read_file/)
  })

  it("routes a nest: path through the merged Nest tool, even one left out of the model's view", async () => {
    const calls: Array<{ name: string; args: unknown }> = []
    const ref = (name: string): NestToolRef => ({
      ...withJob(name),
      execute: async () => 'unused',
      call: async (args) => { calls.push({ name, args }); return { text: `${name} ok: project/b/notes.md`, isError: false } },
    })
    const merged = mergeNestTools(local, [ref('read_file'), ref('list_files')])
    const read = await merged.execute('ys_read_file', JSON.stringify({ path: 'nest:project/b/notes.md' }), { workspaceRoots: [] })
    assert.equal(read.isError, false)
    assert.deepEqual(calls[0], { name: 'read_file', args: { path: 'project/b/notes.md' } })
    assert.match(read.content, /^\(On the Redstart server\.\)/)
    assert.match(read.content, /read_file ok: nest:project\/b\/notes\.md/, 'the path did not come back with the prefix')
    // Without Nest, a nest: path says so, and never reads the workspace.
    const alone = await local.execute('ys_read_file', JSON.stringify({ path: 'nest:project/b/notes.md' }), { workspaceRoots: [] })
    assert.equal(alone.isError, true)
    assert.match(alone.content, /not connected/)
  })
})
