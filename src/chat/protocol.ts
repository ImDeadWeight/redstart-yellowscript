// =============================================================================
// The extension ↔ webview message contract.
// =============================================================================
// This is the load-bearing interface of the whole extension: every later phase
// (tool approval cards, diff review, checkpoints, modes) adds message types
// here rather than changing the ones below. Four rules make that possible.
//
// 1. THE HOST IS THE SOURCE OF TRUTH; THE WEBVIEW IS A RENDERER.
//    VSCode destroys a webview's DOM whenever the panel is hidden, and rebuilds
//    it from scratch on reveal. So the webview owns no state it cannot be handed
//    again: on `ready` the host replies with a full `conversation` snapshot and
//    the webview redraws from zero. Anything the webview accumulated is a cache,
//    never the record.
//
// 2. EVERY STREAMING MESSAGE CARRIES ITS TURN id.
//    A late delta from an aborted turn must not append itself to the turn that
//    replaced it. In Phase 2 the same id is what attaches a tool-call card to
//    the right assistant message.
//
// 3. TEXT CHANNELS ARE TEXT; STRUCTURE GETS ITS OWN MESSAGE TYPE.
//    `content` and `reasoning` are both plain streamed text, so they share one
//    delta message discriminated by `channel`. Tool calls are structured, so in
//    Phase 2 they arrive as their own message type — resisting the temptation to
//    make them a third channel is what keeps that addition non-breaking.
//
// 4. NO SECRETS CROSS THE BOUNDARY.
//    The webview never receives a token, an API key, or an Authorization header.
//    The extension host owns every HTTP request. The gateway's CORS policy would
//    technically permit the webview to call the Nest directly; it must not.
//
// Both sides import these types, so a change that breaks one breaks the other's
// typecheck — which is the point.
// =============================================================================

import type { StreamChannel } from '../nest/streaming.ts'
import type { ToolEffect } from '../tools/types.ts'
import { parseAttachments } from './attachments.ts'
import type { SaidState, TurnPart } from './turn-parts.ts'
import type { SettingView } from './settings.ts'

export type { TurnPart } from './turn-parts.ts'

/**
 * Bumped when a message shape changes incompatibly. The webview announces the
 * version it was built with; a mismatch means VSCode served a cached bundle
 * from a previous install, and the host says so rather than half-working.
 */
export const PROTOCOL_VERSION = 9

// ---------------------------------------------------------------------------
// Shared view model
// ---------------------------------------------------------------------------

export type ChatRole = 'user' | 'assistant'

/** One rendered message. `reasoning` is kept separate so the UI can collapse it
 *  and so it can be excluded from the next request's context if desired. */
export interface ChatMessageView {
  id: string
  role: ChatRole
  content: string
  reasoning?: string
  /** Set on a failed turn; rendered as an inline error rather than as content. */
  error?: string
  /** True while this turn is still streaming. */
  streaming?: boolean
  /** A tool call the model is writing right now (webview only; cleared when
   *  the call arrives whole or the turn ends). */
  drafting?: { tool: string; chars: number }
  /** True when the user stopped this turn — partial content is still valid. */
  aborted?: boolean
  /** True while this prompt is queued behind a turn that is still running. It
   *  becomes part of the transcript (pending flips to false) when its turn
   *  starts, so a queued prompt shows in order, greyed, until then. */
  pending?: boolean
  stats?: TurnStats
  /** Every request this turn made, in order (`stats` is the last one's). */
  requests?: RequestStats[]
  /** A user message that ran a workflow: the content is the text Nest
   *  composed (what the model reads); this is what the bubble shows. */
  workflow?: { name: string; title: string }
  /** The tools this assistant turn ran, in order. Kept on the turn (not only
   *  sent as live messages) so a rebuilt panel can draw the cards again. */
  tools?: ToolCardView[]
  /** The turn in the order it happened: thoughts, text and tool calls
   *  (chat/turn-parts.ts). Absent on turns saved before it existed, which
   *  draw from `content`, `reasoning` and `tools` instead. */
  parts?: TurnPart[]
  /** A user message's images, files and selections (chat/attachments.ts). */
  attachments?: AttachmentView[]
  /** What this turn's run changed (writes, commands, processes, page
   *  checks), in order. Sent to the model after the turn's text on later
   *  requests (chat/run-log.ts), and drawn as the task summary. */
  run?: ToolEffect[]
  /** Artifacts this turn's Nest tools made or changed (artifacts plan §11),
   *  from each result's [artifact: …] line, drawn as cards. */
  artifacts?: ArtifactCardView[]
}

