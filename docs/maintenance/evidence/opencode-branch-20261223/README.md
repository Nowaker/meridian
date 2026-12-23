# OpenCode branch off a parent: cache cost, live (2026-12-23)

What a subsession pays for its parent's history when it branches with
`x-meridian-branch-from`, at the parent's end and at older replies.

`bun scripts/e2e-opencode-branch-live.mjs --aged`, code of `d5f58a2a`, macOS
arm64, bundled Claude Code, `claude-opus-5-5`, an API-key account, every request
at the 5-minute cache lifetime. Ten model requests; a recording proxy between
Claude Code and Anthropic confirmed there were no others.

| Request | Served | Uncached | Cache read | Cache write |
|---------|--------|---------:|-----------:|------------:|
| parent, turn 1 | `opus[1m]` | 2 | 0 | 6,964 |
| parent, turn 2 | `opus[1m]` | 4 | 6,963 | 3,676 |
| parent, turn 3 | `opus[1m]` | 4 | 10,639 | 3,676 |
| `continue` at reply 1 | `forked`, `over=rewind` | 4 | 6,963 | 24 |
| `continue` at reply 2 | `forked`, `over=rewind` | 4 | 10,639 | 24 |
| `continue` at reply 3, the end | `forked` | 4 | 14,315 | 24 |
| `once` at the end | `forked` | 4 | 14,339 | 0 |
| the end without the headers | replayed, `opus` | 2 | 2,853 | 11,618 |
| second turn of the end branch | `opus[1m]` | 4 | 14,339 | 15 |
| parent, turn 4 | `opus[1m]` | 4 | 14,315 | 15 |

- A branch at any reply reads everything the parent had cached up to that reply
  and writes only the reply and the new prompt. Nothing after the branch point
  is read or paid for.
- The parent's next turn reads its whole history, as if nothing had branched.
- `once` wrote nothing only because the `end` branch had just sent the same
  prompt. On its own it writes that tail, as `end` did.
- Turn 1's cache entry had last been looked up directly by turn 2, about 345 s
  before the branch at reply 1 read it, with turn 3 in between. That is past the
  five minutes, so a conversation that keeps going seems to keep its older
  prefixes warm. One observation, 45 s over the limit; not a guarantee.

Not covered: a real OpenCode client, a subscription account and its one-hour
lifetime, tool calls in the history, and histories of hundreds of thousands of
tokens.
