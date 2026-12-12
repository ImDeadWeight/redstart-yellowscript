// =============================================================================
// Tests for the whole-file overwrite checks (overwrite-check.ts).
// =============================================================================
// The headline case is the 2026-12-08 one: a Svelte component replaced by its
// opening <script> and three imports. The component here is a stand-in with
// the same shape, not the user's file.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { cutOffProblem, isBigShrink, linesOf, shrinkWarning, unchangedNote } from './overwrite-check.ts'

const COMPONENT = `<script lang="ts">
// Interactive map: zone rectangles and board markers.
import { zones, boardInfo } from '#lib/data/zones';
import { game } from '#lib/game/store.svelte';

let { onRoll }: { onRoll: (board: string) => void } = $props();
const owner = (id: string) => game.state?.zones[id] ?? null;
</script>

<div class="map">
  {#each zones as zone (zone.id)}
    <button class="zone" style="left: {zone.rect.x}%; top: {zone.rect.y}%" onclick={() => game.deposit(zone.id)}>
      {zone.name}
    </button>
  {/each}
  {#if game.isCaptain}
    {#each Object.entries(boardInfo) as [name, info]}
      <button class="marker" onclick={() => onRoll(name)}>{info.label}</button>
    {/each}
  {/if}
</div>

<style>
  .map { position: relative; }
  .zone { position: absolute; }
</style>
`

const STUB = `<script lang="ts">
// Interactive map: zone rectangles and board markers.
import { zones, boardInfo } from '#lib/data/zones';
import { game } from '#lib/game/store.svelte';`

describe('cutOffProblem', () => {
  it('refuses a component cut off after its imports (the 2026-12-08 case)', () => {
    assert.match(cutOffProblem('src/ZoneMap.svelte', COMPONENT, STUB) ?? '', /<script> block/)
  })

  it('passes the whole component', () => {
    assert.equal(cutOffProblem('src/ZoneMap.svelte', COMPONENT, COMPONENT.replace('position: relative', 'display: block')), null)
  })

  it('finds an unclosed Svelte block and a tag left open', () => {
    const cut = COMPONENT.slice(0, COMPONENT.indexOf('{/if}'))
    assert.match(cutOffProblem('a.svelte', COMPONENT, cut) ?? '', /\{#if\} block/)
    assert.match(cutOffProblem('a.svelte', COMPONENT, '<div>\n  <button class="') ?? '', /a tag/)
  })

  it('refuses TypeScript cut off inside a function', () => {
    const before = 'export function a(x: number) {\n  return [x, { y: x }]\n}\n'
    const after = 'export function a(x: number) {\n  return [x, { y: x'
    assert.match(cutOffProblem('a.ts', before, after) ?? '', /3 brackets, the outermost '\{' on line 1/)
  })

  it('ignores brackets in strings, comments, templates and regex escapes', () => {
    const text = [
      "const a = '(' + \"[\" // {",
      '/* ( [ { */',
      'const t = `${a} (`',
      'const r = /\\(/',
      "const s = 'it\\'s {'",
      '',
    ].join('\n')
    assert.equal(cutOffProblem('a.ts', text, text + 'export {}\n'), null)
  })

  it('steps over regex literals holding quotes and brackets, not divisions', () => {
    // A quote inside a regex is not a string (a CSV helper, 2026-12-08).
    const csv = [
      'function field(v: string): string {',
      '  return /[",\\n\\r]/.test(v) ? `"${v.replace(/"/g, \'""\')}"` : v;',
      '}',
      'const half = total / 2 / count;',
      'const parts = s.split(/[(]/);',
      '',
    ].join('\n')
    assert.equal(cutOffProblem('a.ts', csv, csv + 'export const n = (a) / (b);\n'), null)
    assert.match(cutOffProblem('a.ts', csv, csv + 'export function g() {\n') ?? '', /'\{' on line 6/)
  })

  it('reads JSON, and CSS without line comments', () => {
    assert.match(cutOffProblem('a.json', '{"a": [1]}\n', '{"a": [1') ?? '', /2 brackets/)
    const css = '.a { background: url(http://x/y.png); }\n'
    assert.equal(cutOffProblem('a.css', css, css + '.b { color: red; }\n'), null)
    assert.match(cutOffProblem('a.css', css, '.a { color: red;') ?? '', /'\{' on line 1/)
  })

  it('never blocks when the old file already failed the check', () => {
    const unbalanced = 'const a = [1, 2\n'
    assert.equal(cutOffProblem('a.ts', unbalanced, 'const a = [1, 2, 3\n'), null)
    assert.equal(cutOffProblem('a.svelte', STUB, STUB + '\nlet x = 1;'), null)
  })

  it('says nothing for a closer it cannot match, or a language it has no check for', () => {
    // A division it took for a regex would leave brackets wrong: an extra `)`.
    assert.equal(cutOffProblem('a.ts', 'const a = 1\n', 'const r = x\n)\n'), null)
    assert.equal(cutOffProblem('notes.md', '# Title\n\nText.\n', '# Title\n\n(unfinished'), null)
    assert.equal(cutOffProblem('Makefile', 'all:\n\techo hi\n', 'all: ('), null)
  })

  it('handles CRLF files', () => {
    const before = 'function a() {\r\n  return 1\r\n}\r\n'
    assert.equal(cutOffProblem('a.js', before, before.replace('1', '2')), null)
    assert.match(cutOffProblem('a.js', before, 'function a() {\r\n  return 1\r\n') ?? '', /line 1/)
  })
})

describe('isBigShrink', () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n'

  it('flags a 40+ line file going below half', () => {
    assert.deepEqual(isBigShrink(lines(40), lines(19)), { from: 40, to: 19 })
  })

  it('lets exactly half, smaller files, and growth through', () => {
    assert.equal(isBigShrink(lines(40), lines(20)), null)
    assert.equal(isBigShrink(lines(39), lines(1)), null)
    assert.equal(isBigShrink(lines(40), lines(80)), null)
  })

  it('counts CRLF lines and ignores the trailing newline', () => {
    assert.equal(linesOf('a\r\nb\r\n').length, 2)
    assert.equal(linesOf('').length, 0)
  })
})

describe('shrinkWarning', () => {
  it('warns from 10 lines when half or more go', () => {
    const ten = 'x\n'.repeat(10)
    assert.equal(shrinkWarning(ten, 'x\n'.repeat(5)), 'Replaces 10 lines with 5.')
    assert.equal(shrinkWarning(ten, 'x\n'.repeat(6)), null)
    assert.equal(shrinkWarning('x\n'.repeat(9), ''), null)
  })
})

describe('unchangedNote', () => {
  const body = Array.from({ length: 30 }, (_, i) => `const v${i} = ${i}`)

  it('notes an overwrite that kept most lines', () => {
    const after = [...body.slice(0, 25), 'const changed = true', ...body.slice(25)].join('\n')
    assert.match(unchangedNote(body.join('\n'), after) ?? '', /^30 of its 30 non-blank lines were unchanged/)
  })

  it('says nothing for a real rewrite or a small file', () => {
    const rewrite = body.map((l) => l.replace('const', 'let')).join('\n')
    assert.equal(unchangedNote(body.join('\n'), rewrite), null)
    assert.equal(unchangedNote(body.slice(0, 10).join('\n'), body.slice(0, 10).join('\n')), null)
  })

  it('matches each old line once', () => {
    const repeated = Array.from({ length: 20 }, () => '}').join('\n')
    assert.equal(unchangedNote(repeated, '}\n}'), null)
  })
})