/** An artifact a tool made or changed: its id, where it stands, and the
 *  link Nest put in the result (Open: <url>), opened by Open in Redstart. */
export interface ArtifactCardView {
  id: string
  revision: number | 'draft'
  title?: string
  url?: string
}

/** Something attached to a user message. A file's content is read by the
 *  host when the message is sent and kept, so later requests repeat it. */
export type AttachmentView =
  | { kind: 'image'; name: string; dataUrl: string }
  | { kind: 'file'; path: string; content?: string; lines?: number; outline?: boolean }
  | { kind: 'selection'; path: string; startLine: number; endLine: number; text: string }

/** One tool call on an assistant turn. */
export interface ToolCardView {
  callId: string
  name: string
  /** The raw arguments string, as the model sent it. */
  arguments: string
  /** True when the call was recovered from the model's text. */
  recovered: boolean
  status: 'running' | 'done' | 'error'
  /** One line for the card, once the call has finished. */
  summary?: string
  truncated?: boolean
  /** A command's output, its last part: what the card shows under the command. */
  output?: string
}

/** The assistant's ask_user question, waiting for the person (agent-core). */
export interface QuestionView {
  /** The tool call that asked; an answer names it so a late one cannot
   *  answer a different question. */
  id: string
  question: string
  options?: string[]
  multiSelect: boolean
  /** Two to four questions asked together, shown as tabs. The fields above
   *  mirror the first, for a view that shows only one. */
  questions?: QuestionItemView[]
}

/** One question of a several-question card. */
export interface QuestionItemView {
  /** The tab label; absent: "Question N". */
  header?: string
  question: string
  options?: string[]
  multiSelect: boolean
}

/**
 * A tool call waiting for the person to allow or deny it: a command, a file
 * write, or one of Nest's own tools. Shown as a card above the composer, like
 * a question. The host holds the decision; the card only names a choice.
 */
export interface ApprovalView {
  /** Names this request, so a late click cannot decide the next one. */
  id: string
  kind: 'command' | 'write' | 'tool'
  /** What is being asked, e.g. "Run a command". */
  title: string
  /** The thing itself: the command line, the tool name, the write's label. */
  subject: string
  /** Where it runs, the arguments, a note on what "always" means. */
  detail?: string
  /** For a write: each file and its unified diff. */
  files?: ApprovalFileView[]
  /** In display order. Deny is always among them. */
  options: ApprovalOptionView[]
  /** More waiting behind this one (parallel tool calls). */
  queued: number
}

export interface ApprovalFileView {
  path: string
  change: 'create' | 'edit' | 'delete'
  diff: string
}

export interface ApprovalOptionView {
  id: string
  label: string
  /** allow: this once; always: and remember it; deny: do not run. */
  kind: 'allow' | 'always' | 'deny'
  /** What the choice grants in full, shown on hover: the button keeps a short
   *  label, since the card already shows the command. */
  detail?: string
}

export interface PlanStepView {
  text: string
  status: 'pending' | 'in_progress' | 'done' | 'skipped'
  note?: string
}

/** What a conversation shows around its transcript. Sent with `init` and
 *  `conversation`, and on its own as `conversationState` when it changes. */
export interface ConversationState {
  /** The question the flow is waiting on, or null. */
  question: QuestionView | null
  /** The update_plan checklist, or null with no plan. */
  plan: PlanStepView[] | null
  /** True while the flow waits at the turn limit for "keep going?". */
  atTurnLimit: boolean
  /** The tool call waiting to be allowed or denied, or null. */
  approval: ApprovalView | null
  /** A run that was still going when the window closed or crashed. */
  interrupted?: InterruptedView | null
  /** How full the model's context window is, as of the last request. */
  context?: ContextUsageView | null
}

/** The context meter's numbers. */
export interface ContextUsageView {
  /** Tokens in the last request and its reply. */
  used: number
  /** The model's window; null while unknown. */
  size: number | null
  /** Older tool results were trimmed to fit, this many times in this chat's
   *  latest run. */
  trimmed?: number
}

