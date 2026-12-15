import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { editView, lineDiff, parsePatch } from './edit-view.ts'

const kinds = (lines: { kind: string; text: string }[]) => lines.map((l) => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : l.kind === 'hunk' ? '@' : ' '}${l.text}`)

describe('lineDiff', () => {
  test('keeps shared lines as context and marks the change', () => {
    assert.deepEqual(kinds(lineDiff(['a', 'b', 'c'], ['a', 'B', 'c'])), [' a', '-b', '+B', ' c'])
  })

  test('an insertion in the middle', () => {
    assert.deepEqual(kinds(lineDiff(['a', 'c'], ['a', 'b', 'c'])), [' a', '+b', ' c'])
  })

  test('finds common lines inside a changed middle', () => {
    assert.deepEqual(kinds(lineDiff(['x', 'keep', 'y'], ['X', 'keep', 'Y'])), ['-x', '+X', ' keep', '-y', '+Y'])
  })

  test('empty sides', () => {
    assert.deepEqual(kinds(lineDiff([], ['a'])), ['+a'])
    assert.deepEqual(kinds(lineDiff(['a'], [])), ['-a'])
  })
})

describe('editView', () => {
  test('ys_replace: a diff of old_string against new_string, with counts', () => {
    const v = editView({
      name: 'ys_replace',
      arguments: JSON.stringify({ path: 'src/a.ts', old_string: 'const a = 1\nconst b = 2\n', new_string: 'const a = 1\nconst b = 3\nconst c = 4\n' }),
      summary: 'ys_replace — src/a.ts (pending approval) — applied',
    })!
    assert.equal(v.outcome, 'applied')
    assert.equal(v.everyOccurrence, false)
    assert.equal(v.files.length, 1)
    const f = v.files[0]!
    assert.equal(f.path, 'src/a.ts')
    assert.equal(f.change, 'edit')
    assert.equal(f.added, 2)
    assert.equal(f.removed, 1)
    assert.deepEqual(kinds(f.lines), [' const a = 1', '-const b = 2', '+const b = 3', '+const c = 4'])
  })

  test('ys_replace: replace_all and a rejected review', () => {
    const v = editView({
      name: 'ys_replace',
      arguments: JSON.stringify({ path: 'a', old_string: 'x', new_string: 'y', replace_all: true }),
      summary: 'ys_replace — a (pending approval) — rejected',
    })!
    assert.equal(v.outcome, 'rejected')
    assert.equal(v.everyOccurrence, true)
  })

  test('ys_write_file: numbered content, create or overwrite from the summary', () => {
    const created = editView({
      name: 'ys_write_file',
      arguments: JSON.stringify({ path: 'n.txt', content: 'one\ntwo\n' }),
      summary: 'ys_write_file — create (pending approval)',
    })!
    assert.equal(created.outcome, null)
    assert.equal(created.files[0]!.change, 'create')
    assert.deepEqual(created.files[0]!.lines, [
      { kind: 'add', text: 'one', n: 1 },
      { kind: 'add', text: 'two', n: 2 },
    ])
    const replaced = editView({
      name: 'ys_write_file',
      arguments: JSON.stringify({ path: 'n.txt', content: 'x' }),
      summary: 'ys_write_file — replace (pending approval) — applied',
    })!
    assert.equal(replaced.files[0]!.change, 'overwrite')
    assert.equal(replaced.outcome, 'applied')
  })

  test('ys_edit_file: the unified diff it carries, per file', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 123..456 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      ' keep',
      '-old',
      '+new',
      '--- /dev/null',
      '+++ b/src/b.ts',
      '@@ -0,0 +1 @@',
      '+hello',
      '\\ No newline at end of file',
    ].join('\n')
    const v = editView({ name: 'ys_edit_file', arguments: JSON.stringify({ diff }) })!
    assert.equal(v.files.length, 2)
    assert.equal(v.files[0]!.path, 'src/a.ts')
    assert.equal(v.files[0]!.change, 'edit')
    assert.deepEqual(kinds(v.files[0]!.lines), ['@@@ -1,2 +1,2 @@', ' keep', '-old', '+new'])
    assert.equal(v.files[1]!.path, 'src/b.ts')
    assert.equal(v.files[1]!.change, 'create')
    assert.equal(v.files[1]!.added, 1)
  })

  test('not an edit tool, or arguments not whole yet: null, so the raw view stays', () => {
    assert.equal(editView({ name: 'ys_read_file', arguments: '{"path":"a"}' }), null)
    assert.equal(editView({ name: 'ys_replace', arguments: '{"path":"a","old_str' }), null)
    assert.equal(editView({ name: 'ys_replace', arguments: '{"path":"a"}' }), null)
    assert.equal(editView({ name: 'ys_edit_file', arguments: '{"diff":"not a diff"}' }), null)
  })
})

describe('parsePatch', () => {
  test('headers without a diff --git line', () => {
    const files = parsePatch('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n')
    assert.equal(files.length, 1)
    assert.equal(files[0]!.path, 'x')
    assert.equal(files[0]!.added, 1)
    assert.equal(files[0]!.removed, 1)
  })
})
