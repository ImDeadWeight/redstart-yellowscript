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
export type PhantomReason = 'run-log' | 'think-tag' | 'dangling' | 'narrated' | 'claimed-change' | 'claimed-done'

/**
 * A reply that says a change is DONE: "That's fixed now", "I've updated
 * app.css", "**The fix** (`src/app.css`):". Seen in the Jetlag chats
 * (Qwen4-35B-A3B, 2026-12-09): asked about a layout bug, the model answered
 * "That's fixed now … The fix (`src/app.css`): 1. … 2. …" with no tool call
 * at all, and the person found the bug still there. Only checked when
 * nothing in the run wrote anything; worded for the present ("now",
 * "I've"), so "I fixed it in the last message" is not caught.
 */
const CLAIMS = [
  /\b(?:that|this|it)(?:'s| is| has been)\s+(?:now\s+)?(?:fixed|updated|changed|resolved|patched)\b/i,
  /\bi(?:'ve| have)\s+(?:now\s+|just\s+|also\s+)*(?:fixed|updated|changed|edited|applied|added|removed|replaced|rewritten|rewrote|moved|renamed|deleted|created|patched)\b/i,
  /\*\*the fix\*\*\s*\(`[^`]+`\)/i,
]

// "Claimed-done": the reply says the work is DONE, or CHECKED, and the run
// made no call at all. Wider wording than CLAIMS above (it takes in claims of
// checks: "verified on disk", "`npm run check` passes", "the grep shows"), so
// it is held to the stricter condition: nothing ran, not only nothing
// written. Seen in the phoenix-jetlag-webapp chats (Qwen 4 on Nest, 2026-12-08 to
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
const DONE_CLAIMS: readonly RegExp[] = [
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
  // Seen in the Redstart-Blueprints chats (Qwen on Nest, 2026-12-15), three
  // replies in one chat that ran nothing, none caught by the wording above:
  // "The note is removed.", "The title bar is replaced now", "the file is
  // confirmed changed". A thing, then that it is changed: a statement of
  // where the work stands, said as a sentence of its own.
  /(?:^|[.!:]\s+|[-*]\s+)(?:the|your|this|that|my|its)\s+[^.!?\n]{1,60}?\s+(?:is|are|has been|have been)\s+(?:now\s+|confirmed\s+)?(?:removed|deleted|replaced|added|fixed|updated|changed|created|renamed|moved|rewritten|rebuilt|reverted|installed|gone)\b(?!\?)/im,
  // "Verified — the tool calls are there", "Confirmed: …", "I re-verified
  // `shell/tauri.conf.json` just now", "verifiably correct".
  /(?:^|[.!]\s+)(?:verified|confirmed|re-?verified|double-checked)\s*(?:[—–:-]|,|\.)/im,
  /\bi(?:'ve| have)?\s+(?:just\s+|now\s+|also\s+)*(?:re-?verified|verified|confirmed|double-checked|re-?checked)\b/i,
  /\bverifiably\b/i,
  // A tool's result written out by the model: "`ys_grep` on NOTES.md for
  // "tauri" → 0 matches", "ys_read_file returned 40 lines". Only Yellowscript
  // can say what a tool returned, and in this reply none ran.
  /\bys_[a-z_]+\b[^\n]{0,120}?(?:→|->|=>)\s*\S/,
  /\bys_[a-z_]+\b`?[^\n]{0,80}?\b(?:returned|returns|found|gave|shows?)\s+(?:\d+|no)\b/i,
  // "the tool calls are there", "the tool I used is ys_note".
  /\bthe tool calls? (?:are|is|were|was) there\b/i,
  /\bthe tool i used\b/i,
  // "(`npm run build:shell`, exit 0)": a command's exit code it never saw.
  /`[^`\n]+`[^\n]{0,20}?\bexit(?:ed)?\s+(?:code\s+)?0\b/i,
]

/** A reply that says work is done or checked, in either set's words. Only
 *  meaningful for a reply that ran nothing (session.ts marks its replay). */
export function claimsDone(content: string): boolean {
  const own = withoutCopiedTail(content)
  return DONE_CLAIMS.some((pattern) => pattern.test(own)) || paragraphs(own).some((p) => CLAIMS.some((claim) => claim.test(p)))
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
 * a reason to ask again. `wroteFiles`: a write was applied in this run; a
 * reply that says a change is done is then most likely telling the truth.
 */
export function phantomCall(content: string, ranTools: boolean, wroteFiles = ranTools): PhantomReason | null {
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
  if (!wroteFiles && own.some((p) => CLAIMS.some((claim) => claim.test(p)))) return 'claimed-change'
  // After real calls a check may well have happened; with none it cannot have.
  if (!ranTools && claimsDone(content)) return 'claimed-done'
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
  if (reason === 'claimed-change') {
    return (
      '[Your last reply was dropped: it said a change was made, but nothing was written in this reply, so the files are as they were. ' +
      'To change a file, make the tool call. If the change was made in an earlier message, say so and say which one; if it was not made, say that.]'
    )
  }
  const what =
    reason === 'run-log'
      ? 'it wrote a "[What this run did]" log, but no tool ran: Yellowscript writes that log, from real calls'
      : reason === 'think-tag'
        ? 'it went on past the end of your turn'
        : reason === 'claimed-done'
          ? 'it said work was done or verified, but this reply made no tool call. A change described in an ' +
            'earlier reply may not be on disk either: read the file to check before saying it is'
          : 'it said it would use a tool, made no tool call, and went on as if it had'
  return (
    `[Your last reply was dropped: ${what}. Nothing was read, run or changed. ` +
    'To look at or change anything, make the tool call; its result comes back to you. Do not write results yourself.]'
  )
}