/** A run cut off by a reload or a crash, offered to be continued. */
export interface InterruptedView {
  startedAt: number
  /** The background commands it had running, which stopped with the window. */
  processes: string[]
}

/** What a running turn records with the conversation, so a reload can tell
 *  it was cut off. Cleared when the run ends. */
export interface InFlightRun {
  startedAt: number
  processes: { id: string; command: string; cwd: string }[]
}

/** A Nest project, as the Projects page lists it. */
export interface ProjectView {
  id: string
  name: string
  /** The first part of its instructions, for the list. */
  instructions?: string
  folder?: string
}

/** A Nest workflow (an MCP prompt), as the Workflows page and `/` list it. */
export interface WorkflowView {
  name: string
  title: string
  description?: string
  arguments: Array<{ name: string; description?: string; required: boolean }>
}

/** The pages that take over the panel. */
export type PageName = 'projects' | 'workflows' | 'settings'
export const PAGE_NAMES: readonly PageName[] = ['projects', 'workflows', 'settings']

export const EMPTY_CONVERSATION_STATE: ConversationState = { question: null, plan: null, atTurnLimit: false, approval: null }

/** The person's answer to a question; null is Skip. */
export interface AnswerView {
  chosen?: string[]
  text?: string
  /** A several-question card: one reply per question, in order (null: not answered). */
  answers?: Array<{ chosen?: string[]; text?: string } | null>
}

export interface TurnStats {
  tokensPerSecond?: number
  promptTokens?: number
  completionTokens?: number
  /** The whole context the last request filled: prompt (cached too) and reply. */
  contextTokens?: number
  /** 'stop', 'length', 'tool_calls' … straight from the model. */
  finishReason?: string
}

/**
 * One request of a turn, as llama-server counted it. Kept for every request
 * so a saved transcript shows where the prompt cache held and where the
 * server had to read the prompt again (docs/PLAN-prompt-cache.md): `read`
 * near the whole prompt on a request that is not the first is a full re-read.
 * Short keys: a long run saves a few hundred of these.
 */
export interface RequestStats {
  /** Prompt tokens the server processed: not taken from its cache. */
  read: number
  /** Prompt tokens taken from its cache. */
  cached: number
  /** Tokens it generated. */
  out?: number
  /** Milliseconds spent processing the prompt. */
  ms?: number
  /** Old messages were edited to fit the window just before this request. */
  trimmed?: true
}

/** One conversation tab. `busy` and `queued` let the strip show a running tab
 *  and how many prompts are waiting behind it, without the webview tracking
 *  every conversation's stream. */
export interface ConversationView {
  id: string
  title: string
  busy: boolean
  queued: number
  /** Unsent composer text, restored when the tab is opened. */
  draft: string
}

/**
 * Everything the webview needs to decide what to render around the transcript:
 * whether it can send, and what to say if it can't.
 *
 * A flattened projection of ConnectionState rather than the state itself — the
 * webview should not have to know the shape of the connection state machine,
 * and Phase 2 will add fields here (active tool count, approval mode) without
 * touching that machine.
 */
export interface SessionSnapshot {
  connection: 'disconnected' | 'discovering' | 'connecting' | 'unauthenticated' | 'connected' | 'error'
  /** Human-readable explanation of `connection`, ready to display. */
  detail: string
  /** Present once connected. Not a secret — but still only for display. */
  serverUrl?: string
  model?: string
  /** False whenever sending would fail: only when not connected. A queued turn
   *  is allowed even while `busy`, so this no longer depends on `busy`. */
  canSend: boolean
  /** True while the active conversation's turn is streaming, so the UI can offer Stop. */
  busy: boolean
  /** Prompts waiting behind the active conversation's running turn. */
  queued: number
  /** The Nest project this workspace is linked to. */
  project?: { id: string; name: string }
  /** The model reads images; false: the composer says so instead of sending them. */
  vision?: boolean
  /** The `serverUrl` setting, when one is saved. Unset means discovery. */
  configuredUrl?: string
}

/** The longest a tab's label gets, ellipsis included. The full title stays
 *  in the store, and shows in history and on hover. */
export const TAB_LABEL_MAX = 25

/** A chat's title cut to fit its editor tab. */
export function tabLabel(title: string): string {
  const t = title.trim() || 'New chat'
  return t.length <= TAB_LABEL_MAX ? t : `${t.slice(0, TAB_LABEL_MAX - 1).trimEnd()}…`
}

