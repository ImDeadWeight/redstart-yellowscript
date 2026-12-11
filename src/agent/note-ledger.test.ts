import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { createNoteLedger, HARNESS_NOTE_HEADER } from './note-ledger.ts'
import { resultStub } from './context-budget.ts'

type M = { role: string; content?: unknown }

const planNote = '[Automatic note, not from the user] Current plan:\n[>] Write the tests'
const nudge = '[Automatic note, not from the user] These steps are still open:\n[ ] Write the tests'

/** Request `b` starts with every message of request `a`, unchanged. */
function extends_(a: M[], b: M[]): boolean {
  return b.length >= a.length && a.every((m, i) => JSON.stringify(m) === JSON.stringify(b[i]))
}

describe('note ledger — where a note goes', () => {
  test('after a tool result, the notes go into it, under a line that says who wrote them', () => {
    const tool = { role: 'tool', content: 'result' }
    const out = createNoteLedger().render([tool], { once: ['a', null, 'b'] })
    assert.equal(out.length, 1)
    assert.equal(out[0]!.content, `result\n\n${HARNESS_NOTE_HEADER}\na\n\nb`)
    // The stored message is not edited.
    assert.equal(tool.content, 'result')
    const same = [{ role: 'tool', content: 'result' }]
    assert.equal(createNoteLedger().render(same, { once: [null, ''] }), same, 'nothing to add: the same array')
  })

  test("agent-core's plan note is folded into the tool result too, not left as a user message", () => {
    const tool = { role: 'tool', content: 'result' }
    const out = createNoteLedger().render([tool, { role: 'user', content: planNote }], { once: ['note'] })
    assert.equal(out.length, 1)
    assert.equal(out[0]!.content, `result\n\n${HARNESS_NOTE_HEADER}\n${planNote}\n\nnote`)
  })

  test('a result with image parts gets a text part', () => {
    const out = createNoteLedger().render([{ role: 'tool', content: [{ type: 'text', text: 'shot' }, { type: 'image_url' }] }], { once: ['n'] })
    assert.deepEqual((out[0]!.content as unknown[]).at(-1), { type: 'text', text: `${HARNESS_NOTE_HEADER}\nn` })
  })

  test("with no tool result (after an answer, or a person's message) the notes are a user message", () => {
    assert.deepEqual(createNoteLedger().render([{ role: 'assistant', content: 'done' }], { once: ['n'] }).at(-1), { role: 'user', content: 'n' })
    // A person's own message is never taken for a note, even when it starts like one.
    const person = [{ role: 'user', content: '[Automatic note, not from the user] mine' }]
    assert.equal(createNoteLedger().render(person, { once: ['n'] }).length, 2)
  })
})

describe('note ledger — a sent note stays where it was sent', () => {
  test('each request extends the one before it, notes and all', () => {
    const ledger = createNoteLedger()
    const history: M[] = [{ role: 'user', content: 'build it' }]
    const requests: M[][] = []
    for (let round = 1; round <= 4; round++) {
      history.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${round}` }] } as M)
      history.push({ role: 'tool', content: `result ${round}` })
      // The plan note arrives as agent-core sends it: a user message at the end.
      requests.push(ledger.render([...history, { role: 'user', content: `${planNote} (round ${round})` }], { once: [`once ${round}`], working: `working ${round}` }))
    }
    for (let i = 1; i < requests.length; i++) assert.ok(extends_(requests[i - 1]!, requests[i]!), `request ${i + 1} rewrites request ${i}`)
    // The first round's notes are still in the fourth request, where they were.
    assert.match(String(requests[3]![2]!.content), /once 1/)
  })

  test('a standing note is sent again only when its text changes', () => {
    const ledger = createNoteLedger()
    const t1 = { role: 'tool', content: 'r1' }
    const t2 = { role: 'tool', content: 'r2' }
    const t3 = { role: 'tool', content: 'r3' }
    ledger.render([t1, { role: 'user', content: planNote }], { working: 'w' })
    const second = ledger.render([t1, t2, { role: 'user', content: planNote }], { working: 'w' })
    assert.equal(second[1]!.content, 'r2', 'same plan, same working state: nothing new')
    const third = ledger.render([t1, t2, t3, { role: 'user', content: planNote }], { working: 'w2' })
    assert.equal(third[2]!.content, `r3\n\n${HARNESS_NOTE_HEADER}\nw2`)
  })

  test('the completion nudge is a one-off: sent each time it is owed', () => {
    const ledger = createNoteLedger()
    const a = { role: 'assistant', content: 'done?' }
    const out = ledger.render([{ role: 'user', content: 'go' }, a, { role: 'user', content: nudge }])
    assert.deepEqual(out.at(-1), { role: 'user', content: nudge })
  })

  test('a request sent again with the same note does not carry it twice', () => {
    const ledger = createNoteLedger()
    const tool = { role: 'tool', content: 'r' }
    ledger.render([tool], { once: ['retry note'] })
    const again = ledger.render([tool], { once: ['retry note'] })
    assert.equal(again[0]!.content, `r\n\n${HARNESS_NOTE_HEADER}\nretry note`)
  })

  test('a stubbed result loses its note, and the standing notes are owed again after a trim', () => {
    const ledger = createNoteLedger()
    const t1 = { role: 'tool', content: 'big result' }
    const t2 = { role: 'tool', content: 'r2' }
    ledger.render([t1], { working: 'w' })
    t1.content = resultStub('ys_read_file', 10)
    ledger.afterTrim()
    const out = ledger.render([t1, t2], { working: 'w' })
    assert.equal(out[0]!.content, t1.content, 'the stub goes without the old note')
    assert.equal(out[1]!.content, `r2\n\n${HARNESS_NOTE_HEADER}\nw`, 'the working state is said again')
  })
})

describe('note ledger — what the person sent mid-run', () => {
  test("it is a user message of its own after the step (and its note), never inside the tool result, and it stays", async () => {
    const { SAID_NOTE } = await import('./note-ledger.ts')
    const ledger = createNoteLedger()
    const t1 = { role: 'tool', content: 'r1' }
    const first = ledger.render([t1], { once: ['note'] }, ['also check y'])
    assert.equal(first[0]!.content, `r1\n\n${HARNESS_NOTE_HEADER}\nnote`)
    assert.deepEqual(first[1], { role: 'user', content: `also check y\n\n${SAID_NOTE}` })
    const t2 = { role: 'tool', content: 'r2' }
    const second = ledger.render([t1, { role: 'assistant', content: '' }, t2])
    assert.ok(extends_(first, second), 'the next request extends this one')
  })
})
