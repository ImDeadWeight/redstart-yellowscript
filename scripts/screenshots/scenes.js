// Scenes for the README screenshots: each is the host messages one screen needs.
// Everything happens in sample-workspace/Crestline (a cleaning-quote calculator).
// The webview drops an init whose version is not its own. shoot.mjs passes in
// PROTOCOL_VERSION from src/chat/protocol.ts, so this cannot fall behind again.
const V = window.PROTOCOL_VERSION
const CID = 'c1'

const connected = (extra = {}) => ({
  connection: 'connected',
  detail: 'Connected to Nest',
  serverUrl: 'https://nest.local:19443',
  model: 'qwen3-coder-30b-a3b',
  canSend: true,
  busy: false,
  queued: 0,
  project: { id: 'p1', name: 'Crestline' },
  vision: false,
  ...extra,
})

const tabs = (busy = false) => ({
  type: 'conversationList',
  activeId: CID,
  conversations: [
    { id: CID, title: 'Minimum charge on quotes', busy, queued: 0, draft: '' },
    { id: 'c2', title: 'Explain the hours estimate', busy: false, queued: 0, draft: '' },
  ],
})

const PROMPT = {
  id: 'u1',
  role: 'user',
  content:
    'Small jobs aren\'t worth the drive. Add a $150 minimum charge to computeQuote, show it as its own line on the quote, and cover it with a test.',
  attachments: [{ kind: 'file', path: 'src/lib/quote.ts', lines: 173 }],
}

const T = {
  read: { callId: 't1', name: 'ys_read_file', arguments: '{"path":"src/lib/quote.ts"}', recovered: false, status: 'done', summary: 'src/lib/quote.ts · 173 lines' },
  grep: { callId: 't2', name: 'ys_grep', arguments: '{"pattern":"computeQuote","path":"src"}', recovered: false, status: 'done', summary: '6 matches in 3 files' },
  readTest: { callId: 't3', name: 'ys_read_file', arguments: '{"path":"src/lib/quote.test.ts"}', recovered: false, status: 'done', summary: 'src/lib/quote.test.ts · 214 lines' },
  plan: {
    callId: 't4',
    name: 'update_plan',
    arguments: JSON.stringify({
      steps: [
        { text: 'Read the pricing and its tests', status: 'done' },
        { text: 'Add MINIMUM_CHARGE and a "Minimum charge" line', status: 'in_progress' },
        { text: 'Test small, borderline and large jobs', status: 'pending' },
        { text: 'Run the tests and the type check', status: 'pending' },
      ],
    }),
    recovered: false,
    status: 'done',
    summary: 'Plan saved. Next open step: Add MINIMUM_CHARGE and a "Minimum charge" line.',
  },
  edit: { callId: 't5', name: 'ys_replace', arguments: '{"path":"src/lib/quote.ts"}', recovered: false, status: 'done', summary: 'Edited src/lib/quote.ts (+14 −2)' },
  editTest: { callId: 't6', name: 'ys_replace', arguments: '{"path":"src/lib/quote.test.ts"}', recovered: false, status: 'done', summary: 'Edited src/lib/quote.test.ts (+22)' },
  test: {
    callId: 't7',
    name: 'ys_run_command',
    arguments: '{"command":"npm test","cwd":"."}',
    recovered: false,
    status: 'done',
    summary: 'Exit code 0 · 2.4s',
    output: [
      'Exit code 0 · 2.4s',
      '--- stdout ---',
      ' ✓ src/lib/quote.test.ts (27 tests) 18ms',
      ' ✓ src/routes/page.svelte.test.ts (3 tests) 41ms',
      '',
      ' Test Files  2 passed (2)',
      '      Tests  30 passed (30)',
      '   Duration  2.38s',
    ].join('\n'),
  },
  check: { callId: 't8', name: 'ys_diagnostics', arguments: '{}', recovered: false, status: 'done', summary: 'No problems in 2 files' },
}

const REASONING_1 =
  'The pricing is all in computeQuote. The total is taxable + tax, so the minimum should lift the pre-tax amount, or the customer pays tax on a number they never saw. I need to read the tests first to see how the lines are checked.'

const PLAN_WORKING = [
  { text: 'Read the pricing and its tests', status: 'done' },
  { text: 'Add MINIMUM_CHARGE and a "Minimum charge" line', status: 'in_progress' },
  { text: 'Test small, borderline and large jobs', status: 'pending' },
  { text: 'Run the tests and the type check', status: 'pending' },
]

const DIFF = `@@ -43,6 +43,9 @@
 // hourly labour rate
 const HOURLY_RATE = 25;

+// the least a visit is billed, before tax
+export const MINIMUM_CHARGE = 150;
+
 // frequency multiplier on estimated hours
 const FREQ_MULTIPLIER: Record<Frequency, number> = {
 \tweekly: 1.0,
@@ -105,9 +108,15 @@ export function computeQuote(inputs: QuoteInputs): QuoteResult {
 \tconst discount = subtotal * FREQ_DISCOUNT[freq];
 \tconst afterDiscount = round2(subtotal - discount);

-\t// tax (assume 8% for simplicity)
-\tconst taxable = round2(afterDiscount + addOnsTotal);
+\t// a small job is lifted to the minimum, then taxed
+\tconst beforeMinimum = round2(afterDiscount + addOnsTotal);
+\tconst topUp = round2(Math.max(0, MINIMUM_CHARGE - beforeMinimum));
+\tconst taxable = round2(beforeMinimum + topUp);
+
+\t// tax (assume 8% for simplicity)
 \tconst tax = round2(taxable * 0.08);
 \tconst total = round2(taxable + tax);
 `

