# Q1097–Q1101 review fixes

The initial 20-commit log included the earlier recording ownership and recovery
fixes in `f44510b` and `e7274a3`. The research directory contained no matches
for these five IDs. The worktree started clean at `dcdc980`, the existing
`origin/main` ref.

## Changes

- **Q1097.** The page saves each start attempt and acknowledged clip ID in tab
  session storage under the bridge address. The journal contains no access
  token. On reconnect it restores Stop for its active clip with the elapsed
  time, or offers Retrieve for a finished clip on an idle bridge. A failed
  download keeps its handle for retry. Browser tests reload the actual page and
  check an unrelated recording and a different bridge reporting the same ID.
- **Q1098.** Each poll compares the active ID with the owned ID. When a
  replacement is already recording, the page downloads the original MP4 to the
  Tape and deletes that file after saving. The test checks the saved bytes and
  verifies that the replacement stays active.
- **Q1099.** Pending-question responses carry a poll sequence. An older result
  cannot overwrite a newer result or reopen a dismissed form. A delayed empty
  poll preserves both the draft and keyboard focus.
- **Q1100.** On narrow screens the question follows the picture in normal
  document flow. The prompt and long choice labels wrap. The 320px test uses the
  server's full 280-character combined allowance and submits each of the four
  choices by touch. At 390px and 1440px, axe checks the whole page in both
  themes with the question and Retrieve control visible. Each case also checks
  for horizontal overflow.
- **Q1101.** The bridge fetch wrapper preserves the network exception as the
  error cause. A random start attempt lets the bridge identify an accepted
  recording or cancel a late start before launching the encoder. If the bridge
  stays unreachable, the page can record the playing video as WebM and later
  finish and collect any accepted MP4. Browser checks exercise Live and REC with
  a playing synthetic stream, a network error, a 503, and lost acknowledgments.
  A bridge test exercises cancellation during startup.

## Verification

The storage and reload suites share cases. Their counts are per invocation.

| Check                                         | Result                                                                                               |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `npm run check`                               | Prettier and ESLint passed                                                                           |
| `node tools/sphere-storage-test.mjs`          | 456 passed                                                                                           |
| `node tools/sphere-reload-test.mjs`           | 328 passed                                                                                           |
| `node tools/session-record-test.mjs`          | 23 passed                                                                                            |
| `node --test tools/agent-media-test.mjs`      | 16 passed                                                                                            |
| `node tools/agent-api-selftest.mjs`           | 49 passed                                                                                            |
| `npm run pages` and recursive byte comparison | All 21 source files matched their published copies, including 17 JavaScript files and one stylesheet |

## Coverage limits

Tests used Chromium, a synthetic video stream, and fake cameras. The agent API
self-test used Linux ffmpeg and a synthetic stand-in for macOS speech. Recovery
across reload requires session storage and an MP4 still retained by the bridge.
Older bridges can return a usable clip ID on a successful start, but lack the
receipt endpoint needed to attribute a lost start reply.

All changes are uncommitted on `feature/fix-ghostjack-q1097-q1101`.

## Suggested commit

```text
Recover owned recordings and preserve question drafts and touch access (Q1097–Q1101)

Co-authored-by: OpenAI Codex <noreply@openai.com>
```
