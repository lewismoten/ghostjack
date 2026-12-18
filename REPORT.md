# Recording fixes for Q1093–Q1096

The worktree started at `a481773`. The preceding 20 commits included the Q1086
and Q1087 recording fixes. A search of `research/` found no entries for
Q1093–Q1096. The shared `origin/main` ref advanced two commits during testing.
All changes are uncommitted on `feature/fix-ghostjack-q1093-q1096` at the
original base.

## Changes

- **Q1093.** The page starts a bridge capture through
  `POST /api/record/scoped/start` and stops it through
  `POST /api/record/:id/stop`. The route choice negotiates ID support before
  capture in one request. An older bridge returns 404 and the page can record a
  playing live view locally. The updated bridge returns 426 to an older page's
  start request before acquiring the stream. The legacy stop route still
  requires a valid ID.
- **Q1094.** Each browser recorder registers its completion listener before
  starting. Manual stop, the browser cap, and natural playback completion use
  the same final data event and save one nonempty WebM. The REC-button
  regression plays a synthetic video to the end and checks the Tape.
- **Q1095.** Concurrent manual stops and cap detection share a single retrieval
  for the original clip ID. Transient download failures get up to three
  attempts, with one- and two-second delays. After exhaustion, REC is available
  and a separate **Retry clip download** button retrieves that clip from its
  original bridge. A terminal response such as 404 displays the error and
  releases REC. Only a successful save or local download triggers bridge
  deletion.
- **Q1096.** Stop callers share a single encoder shutdown. The bridge sends `q`
  immediately, `SIGINT` after eight seconds, and `SIGKILL` at ten seconds if
  needed. At the final deadline it discards partial output, marks the clip
  failed, and releases the reservation even if the close event is delayed. The
  bridge regression checks both stop responses, child exit, file removal, and a
  subsequent successful capture.

## Verification

| Check                                               | Result                           |
| --------------------------------------------------- | -------------------------------- |
| `npm run check`                                     | Prettier and ESLint passed       |
| `node tools/sphere-storage-test.mjs`                | 455 passed, 0 failed             |
| `node tools/sphere-reload-test.mjs`                 | 327 passed, 0 failed             |
| `node tools/session-record-test.mjs`                | 8 passed, 0 failed               |
| `node --test tools/agent-media-test.mjs`            | 17 passed, 0 failed              |
| Additional agent API self-test                      | 49 assertions passed, 0 failed   |
| `npm run pages` and recursive JavaScript comparison | All 17 file pairs byte-identical |

The session-record suite checked the retry action with axe at 1440 and 390 px in
both dark and light themes. All four combinations passed with no horizontal
overflow. The additional `tools/agent-api-selftest.mjs` run used an isolated
copy, the system ffmpeg, and a synthetic tone in place of macOS speech
synthesis.

## Coverage limits

All media and camera responses in these tests are synthetic. Browser checks use
Chromium. Real hardware and other browser engines were not exercised.

## Suggested commit message

```text
Fix recording ownership, clip recovery, and encoder shutdown (Q1093–Q1096)

Co-authored-by: Codex <noreply@openai.com>
```
