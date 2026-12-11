// =============================================================================
// Tests for the Phase 3 write tools.
// =============================================================================
// The tools must NEVER write to disk — they only plan a change and return it as
// a `pendingWrite` for approval. These tests prove that, and that the planned
// change matches what Apply would later write. They use a REAL temp directory
// (like the read-file tests) so the workspace guard resolves real paths, plus a
// separate in-memory fs to assert the on-disk content is untouched.

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, before, describe, it } from 'node:test'

import { createEditFileTool, createWriteFileTool, nodeWriteFs } from './write-file.ts'
import type { WriteFs } from './write-file.ts'
import type { ToolContext } from './types.ts'

// A memory mirror used only to assert the disk is untouched by the planning.
function mirror(): { fs: WriteFs; root: string } {
  const store = new Map<string, string>()
  return {
    root: '',
    fs: {
      exists: (p) => store.has(p),
      read: (p) => {
        const found = store.get(p)
        if (found === undefined) throw new Error('ENOENT')
        return found
      },
    },
  }
}

let work: string
let ctx: ToolContext

before(() => {
  work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-write-')))
  ctx = { workspaceRoots: [work] }
})

after(() => {
  fs.rmSync(work, { recursive: true, force: true })
})

describe('ys_edit_file', () => {
  it('returns a pending change, not a disk write', async () => {
    const file = path.join(work, 'foo.ts')
    fs.writeFileSync(file, 'a\nb\nc')
    const tool = createEditFileTool(nodeWriteFs)
    const result = await tool.execute(
      {
        diff: [
          '--- a/foo.ts',
          '+++ b/foo.ts',
          '@@ -2,1 +2,1 @@',
          ' b',
          '-c',
          '+C',
        ].join('\n'),
      },
      ctx,
    )

    assert.equal(result.isError, false)
    assert.ok(result.pendingWrite, 'expected a pendingWrite')
    assert.equal(result.pendingWrite!.changes.length, 1)
    const change = result.pendingWrite!.changes[0]!
    assert.equal(change.absolutePath, file)
    assert.equal(change.before, 'a\nb\nc')
    assert.equal(change.after, 'a\nb\nC')
    // The on-disk content is untouched — the tool never wrote.
    assert.equal(fs.readFileSync(file, 'utf8'), 'a\nb\nc')
  })

  it('rejects a diff whose context drifted from disk', async () => {
    const file = path.join(work, 'drift.ts')
    fs.writeFileSync(file, 'totally different')
    const tool = createEditFileTool(nodeWriteFs)
    const result = await tool.execute(
      {
        diff: ['--- a/drift.ts', '+++ b/drift.ts', '@@ -1,1 +1,1 @@', '-a', '+A'].join('\n'),
      },
      ctx,
    )
    assert.equal(result.isError, true)
    assert.equal(result.pendingWrite, undefined)
  })

  it('refuses an escape path', async () => {
    const tool = createEditFileTool(nodeWriteFs)
    const result = await tool.execute(
      {
        diff: [
          '--- a/../../etc/passwd',
          '+++ b/../../etc/passwd',
          '@@ -1,1 +1,1 @@',
          '-x',
          '+y',
        ].join('\n'),
      },
      ctx,
    )
    assert.equal(result.isError, true)
    assert.equal(result.pendingWrite, undefined)
  })

  it('returns the good file when one of a batch is bad', async () => {
    fs.writeFileSync(path.join(work, 'good.ts'), 'a\nb')
    fs.writeFileSync(path.join(work, 'bad.ts'), 'real')
    const tool = createEditFileTool(nodeWriteFs)
    const result = await tool.execute(
      {
        diff: [
          'diff --git a/good.ts b/good.ts',
          '--- a/good.ts',
          '+++ b/good.ts',
          '@@ -1,1 +1,1 @@',
          '-a',
          '+A',
          'diff --git a/bad.ts b/bad.ts',
          '--- a/bad.ts',
          '+++ b/bad.ts',
          '@@ -1,1 +1,1 @@',
          '-nope',
          '+yep',
        ].join('\n'),
      },
      ctx,
    )
    assert.equal(result.isError, false)
    assert.equal(result.pendingWrite!.changes.length, 1)
    assert.equal(path.basename(result.pendingWrite!.changes[0]!.absolutePath), 'good.ts')
    assert.match(result.content, /rejected/i)
  })
})

