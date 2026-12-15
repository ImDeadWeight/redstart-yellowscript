import { test, describe, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {
  ChatSession,
  REASONING_TURNS_KEPT,
  REPLAY_REASONING_CHARS,
  RESUME_PROMPT,
  SAID_REPLAY_NOTE,
  outputTail,
  recoveryLine,
  replayReasoning,
  type SessionDeps,
} from './session.ts'
import { STAGNATION_OFF } from '../agent/loop.ts'
import { applyHostMessage, initialViewState } from '../webview/view-model.ts'
import { BackgroundProcesses } from '../tools/background-processes.ts'
import type { HostMessage } from './protocol.ts'
import type { ChatCompletionRequest, NestClient, StreamHandlers, StreamResult } from '../nest/client.ts'
import { NestHttpError } from '../nest/types.ts'
import { createToolRegistry } from '../tools/registry.ts'
import { RUN_LOG_HEADER, RUN_LOG_NOTE } from './run-log.ts'
import { SAID_NOTE } from '../agent/note-ledger.ts'

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type StreamScript = (
  request: ChatCompletionRequest,
  handlers: StreamHandlers,
  signal?: AbortSignal,
) => Promise<StreamResult>

/** Minimal stand-in for NestClient — the session only ever calls this one method. */
function fakeClient(script: StreamScript): NestClient {
  return { streamChatCompletion: script } as unknown as NestClient
}

const emptyResult = (over: Partial<StreamResult> = {}): StreamResult => ({
  content: '',
  reasoning: '',
  toolCalls: [],
  aborted: false,
  ...over,
})

/** A stream that emits the given content and finishes normally. */
const says = (content: string, over: Partial<StreamResult> = {}): StreamScript =>
  async (_req, handlers) => {
    if (content) handlers.onContent?.(content)
    return emptyResult({ content, ...over })
  }

class Harness {
  emitted: HostMessage[] = []
  unauthorizedCalls = 0
  requests: ChatCompletionRequest[] = []
  session: ChatSession
  private script: StreamScript = says('ok')
  private client: NestClient | null

  constructor(options: { connected?: boolean } = {}) {
    this.client = options.connected === false ? null : fakeClient((req, handlers, signal) => {
      this.requests.push(req)
      return this.script(req, handlers, signal)
    })

    let counter = 0
    this.session = new ChatSession({
      getClient: () => this.client,
      conversationId: 'test',
      onUnauthorized: () => {
        this.unauthorizedCalls++
      },
      emit: (message) => this.emitted.push(message),
      newId: () => `id${++counter}`,
    })
  }

  respond(script: StreamScript): void {
    this.script = script
  }

  ofType<T extends HostMessage['type']>(type: T): Array<Extract<HostMessage, { type: T }>> {
    return this.emitted.filter((m) => m.type === type) as Array<Extract<HostMessage, { type: T }>>
  }

  get lastRequest(): ChatCompletionRequest {
    return this.requests[this.requests.length - 1] as ChatCompletionRequest
  }
}

// ---------------------------------------------------------------------------

describe('ChatSession — a normal turn', () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })

  test('adds the user message and the assistant turn before streaming', async () => {
    h.respond(says('Hello there'))
    await h.session.send('hi')

    const messages = h.ofType('message')
    assert.equal(messages.length, 2)
    assert.deepEqual(messages[0]?.message, { id: 'id1', role: 'user', content: 'hi' })
    // The assistant turn is announced empty and streaming, so the UI can show a
    // placeholder immediately rather than after the first token.
    assert.equal(messages[1]?.message.role, 'assistant')
    assert.equal(messages[1]?.message.streaming, true)
  })

  test('streams content deltas tagged with the turn id', async () => {
    h.respond(async (_req, handlers) => {
      handlers.onContent?.('Hel')
      handlers.onContent?.('lo')
      return emptyResult({ content: 'Hello' })
    })
    await h.session.send('hi')

    const deltas = h.ofType('turn/delta')
    assert.deepEqual(
      deltas.map((d) => [d.channel, d.text]),
      [
        ['content', 'Hel'],
        ['content', 'lo'],
      ],
    )
    assert.ok(
      deltas.every((d) => d.id === 'id2'),
      'every delta must name its turn so a late one cannot append to a different message',
    )
  })

  test('keeps reasoning on its own channel and off the visible content', async () => {
    h.respond(async (_req, handlers) => {
      handlers.onReasoning?.('thinking')
      handlers.onContent?.('answer')
      return emptyResult({ content: 'answer', reasoning: 'thinking' })
    })
    await h.session.send('hi')

    const deltas = h.ofType('turn/delta')
    assert.deepEqual(deltas.map((d) => d.channel), ['reasoning', 'content'])

    const turn = h.session.transcript[1]
    assert.equal(turn?.content, 'answer')
    assert.equal(turn?.reasoning, 'thinking')
  })

  test('completes the turn with stats derived from timings', async () => {
    h.respond(
      says('done', { timings: { predicted_n: 20, predicted_ms: 1000, prompt_n: 7 }, finishReason: 'stop' }),
    )
    await h.session.send('hi')

    const completed = h.ofType('turn/completed')[0]
    assert.equal(completed?.stats?.tokensPerSecond, 20)
    assert.equal(completed?.stats?.completionTokens, 20)
    assert.equal(completed?.stats?.promptTokens, 7)
    assert.equal(completed?.stats?.finishReason, 'stop')
    assert.equal(h.session.transcript[1]?.streaming, false)
    // Without tools the turn is one request, saved like a run's.
    assert.deepEqual(h.session.transcript[1]?.requests, [{ read: 7, cached: 0, out: 20 }])
  })

  test('records the model name reported by the stream', async () => {
    h.respond(async (_req, handlers) => {
      handlers.onModel?.('qwen3.6-35b')
      return emptyResult({ content: 'x', model: 'qwen3.6-35b' })
    })
    await h.session.send('hi')
    assert.equal(h.session.currentModel, 'qwen3.6-35b')
  })

  test('trims the prompt and ignores an empty one', async () => {
    await h.session.send('   ')
    assert.equal(h.emitted.length, 0, 'whitespace should not start a turn')

    await h.session.send('  hi  ')
    assert.equal(h.ofType('message')[0]?.message.content, 'hi')
  })
})

