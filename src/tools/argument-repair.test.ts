import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { repairJson, type RepairKind } from './argument-repair.ts'
import { parseToolArguments } from './registry.ts'

/** Repair `raw` and parse it: the value, and which repairs were made. */
function fixed(raw: string): { value: unknown; repairs: RepairKind[] } {
  const r = repairJson(raw)
  return { value: JSON.parse(r.text), repairs: r.repairs }
}

describe('repairJson: each mistake a model makes', () => {
  test('raw newlines, carriage returns and tabs inside a string', () => {
    const { value, repairs } = fixed('{"path": "a.ts", "content": "line 1\nline 2\r\n\tindented"}')
    assert.deepEqual(value, { path: 'a.ts', content: 'line 1\nline 2\r\n\tindented' })
    assert.deepEqual(repairs, ['raw newline'])
  })

  test('newlines between keys are whitespace, not a repair', () => {
    const r = repairJson('{\n\t"path": "a.ts",\n\t"line": 3\n}')
    assert.deepEqual(r.repairs, [])
    assert.deepEqual(JSON.parse(r.text), { path: 'a.ts', line: 3 })
  })

  test('a backslash that is not a JSON escape is kept as a backslash', () => {
    const { value, repairs } = fixed('{"pattern": "\\d+\\.\\w*"}')
    assert.deepEqual(value, { pattern: '\\d+\\.\\w*' })
    assert.deepEqual(repairs, ['invalid escape'])
  })

  test('valid escapes inside a broken string are left as they are', () => {
    const { value } = fixed('{"a": "tab\\tquote\\"slash\\/u\\u00e9", "b": "\\d"}')
    assert.deepEqual(value, { a: 'tab\tquote"slash/u\u00e9', b: '\\d' })
  })

  test('\\u without four hex digits is a literal backslash-u', () => {
    const { value, repairs } = fixed('{"path": "C:\\users\\me"}')
    assert.deepEqual(value, { path: 'C:\\users\\me' })
    assert.deepEqual(repairs, ['invalid escape'])
  })

  test('a backslash at the very end of the text', () => {
    const r = repairJson('{"a": "x\\')
    assert.ok(r.repairs.includes('invalid escape'))
    // Still unterminated, so still an error, but repairJson did not throw.
    assert.throws(() => JSON.parse(r.text))
  })

  test('single-quoted keys and strings', () => {
    const { value, repairs } = fixed("{'path': 'a.txt', 'line': 3}")
    assert.deepEqual(value, { path: 'a.txt', line: 3 })
    assert.deepEqual(repairs, ['single quotes'])
  })

  test('inside single quotes, a double quote is escaped and \\\' is an apostrophe', () => {
    const { value } = fixed("{'say': 'she said \"hi\"', 'it': 'it\\'s'}")
    assert.deepEqual(value, { say: 'she said "hi"', it: "it's" })
  })

  test('an apostrophe inside a double-quoted string is not a quote', () => {
    const { value, repairs } = fixed('{"msg": "it\'s\nfine"}')
    assert.deepEqual(value, { msg: "it's\nfine" })
    assert.deepEqual(repairs, ['raw newline'])
  })

  test('trailing commas in objects and arrays, nested, before whitespace', () => {
    const { value, repairs } = fixed('{"a": [1, 2,], "b": {"c": 3,\n  },\n}')
    assert.deepEqual(value, { a: [1, 2], b: { c: 3 } })
    assert.deepEqual(repairs, ['trailing comma'])
  })

  test('a comma before } inside a string is text, not a trailing comma', () => {
    const r = repairJson('{"code": "f(a,)", "x": "a, }"}')
    assert.deepEqual(r.repairs, [])
    assert.deepEqual(JSON.parse(r.text), { code: 'f(a,)', x: 'a, }' })
  })

  test('a code fence, with or without a language, on one line or several', () => {
    for (const raw of ['```json\n{"a": 1}\n```', '```\n{"a": 1}\n```', '```{"a": 1}```', '  ```JSON\n{"a": 1}\n```  ']) {
      const { value, repairs } = fixed(raw)
      assert.deepEqual(value, { a: 1 }, raw)
      assert.deepEqual(repairs, ['code fence'], raw)
    }
  })

  test('several mistakes at once are all fixed and all named', () => {
    const { value, repairs } = fixed("```json\n{'path': 'src\\app.ts', 'content': 'a\nb',}\n```")
    assert.deepEqual(value, { path: 'src\\app.ts', content: 'a\nb' })
    assert.deepEqual(new Set(repairs), new Set<RepairKind>(['code fence', 'single quotes', 'invalid escape', 'raw newline', 'trailing comma']))
  })

  test('a mistake it does not handle stays broken', () => {
    for (const raw of ['{path: "a"}', '{"a": 1 "b": 2}', '{"a": undefined}', '{"a": "unterminated}']) {
      assert.throws(() => JSON.parse(repairJson(raw).text), raw)
    }
  })
})