// ---------------------------------------------------------------------------
// webview → host
// ---------------------------------------------------------------------------

export type WebviewMessage =
  /** Sent once per webview lifetime, after the DOM is built. The host answers
   *  with `init`. Also re-sent after VSCode rebuilds a hidden view. */
  | { type: 'ready'; protocolVersion: number; /** The conversation this view showed before it was rebuilt or the window reloaded. */ conversationId?: string }
  /** `queue`: wait for the running task to end (Alt+Enter) instead of joining it. */
  | { type: 'send'; text: string; attachments?: AttachmentView[]; queue?: boolean }
  /** Send now: a queued prompt joins the running task at its next step. */
  | { type: 'steerQueued'; id: string }
  /** The @ picker: workspace files matching `query`. */
  | { type: 'searchFiles'; query: string }
  | { type: 'abort' }
  | { type: 'newConversation' }
  | { type: 'listConversations' }
  | { type: 'switchConversation'; id: string }
  | { type: 'createConversation' }
  | { type: 'deleteConversation'; id: string }
  /** The composer's unsent text for a conversation ('' when cleared). */
  | { type: 'saveDraft'; id: string; text: string }
  /** Delegate to an extension command — the webview never drives connection or
   *  auth logic itself, it only asks for the command the user clicked. */
  | { type: 'runCommand'; command: 'connect' | 'signIn' | 'showStatus' }
  /** Save the Nest's address and connect to it. Empty: back to discovery. */
  | { type: 'setServerUrl'; url: string }
  /** Webview-side sign-in form submission. Carries credentials directly so the
   *  host can call the manager without native dialogs. */
  | { type: 'signIn'; method: 'password'; username: string; password: string }
  | { type: 'signIn'; method: 'apiKey'; key: string }
  | { type: 'signIn'; method: 'clientKey' }
  /** History panel actions. */
  | { type: 'openHistory' }
  | { type: 'searchHistory'; query: string }
  | { type: 'deleteHistory'; id: string }
  | { type: 'restoreHistory'; id: string }
  /** Load a page's data; the host answers with `projects`, `workflows` or `settings`. The webview decides what is on screen. */
  | { type: 'loadPage'; page: PageName }
  /** Link this workspace to a Nest project, or unlink it (null). */
  | { type: 'linkProject'; id: string | null }
  | { type: 'createProject'; name: string }
  /** The Settings page: change one redstartYellowscript.* setting. The host checks `value` against the setting. */
  | { type: 'updateSetting'; key: string; value: unknown }
  /** The settings page's Check now: the same as "Yellowscript: Check for Updates". */
  | { type: 'checkForUpdates' }
  /** Run a workflow with its argument values. */
  | { type: 'runWorkflow'; name: string; args: Record<string, string> }
  /** Answer the open question (`id` is its QuestionView id); null skips it. */
  | { type: 'answer'; id: string; answer: AnswerView | null }
  /** Decide the open approval (`id` is its ApprovalView id); `choice` is one
   *  of its option ids. */
  | { type: 'approve'; id: string; choice: string }
  /** Open one of a write approval's files as a diff in the editor. */
  | { type: 'openApprovalDiff'; id: string; index: number }
  /** Clear the active conversation's plan (the × on the checklist). */
  | { type: 'clearPlan' }
  /** At the turn limit: keep going, or stop. */
  | { type: 'continueAtLimit'; go: boolean }
  /** An interrupted run: continue it (restarting its processes first, when
   *  `restart`), or put the card away. */
  | { type: 'resumeTask'; restart: boolean }
  | { type: 'dismissInterrupted' }
  /** The task summary: open a file's diff since the run (`turnId`) began. */
  | { type: 'openTaskDiff'; turnId: string; path: string }
  /** The task summary: undo every write of the run `turnId`. */
  | { type: 'revertTask'; turnId: string }
  | { type: 'openArtifact'; turnId: string; id: string }
  /** Stop a background process Yellowscript started (p1), from the task card. */
  | { type: 'stopProcess'; id: string }

/** A background process still running, for the task cards' Stop buttons. */
export interface RunningProcessView {
  id: string
  command: string
  url?: string
  /** The conversation that started it. */
  chat?: string
  debugPort?: number
}