describe('ChatSession — request construction', () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })

  test('sends no tools in Phase 1', async () => {
    // Load-bearing, not an omission: the gateway only claims Nest capabilities
    // in its injected system prompt when the request actually carries tools. A
    // toolless request correctly yields a model that knows it cannot call
    // anything. Do not "fix" this before Phase 2.
    await h.session.send('hi')
    assert.equal(h.lastRequest.tools, undefined)
  })

  test('replays the conversation so far as context', async () => {
    h.respond(says('first reply'))
    await h.session.send('one')
    h.respond(says('second reply'))
    await h.session.send('two')

    assert.deepEqual(h.lastRequest.messages, [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'two' },
    ])
  })

  test('excludes a failed turn from the next request', async () => {
    // Replaying an error message back as the assistant's own words teaches the
    // model to imitate the failure.
    h.respond(async () => {
      throw new NestHttpError(500, 'internal explosion')
    })
    await h.session.send('one')

    h.respond(says('recovered'))
    await h.session.send('two')

    assert.deepEqual(h.lastRequest.messages, [
      { role: 'user', content: 'one' },
      { role: 'user', content: 'two' },
    ])
  })

  test('keeps an aborted turn as context', async () => {
    // Partial text is still something the assistant said. Dropping it would
    // leave a follow-up of "continue" with nothing to refer to.
    h.respond(async (_req, handlers) => {
      handlers.onContent?.('half a th')
      return emptyResult({ content: 'half a th', aborted: true })
    })
    await h.session.send('one')

    h.respond(says('…ought'))
    await h.session.send('continue')

    // And the next message is told it was stopped, so it is not taken for finished.
    assert.deepEqual(h.lastRequest.messages, [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'half a th' },
      { role: 'user', content: `${RUN_LOG_NOTE}\n${RUN_LOG_HEADER}\nit was stopped before it finished (before any tool ran); the rest was not done\n\ncontinue` },
    ])
  })

  test('sends the thinking of recent turns back, so the model keeps thinking first', async () => {
    // Without it the model stopped thinking after a chat's first message
    // (Redstart-Blueprints, 2026-12-15): every earlier reply it saw went
    // straight to an answer, and it copied that.
    h.respond(async () => emptyResult({ content: 'answer', reasoning: 'long deliberation' }))
    await h.session.send('one')
    h.respond(says('next'))
    await h.session.send('two')

    const assistant = h.lastRequest.messages.find((m) => m.role === 'assistant')
    assert.equal(assistant?.content, 'answer')
    assert.equal(assistant?.reasoning_content, 'long deliberation')
  })

  test(`only the newest ${REASONING_TURNS_KEPT} turns keep their thinking`, async () => {
    for (let i = 1; i <= REASONING_TURNS_KEPT + 1; i++) {
      h.respond(async () => emptyResult({ content: `answer ${i}`, reasoning: `thought ${i}` }))
      await h.session.send(`ask ${i}`)
    }
    h.respond(says('next'))
    await h.session.send('last')

    const assistants = h.lastRequest.messages.filter((m) => m.role === 'assistant')
    assert.deepEqual(
      assistants.map((m) => m.reasoning_content),
      [undefined, ...Array.from({ length: REASONING_TURNS_KEPT }, (_, i) => `thought ${i + 2}`)],
    )
  })
})

describe('replayReasoning', () => {
  test('the thinking after the last tool call, the span the answer is replayed from', () => {
    const parts = [
      { kind: 'reasoning' as const, text: 'which file?' },
      { kind: 'tool' as const, callId: 't1' },
      { kind: 'reasoning' as const, text: 'the read shows the bug' },
      { kind: 'text' as const, text: 'Fixed.' },
    ]
    assert.equal(replayReasoning({ parts }), 'the read shows the bug')
  })

  test('a turn saved before parts uses its whole reasoning', () => {
    assert.equal(replayReasoning({ reasoning: '  all of it  ' }), 'all of it')
  })

  test('long thinking keeps its end, where the answer was decided', () => {
    const long = `${'a'.repeat(REPLAY_REASONING_CHARS)}THE END`
    const kept = replayReasoning({ reasoning: long })
    assert.ok(kept.startsWith('…'))
    assert.ok(kept.endsWith('THE END'))
    assert.equal(kept.length, REPLAY_REASONING_CHARS + 1)
  })
})

describe('ChatSession — failures', () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })

  test('never rejects, whatever the client throws', async () => {
    // A rejected promise here surfaces as an unhandled rejection in the
    // extension host, which the user never sees. Every failure must become a
    // message instead.
    h.respond(async () => {
      throw new Error('kaboom')
    })
    await assert.doesNotReject(() => h.session.send('hi'))
    assert.equal(h.ofType('turn/failed')[0]?.message, 'kaboom')
  })

  test('reports a 401 in plain language and asks for re-authentication once', async () => {
    h.respond(async () => {
      throw new NestHttpError(401, 'Unauthorized')
    })
    await h.session.send('hi')

    assert.equal(h.unauthorizedCalls, 1)
    assert.match(h.ofType('turn/failed')[0]?.message ?? '', /sign in again/i)
  })

  test('reports "no model running" distinctly from a connection failure', async () => {
    h.respond(async () => {
      throw new NestHttpError(502, 'No model is running on the Nest')
    })
    await h.session.send('hi')

    assert.match(h.ofType('turn/failed')[0]?.message ?? '', /No model is running/i)
    assert.equal(h.unauthorizedCalls, 0)
  })

  test('treats a completely empty response as an error, not a blank success', async () => {
    // Silence renders as a broken extension. Say what happened.
    h.respond(says(''))
    await h.session.send('hi')

    assert.equal(h.session.transcript[1]?.error, 'The model returned an empty response.')
  })

  test('does not call it empty when the model only produced reasoning', async () => {
    h.respond(async () => emptyResult({ reasoning: 'thought about it' }))
    await h.session.send('hi')
    assert.equal(h.session.transcript[1]?.error, undefined)
  })

  test('does not call an aborted turn empty', async () => {
    h.respond(async () => emptyResult({ aborted: true }))
    await h.session.send('hi')
    assert.equal(h.session.transcript[1]?.error, undefined)
  })

  test('refuses to send when not connected', async () => {
    const offline = new Harness({ connected: false })
    await offline.session.send('hi')

    assert.deepEqual(offline.ofType('message'), [], 'nothing should be added to the transcript')
    assert.equal(offline.ofType('notice')[0]?.level, 'error')
  })
})