// ── Fuzz ────────────────────────────────────────────────────────────────────
// Seeded, so a failure names the seed and reproduces.

function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const TRICKY = ['"', "'", '\\', ',', '}', ']', '{', '[', ':', '\n', '\r', '\t', '/', 'u', 'é', '😀', ' ', 'a', 'Z', '0', '`', '\u0000']

function randomString(r: () => number, alphabet: readonly string[], max = 12): string {
  let s = ''
  const n = Math.floor(r() * max)
  for (let i = 0; i < n; i++) s += alphabet[Math.floor(r() * alphabet.length)]
  return s
}

function randomValue(r: () => number, alphabet: readonly string[], depth = 0): unknown {
  const pick = r()
  if (depth > 3 || pick < 0.35) return randomString(r, alphabet)
  if (pick < 0.45) return Math.round((r() - 0.5) * 1e6) / 100
  if (pick < 0.5) return r() < 0.5
  if (pick < 0.55) return null
  if (pick < 0.75) return Array.from({ length: Math.floor(r() * 4) }, () => randomValue(r, alphabet, depth + 1))
  const obj: Record<string, unknown> = {}
  for (let i = Math.floor(r() * 4); i > 0; i--) obj[randomString(r, alphabet, 6)] = randomValue(r, alphabet, depth + 1)
  return obj
}

describe('repairJson: fuzz', () => {
  test('valid JSON comes back unchanged, with no repairs', () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const r = rng(seed)
      const value = randomValue(r, TRICKY)
      const text = JSON.stringify(value, null, r() < 0.5 ? undefined : 2)
      const out = repairJson(text)
      assert.deepEqual(out.repairs, [], `seed ${seed}: ${text}`)
      assert.equal(out.text, text.trim(), `seed ${seed}`)
    }
  })

  test('raw newlines and tabs in strings always repair to the same value', () => {
    // No backslashes or quotes in the strings, so every \n \r \t in the
    // stringified text is an escape this can turn back into the raw character.
    const plain = ['a', 'b', ' ', '\n', '\t', '\r', ',', '}', ']', ':', 'é']
    for (let seed = 1; seed <= 2000; seed++) {
      const value = { content: randomValue(rng(seed), plain) }
      const raw = JSON.stringify(value).replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r')
      const parsed = parseToolArguments(raw)
      assert.ok(parsed.ok, `seed ${seed}: ${JSON.stringify(raw)}`)
      assert.deepEqual(parsed.value, value, `seed ${seed}`)
    }
  })

  test('any text at all: it never throws, and text that already parses is not repaired', () => {
    for (let seed = 1; seed <= 5000; seed++) {
      const r = rng(seed)
      const raw = randomString(r, TRICKY, 40)
      const out = repairJson(raw)
      assert.equal(typeof out.text, 'string')
      // Text that already parses is never reinterpreted.
      let original: { ok: true; value: unknown } | null = null
      try {
        original = { ok: true, value: JSON.parse(raw.trim()) }
      } catch {}
      if (original) assert.deepEqual(out.repairs, [], `seed ${seed}: ${JSON.stringify(raw)}`)
    }
  })
})

describe('parseToolArguments', () => {
  test('valid arguments are parsed with no repairs recorded', () => {
    const parsed = parseToolArguments('{"path": "a.ts"}')
    assert.deepEqual(parsed, { ok: true, value: { path: 'a.ts' } })
  })

  test('empty arguments are an empty object', () => {
    assert.deepEqual(parseToolArguments(''), { ok: true, value: {} })
    assert.deepEqual(parseToolArguments('   '), { ok: true, value: {} })
  })

  test('repaired arguments carry what was repaired, for the bench to count', () => {
    const parsed = parseToolArguments("{'path': 'a.ts',}")
    assert.ok(parsed.ok)
    assert.deepEqual(parsed.value, { path: 'a.ts' })
    assert.deepEqual('repairs' in parsed ? new Set(parsed.repairs) : null, new Set(['single quotes', 'trailing comma']))
  })

  test('unrepairable text keeps JSON.parse\'s own reason', () => {
    const parsed = parseToolArguments('{path: "a"}')
    assert.equal(parsed.ok, false)
    assert.ok(!parsed.ok && /JSON|property|token/i.test(parsed.reason), !parsed.ok ? parsed.reason : '')
  })
})