// ---------------------------------------------------------------------------
// host → webview
// ---------------------------------------------------------------------------

export type HostMessage =
  /** The background processes running now; sent on every start, address and exit. */
  | { type: 'processes'; running: RunningProcessView[] }
  /** Full state handoff in reply to `ready`. Always safe to apply from scratch. */
  | {
      type: 'init'
      protocolVersion: number
      session: SessionSnapshot
      messages: ChatMessageView[]
      conversationId: string | null
      state: ConversationState
    }
  | { type: 'session'; session: SessionSnapshot }
   /** Replace the whole transcript (switch / restore). Now carries which tab it
    *  belongs to so a delta for a background tab can be dropped or buffered. */
   | { type: 'conversation'; conversationId: string; messages: ChatMessageView[]; state: ConversationState }
   /** The Projects page's data. `projects` null while loading. */
   | { type: 'projects'; projects: ProjectView[] | null; linkedId: string | null; error?: string }
   /** The account's workflows, for the page and for `/`. */
   | { type: 'workflows'; workflows: WorkflowView[] | null; error?: string }
   /** The Settings page's data, sent again whenever a setting changes. */
   | { type: 'settings'; settings: SettingView[] }
   /** Show a page (sent by a command, e.g. "Choose Project"). */
   | { type: 'showPage'; page: PageName }
   /** The question, plan or turn-limit wait changed for a conversation. */
   | { type: 'conversationState'; conversationId: string; state: ConversationState }
   /** The full list of local conversations, for the tab strip. */
   | { type: 'conversationList'; conversations: ConversationView[]; activeId: string | null }
   /** The active conversation changed (switch / create / delete). */
   | { type: 'activeConversationChanged'; id: string | null }
  /** A message was added — user prompt or the empty assistant turn about to stream. */
  | { type: 'message'; conversationId: string; message: ChatMessageView }
  | { type: 'turn/delta'; conversationId: string; id: string; channel: StreamChannel; text: string }
  | { type: 'turn/completed'; conversationId: string; id: string; stats?: TurnStats; aborted?: boolean }
  | { type: 'turn/failed'; conversationId: string; id: string; message: string }
  /** Text for the composer: queued messages that Stop did not send. */
  | { type: 'composerText'; conversationId: string; text: string }
  /** A line about the run itself in the turn's timeline (a stagnation recovery). */
  | { type: 'turn/notice'; conversationId: string; id: string; text: string }
  /** Something the person sent while turn `id` ran: shown in its timeline
   *  ('waiting'), given to the model at its next step ('delivered'), or taken
   *  back because the run ended first ('withdrawn'). */
  | { type: 'turn/said'; conversationId: string; id: string; saidId: string; text: string; state: SaidState }
  /** A queued prompt left the queue without being sent as its own message
   *  (Send now made it part of the running task). */
  | { type: 'message/removed'; conversationId: string; id: string }
  /** The model is writing a tool call: its name (empty until known) and how
   *  long its arguments are so far. Progress only; the call itself comes as
   *  `tool/call` once it is whole. */
  | { type: 'turn/drafting'; conversationId: string; id: string; tool: string; chars: number }
  // Tool activity gets its own message types rather than a third text channel.
  // A tool call is STRUCTURE, and `turn/delta` carries text — repurposing it
  // would mean the renderer parsing prose to find out what ran. Both carry the
  // turn id so a late message from an aborted turn cannot attach itself to the
  // turn that replaced it.
  | { type: 'tool/call'; conversationId: string; turnId: string; callId: string; name: string; arguments: string; recovered: boolean }
  | {
      type: 'tool/result'
      conversationId: string
      turnId: string
      callId: string
      name: string
      /** One line for the card. The full output goes to the model, not here —
       *  a 20k-character file listing is not something to render in a chat
       *  bubble, and the user can open the file themselves. */
      summary: string
      isError: boolean
      truncated: boolean
      /** What the call changed, for the run's task summary. */
      effect?: ToolEffect
      /** A command's output tail, for the card. */
      output?: string
    }
   /** Non-fatal notice to show inline (e.g. a server-side tool denial in Phase 2). */
    | { type: 'notice'; level: 'info' | 'warning' | 'error'; message: string }
    /** The @ picker's answer: workspace files matching `query`. */
    | { type: 'fileMatches'; query: string; paths: string[] }
    /** Put a chip in the composer (the editor's "Add to Yellowscript"). */
    | { type: 'addAttachment'; attachment: AttachmentView }
    /** Phase 4: the current tool-set inventory (local ys_* + live Nest tools), sent
     *  so the webview can render the tool picker and grey out server-banned names.
     *  Each entry carries its origin so the card can show "runs on Nest" vs local. */
    | {
        type: 'tools'
        names: readonly string[]
      }
    /** History entries for the current account. Sent in response to `openHistory`
     *  and `searchHistory`. */
    | {
        type: 'historyList'
        conversations: readonly {
          id: string
          title: string
          lastAccessedAt: number
          messageCount: number
          draft?: boolean
          /** Still open in a tab, not closed to history. */
          open?: boolean
          /** Its run is still going. */
          running?: boolean
        }[]
      }
    /** Tells the webview to open (and populate) the history panel. Sent by the
     *  extension when the user clicks the view-title history button. */
    | {
        type: 'showHistoryPanel'
        conversations: readonly {
          id: string
          title: string
          lastAccessedAt: number
          messageCount: number
          draft?: boolean
          /** Still open in a tab, not closed to history. */
          open?: boolean
          /** Its run is still going. */
          running?: boolean
        }[]
      }

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/**
 * Validate a message arriving from the webview.
 *
 * A webview is a browser context. Treat anything it posts as untrusted input and
 * check it structurally before acting — the alternative is a malformed message
 * throwing somewhere deep in the send path.
 */