describe('ChatSession — concurrency and abort', () => {
  test('queues a second send while a turn is streaming', async () => {
    const h = new Harness()
    let release: (() => void) | undefined
    let requests = 0
    h.respond(async () => {
      // Only the first request blocks. The queued turn that drains after it
      // must be answered, or `await first` waits on it forever.
      if (requests++ === 0) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
      }
      return emptyResult({ content: 'done' })
    })

    const first = h.session.send('one')
    await h.session.send('two')

    // Second prompt is queued, not rejected. A pending user message is emitted.
    const notices = h.ofType('notice')
    assert.equal(notices.length, 0, 'no warning notice is emitted; the prompt queues')
    const pending = h.ofType('message').find((m) => m.message.pending === true)
    assert.ok(pending, 'queued prompt emits a pending user message')
    assert.equal(pending.message.content, 'two')
    assert.equal(h.requests.length, 1, 'only the first request is issued')

    release?.()
    await first
    // After first completes, the queued turn runs as a second request.
    assert.equal(h.requests.length, 2, 'queued turn runs after the first finishes')
  })

  test('Stop with a message queued: the queue is not sent, its text goes back to the composer, and busy is reported throughout', async () => {
    // Seen 2026-11-24: Stop ended the turn, the queued message started at once
    // with no Stop button (busy was never reported for it), and only stopping
    // Nest ended it.
    const emitted: HostMessage[] = []
    const busyChanges: boolean[] = []
    let counter = 0
    const requests: ChatCompletionRequest[] = []
    const session: ChatSession = new ChatSession({
      getClient: () =>
        fakeClient(async (req, handlers, signal) => {
          requests.push(req)
          handlers.onContent?.('working')
          // Runs until stopped.
          await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
          return emptyResult({ content: 'working', aborted: true })
        }),
      conversationId: 'test',
      onUnauthorized: () => {},
      emit: (message) => emitted.push(message),
      newId: () => `id${++counter}`,
      onBusyChanged: () => busyChanges.push(session.busy),
    })

    const first = session.send('one')
    await session.send('two')
    await session.send('three')
    assert.equal(session.queued, 2)
    assert.deepEqual(busyChanges, [true], 'the turn starting is reported')

    session.abort()
    // Busy until the turn has unwound, so the Stop button does not vanish early.
    assert.equal(session.busy, true)
    await first
    assert.equal(session.busy, false)
    assert.deepEqual(busyChanges, [true, false], 'and its end; no queued turn started')
    assert.equal(requests.length, 1, 'the queued messages were not sent')
    assert.equal(session.queued, 0)
    // The greyed bubbles are gone from the transcript, and their text is back in the box.
    const replaced = emitted.filter((m) => m.type === 'conversation').at(-1) as Extract<HostMessage, { type: 'conversation' }>
    assert.ok(replaced && !replaced.messages.some((m) => m.pending), 'pending bubbles removed')
    const back = emitted.filter((m) => m.type === 'composerText') as Extract<HostMessage, { type: 'composerText' }>[]
    assert.deepEqual(back.map((m) => m.text), ['two\n\nthree'])
  })

  test('a queued turn that starts on its own is reported busy, so its Stop button shows', async () => {
    const busyChanges: boolean[] = []
    let release: (() => void) | undefined
    let n = 0
    const session: ChatSession = new ChatSession({
      getClient: () =>
        fakeClient(async () => {
          if (n++ === 0) await new Promise<void>((resolve) => (release = resolve))
          return emptyResult({ content: 'done' })
        }),
      conversationId: 'test',
      onUnauthorized: () => {},
      emit: () => {},
      onBusyChanged: () => busyChanges.push(session.busy),
    })
    const first = session.send('one')
    await session.send('two')
    release?.()
    await first
    assert.deepEqual(busyChanges, [true, false, true, false], 'each turn, the queued one included')
  })

  test('abort passes a signal the client can observe', async () => {
    const h = new Harness()
    let observed: AbortSignal | undefined
    h.respond(async (_req, handlers, signal) => {
      observed = signal
      handlers.onContent?.('partial')
      h.session.abort()
      return emptyResult({ content: 'partial', aborted: signal?.aborted === true })
    })

    await h.session.send('hi')
    assert.equal(observed?.aborted, true)
    assert.equal(h.session.transcript[1]?.aborted, true)
    assert.equal(h.session.transcript[1]?.content, 'partial', 'partial text must survive the abort')
    assert.equal(h.ofType('turn/completed')[0]?.aborted, true)
  })

  test('is no longer busy once a turn ends', async () => {
    const h = new Harness()
    assert.equal(h.session.busy, false)
    await h.session.send('hi')
    assert.equal(h.session.busy, false)
  })

  test('stays usable after a failure', async () => {
    const h = new Harness()
    h.respond(async () => {
      throw new Error('kaboom')
    })
    await h.session.send('one')
    assert.equal(h.session.busy, false, 'a thrown turn must still release the lock')

    h.respond(says('recovered'))
    await h.session.send('two')
    assert.equal(h.ofType('turn/completed').length, 1)
  })
})

describe('ChatSession — reset', () => {
  test('clears the transcript and announces the empty conversation', async () => {
    const h = new Harness()
    await h.session.send('hi')
    h.session.reset()

    assert.deepEqual(h.session.transcript, [])
    const conversations = h.ofType('conversation')
    assert.deepEqual(conversations[conversations.length - 1]?.messages, [])
  })

  test('aborts a turn in flight rather than orphaning it', async () => {
    const h = new Harness()
    let observed: AbortSignal | undefined
    h.respond(async (_req, _handlers, signal) => {
      observed = signal
      h.session.reset()
      return emptyResult({ aborted: true })
    })

    await h.session.send('hi')
    assert.equal(observed?.aborted, true)
  })
})

// ---------------------------------------------------------------------------
// The Phase 2 seam: with tools available, a turn becomes a loop.
// ---------------------------------------------------------------------------