function working() {
  return [
    {
      type: 'init',
      protocolVersion: V,
      conversationId: CID,
      session: connected({ busy: true }),
      messages: [
        PROMPT,
        {
          id: 'a1',
          role: 'assistant',
          content: '',
          streaming: true,
          drafting: { tool: 'ys_replace', chars: 612 },
          tools: [T.read, T.grep, T.readTest, T.plan],
          parts: [
            { kind: 'reasoning', text: REASONING_1 },
            { kind: 'tool', callId: 't1' },
            { kind: 'tool', callId: 't2' },
            { kind: 'tool', callId: 't3' },
            {
              kind: 'text',
              text:
                'The total is built in `computeQuote` from the discounted subtotal plus add-ons, then taxed at 8%. I\'ll apply the minimum **before tax**, so a 500 sqft office comes to $150 + $12 tax, and add a `Minimum charge` line only when it applies.',
            },
            { kind: 'tool', callId: 't4' },
          ],
        },
      ],
      state: { question: null, plan: PLAN_WORKING, atTurnLimit: false, approval: null, context: { used: 14_200, size: 32_768 } },
    },
    tabs(true),
  ]
}

function approval() {
  const [init, list] = working()
  const msg = init.messages[1]
  delete msg.drafting
  msg.tools = [...msg.tools, { ...T.edit, status: 'running', summary: undefined }]
  msg.parts = [...msg.parts, { kind: 'tool', callId: 't5' }]
  init.state = {
    ...init.state,
    approval: {
      id: 'ap1',
      kind: 'write',
      title: 'Edit a file',
      subject: 'src/lib/quote.ts',
      detail: 'A checkpoint is taken first: Revert this task undoes it.',
      files: [{ path: 'src/lib/quote.ts', change: 'edit', diff: DIFF }],
      options: [
        { id: 'allow', label: 'Apply', kind: 'allow' },
        { id: 'always', label: 'Always allow writes', kind: 'always' },
        { id: 'deny', label: 'Reject', kind: 'deny' },
      ],
      queued: 0,
    },
  }
  return [init, list]
}

function question() {
  const [init, list] = working()
  const msg = init.messages[1]
  delete msg.drafting
  msg.parts = msg.parts.slice(0, 4)
  msg.tools = [T.read, T.grep, T.readTest]
  msg.parts.push({
    kind: 'text',
    text: 'Two of the existing tests price jobs under $150 and expect the old totals, so this is a pricing decision rather than a code one.',
  })
  init.state = {
    ...init.state,
    plan: null,
    question: {
      id: 'q1',
      question: 'Which quotes should the $150 minimum apply to?',
      multiSelect: false,
      options: [
        'Every quote, whatever the frequency',
        'One-off and weekly visits only (nightly contracts are already discounted)',
        'Every quote, but after the frequency discount',
      ],
    },
  }
  return [init, list]
}

function done() {
  return [
    {
      type: 'init',
      protocolVersion: V,
      conversationId: CID,
      session: connected(),
      messages: [
        PROMPT,
        {
          id: 'a1',
          role: 'assistant',
          content: 'done',
          tools: [T.read, T.grep, T.readTest, T.plan, T.edit, T.editTest, T.test, T.check],
          parts: [
            { kind: 'reasoning', text: REASONING_1 },
            { kind: 'tool', callId: 't1' },
            { kind: 'tool', callId: 't2' },
            { kind: 'tool', callId: 't3' },
            { kind: 'tool', callId: 't4' },
            { kind: 'tool', callId: 't5' },
            { kind: 'tool', callId: 't6' },
            { kind: 'tool', callId: 't7' },
            { kind: 'tool', callId: 't8' },
            {
              kind: 'text',
              text: [
                'Done. Quotes now never come to less than **$150 before tax**.',
                '',
                '- `MINIMUM_CHARGE = 150` is exported from `quote.ts`, so the page can show it.',
                '- A job under the minimum gets a **Minimum charge** line for the difference, and tax is worked out on the lifted amount: a 500 sqft weekly office is now $150.00 + $12.00 tax.',
                '- Three new tests cover a small job, one exactly at $150, and a large job that is left alone. All 30 tests pass.',
              ].join('\n'),
            },
          ],
          run: [
            { kind: 'write', applied: true, files: [{ path: 'src/lib/quote.ts', isNew: false, isDeleted: false }], checkpoint: { revision: 'a', root: '.' } },
            { kind: 'write', applied: true, files: [{ path: 'src/lib/quote.test.ts', isNew: false, isDeleted: false }], checkpoint: { revision: 'b', root: '.' } },
            { kind: 'command', command: 'npm test', ran: true, exitCode: 0, autoRule: 'project check' },
          ],
          stats: { tokensPerSecond: 61.4, completionTokens: 1384, finishReason: 'stop' },
        },
      ],
      state: { question: null, plan: null, atTurnLimit: false, approval: null, context: { used: 19_850, size: 32_768 } },
    },
    tabs(false),
  ]
}

function login() {
  return [
    {
      type: 'init',
      protocolVersion: V,
      conversationId: null,
      session: {
        connection: 'unauthenticated',
        detail: 'Found a Nest at https://nest.local:19443. Sign in with your Redstart account.',
        serverUrl: 'https://nest.local:19443',
        canSend: false,
        busy: false,
        queued: 0,
      },
      messages: [],
      state: { question: null, plan: null, atTurnLimit: false, approval: null },
    },
  ]
}

function settings() {
  return [
    {
      type: 'init',
      protocolVersion: V,
      conversationId: CID,
      session: connected(),
      messages: [],
      state: { question: null, plan: null, atTurnLimit: false, approval: null },
    },
    tabs(false),
    { type: 'showPage', page: 'settings' },
    { type: 'settings', settings: window.SETTINGS_VIEW || [] },
  ]
}

window.SCENES = { login, working, approval, question, done, settings }
