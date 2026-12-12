// =============================================================================
// The note ledger — a run's notes stay where they were first sent.
// =============================================================================
// The loop adds notes to a request: agent-core's plan note, the working state
// once old results are trimmed, a stagnation or cut-off note, a keep nudge.
// They used to ride on ONE request and be gone from the next, so every request
// rewrote the end of the one before it.
//
// On a transformer that cost a few hundred tokens. On a hybrid model (Qwen 3.5
// and later: most layers keep a running state, not a per-token cache)
// llama-server cannot rewind to an arbitrary token, only to a saved
// checkpoint, and a change that lands before the newest checkpoint sends it
// back to an older one. In the Jetlag runs (2026-12-08, Qwen4-35B-A3B) a run
// past its first trim re-read 45-58k tokens on EVERY request, about two
// minutes each, while llama-server reported a 98.8% match with the cache, so
// the difference sat at the very end, where the notes are. The person stopped
// the run each time. Before the trim it did not show: the working state only
// rides along once old results have been trimmed.
//
// So a note, once sent, stays: inside the tool result it was appended to, or
// as a user message right after the message it followed. Each request is the
// last one plus what is new, and the cache holds whatever the model is.
//
// Standing notes (the plan, the working state) are sent again only when their
// text changes; the copy already in the history says the same thing. A trim
// that stubs a tool result drops that result's note with it, and the standing
// notes are owed again, since the copy the model read may be the one gone.
//
// Keyed by the message objects of the run (agent-core's history), which keep
// their identity from request to request: the loop edits a stubbed result in
// place rather than replacing it.
//
// No `vscode` import.
// =============================================================================

import { isStub } from './context-budget.ts'

/** How agent-core's own tail notes (update-plan.mjs) begin. */
export const CORE_NOTE_PREFIX = '[Automatic note, not from the user]'

/** How agent-core's completion nudge begins (update-plan.mjs NUDGE_PREFIX): a
 *  one-off, not the standing plan note. */
const NUDGE_PREFIX = '[Automatic note, not from the user] These steps are still open:'

/** The line above the notes appended to a tool result: who is speaking. */
export const HARNESS_NOTE_HEADER = "--- From Yellowscript, the editor running this task (not part of the tool's output) ---"

/** This request's notes, by kind. */
export interface TailNotes {
  /** Sent once, when owed: a recovery, a cut-off, a keep nudge. */
  once?: ReadonlyArray<string | null | undefined>
  /** The run's working state (working-state.mjs): standing, sent when it changes. */
  working?: string | null
}

interface Message {
  role: string
  content?: unknown
}

/** Under what the person sent mid-run: who it is from, and what to do with it. */
export const SAID_NOTE =
  '(From Yellowscript: the person sent this while you were working. Take it into account and carry on with the task.)'

export interface NoteLedger {
  /**
   * The request to send: `messages` with every earlier note where it was
   * first sent, and this request's new notes at the end. agent-core's own
   * tail note (the last message, when it is one) is taken in too. Never edits
   * a message object: notes go on copies.
   *
   * `said`: what the person sent since the last request. It goes last, as a
   * user message of its own (their words are never folded into a tool
   * result), and stays there like a note.
   */
  render<M extends Message>(messages: M[], notes?: TailNotes, said?: readonly string[]): M[]
  /** Old results were stubbed: say the standing notes again next time. */
  afterTrim(): void
}

// The budget does not count notes, and does not need to: ContextTracker's
// overhead is the server's prompt size minus the messages' estimate, so the
// notes the last request carried are in it from the next request on.

export function createNoteLedger(): NoteLedger {
  /** Notes inside a tool result, by that result. */
  const inside = new WeakMap<object, string>()
  /** Notes sent as a user message right after a message, by that message. */
  const after = new WeakMap<object, string>()
  /** What the person sent mid-run, as a user message after that, by the same message. */
  const spoken = new WeakMap<object, string>()
  /** The standing notes' text as last sent. */
  const lastSent: { plan: string | null; working: string | null } = { plan: null, working: null }

  const add = (map: WeakMap<object, string>, key: object, text: string) => {
    const was = map.get(key)
    // A request refused before it streamed is sent again with the same note.
    if (was && (was === text || was.endsWith(`\n\n${text}`))) return
    map.set(key, was ? `${was}\n\n${text}` : text)
  }

  return {
    render<M extends Message>(messages: M[], notes: TailNotes = {}, said: readonly string[] = []): M[] {
      let list = messages
      // agent-core sends its plan note (or the completion nudge) as a user
      // message of its own at the end: take it in. A lone first message is
      // the person's, never a note, whatever it starts with.
      let core: string | null = null
      const last = list.at(-1)
      if (last && last.role === 'user' && typeof last.content === 'string' && last.content.startsWith(CORE_NOTE_PREFIX) && list.length > 1) {
        core = last.content
        list = list.slice(0, -1)
      }

      const fresh: string[] = []
      const plan = core && !core.startsWith(NUDGE_PREFIX) ? core : null
      if (core && !plan) fresh.push(core)
      if (plan && plan !== lastSent.plan) {
        fresh.push(plan)
        lastSent.plan = plan
      }
      for (const note of notes.once ?? []) if (note) fresh.push(note)
      const working = notes.working ?? null
      if (working && working !== lastSent.working) {
        fresh.push(working)
        lastSent.working = working
      }

      const tail = list.at(-1)
      if (fresh.length && tail) add(tail.role === 'tool' ? inside : after, tail, fresh.join('\n\n'))
      const words = said.map((s) => s.trim()).filter(Boolean)
      if (words.length && tail) {
        const was = spoken.get(tail)
        const text = `${words.join('\n\n')}\n\n${SAID_NOTE}`
        // Two arrivals at the same step (a reply dropped and asked again):
        // appended, so the message the server has read is not rewritten.
        spoken.set(tail, was ? `${was}\n\n${text}` : text)
      }

      const out: M[] = []
      let changed = list !== messages
      for (const m of list) {
        // A result stubbed to fit the window takes its note with it.
        if (m.role === 'tool' && inside.has(m) && isStub(m.content)) inside.delete(m)
        const note = inside.get(m)
        if (note) {
          out.push({ ...m, content: withNote(m.content, note) })
          changed = true
        } else {
          out.push(m)
        }
        const following = after.get(m)
        if (following) {
          out.push({ role: 'user', content: following } as M)
          changed = true
        }
        const person = spoken.get(m)
        if (person) {
          out.push({ role: 'user', content: person } as M)
          changed = true
        }
      }
      return changed ? out : messages
    },
    afterTrim() {
      lastSent.plan = null
      lastSent.working = null
    },
  }
}

/** A tool result's content with notes after it, under the header. */
function withNote(content: unknown, note: string): unknown {
  const text = `${HARNESS_NOTE_HEADER}\n${note}`
  if (typeof content === 'string') return `${content}\n\n${text}`
  if (Array.isArray(content)) return [...(content as unknown[]), { type: 'text', text }]
  return text
}