describe('ChatSession with tools', () => {
  const workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-session-')))
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'the answer is 42\n')
  after(() => fs.rmSync(workspace, { recursive: true, force: true }))

  const registry = () =>
    createToolRegistry({
      ripgrepPath: null,
      diagnostics: () => [],
      editorState: () => ({
        activeFile: null,
        languageId: null,
        isDirty: false,
        cursor: null,
        selection: null,
        openFiles: [],
      }),
    })

  /** Calls a tool on the first round trip, answers on the second. */
  const readsThenAnswers = (): StreamScript => {
    let call = 0
    return async (_req, handlers) => {
      call++
      if (call === 1) {
        return emptyResult({
          toolCalls: [
            { index: 0, id: 'c1', function: { name: 'ys_read_file', arguments: '{"path":"note.txt"}' } },
          ],
        })
      }
      handlers.onContent?.('It says 42.')
      return emptyResult({ content: 'It says 42.' })
    }
  }

  function withTools(script: StreamScript) {
    const emitted: HostMessage[] = []
    const session = new ChatSession({
      getClient: () => fakeClient(script),
      conversationId: 'test',
      onUnauthorized: () => {},
      emit: (message) => emitted.push(message),
      newId: (() => {
        let n = 0
        return () => `id-${++n}`
      })(),
      tools: () => registry(),
      toolContext: () => ({ workspaceRoots: [workspace] }),
    })
    return { session, emitted, ofType: <T extends HostMessage['type']>(type: T) => emitted.filter((m) => m.type === type) as Array<Extract<HostMessage, { type: T }>> }
  }

  test('executes a tool call and answers from its result', async () => {
    const h = withTools(readsThenAnswers())
    await h.session.send('what does note.txt say?')

    const turn = h.session.snapshot().find((message) => message.role === 'assistant')
    assert.match(turn?.content ?? '', /It says 42\./)
  })

  test('records the turn in order, and the panel rebuilds the same order from the stream', async () => {
    // think → say → call (no server id, twice across rounds) → think → answer.
    let round = 0
    const script: StreamScript = async (_req, handlers) => {
      round++
      if (round <= 2) {
        handlers.onReasoning?.(`plan ${round}`)
        handlers.onContent?.(`looking ${round}`)
        // No id: the loop synthesises one, which must differ between rounds.
        return emptyResult({
          content: `looking ${round}`,
          reasoning: `plan ${round}`,
          toolCalls: [{ index: 0, function: { name: 'ys_read_file', arguments: '{"path":"note.txt"}' } }],
        })
      }
      handlers.onReasoning?.('got it')
      handlers.onContent?.('It ')
      handlers.onContent?.('says 42.')
      return emptyResult({ content: 'It says 42.', reasoning: 'got it', timings: { prompt_n: 100, cache_n: 900, predicted_n: 20 } })
    }
    const h = withTools(script)
    await h.session.send('read it twice')

    const turn = h.session.snapshot().find((m) => m.role === 'assistant')!
    assert.deepEqual(
      turn.parts?.map((p) => (p.kind === 'tool' ? 'tool' : `${p.kind}:${p.text}`)),
      ['reasoning:plan 1', 'text:looking 1', 'tool', 'reasoning:plan 2', 'text:looking 2', 'tool', 'reasoning:got it', 'text:It says 42.'],
    )
    const ids = turn.parts!.filter((p) => p.kind === 'tool').map((p) => (p as { callId: string }).callId)
    assert.equal(new Set(ids).size, 2, 'each round trip\'s call keeps its own card')
    assert.equal(turn.tools?.length, 2)
    assert.ok(turn.tools!.every((t) => t.status === 'done'))

    // The webview, applying exactly what was emitted, arrives at the same turn.
    let view = initialViewState()
    view = { ...view, conversationId: 'test' }
    for (const message of h.emitted) view = applyHostMessage(view, message)
    const drawn = view.messages.find((m) => m.role === 'assistant')!
    assert.deepEqual(drawn.parts, turn.parts)
    assert.deepEqual(drawn.tools?.map((t) => [t.callId, t.status]), turn.tools?.map((t) => [t.callId, t.status]))

    // And the context meter reads the last request: prompt + cached + reply.
    assert.equal(turn.stats?.contextTokens, 1_020)
    assert.equal(view.conversation.context?.used, 1_020)
    // Every request that reported its numbers is kept (the first two sent none).
    assert.deepEqual(turn.requests, [{ read: 100, cached: 900, out: 20 }])
  })

  test('a command card carries the end of its output', () => {
    assert.equal(outputTail('ok\r\n'), 'ok')
    assert.equal(outputTail('   '), undefined)
    const long = Array.from({ length: 2_000 }, (_, i) => `line ${i}`).join('\n')
    const tail = outputTail(`Exit code 1 · 2.0s\n${long}`, 100)!
    // The head line (how it ended) survives the cut.
    assert.ok(tail.startsWith('Exit code 1 · 2.0s\n…\n'))
    assert.ok(tail.endsWith('line 1999'))
    // Cut on a line break, not mid-line.
    assert.match(tail.split('\n')[2]!, /^line \d+$/)
  })

  test('emits tool/call and tool/result carrying the turn id', async () => {
    // Structure gets its own message types — the renderer must not have to
    // parse prose to find out what ran. The turn id is what stops a late
    // message attaching to the turn that replaced it.
    const h = withTools(readsThenAnswers())
    await h.session.send('read it')

    const call = h.ofType('tool/call')[0]
    assert.ok(call && call.type === 'tool/call')
    assert.equal(call.name, 'ys_read_file')
    assert.equal(call.recovered, false)

    const result = h.ofType('tool/result')[0]
    assert.ok(result && result.type === 'tool/result')
    assert.equal(result.isError, false)
    assert.equal(result.callId, call.callId)
    assert.equal(result.turnId, call.turnId)
  })

  test('sends the tool payload to the Nest', async () => {
    // Sending tools is also what makes the gateway claim Nest capabilities.
    let seen: ChatCompletionRequest | undefined
    const h = withTools(async (request, handlers) => {
      seen = request
      handlers.onContent?.('done')
      return emptyResult({ content: 'done' })
    })
    await h.session.send('hello')

    const tools = seen?.tools as Array<{ function: { name: string } }> | undefined
    assert.ok(tools?.some((entry) => entry.function.name === 'ys_read_file'))
  })

  test('sends no client system message — the Nest owns the system context', async () => {
    // The Nest gateway derives capability claims from THIS request's tools
    // array (it prepends an identity + tool-policy block that only fires when
    // tools are actually present), and reads the Yellowscript surface from the
    // credential. So Yellowscript must NOT send its own system prose: doing so
    // would both duplicate the gateway's block and go stale the moment the tool
    // set changes. The client sends only user/assistant turns and the tools.
    let seen: ChatCompletionRequest | undefined
    const h = withTools(async (request, handlers) => {
      seen = request
      handlers.onContent?.('ok')
      return emptyResult({ content: 'ok' })
    })
    await h.session.send('hello')

    assert.ok(
      !seen?.messages.some((message) => message.role === 'system'),
      'a client-supplied system message would double the gateway’s injected context',
    )
    // Tools still go out — that is what makes the gateway emit its capability
    // block, and what lets the model actually call them.
    const tools = seen?.tools as Array<{ function: { name: string } }> | undefined
    assert.ok(tools?.some((entry) => entry.function.name === 'ys_read_file'))
  })

  test('withholding the registry keeps the Phase 1 single round trip', async () => {
    // With no folder open the tools can only refuse, so they are not offered.
    let seen: ChatCompletionRequest | undefined
    const emitted: HostMessage[] = []
    const session = new ChatSession({
      getClient: () =>
        fakeClient(async (request, handlers) => {
          seen = request
          handlers.onContent?.('plain answer')
          return emptyResult({ content: 'plain answer' })
        }),
      onUnauthorized: () => {},
      emit: (message) => emitted.push(message),
      conversationId: 'test',
      tools: () => null,
    })
    await session.send('hi')

    assert.equal(seen?.tools, undefined)
    assert.ok(!emitted.some((m) => m.type === 'tool/call'))
    // And no system message: with no tools going out the gateway sends bare
    // identity text, so there is no over-claim to correct and no reason to
    // spend context correcting it.
    assert.ok(!seen?.messages.some((message) => message.role === 'system'))
  })
})

// ---------------------------------------------------------------------------
// The question, the plan and the turn limit (agent-core's host ports)
// ---------------------------------------------------------------------------

