import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { groupLabel, groupPreview, railItems } from './tool-groups.ts'

type Status = 'running' | 'done' | 'error'
const card = (name: string, args: object = {}, status: Status = 'done') => ({ name, arguments: JSON.stringify(args), status })

describe('railItems', () => {
  test('a run of reads folds into one group; an edit keeps its own row', () => {
    const cards = new Map([
      ['a', card('ys_read_file', { path: 'src/a.ts' })],
      ['b', card('ys_grep', { pattern: 'foo' })],
      ['c', card('ys_replace', { path: 'src/a.ts' })],
      ['d', card('ys_read_file', { path: 'src/b.ts' })],
    ])
    const items = railItems(['a', 'b', 'c', 'd'], cards)
    assert.deepEqual(items, [
      { kind: 'group', ids: ['a', 'b'], label: 'Read 1 file, 1 search', preview: 'a.ts, "foo"', key: 'g-a' },
      { kind: 'call', id: 'c' },
      { kind: 'call', id: 'd' },
    ])
  })

  test('failed and running reads break the run and stay visible', () => {
    const cards = new Map([
      ['a', card('ys_read_file', { path: 'x' })],
      ['b', card('ys_read_file', { path: 'y' }, 'error')],
      ['c', card('ys_read_file', { path: 'z' })],
      ['d', card('ys_read_file', { path: 'w' }, 'running')],
    ])
    assert.deepEqual(railItems(['a', 'b', 'c', 'd'], cards).map((i) => i.kind), ['call', 'call', 'call', 'call'])
  })

  test('an unknown call id keeps a row', () => {
    assert.deepEqual(railItems(['gone'], new Map()), [{ kind: 'call', id: 'gone' }])
  })
})

describe('groupLabel', () => {
  test('counts by kind, in a fixed order', () => {
    const label = groupLabel([
      { name: 'ys_list_directory' },
      { name: 'ys_read_file' },
      { name: 'ys_read_file' },
      { name: 'ys_glob' },
      { name: 'ys_grep' },
    ])
    assert.equal(label, 'Read 2 files, 2 searches, listed 1 folder')
  })
})

describe('groupPreview', () => {
  test('file names, quoted patterns, no repeats, a count past the limit', () => {
    const calls = ['a.ts', 'b.ts', 'a.ts', 'c.ts', 'd.ts', 'e.ts'].map((p) => card('ys_read_file', { path: `src/${p}` }))
    assert.equal(groupPreview(calls), 'a.ts, b.ts, c.ts, d.ts, +1')
    assert.equal(groupPreview([card('ys_grep', { pattern: 'x', path: 'src' })]), '"x"')
  })
})
