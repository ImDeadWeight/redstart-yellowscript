// =============================================================================
// Tests for nest: paths (client-tool placement plan Phase 4): the path picks
// the machine, and the workspace's tools reach the server's files through
// Nest's own tools.
// =============================================================================

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { NO_NEST, nestPath, respell, respellPathLines, routeNestCall, type NestRoutes } from './nest-routing.ts'
import { viewImageTool } from './view-image.ts'

type Call = { name: string; args: Record<string, unknown> }

/** A Nest that records calls and answers from `answers` (by tool name). */
function fakeNest(answers: Record<string, (args: Record<string, unknown>) => { text: string; isError?: boolean }> = {}, extra: Partial<NestRoutes> = {}) {
  const calls: Call[] = []
  const nest: NestRoutes = {
    call: (name, args) => {
      calls.push({ name, args })
      const answer = answers[name]
      if (!answer) return null
      const out = answer(args)
      return Promise.resolve({ text: out.text, isError: out.isError === true })
    },
    ...extra,
  }
  return { nest, calls }
}

const ctx = { workspaceRoots: [] as string[] }
const run = (tool: string, args: unknown, nest: NestRoutes) => routeNestCall(tool, args, ctx, nest)

describe('nestPath', () => {
  it('reads the prefix, any case, and leaves a workspace path alone', () => {
    assert.equal(nestPath('nest:project/b/a.md'), 'project/b/a.md')
    assert.equal(nestPath('NEST:/notes\\a.md'), 'notes/a.md')
    assert.equal(nestPath('nest:'), '')
    assert.equal(nestPath('src/nest:x'), null)
    assert.equal(nestPath('project/b/a.md'), null, 'a bare project/ path is the workspace\'s (U2)')
    assert.equal(nestPath(undefined), null)
  })

  it('respells whole paths only', () => {
    assert.equal(respell('Successfully wrote to notes/a.md', 'notes/a.md'), 'Successfully wrote to nest:notes/a.md')
    assert.equal(respell('see old-notes/a.md', 'notes/a.md'), 'see old-notes/a.md')
    assert.equal(respell('[FILE: notes/a.md]', 'notes/a.md'), '[FILE: nest:notes/a.md]')
    assert.equal(respellPathLines('a/b.md\nc.md\n'), 'nest:a/b.md\nnest:c.md\n')
    assert.equal(respellPathLines('No matches found'), 'No matches found')
  })
})