describe('ChatSession — ask_user, update_plan and the turn limit', () => {
  const workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-ports-')))
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'hello\n')
  after(() => fs.rmSync(workspace, { recursive: true, force: true }))

  const registry = () =>
    createToolRegistry({
      ripgrepPath: null,
      diagnostics: () => [],
      editorState: () => ({ activeFile: null, languageId: null, isDirty: false, cursor: null, selection: null, openFiles: [] }),
    })

  /** Scripted round trips; each entry is one model reply. */
  function scripted(replies: Array<Partial<StreamResult>>, extra: Partial<SessionDeps> = {}) {
    const requests: ChatCompletionRequest[] = []
    const emitted: HostMessage[] = []
    let persisted = 0
    let n = 0
    const session = new ChatSession({
      getClient: () =>
        fakeClient(async (req, handlers) => {
          requests.push(structuredClone(req))
          const next = replies[requests.length - 1] ?? { content: 'fallback' }
          if (next.content) handlers.onContent?.(next.content)
          return emptyResult(next)
        }),
      conversationId: 'test',
      onUnauthorized: () => {},
      emit: (message) => emitted.push(message),
      newId: () => `id-${++n}`,
      tools: () => registry(),
      toolContext: () => ({ workspaceRoots: [workspace] }),
      onPersist: () => {
        persisted++
      },
      ...extra,
    })
    const states = () => emitted.filter((m) => m.type === 'conversationState').map((m) => (m as Extract<HostMessage, { type: 'conversationState' }>).state)
    return { session, requests, emitted, states, persisted: () => persisted }
  }

  const call = (name: string, args: unknown) => ({
    toolCalls: [{ index: 0, id: 'q1', function: { name, arguments: JSON.stringify(args) } }],
  })
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 1))
  }

  test('shows the question, and the picked option reaches the model', async () => {
    const h = scripted([call('ask_user', { question: 'Which one?', options: ['A', 'B'] }), { content: 'Going with A.' }])
    const done = h.session.send('do it')
    await until(() => h.session.state().question !== null)

    const question = h.session.state().question
    assert.equal(question?.question, 'Which one?')
    assert.deepEqual(question?.options, ['A', 'B'])
    assert.equal(h.session.answer('not-this-one', { chosen: ['B'] }), false, 'an answer must name the open question')
    assert.equal(h.session.answer(question!.id, { chosen: ['A'] }), true)
    await done

    assert.equal(h.session.state().question, null)
    const toolMessage = h.requests[1]?.messages.find((m) => m.role === 'tool')
    assert.match(String(toolMessage?.content), /\bA\b/)
    const turn = h.session.snapshot().find((m) => m.role === 'assistant')
    assert.equal(turn?.tools?.[0]?.name, 'ask_user')
    assert.match(turn?.tools?.[0]?.summary ?? '', /Answered: A/)
  })

  test('a message typed while the question is open is the answer, not a queued prompt', async () => {
    const h = scripted([call('ask_user', { question: 'Name?' }), { content: 'Hi Sam.' }])
    const done = h.session.send('greet me')
    await until(() => h.session.state().question !== null)
    await h.session.send('Sam')
    await done

    assert.equal(h.session.queued, 0)
    assert.equal(h.requests.length, 2)
    assert.match(String(h.requests[1]?.messages.find((m) => m.role === 'tool')?.content), /Sam/)
  })

  test('several questions in one call are one card, answered together', async () => {
    const h = scripted([
      call('ask_user', {
        questions: [
          { header: 'Engine', question: 'Canvas or DOM?', options: ['Canvas', 'DOM'] },
          { question: 'Name the hero?' },
        ],
      }),
      { content: 'Building it.' },
    ])
    const done = h.session.send('make a game')

    await until(() => h.session.state().question !== null)
    const card = h.session.state().question!
    assert.equal(card.questions?.length, 2)
    assert.deepEqual(card.questions?.[0], { header: 'Engine', question: 'Canvas or DOM?', multiSelect: false, options: ['Canvas', 'DOM'] })
    assert.equal(card.question, 'Canvas or DOM?', 'the first question is mirrored for a one-question view')
    assert.equal(h.session.answer(card.id, { answers: [{ chosen: ['Canvas'] }, null] }), true)
    await done

    const tool = String(h.requests[1]?.messages.find((m) => m.role === 'tool')?.content)
    assert.match(tool, /1\. Canvas or DOM\?\n.*Canvas/)
    assert.match(tool, /did not answer/)
  })

  test('a message typed during several questions answers them all at once', async () => {
    const h = scripted([
      call('ask_user', { questions: [{ question: 'Colour?' }, { question: 'Size?' }] }),
      { content: 'OK.' },
    ])
    const done = h.session.send('style it')
    await until(() => h.session.state().question !== null)
    await h.session.send('red and large')
    await done

    assert.equal(h.requests.length, 2)
    assert.equal(h.session.state().question, null)
    assert.match(String(h.requests[1]?.messages.find((m) => m.role === 'tool')?.content), /all your questions in one message/)
  })

  test('stopping the flow skips the open question', async () => {
    const h = scripted([call('ask_user', { question: 'Sure?' })])
    const done = h.session.send('go')
    await until(() => h.session.state().question !== null)
    h.session.abort()
    await done
    assert.equal(h.session.state().question, null)
  })

  test('keeps the plan, saves it, and lets the person clear it', async () => {
    const h = scripted([
      call('update_plan', { steps: [{ text: 'Read', status: 'done' }, { text: 'Write', status: 'pending' }] }),
      { content: 'Read it. Is that all?' },
    ])
    await h.session.send('plan it')

    assert.deepEqual(h.session.planSnapshot()?.map((s) => s.status), ['done', 'pending'])
    assert.ok(h.states().some((s) => s.plan?.length === 2), 'the panel was told')
    assert.ok(h.persisted() > 0)

    h.session.clearPlan()
    assert.equal(h.session.state().plan, null)
  })

  test('a loaded plan rides on the next request as the tail note', async () => {
    const h = scripted([{ content: 'ok' }])
    h.session.load([], [{ text: 'Write the tests', status: 'in_progress' }])
    await h.session.send('carry on')
    const last = h.requests[0]?.messages.at(-1)
    assert.match(String(last?.content), /Write the tests/)
  })

  test('waits at the turn limit, and goes on when the person says so', async () => {
    const reads = Array.from({ length: 12 }, () => call('ys_read_file', { path: 'note.txt' }))
    // Without the stagnation checks, which would stop twelve reads of one file sooner.
    const h = scripted([...reads, { content: 'Finished.' }], { maxTurns: () => 10, stagnation: () => STAGNATION_OFF })
    const done = h.session.send('read it a lot')
    await until(() => h.session.state().atTurnLimit)
    assert.equal(h.session.state().atTurnLimit, true)
    h.session.continueAtLimit(true)
    await done

    assert.equal(h.session.state().atTurnLimit, false)
    assert.match(h.session.snapshot().at(-1)?.content ?? '', /Finished\./)
  })
})

describe('ChatSession — a run that is going nowhere', () => {
  test('each recovery is a line in the timeline and in the run log; the third stops the run', async () => {
    const emitted: HostMessage[] = []
    let n = 0
    const session = new ChatSession({
      getClient: () =>
        fakeClient(async () => emptyResult({ toolCalls: [{ index: 0, id: `c${++n}`, function: { name: 'ys_read_file', arguments: '{"path":"note.txt"}' } }] })),
      emit: (m) => emitted.push(m),
      onUnauthorized: async () => {},
      conversationId: 'c1',
      tools: () => createToolRegistry({ ripgrepPath: null, diagnostics: () => [], editorState: () => ({ activeFile: null, languageId: null, isDirty: false, cursor: null, selection: null, openFiles: [] }) }),
      toolContext: () => ({ workspaceRoots: [os.tmpdir()] }),
    } as SessionDeps)
    await session.send('read it a lot')
    const notices = emitted.filter((m) => m.type === 'turn/notice')
    assert.equal(notices.length, 3)
    assert.match((notices[0] as { text: string }).text, /^Changed approach: /)
    assert.match((notices[2] as { text: string }).text, /^Stopped: not making progress/)
    const turn = session.snapshot().at(-1)!
    assert.equal(turn.parts?.filter((p) => p.kind === 'notice').length, 3)
    assert.equal(turn.run?.filter((e) => e.kind === 'recovery').length, 3)
    assert.match(turn.content, /How would you like me to continue\?$/)
  })

  test('recoveryLine says what level 2 paused', () => {
    assert.equal(recoveryLine({ level: 1, evidence: 'Same error.' }), 'Changed approach: Same error.')
    assert.equal(recoveryLine({ level: 2, evidence: 'Same error.', action: 'ys_run_command:npm run check' }), 'Changed approach: Same error. Paused `npm run check` until there is new evidence.')
    assert.equal(recoveryLine({ level: 2, evidence: 'Nothing new.', action: 'kind:search' }), 'Changed approach: Nothing new. Paused searches until there is new evidence.')
    assert.equal(recoveryLine({ level: 3, evidence: 'Still.' }), 'Stopped: not making progress. Still.')
  })
})

