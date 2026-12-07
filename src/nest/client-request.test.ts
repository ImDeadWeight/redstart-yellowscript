// =============================================================================
// What a chat request carries to the Nest (client-tool placement, Phase 6 gap).
// =============================================================================
// Every completion names the app (`redstart_client: 'yellowscript'`), so the
// Nest's placement rule knows Yellowscript by declaration, not only by its
// ys_* tool names or a client key's surface. The caller's fields pass through.
// =============================================================================

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { NestClient } from './client.ts'

test('a chat completion names the app and keeps the request', async () => {
  const bodies: Array<Record<string, unknown>> = []
  const client = new NestClient('http://nest.test', {
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })

  await client.streamChatCompletion({ messages: [{ role: 'user', content: 'hi' }], redstart_project: 'p1' }, {})

  assert.equal(bodies.length, 1)
  const [body] = bodies
  assert.equal(body?.redstart_client, 'yellowscript')
  assert.equal(body?.redstart_project, 'p1')
  assert.equal(body?.stream, true)
})
