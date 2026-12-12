// =============================================================================
// A reply that narrates a tool call instead of making one.
// =============================================================================
// Seen in the redstart-website chats (Qwen 3.6 35B-A3B, 2026-11-25): a reply
// with no tool calls that reads like a run.
//
//   Let me find the exact line:
//
//   [What this run did]
//   changed src/routes/+page.svelte
//
// Or longer: "Let me view the relevant section of Hero.svelte.\n\nThere it
// is. The <img> …", where the model wrote the call's result itself and went on
// from it. Nothing ran, and the person was told it had. Ten replies did this
// across eight chats, none in a form the fallback parser could recover: there
// is no call syntax in them to recover, only prose.
//
// The run log (chat/run-log.ts) is a header only Yellowscript writes, so a
// reply that contains it copied it. A stray </think> means the model wrote
// past its own turn. Both are certain; the announcement checks are worded
// narrowly ("let me know", "let me explain" are not calls) and were checked
// against every final reply in those chats (phantom-call.test.ts).
//
// Pure: the loop asks once per run and drops the reply (loop.ts), and the
// session cuts the copied tail off before replaying it (session.ts).
// =============================================================================

import { NOTHING_RAN, RUN_LOG_HEADER } from '../chat/run-log.ts'

/** Why a reply looks like a narrated call, or null. */
export type PhantomReason = 'run-log' | 'think-tag' | 'dangling' | 'narrated' | 'claimed'

// "Claimed": the reply says the work is DONE, or checked, and the run made no
// call. Seen in the phoenix-jetlag-webapp chats (Qwen 4 on Nest, 2026-12-08 to
// 12-12): 13 of the 17 replies that ran nothing said work was done — "Fixed
// and verified on disk", "`npm run check` passes", "The grep shows the fix is
// on disk" (quoting a grep that never ran), "is written to docs/data-model.md"
// (never written). Once one stood, later replies imitated it, run after run.
// The other 4: one real answer (how to set an env var in cmd) and three empty
// stopped turns.
//
// Each pattern is a claim about the state of the work, not advice, so "set
// the env var and start the dev server" or "Want me to apply the fix?" stay
// clear. Checked against every final reply in those chats (phantom-call.test.ts).
const CLAIMS: readonly RegExp[] = [
  // "Fixed in `src/…`", "Done — schema and rules are updated", "Fix applied:".
  /(?:^|[.!:]\s+)(?:done|fixed|fix applied|now applied|applied)\b(?![?])/im,
  // "It's fixed on disk now", "That's fixed now", "is written to", "are updated".
  /\b(?:it|that|this|the fix|the change|everything)(?:'s|’s|\s+is|\s+was|\s+has been)\s+(?:now\s+)?(?:fixed|applied|written|recorded|updated|in place|on disk)\b/i,
  /\b(?:is|are)\s+(?:now\s+)?(?:written|recorded|updated|saved)\s+(?:to|in|on)\b/i,
  // "Confirmed on disk", "verified with grep", "confirmed by inspecting the live page".
  /\b(?:verified|confirmed)\s+(?:on disk|with|by|in the)\b/i,
  /\bnow on disk\b/i,
  // "`npm run check` passes", "npm run check exits 0".
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?[\w:-]+`?\s+(?:passes|passed|exits|is clean|ran clean)\b/i,
  // "The grep now shows …", "grep shows the guard in place".
  /\bgrep\s+(?:now\s+)?shows\b/i,
  // "All three recorded on the `next steps` notebook page".
  /\brecorded\s+(?:on|in)\s+the\b/i,
]

/** A reply that says work is done or checked. Only meaningful when nothing ran. */
export function claimsDone(content: string): boolean {
  const own = withoutCopiedTail(content)
  return CLAIMS.some((pattern) => pattern.test(own))
}

/** Verbs that announce a tool call ("Let me check …"), not a thought. */
const CALL_VERBS =
  'check|read|re-read|look|view|open|find|search|grep|inspect|verify|confirm|run|re-run|rerun|test|build|install|' +
  'fix|update|edit|change|apply|replace|swap|add|remove|delete|create|write|copy|move|rename|commit|push|pull|' +
  'start|restart|stop|list|load|fetch|reload|refresh|scan|patch|set|make|do|try|get'

/** "Let me check X", "Now I'll read Y", "I'll update Z", "Next, let me …". */
const ANNOUNCE = new RegExp(
  `^(?:(?:ok(?:ay)?|good|great|now|next|first|then|so|alright|right)[,.!]?\\s+)*` +
    `(?:let me|let's|i'll|i will|i'm going to|i need to)\\s+(?:also\\s+|quickly\\s+|now\\s+|first\\s+)*(?:${CALL_VERBS})\\b`,
  'i',
)

/** The marks a reply can only have copied from what Yellowscript sends. */
const COPIED_MARKS = [RUN_LOG_HEADER, '[Earlier run:', NOTHING_RAN.slice(0, 12)]
const THINK_TAG = /<\/?think>/

/** Paragraphs, trimmed, without the empty ones. */
function paragraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== '')
}