describe('ChatSession — projects and workflows', () => {
  test('names the linked project on every request, and nothing when unlinked', async () => {
    let project: string | null = 'p-123'
    const requests: ChatCompletionRequest[] = []
    const session = new ChatSession({
      getClient: () => fakeClient(async (req) => {
        requests.push(req)
        return emptyResult({ content: 'ok' })
      }),
      conversationId: 'test',
      onUnauthorized: () => {},
      emit: () => {},
      projectId: () => project,
    })
    await session.send('one')
    project = null
    await session.send('two')
    assert.equal(requests[0]?.redstart_project, 'p-123')
    assert.equal('redstart_project' in (requests[1] ?? {}), false)
  })

  test('a workflow message carries the composed text and shows the workflow', async () => {
    const h = new Harness()
    await h.session.send('Turn these notes into the weekly report: …', { name: 'weekly', title: 'Weekly report' })
    const user = h.session.transcript[0]
    assert.equal(user?.workflow?.title, 'Weekly report')
    assert.match(String(h.lastRequest.messages[0]?.content ?? ''), /weekly report/)
  })
})

describe('ChatSession — approvals', () => {
  const request = {
    kind: 'command' as const,
    title: 'Run a command',
    subject: 'npm test',
    options: [
      { id: 'run', label: 'Run', kind: 'allow' as const },
      { id: 'deny', label: 'Deny', kind: 'deny' as const },
    ],
  }

  test('shows the request in the conversation state and resolves with the choice', async () => {
    const h = new Harness()
    const pending = h.session.askApproval(request)
    const approval = h.session.state().approval
    assert.equal(approval?.subject, 'npm test')
    const pushed = h.ofType('conversationState').at(-1)
    assert.equal(pushed?.state.approval?.id, approval?.id)
    assert.equal(h.session.approve('stale', 'run'), false)
    assert.equal(h.session.approve(approval!.id, 'run'), true)
    assert.equal(await pending, 'run')
    assert.equal(h.session.state().approval, null)
  })

  test('Stop denies a waiting approval', async () => {
    const h = new Harness()
    const pending = h.session.askApproval(request)
    h.session.abort()
    assert.equal(await pending, 'deny')
  })
})

// ---------------------------------------------------------------------------
// The run log: what an earlier message's run did, sent with later requests.
// ---------------------------------------------------------------------------

describe('ChatSession run log', () => {
  const workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-runlog-')))
  fs.writeFileSync(path.join(workspace, 'game.js'), 'let x = 1\n')
  after(() => fs.rmSync(workspace, { recursive: true, force: true }))

  const registry = () =>
    createToolRegistry({
      ripgrepPath: null,
      diagnostics: () => [],
      editorState: () => ({ activeFile: null, languageId: null, isDirty: false, cursor: null, selection: null, openFiles: [] }),
    })

  /** Each send runs the next script; every request is kept. */
  function session(scripts: StreamScript[], extra: Partial<SessionDeps> = {}) {
    const requests: ChatCompletionRequest[] = []
    let n = 0
    const s = new ChatSession({
      getClient: () => fakeClient((req, handlers, signal) => {
        requests.push(structuredClone(req))
        const script = scripts.shift()
        if (!script) throw new Error('no script left')
        return script(req, handlers, signal)
      }),
      conversationId: 'test',
      onUnauthorized: () => {},
      emit: () => {},
      newId: () => `id-${++n}`,
      tools: () => registry(),
      toolContext: () => ({ workspaceRoots: [workspace] }),
      approveChange: async () => true,
      ...extra,
    })
    return { s, requests }
  }

  const call = (name: string, args: unknown): StreamScript => async () =>
    emptyResult({ toolCalls: [{ index: 0, id: `c-${name}`, function: { name, arguments: JSON.stringify(args) } }] })
  const assistantTexts = (req: ChatCompletionRequest) =>
    req.messages.filter((m) => m.role === 'assistant').map((m) => m.content as string)
  const userTexts = (req: ChatCompletionRequest) =>
    req.messages.filter((m) => m.role === 'user').map((m) => m.content as string)
  const NOTE = '(From Yellowscript, not the person: what the reply above actually did.)'
  const NOTHING_RAN = '[No tool ran: nothing in the reply above was read, run or changed]'

  test('the second message knows which file the first one wrote, from a note on the user message', async () => {
    const { s, requests } = session([
      call('ys_write_file', { path: 'src/new.js', content: 'export const a = 1\n' }),
      says('Created src/new.js.'),
      says('It exports a.'),
    ])
    await s.send('build X')
    await s.send('now change the file you made')
    const second = requests.at(-1)!
    // Never in the assistant's own words: a model that reads the log as its
    // own writes one itself (agent/phantom-call.ts).
    assert.deepEqual(assistantTexts(second), ['Created src/new.js.'])
    assert.deepEqual(userTexts(second), [
      'build X',
      `${NOTE}\n[What this run did]\ncreated src/new.js\n\nnow change the file you made`,
    ])
  })

  test('a rejected write is sent as rejected', async () => {
    const { s, requests } = session(
      [call('ys_replace', { path: 'game.js', old_string: 'let x = 1', new_string: 'let x = 2' }), says('I tried.'), says('ok')],
      { approveChange: async () => false },
    )
    await s.send('change x')
    await s.send('again')
    assert.match(userTexts(requests.at(-1)!)[1]!, /rejected, NOT written: game\.js/)
  })

  test('a turn that failed after a write still sends what it did, without its error', async () => {
    const { s, requests } = session([
      call('ys_write_file', { path: 'half.js', content: '1\n' }),
      async () => {
        throw new Error('stream died')
      },
      says('ok'),
    ])
    await s.send('build')
    await s.send('what happened?')
    const last = requests.at(-1)!
    assert.deepEqual(assistantTexts(last), [])
    assert.match(userTexts(last)[1]!, /^.+\n\[What this run did\]\ncreated half\.js\nit ended early, before it finished \(the last step: .+\); the rest was not done\n\nwhat happened\?$/)
    assert.ok(userTexts(last)[1]!.startsWith(NOTE))
    assert.ok(!JSON.stringify(last.messages).includes('stream died'), 'the error itself is never replayed')
  })

  test("an earlier turn is replayed as its answer, without the narration between its calls", async () => {
    // redstart-website, 2026-11-25: replayed as "Let me read page.txt:\n\nThe
    // link is …", the narration taught the model to announce a call and go on
    // without making it.
    fs.writeFileSync(path.join(workspace, 'page.txt'), 'old link\n')
    const { s, requests } = session([
      async (_req, handlers) => {
        handlers.onContent?.('Let me read page.txt:')
        return emptyResult({ content: 'Let me read page.txt:', toolCalls: [{ index: 0, id: 'c1', function: { name: 'ys_read_file', arguments: '{"path":"page.txt"}' } }] })
      },
      says('The link is on line 1.'),
      says('ok'),
    ])
    await s.send('where is the link?')
    await s.send('thanks')
    assert.deepEqual(assistantTexts(requests.at(-1)!), ['The link is on line 1.'])
  })

  test('a run log the model wrote itself is cut off before it is replayed; the real one goes', async () => {
    // After real calls a copied log is not asked again (the loop's phantom
    // check), so it reaches the transcript, and is cut off here.
    const { s, requests } = session([
      call('ys_write_file', { path: 'pinned.js', content: '1\n' }),
      says('Done — links pinned.\n\n[What this run did]\nran `git commit` → fb95909'),
      says('ok'),
    ])
    await s.send('pin the links')
    await s.send('thanks')
    const last = requests.at(-1)!
    assert.deepEqual(assistantTexts(last), ['Done — links pinned.'])
    assert.equal(userTexts(last)[1], `${NOTE}\n[What this run did]\ncreated pinned.js\n\nthanks`)
    assert.ok(!JSON.stringify(last.messages).includes('fb95909'), 'the invented line is gone')
  })

  test('a reply that ran nothing but said work was done is replayed with a log saying nothing ran', async () => {
    // The loop drops the first such reply and asks again; a second one stands
    // and reaches the transcript. Its replay must not go unopposed.
    const { s, requests } = session([
      says('It\'s fixed on disk now — verified with grep and `npm run check`.'),
      says("It's fixed on disk now — verified with grep and `npm run check`."),
      says('ok'),
    ])
    await s.send('the box still resets to 10')
    await s.send('it is still happening')
    const last = requests.at(-1)!
    assert.equal(userTexts(last)[1], `${NOTE}\n${NOTHING_RAN}\n\nit is still happening`)
  })

  test('a reply that ran nothing and claims nothing gets no log', async () => {
    const { s, requests } = session([says('Set the env var first, then start the dev server.'), says('ok')])
    await s.send('how do I log in?')
    await s.send('thanks')
    assert.equal(userTexts(requests.at(-1)!)[1], 'thanks')
  })

  test('a run that only read sends no log', async () => {
    const { s, requests } = session([call('ys_read_file', { path: 'game.js' }), says('x is 1.'), says('ok')])
    await s.send('what is x')
    await s.send('thanks')
    assert.deepEqual(assistantTexts(requests.at(-1)!), ['x is 1.'])
  })

  test('logs older than the last 6 assistant messages collapse to one line', async () => {
    const scripts: StreamScript[] = []
    for (let i = 0; i < 7; i++) scripts.push(call('ys_write_file', { path: `f${i}.js`, content: `${i}\n` }), says(`made f${i}`))
    scripts.push(says('ok'))
    const { s, requests } = session(scripts)
    for (let i = 0; i < 7; i++) await s.send(`make f${i}`)
    await s.send('done?')
    const last = requests.at(-1)!
    assert.equal(assistantTexts(last).length, 7)
    const users = userTexts(last)
    assert.equal(users[1], `${NOTE}\n[Earlier run: wrote 1 file]\n\nmake f1`)
    assert.equal(users[2], `${NOTE}\n[What this run did]\ncreated f1.js\n\nmake f2`)
  })

  test('the live line goes on the newest message only, and is not stored', async () => {
    let live: string | null = 'Running now: p1 "npm run dev" → http://localhost:5173/ (just started)'
    const { s, requests } = session([says('one'), says('two')], { liveState: () => live })
    await s.send('first')
    live = null
    await s.send('second')
    const [first, second] = requests
    assert.equal(first!.messages.at(-1)!.content, '[Running now: p1 "npm run dev" → http://localhost:5173/ (just started)]\n\nfirst')
    const users = second!.messages.filter((m) => m.role === 'user').map((m) => m.content)
    assert.deepEqual(users, ['first', 'second'])
  })
})

