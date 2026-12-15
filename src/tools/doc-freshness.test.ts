// =============================================================================
// Tests for the stale-doc note on .yellowscript docs (doc-freshness.ts).
// =============================================================================

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, describe, test } from 'node:test'

import { isKeptDoc, namedPaths, staleDocNote } from './doc-freshness.ts'
import { createReadFileTool } from './read-file.ts'

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-docs-')))
const reference = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-ref-')))
after(() => {
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(reference, { recursive: true, force: true })
})

const write = (file: string, text: string, mtime: Date) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  fs.utimesSync(file, mtime, mtime)
}
const t0 = new Date('2026-12-10T10:00:00Z')
const t1 = new Date('2026-12-12T10:00:00Z')
const t2 = new Date('2026-12-14T10:00:00Z')

describe('namedPaths', () => {
  test('source paths, in backticks or not, without :line; not URLs', () => {
    const text = 'See `app/src/lib/api.ts:42` and src\\routes\\+page.svelte, also https://x.dev/a.ts and app/src/lib/api.ts again.'
    assert.deepEqual(namedPaths(text), ['app/src/lib/api.ts', 'src/routes/+page.svelte'])
  })
  test('only markdown under .yellowscript', () => {
    assert.ok(isKeptDoc(path.join(root, '.yellowscript', 'docs', 'gateway.md')))
    assert.ok(isKeptDoc(path.join(root, '.yellowscript', 'NOTES.md')))
    assert.equal(isKeptDoc(path.join(root, 'README.md')), false)
    assert.equal(isKeptDoc(path.join(root, '.yellowscript', 'plan.json')), false)
  })
})

describe('staleDocNote', () => {
  test('names the files changed after the doc, from the workspace, a project folder and a read root', async () => {
    write(path.join(root, 'app', 'src', 'lib', 'api.ts'), 'x', t2)
    write(path.join(root, 'app', 'src', 'lib', 'same.ts'), 'x', t0)
    write(path.join(reference, 'daemon', 'routes', 'notebook.rs'), 'x', t2)
    const doc = path.join(root, '.yellowscript', 'docs', 'gateway.md')
    const text = 'GET /notebook/:page returns { page } (daemon/routes/notebook.rs). Client: src/lib/api.ts, src/lib/same.ts, gone.ts'
    write(doc, text, t1)
    const note = await staleDocNote(doc, text, t1.getTime(), [root, reference])
    assert.ok(note)
    assert.match(note!, /Possibly stale: 2 file\(s\)/)
    assert.match(note!, /src\/lib\/api\.ts/)
    assert.match(note!, /daemon\/routes\/notebook\.rs/)
    assert.doesNotMatch(note!, /same\.ts|gone\.ts/)

    // The doc corrected (written again): nothing to re-check.
    assert.equal(await staleDocNote(doc, text, t2.getTime() + 5_000, [root, reference]), null)
    // Not a kept doc: never checked.
    assert.equal(await staleDocNote(path.join(root, 'README.md'), text, t1.getTime(), [root]), null)
  })

  test('a ../ name is not followed out of the root', async () => {
    write(path.join(path.dirname(root), 'outside-file.ts'), 'x', t2)
    const doc = path.join(root, '.yellowscript', 'x.md')
    assert.equal(await staleDocNote(doc, `../outside-file.ts`, t0.getTime(), [root]), null)
    fs.rmSync(path.join(path.dirname(root), 'outside-file.ts'), { force: true })
  })

  test('ys_read_file appends the note to the doc it reads', async () => {
    write(path.join(root, 'app', 'src', 'lib', 'api.ts'), 'x', t2)
    const doc = path.join(root, '.yellowscript', 'docs', 'client.md')
    write(doc, '# Client\nfetchPage is in src/lib/api.ts\n', t1)
    const result = await createReadFileTool().execute({ path: '.yellowscript/docs/client.md' }, { workspaceRoots: [root] })
    assert.match(result.content, /fetchPage is in src\/lib\/api\.ts[\s\S]*Possibly stale: 1 file/)
  })
})
