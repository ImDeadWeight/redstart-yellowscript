# Plan: the prompt cache, and step-boundary trimming

*As of 2026-12-14. Comes out of the review of the redstart-blueprints run
(Qwen4, 251 tool calls). Nothing here is built yet.*

**Question.** Does Yellowscript make llama-server re-read the whole prompt on
every request? And if trimming finished steps edits old messages, what does
that cost?

**Short answer.** No, not any more. Within a run the cache holds: the last
request of the Blueprints run re-read 77 of 99,341 tokens. The every-request
re-read was real, and the note ledger fixed it on 2026-12-08 (see
`src/agent/note-ledger.ts`). What remains costs a re-read once per event: a
trim, or a new message from the person. It does not happen every request. On a
hybrid model that one re-read is usually a full one, and that is a limit of the
technology, not of Yellowscript.

---

## Why hybrid models are different

llama-server keeps the tokens it processed last and reuses the longest common
prefix with the next request.

- **Attention-only models (Qwen3-4B, Llama, ...).** The KV cache can be cut at
  any token. A change in the middle costs a re-read from that point on.
- **Hybrid models (Qwen3.5/3.6/4, Qwen3-Next, Ornith 9B).** Most layers carry
  a running state that cannot be rewound. llama-server can only go back to a
  saved *context checkpoint* (`--ctx-checkpoints`, default 32 per slot; one is
  taken near the end of each prompt it processes, the oldest dropped first).
  If the new request differs before the newest usable checkpoint, it restores
  an older one. If none sits before the difference, it logs "forcing full
  prompt re-processing due to lack of cache data" and starts from token 0.
  `--cache-reuse` and `--swa-full` do nothing for these models.