// ---------------------------------------------------------------------------
// An interrupted run: recorded while it goes, offered to continue on reload.
// ---------------------------------------------------------------------------

describe('ChatSession interrupted runs', () => {
  const workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-inflight-')))
  after(() => fs.rmSync(workspace, { recursive: true, force: true }))

  test('a run records what it has running, saved as it goes, cleared at the end', async () => {
    const saved: (ReturnType<ChatSession['inFlightSnapshot']>)[] = []
    let session!: ChatSession
    let n = 0
    const scripts: StreamScript[] = [
      async () => emptyResult({ toolCalls: [{ index: 0, id: 'c1', function: { name: 'ys_process', arguments: '{"action":"start","command":"npm run dev"}' } }] }),
      says('Started.'),
    ]
    session = new ChatSession({
      getClient: () => fakeClient((req, handlers, signal) => scripts.shift()!(req, handlers, signal)),
      conversationId: 'c',
      onUnauthorized: () => {},
      emit: () => {},
      newId: () => `id-${++n}`,
      tools: () => createToolRegistry({ ripgrepPath: null, diagnostics: () => [], editorState: () => ({ activeFile: null, languageId: null, isDirty: false, cursor: null, selection: null, openFiles: [] }), processes: new BackgroundProcesses() }),
      toolContext: () => ({ workspaceRoots: [workspace] }),
      approveCommand: async () => ({ text: 'p1 is serving http://localhost:5173/', isError: false, exitCode: null, processId: 'p1' }),
      onPersist: () => saved.push(session.inFlightSnapshot()),
    })
    await session.send('start the dev server')
    const during = saved.find((s) => s?.processes.length)
    assert.deepEqual(during?.processes, [{ id: 'p1', command: 'npm run dev', cwd: workspace }])
    assert.equal(session.inFlightSnapshot(), null, 'cleared when the run ends')
    assert.equal(saved.at(-1), null)
  })

  test('loaded with a run still recorded: offered to continue, and the stuck turn stops spinning', async () => {
    const h = new Harness()
    h.session.load(
      [
        { id: 'u1', role: 'user', content: 'build it' },
        { id: 'a1', role: 'assistant', content: 'Working', streaming: true },
      ],
      null,
      { startedAt: 1, processes: [{ id: 'p1', command: 'npm run dev', cwd: workspace }] },
    )
    assert.deepEqual(h.session.state().interrupted, { startedAt: 1, processes: ['npm run dev'] })
    const turn = h.session.snapshot()[1]!
    assert.equal(turn.streaming, false)
    assert.equal(turn.aborted, true)

    h.respond(says('Picking up.'))
    const resumed = h.session.resumeInterrupted()!
    assert.deepEqual(resumed.processes, [{ command: 'npm run dev', cwd: workspace }])
    await resumed.sent
    // After the note that the run was stopped partway.
    assert.match(String(h.lastRequest.messages.at(-1)!.content), /it was stopped before it finished/)
    assert.ok(String(h.lastRequest.messages.at(-1)!.content).endsWith(RESUME_PROMPT))
    assert.equal(h.session.state().interrupted, null)
  })

  test('dismiss puts the card away; a new message does too', async () => {
    const h = new Harness()
    const run = { startedAt: 1, processes: [] }
    h.session.load([], null, run)
    h.session.dismissInterrupted()
    assert.equal(h.session.state().interrupted, null)
    h.session.load([], null, run)
    await h.session.send('something else')
    assert.equal(h.session.state().interrupted, null)
  })
})