describe('routeNestCall', () => {
  it('a workspace path is not routed: the local tool runs as before', () => {
    const { nest, calls } = fakeNest({ read_file: () => ({ text: 'x' }) })
    for (const [tool, args] of [
      ['ys_read_file', { path: 'src/a.ts' }],
      ['ys_list_directory', {}],
      ['ys_glob', { pattern: '**/*.ts' }],
      ['ys_grep', { pattern: 'todo' }],
      ['ys_write_file', { path: 'a.md', content: 'x' }],
      ['ys_replace', { path: 'a.md', old_string: 'a', new_string: 'b' }],
      ['ys_delete_file', { path: 'a.md' }],
      ['ys_view_image', { path: 'a.png' }],
      ['ys_move_file', { from: 'a', to: 'b' }],
      ['ys_run_command', { command: 'nest:ls' }],
    ] as const) assert.equal(run(tool, args, nest), null, tool)
    assert.equal(calls.length, 0)
  })

  it('reads, lists and searches route to read_file, list_files and search_files, with the prefix stripped', async () => {
    const { nest, calls } = fakeNest({
      read_file: () => ({ text: 'hello' }),
      list_files: () => ({ text: 'notes.md (1 KB)' }),
      search_files: () => ({ text: 'project/b/notes.md\nproject/b/plan.md' }),
    })
    const read = await run('ys_read_file', { path: 'nest:project/b/notes.md', offset: 4000 }, nest)!
    assert.deepEqual(calls[0], { name: 'read_file', args: { path: 'project/b/notes.md', offset: 4000 } })
    assert.equal(read.isError, false)
    assert.equal(read.summary, 'Read nest:project/b/notes.md (Nest)')

    const listed = await run('ys_list_directory', { path: 'nest:project/b/' }, nest)!
    assert.deepEqual(calls[1], { name: 'list_files', args: { path: 'project/b/' } })
    assert.match(listed.content, /nest:project\/b\/<name>/)
    await run('ys_list_directory', { path: 'nest:' }, nest)
    assert.deepEqual(calls[2], { name: 'list_files', args: {} }, 'nest: alone is the top of the files')

    const found = await run('ys_glob', { pattern: 'nest:project/b/**/*.md' }, nest)!
    assert.deepEqual(calls[3], { name: 'search_files', args: { path: 'project/b', pattern: '**/*.md' } })
    assert.match(found.content, /^nest:project\/b\/notes\.md$/m)
    assert.match(found.content, /^nest:project\/b\/plan\.md$/m)
    await run('ys_glob', { pattern: '*.md', path: 'nest:notes' }, nest)
    assert.deepEqual(calls[4], { name: 'search_files', args: { path: 'notes', pattern: '*.md' } })
  })

  it('writes route to write_file and edit_file, and a delete to delete_file, each through the call (Nest\'s approval)', async () => {
    const { nest, calls } = fakeNest({
      write_file: (a) => ({ text: `Successfully wrote to ${a.path}` }),
      edit_file: () => ({ text: 'diff' }),
      delete_file: () => ({ text: 'The user refused this call, so it was not run.', isError: true }),
    })
    const wrote = await run('ys_write_file', { path: 'nest:notes/a.md', content: '# A' }, nest)!
    assert.deepEqual(calls[0], { name: 'write_file', args: { path: 'notes/a.md', content: '# A' } })
    assert.match(wrote.content, /wrote to nest:notes\/a\.md/)
    assert.equal(wrote.pendingWrite, undefined, 'a server write went to the workspace diff review')

    await run('ys_replace', { path: 'nest:notes/a.md', old_string: 'A', new_string: 'B' }, nest)
    assert.deepEqual(calls[1], { name: 'edit_file', args: { path: 'notes/a.md', edits: [{ oldText: 'A', newText: 'B' }] } })
    const all = await run('ys_replace', { path: 'nest:notes/a.md', old_string: 'A', new_string: 'B', replace_all: true }, nest)!
    assert.equal(all.isError, true)
    assert.equal(calls.length, 2, 'replace_all reached the server')

    const del = await run('ys_delete_file', { path: 'nest:notes/a.md' }, nest)!
    assert.deepEqual(calls[2], { name: 'delete_file', args: { path: 'notes/a.md' } })
    assert.equal(del.isError, true, 'a refused delete read as done')
  })

  it('a write into a missing folder makes it (create_directory), then writes once more', async () => {
    let tries = 0
    const { nest, calls } = fakeNest({
      write_file: () => (++tries === 1 ? { text: "Error: ENOENT: no such file or directory, open 'x'", isError: true } : { text: 'ok' }),
      create_directory: () => ({ text: 'made' }),
    })
    const out = await run('ys_write_file', { path: 'nest:new/dir/a.md', content: 'x' }, nest)!
    assert.deepEqual(calls.map((c) => c.name), ['write_file', 'create_directory', 'write_file'])
    assert.deepEqual(calls[1]!.args, { path: 'new/dir' })
    assert.equal(out.isError, false)
  })

  it('grep and move are refused with what to do instead; no server call', async () => {
    const { nest, calls } = fakeNest({})
    assert.match((await run('ys_grep', { pattern: 'x', path: 'nest:notes' }, nest)!).content, /ys_glob with a nest: path/)
    assert.match((await run('ys_move_file', { from: 'nest:a.md', to: 'a.md' }, nest)!).content, /cannot be moved/)
    assert.equal(calls.length, 0)
  })

  it('says whether the server is missing or only the tool is', async () => {
    const offline = await run('ys_read_file', { path: 'nest:a.md' }, NO_NEST)!
    assert.match(offline.content, /not connected/)
    const { nest } = fakeNest({})
    const missing = await run('ys_read_file', { path: 'nest:a.md' }, nest)!
    assert.match(missing.content, /does not offer read_file/)
  })

  it('an image on the server: view_image, then the linked file fetched and attached', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const fetched: string[] = []
    const { nest, calls } = fakeNest(
      { view_image: (a) => ({ text: `Image ${a.path}\n[file: ${a.path}, image/png, 1 KB]` }) },
      { fetchFile: async (p) => { fetched.push(p); return { bytes: png, contentType: 'image/png' } } },
    )
    const out = await run('ys_view_image', { path: 'nest:photos/a.png' }, nest)!
    assert.deepEqual(calls[0], { name: 'view_image', args: { path: 'photos/a.png' } })
    assert.deepEqual(fetched, ['photos/a.png'])
    assert.equal(out.images?.length, 1)
    assert.match(out.images![0]!, /^data:image\/png;base64,/)
  })
})

describe('ys_view_image (the workspace)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ys-view-image-'))
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
  fs.writeFileSync(path.join(root, 'shot.png'), png)
  fs.writeFileSync(path.join(root, 'fake.png'), 'not a picture')
  fs.writeFileSync(path.join(root, 'notes.md'), '# hi')
  const here = { workspaceRoots: [root] }

  it('returns the picture as a data URL', async () => {
    const out = await viewImageTool.execute({ path: 'shot.png' }, here)
    assert.equal(out.isError, false, out.content)
    assert.match(out.content, /image\/png/)
    assert.deepEqual(out.images, [`data:image/png;base64,${png.toString('base64')}`])
  })

  it('refuses a text file, a file that only claims to be an image, and a missing one', async () => {
    assert.match((await viewImageTool.execute({ path: 'notes.md' }, here)).content, /ys_read_file/)
    assert.match((await viewImageTool.execute({ path: 'fake.png' }, here)).content, /not really an image/)
    assert.match((await viewImageTool.execute({ path: 'gone.png' }, here)).content, /does not exist/)
  })
})