So the rule for a hybrid model: **only append.** Any edit before the end costs
a re-read back to the nearest surviving checkpoint, and in a long run the
early checkpoints have been dropped. Sources: llama.cpp
[#18497](https://github.com/ggml-org/llama.cpp/issues/18497) (ggerganov:
"The problem is the recurrent state, not the KV cache"),
[#22746](https://github.com/ggml-org/llama.cpp/issues/22746),
[#21831](https://github.com/ggml-org/llama.cpp/issues/21831),
[discussion #22064](https://github.com/ggml-org/llama.cpp/discussions/22064),
[a guide to context checkpoints](https://7minai.com/llama-server-context-checkpoints-hybrid-swa-models/).

Other clients hit the same limit. The llama.cpp threads name OpenCode, Hermes
and AiderDesk, mostly for not sending `reasoning_content` back or for
rewriting earlier messages.

## What the saved chats show

Each saved assistant message keeps llama-server's numbers for the **last**
request of its run: tokens processed and the whole context. Report them
with `node scripts/cache-report.mjs <workspace folder>`.

| Case | Processed / context | Reading |
|---|---|---|
| End of a long run (Blueprints, 251 calls) | 77 / 99,341 | Cache held |
| End of long runs (Jetlag, 54–128 calls) | 19–517 / 50k–107k | Cache held |
| A reply with no tools, after a run | 300–7,130 / 17k–23k | Re-read from the previous message on (expected, see 4 below) |
| One reply with no tools (Jetlag) | 20,802 / 21,114 | Full re-read: no checkpoint survived |

These are last requests only, so trims in the middle of a run do not show up.
Item A below fixes that: turns saved from now on carry `requests`, one entry
per request. A request that is not the first of its turn, with `read` close to
`read + cached`, is a full re-read; `trimmed: true` says a trim caused it.

## Everything that makes a request differ before its end

| # | What | When | Cost on a hybrid model | Status |
|---|---|---|---|---|
| 1 | Tail notes (plan, working state, nudges) sent on one request and gone from the next | Every request after the first trim | Full re-read **every request** (Jetlag: 45–58k tokens, about 2 min each) | **Fixed** 2026-12-08: the note ledger keeps each note where it was first sent |
| 2 | Nest memory block picked by the latest message | Every message | Full re-read every message | **Fixed** in Nest (a9362aa); recall note kept in place (fa1e103) |
| 3 | Context trim: old results stubbed, write arguments shrunk, in place | Each time the run reaches 85% of the window | One full re-read of what is kept (~50% of the window) | By design; the 50% floor makes it rare |
| 4 | A finished run is replayed as its answer plus a run log, not its calls and results | Each new message from the person | Re-read from the previous message on; full if that checkpoint was dropped | By design: it is what keeps a chat small |
| 5 | Run logs older than 6 assistant messages collapse to one line | Each new message, once a chat has more than 6 replies | Re-read from 6 replies back | Could be fixed (B) |
| 6 | Live state (processes running) on the newest message, gone from it next time | Each new message | Same point as 4: free | Fine |
| 7 | Workspace system message changes: a new `.yellowscript/` note, or a folder newly allowed for reading (added 2026-12-14) | The next message after the change | Full re-read, once | Acceptable; could be kept per chat like Nest's memory block |
| 8 | Reasoning of earlier messages left out (`INCLUDE_REASONING_IN_CONTEXT = false`) | Each new message | Same point as 4: free | Fine. Within a run reasoning is sent back, and `qwen3.6-tools.jinja` keeps it (`preserve_thinking` defaults to true) |
| 9 | A response dropped as a loop and asked again; something said mid-run | When it happens | Re-read of the last turn only | Fine |
| 10 | Server: another chat on the same slot, a restart, a model swap, checkpoints dropped | Any time | Full re-read | Nest passes no `--ctx-checkpoints` or `--cache-ram`, so the defaults apply |

The every-request cases (1, 2) were implementation problems and are fixed.
The rest happen once per event.

## How other harnesses handle it

None of them avoid a re-read when they cut context. They cut rarely, and in
large amounts, so the re-read pays for itself:

- **Anthropic's API context editing** (`clear_tool_uses`): the docs say
  clearing tool results invalidates the cached prefix, and offer
  `clear_at_least` so each clear removes enough to be worth it.
  [Docs](https://platform.claude.com/docs/en/build-with-claude/context-editing).
- **OpenCode**: prunes old tool outputs only when it would free at least 20k
  tokens, keeping the newest 40k
  ([summary](https://deepwiki.com/vbgate/learn-opencode/7.3-context-compaction-system);
  its v2 [docs](https://v2.opencode.ai/compaction.md) say v2 no longer
  prunes in place).
- **Cline**: falls back to removing half of the conversation at a time, and
  its blog says aggressive truncation breaks the cache
  ([blog](https://cline.bot/blog/inside-clines-framework-for-optimizing-context-maintaining-narrative-integrity-and-enabling-smarter-ai)).
- **Claude Code, Codex CLI**: append-only within a session; when it fills up
  they summarise once and start from the summary.

Yellowscript's trigger at 85% with a floor at 50% is the same idea.

## What this means for step-boundary trimming

The cost model, on a hybrid model: **each trim is one full re-read of the
context that is kept.** Measured speed on the Jetlag runs was about 400–500
tokens/s, so on a 64k window a trim down to 32k costs about a minute. That is
fine if trims are rare, and a problem if every finished step triggers one.

So step trimming should **not** trim at every boundary. It should change
*what* a trim removes, not *how often* trims happen:

- Trim only when the 85% trigger fires, as today.
- When it fires, stub the results of finished steps first, oldest step first,
  and the current step's results last. That beats oldest-first because a
  finished step's reads are the ones least likely to be needed again.
- Keep the 50% floor, or cut deeper when finished steps make it cheap, since
  each trim costs the same re-read whatever it removes.

### Phases

| # | Item | Where |
|---|---|---|
| A | Save each request's `prompt_n` / `cache_n` in the run, not only the last one, so a transcript shows every re-read and every trim | **Done**: `requests` on each assistant message (`RequestStats` in `chat/protocol.ts`: `read`, `cached`, `out`, `ms`, `trimmed`), filled by the loop's `onRequestTimings` |
| B | Run logs: collapse in blocks (e.g. 6 at a time) rather than one per message, so the prefix changes once every 6 messages | Yellowscript (`chat/run-log.ts`) |
| C | Save `update_plan` calls in the transcript, and record which message each step started and finished at | Yellowscript |
| D | `fitMessages` stubs finished steps first, behind a setting, off by default | Yellowscript (`agent/context-budget.ts`) |
| E | "Done steps" section in the working state: what each finished step built, so its stubbed reads are not needed | agent-core (`working-state.mjs`) |
| F | Bench: a Blueprints-sized task, 6–8 steps, with and without D; compare re-reads (from A), rereads of files, and wall time | Yellowscript bench |

A comes first: it is small, and every later item is judged by what it shows.

### For Nest (separate from this repo)

- Try `--ctx-checkpoints` above 32 so the checkpoint at the start of a run
  survives a long one (item 4 then re-reads from the previous message, not
  from token 0). Checkpoints cost RAM: about 60–150 MiB each in the reports
  above, depending on the model, so measure before raising it far.
- Check the bundled llama.cpp build for the checkpoint fixes in the threads
  above (e.g. PR #22929, "fix checkpoints creation"), and log the "forcing
  full prompt re-processing" line as an event Nest can count.
- `redstart-nest/scripts/measure-memory-cache.mjs` still owes the Ornith
  (hybrid) measurement (6d9ff47).