describe('ChatSession attachments', () => {
  test('a file and a selection are read by the model after the text; the bubble keeps the chips', async () => {
    const h = new Harness()
    await h.session.send('why does this fail?', undefined, [
      { kind: 'file', path: 'src/a.js', content: 'throw 1', lines: 1 },
      { kind: 'selection', path: 'src/b.js', startLine: 4, endLine: 4, text: 'a()' },
    ])
    const content = String(h.lastRequest.messages.at(-1)!.content)
    assert.match(content, /^why does this fail\?\n\n\[Attached: src\/a\.js \(1 lines\)\]\n```\nthrow 1\n```\n\n\[Selected: src\/b\.js lines 4-4\]/)
    assert.equal(h.session.transcript[0]!.content, 'why does this fail?')
    assert.equal(h.session.transcript[0]!.attachments?.length, 2)
  })

  test('attachments alone are a message', async () => {
    const h = new Harness()
    await h.session.send('', undefined, [{ kind: 'file', path: 'a.js', content: 'x', lines: 1 }])
    assert.equal(h.requests.length, 1)
  })
})

// ---------------------------------------------------------------------------

describe('ChatSession — a message sent while the task runs (steering)', () => {
  const workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-steer-')))
  fs.writeFileSync(path.join(workspace, 'game.js'), 'let x = 1\n')
  after(() => fs.rmSync(workspace, { recursive: true, force: true }))

  const registry = () =>
    createToolRegistry({
      ripgrepPath: null,
      diagnostics: () => [],
      editorState: () => ({ activeFile: null, languageId: null, isDirty: false, cursor: null, selection: null, openFiles: [] }),
    })

  /** A step held open until `release()`, so the person can send meanwhile. */
  function held(then: StreamScript) {
    let release!: () => void
    const open = new Promise<void>((r) => (release = r))
    const script: StreamScript = async (req, handlers, signal) => {
      await Promise.race([open, new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }))])
      if (signal?.aborted) return emptyResult({ aborted: true })
      return then(req, handlers, signal)
    }
    return { script, release }
  }

  function session(scripts: StreamScript[]) {
    const requests: ChatCompletionRequest[] = []
    const emitted: HostMessage[] = []
    let n = 0
    const s = new ChatSession({
      getClient: () => fakeClient((req, handlers, signal) => {
        requests.push(structuredClone(req))
        const script = scripts.shift()
        if (!script) throw new Error('no script left')
        return script(req, handlers, signal)
      }),
      conversationId: 'test',
      onUnauthorized: () => {},
      emit: (m) => void emitted.push(m),
      newId: () => `id-${++n}`,
      tools: () => registry(),
      toolContext: () => ({ workspaceRoots: [workspace] }),
      approveChange: async () => true,
    })
    return { s, requests, emitted }
  }
  const read = (): StreamScript => async () =>
    emptyResult({ toolCalls: [{ index: 0, id: 'c-read', function: { name: 'ys_read_file', arguments: '{"path":"game.js"}' } }] })
  const tick = () => new Promise((r) => setTimeout(r, 5))
  const saidParts = (s: ChatSession) => (s.transcript.at(-1)?.parts ?? []).filter((p) => p.kind === 'said')

  test('it joins the next request as the person\'s own message, and the run carries on', async () => {
    const first = held(read())
    const { s, requests, emitted } = session([first.script, says('Done, and checked y too.'), says('ok')])
    const run = s.send('fix x')
    await tick()
    await s.send('also check y')
    assert.deepEqual(saidParts(s), [{ kind: 'said', id: 'id-3', text: 'also check y', delivered: false }], 'shown in the turn, waiting')
    first.release()
    await run
    assert.equal(requests.length, 2, 'one run, not a second turn')
    const last = requests[1]!.messages.at(-1)!
    assert.deepEqual(last, { role: 'user', content: `also check y\n\n${SAID_NOTE}` })
    assert.equal(requests[1]!.messages.at(-2)!.role, 'tool', 'after the step it arrived at')
    assert.deepEqual(saidParts(s), [{ kind: 'said', id: 'id-3', text: 'also check y', delivered: true }])
    assert.deepEqual(emitted.filter((m) => m.type === 'turn/said').map((m) => (m as { state: string }).state), ['waiting', 'delivered'])

    // A later turn still knows it was asked for, on the message it belonged to.
    await s.send('thanks')
    assert.equal(requests[2]!.messages[0]!.content, `fix x\n\n${SAID_REPLAY_NOTE}\nalso check y`)
  })

  test('sent while the final answer streams, it is sent next as an ordinary message', async () => {
    const first = held(says('Here is the answer.'))
    const { s, requests } = session([first.script, says('And about y: fine.')])
    const run = s.send('explain x')
    await tick()
    await s.send('and y?')
    first.release()
    await run
    assert.equal(requests.length, 2)
    assert.equal(requests[1]!.messages.at(-1)!.content, 'and y?')
    assert.deepEqual((s.transcript[1]!.parts ?? []).filter((p) => p.kind === 'said'), [], 'taken out of the first turn')
  })

  test('Alt+Enter queues it for after the task, as before', async () => {
    const first = held(read())
    const { s, requests, emitted } = session([first.script, says('done'), says('next done')])
    const run = s.send('fix x')
    await tick()
    await s.send('then do z', undefined, undefined, 'queue')
    assert.equal(s.queued, 1)
    assert.deepEqual(saidParts(s), [])
    first.release()
    await run
    assert.equal(requests.length, 3)
    assert.equal(requests[2]!.messages.at(-1)!.content, 'then do z')
    assert.ok(emitted.some((m) => m.type === 'message' && m.message.pending))
  })

  test('Send now turns a queued prompt into a message for the running task', async () => {
    const first = held(read())
    const { s, requests, emitted } = session([first.script, says('done')])
    const run = s.send('fix x')
    await tick()
    await s.send('also y', undefined, undefined, 'queue')
    const queuedId = (emitted.findLast((m) => m.type === 'message') as { message: { id: string } }).message.id
    assert.equal(s.steerQueued(queuedId), true)
    assert.equal(s.queued, 0)
    assert.ok(emitted.some((m) => m.type === 'message/removed' && m.id === queuedId))
    first.release()
    await run
    assert.equal(requests.length, 2)
    assert.match(String(requests[1]!.messages.at(-1)!.content), /^also y/)
    assert.equal(s.steerQueued('gone'), false)
  })

  test('Stop gives back what the run never took, to the composer', async () => {
    const first = held(read())
    const { s, emitted } = session([first.script])
    const run = s.send('fix x')
    await tick()
    await s.send('wait, not that file')
    s.abort()
    await run
    assert.ok(emitted.some((m) => m.type === 'composerText' && m.text === 'wait, not that file'))
    assert.deepEqual(saidParts(s), [])
  })
})