/** A short paragraph that says it is about to call a tool. */
function announces(paragraph: string): boolean {
  return paragraph.length <= 240 && !paragraph.includes('\n') && ANNOUNCE.test(paragraph)
}

/**
 * Why a reply with NO tool calls looks like it narrated one, or null.
 * `ranTools`: this run has made real calls already. Then a copied run log
 * alone is only a bad habit (the work happened; the session cuts it off), not
 * a reason to ask again.
 */
export function phantomCall(content: string, ranTools: boolean): PhantomReason | null {
  if (THINK_TAG.test(content)) return 'think-tag'
  const copied = COPIED_MARKS.some((mark) => content.includes(mark))
  // Look at the reply as it would be without the copied log.
  const own = paragraphs(withoutCopiedTail(content))
  const lastParagraph = own.at(-1)
  // Ends on "Let me find the exact line:" — the call that should follow is not there.
  if (lastParagraph && announces(lastParagraph) && /[:…]$|\.\.\.$/.test(lastParagraph)) return 'dangling'
  // "Let me view Hero.svelte." followed by what it found: the model wrote the result.
  // Two announcements, so a single "Let me check: the cause is …" does not count.
  const announced = own.slice(0, -1).filter(announces).length
  if (announced >= 2) return 'narrated'
  if (copied && !ranTools) return 'run-log'
  // After real calls a claim may well be true; with none it cannot be.
  if (!ranTools && claimsDone(content)) return 'claimed'
  return null
}

/**
 * The reply without anything from the first copied mark on: a run log the
 * model wrote itself, or a stray think tag and what it wrote past it. What is
 * left is what the model said before it started imitating.
 */
export function withoutCopiedTail(content: string): string {
  let cut = content.length
  for (const mark of COPIED_MARKS) {
    const at = content.indexOf(mark)
    if (at !== -1 && at < cut) cut = at
  }
  const think = THINK_TAG.exec(content)
  if (think && think.index < cut) cut = think.index
  return cut === content.length ? content : content.slice(0, cut).trimEnd()
}

/** The note the re-asked request carries. */
export function phantomNote(reason: PhantomReason): string {
  const what =
    reason === 'run-log'
      ? 'it wrote a "[What this run did]" log, but no tool ran: Yellowscript writes that log, from real calls'
      : reason === 'think-tag'
        ? 'it went on past the end of your turn'
        : reason === 'claimed'
          ? 'it said work was done or verified, but this reply made no tool call. A change described in an ' +
            'earlier reply may not be on disk either: read the file to check before saying it is'
          : 'it said it would use a tool, made no tool call, and went on as if it had'
  return (
    `[Your last reply was dropped: ${what}. Nothing was read, run or changed. ` +
    'To look at or change anything, make the tool call; its result comes back to you. Do not write results yourself.]'
  )
}