export function parseWebviewMessage(value: unknown): WebviewMessage | null {
  if (typeof value !== 'object' || value === null) return null
  const msg = value as Record<string, unknown>

  switch (msg.type) {
    case 'ready':
      if (typeof msg.protocolVersion !== 'number') return null
      return typeof msg.conversationId === 'string' && msg.conversationId.length <= 200
        ? { type: 'ready', protocolVersion: msg.protocolVersion, conversationId: msg.conversationId }
        : { type: 'ready', protocolVersion: msg.protocolVersion }
    case 'send':
      if (typeof msg.text !== 'string') return null
      {
        const attachments = parseAttachments(msg.attachments)
        return {
          type: 'send',
          text: msg.text,
          ...(attachments.length ? { attachments } : {}),
          ...(msg.queue === true ? { queue: true } : {}),
        }
      }
    case 'searchFiles':
      return typeof msg.query === 'string' ? { type: 'searchFiles', query: msg.query.slice(0, 200) } : null
    case 'abort':
      return { type: 'abort' }
    case 'steerQueued':
      return typeof msg.id === 'string' && msg.id.length <= 200 ? { type: 'steerQueued', id: msg.id } : null
    case 'newConversation':
      return { type: 'newConversation' }
    case 'listConversations':
      return { type: 'listConversations' }
    case 'switchConversation':
      return typeof msg.id === 'string' ? { type: 'switchConversation', id: msg.id } : null
    case 'createConversation':
      return { type: 'createConversation' }
    case 'deleteConversation':
      return typeof msg.id === 'string' ? { type: 'deleteConversation', id: msg.id } : null
    case 'saveDraft':
      return typeof msg.id === 'string' && typeof msg.text === 'string'
        ? { type: 'saveDraft', id: msg.id, text: msg.text.slice(0, 100_000) }
        : null
    case 'runCommand':
      return msg.command === 'connect' || msg.command === 'signIn' || msg.command === 'showStatus'
        ? { type: 'runCommand', command: msg.command }
        : null
    case 'setServerUrl':
      return typeof msg.url === 'string' && msg.url.length <= 2_000 ? { type: 'setServerUrl', url: msg.url } : null
    case 'signIn':
      if (typeof msg.method !== 'string') return null
      if (msg.method === 'password') {
        return typeof msg.username === 'string' && typeof msg.password === 'string'
          ? { type: 'signIn', method: 'password', username: msg.username, password: msg.password }
          : null
      }
      if (msg.method === 'apiKey') {
        return typeof msg.key === 'string'
          ? { type: 'signIn', method: 'apiKey', key: msg.key }
          : null
      }
      if (msg.method === 'clientKey') {
        return { type: 'signIn', method: 'clientKey' }
      }
      return null
    case 'openHistory':
      return { type: 'openHistory' }
    case 'searchHistory':
      return typeof msg.query === 'string' ? { type: 'searchHistory', query: msg.query } : null
    case 'deleteHistory':
      return typeof msg.id === 'string' ? { type: 'deleteHistory', id: msg.id } : null
    case 'restoreHistory':
      return typeof msg.id === 'string' ? { type: 'restoreHistory', id: msg.id } : null
    case 'answer': {
      if (typeof msg.id !== 'string') return null
      if (msg.answer === null) return { type: 'answer', id: msg.id, answer: null }
      const answer = parseAnswer(msg.answer)
      return answer ? { type: 'answer', id: msg.id, answer } : null
    }
    case 'approve':
      return typeof msg.id === 'string' && typeof msg.choice === 'string'
        ? { type: 'approve', id: msg.id, choice: msg.choice }
        : null
    case 'openApprovalDiff':
      return typeof msg.id === 'string' && Number.isInteger(msg.index) && (msg.index as number) >= 0
        ? { type: 'openApprovalDiff', id: msg.id, index: msg.index as number }
        : null
    case 'clearPlan':
      return { type: 'clearPlan' }
    case 'resumeTask':
      return { type: 'resumeTask', restart: msg.restart === true }
    case 'dismissInterrupted':
      return { type: 'dismissInterrupted' }
    case 'stopProcess':
      return typeof msg.id === 'string' && /^p\d+$/.test(msg.id) ? { type: 'stopProcess', id: msg.id } : null
    case 'openTaskDiff':
      return typeof msg.turnId === 'string' && typeof msg.path === 'string' ? { type: 'openTaskDiff', turnId: msg.turnId, path: msg.path } : null
    case 'revertTask':
      return typeof msg.turnId === 'string' ? { type: 'revertTask', turnId: msg.turnId } : null
    case 'openArtifact':
      return typeof msg.turnId === 'string' && typeof msg.id === 'string' ? { type: 'openArtifact', turnId: msg.turnId, id: msg.id } : null
    case 'loadPage':
      return PAGE_NAMES.includes(msg.page as PageName) ? { type: 'loadPage', page: msg.page as PageName } : null
    case 'checkForUpdates':
      return { type: 'checkForUpdates' }
    case 'updateSetting':
      return typeof msg.key === 'string' && 'value' in msg ? { type: 'updateSetting', key: msg.key, value: msg.value } : null
    case 'linkProject':
      return msg.id === null || typeof msg.id === 'string' ? { type: 'linkProject', id: msg.id } : null
    case 'createProject':
      return typeof msg.name === 'string' && msg.name.trim() ? { type: 'createProject', name: msg.name.trim() } : null
    case 'runWorkflow': {
      if (typeof msg.name !== 'string' || !msg.name) return null
      if (typeof msg.args !== 'object' || msg.args === null || Array.isArray(msg.args)) return null
      const args: Record<string, string> = {}
      for (const [k, v] of Object.entries(msg.args as Record<string, unknown>)) {
        if (typeof v === 'string') args[k] = v
      }
      return { type: 'runWorkflow', name: msg.name, args }
    }
    case 'continueAtLimit':
      return typeof msg.go === 'boolean' ? { type: 'continueAtLimit', go: msg.go } : null
    default:
      return null
  }
}

/** An answer from the webview: at least one pick or some text, nothing else. */
function parseAnswer(value: unknown): AnswerView | null {
  if (typeof value !== 'object' || value === null) return null
  const a = value as Record<string, unknown>
  if (Array.isArray(a.answers)) {
    // At most four, each a reply or null; at least one answered.
    const answers = a.answers.slice(0, 4).map((r) => (r === null ? null : parseReply(r)))
    return answers.some((r) => r !== null) ? { answers } : null
  }
  return parseReply(a)
}

/** One reply: at least one pick or some text. */
function parseReply(value: unknown): { chosen?: string[]; text?: string } | null {
  if (typeof value !== 'object' || value === null) return null
  const a = value as Record<string, unknown>
  const out: { chosen?: string[]; text?: string } = {}
  if (Array.isArray(a.chosen)) {
    const chosen = a.chosen.filter((c): c is string => typeof c === 'string')
    if (chosen.length > 0) out.chosen = chosen
  }
  if (typeof a.text === 'string' && a.text.trim()) out.text = a.text.trim()
  return out.chosen || out.text ? out : null
}