describe('ys_write_file', () => {
  it('proposes a new file', async () => {
    const tool = createWriteFileTool(nodeWriteFs)
    const result = await tool.execute({ path: 'new.ts', content: 'hello' }, ctx)
    assert.equal(result.isError, false)
    const change = result.pendingWrite!.changes[0]!
    assert.equal(change.isNew, true)
    assert.equal(change.before, '')
    assert.equal(change.after, 'hello')
    assert.equal(fs.existsSync(path.join(work, 'new.ts')), false)
  })

  it('proposes a replacement of an existing file', async () => {
    const file = path.join(work, 'old.ts')
    fs.writeFileSync(file, 'old content')
    const tool = createWriteFileTool(nodeWriteFs)
    const result = await tool.execute({ path: 'old.ts', content: 'new content' }, ctx)
    assert.equal(result.isError, false)
    const change = result.pendingWrite!.changes[0]!
    assert.equal(change.isNew, false)
    assert.equal(change.before, 'old content')
    assert.equal(change.after, 'new content')
    assert.equal(fs.readFileSync(file, 'utf8'), 'old content')
  })

  it('refuses an escape path', async () => {
    const tool = createWriteFileTool(nodeWriteFs)
    const result = await tool.execute({ path: '../../etc/passwd', content: 'x' }, ctx)
    assert.equal(result.isError, true)
    assert.equal(result.pendingWrite, undefined)
  })

  // overwrite-check.ts: an overwrite is checked against the file it replaces.
  const component = '<script lang="ts">\nimport { a } from "./a";\n</script>\n\n<div>{a}</div>\n'
  const longFile = Array.from({ length: 40 }, (_, i) => `export const v${i} = ${i}`).join('\n') + '\n'

  it('refuses an overwrite that ends cut off, and leaves the file alone', async () => {
    const file = path.join(work, 'Map.svelte')
    fs.writeFileSync(file, component)
    const tool = createWriteFileTool(nodeWriteFs)
    const result = await tool.execute({ path: 'Map.svelte', content: '<script lang="ts">\nimport { a } from "./a";' }, ctx)
    assert.equal(result.isError, true)
    assert.equal(result.pendingWrite, undefined)
    assert.match(result.content, /^Not written: .*<script> block still open.*ys_replace/s)
    assert.equal(fs.readFileSync(file, 'utf8'), component)
  })

  it('refuses a cut-off overwrite even with shrink: true', async () => {
    fs.writeFileSync(path.join(work, 'Map2.svelte'), component)
    const tool = createWriteFileTool(nodeWriteFs)
    const result = await tool.execute({ path: 'Map2.svelte', content: '<script lang="ts">', shrink: true }, ctx)
    assert.equal(result.isError, true)
  })

  it('never checks a new file', async () => {
    const tool = createWriteFileTool(nodeWriteFs)
    const result = await tool.execute({ path: 'Fresh.svelte', content: '<script lang="ts">' }, ctx)
    assert.equal(result.isError, false)
  })

  it('refuses a big shrink unless the call says shrink: true', async () => {
    fs.writeFileSync(path.join(work, 'long.ts'), longFile)
    const tool = createWriteFileTool(nodeWriteFs)
    const short = 'export const v0 = 0\n'
    const refused = await tool.execute({ path: 'long.ts', content: short }, ctx)
    assert.equal(refused.isError, true)
    assert.match(refused.content, /40 lines with 1\b.*"shrink": true/s)

    const meant = await tool.execute({ path: 'long.ts', content: short, shrink: true }, ctx)
    assert.equal(meant.isError, false)
    assert.equal(meant.pendingWrite!.changes[0]!.warning, 'Replaces 40 lines with 1.')
  })

  it('notes an overwrite that was really an edit', async () => {
    fs.writeFileSync(path.join(work, 'edit.ts'), longFile)
    const tool = createWriteFileTool(nodeWriteFs)
    const result = await tool.execute({ path: 'edit.ts', content: longFile.replace('v3 = 3', 'v3 = 33') }, ctx)
    assert.equal(result.isError, false)
    assert.match(result.content, /39 of its 40 non-blank lines were unchanged: next time, ys_replace/)
    assert.equal(result.pendingWrite!.changes[0]!.warning, undefined)
  })
})

void mirror
