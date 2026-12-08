# Ghost Jack adversarial review — 2026-12-07

Reviewer: OpenAI Codex. One area: photo-sphere persistence in `web/sphere.js`.
Two proven findings: **0 P1, 1 P2, 1 P3**, both fixed locally, uncommitted. No
second-agent verification.

## Prior work and checkout boundary

Read the shared review log and `2026-11-18-ghostjack.md` before selecting the
area. The latest Ghost Jack row was the November 18 verification; no later Ghost
Jack review was recorded. Avoided repeating that report's bridge, recording,
transcription, history, camera-selection and strip-scan findings.

The supplied checkout is at **`46a0435`**, “Changelog: strip scan edges,” dated
November 9. `git merge-base --is-ancestor HEAD 109e878` succeeds: this HEAD
predates the previous review's endpoint, rather than containing new work since
it. No fetch was performed. This is a review of an additional older area at the
supplied HEAD, not a claim about newer upstream code.

## What was checked

- Sphere JPEG serialization and restoration, IndexedDB transactions, the
  debounced saver, bridge identity changes, and overlapping saves/loads.
- Related integration in `web/app.js:1950`: the shared in-memory sphere is
  cleared and `keep.use()` selects storage for the current bridge.
- Bitmap ownership on successful and obsolete loads; normal persistence still
  works after the fixes.
- The reviewed code and patch contain no camera credentials or actual room
  media. All browser probes used synthetic canvases. No hardware was contacted.
  This was not a whole-history release privacy audit.
- Existing check/test tools, with their results and platform limits below.

Line references below use the resulting worktree; original HEAD locations are
also supplied where useful. `docs/sphere.js` is the generated Pages copy.

## Findings

### GJS-01 — P2 — Pending sphere work crosses bridge identities

**Proven; fixed locally.** `web/sphere.js:229`, `web/sphere.js:244`, and
`web/sphere.js:174` (original HEAD: save at 222–226, use at 236–241, unpack at
172–175).

The saver awaited `sphere.pack()` before reading the mutable storage key. If the
page changed from bridge A to bridge B while encoding was pending, A's private
panorama was written to B's IndexedDB record, potentially overwriting B's saved
room. Separately, an already-started load for A could finish decoding after B's
load and replace the displayed sphere with A's image and calibration. The stale
unpack also fires the normal change notification, making a subsequent save of
the wrong room possible. This requires switching bridges in one browser; no
network exfiltration is claimed.

**Reproduction:** run `node tools/sphere-storage-test.mjs`. The first case holds
A's pack promise, selects B, then releases A's save. At original HEAD, reading
records `[A, B]` returns `[null, 'A']`; expected `['A', null]`. The second case
seeds red room A and blue room B, holds A's image decode, completes B's load,
then releases A's decode. Original HEAD ends with room `'A'` and red pixels;
expected room `'B'` and blue pixels. These use real Chromium IndexedDB and image
decoding, with promises controlling the completion order.

**Change:** capture the destination key before awaiting encoding. Version each
selection and check that version both after the IndexedDB read and after image
decoding, before mutating the sphere. Close discarded bitmaps. Both cases now
pass; the load case also verifies every decoded bitmap was closed. The normal
save/load control passes on both original and patched code.

### GJS-02 — P3 — JPEG and metadata describe different moments

**Proven; fixed locally.** `web/sphere.js:161` (original HEAD: 168–170).

`pack()` copied the image onto a temporary canvas, awaited asynchronous JPEG
encoding, then copied the current age map and read the current calibration. A
frame, clear, recalibration or bridge load during that await could pair the
older JPEG with newer metadata. Restoration uses the age map as its visibility
mask, so the saved pixels can have incorrect visibility, freshness or lens
calibration.

**Reproduction:** the third browser regression starts packing a red canvas with
age `11` and calibration A. It holds the native `toBlob` callback, updates the
live ages to `22` and calibration to B, then releases the callback. Original
HEAD returns `[22, 'B', true]`, where `true` confirms the restored JPEG still
contains red pixels. Expected `[11, 'A', true]`.

**Change:** snapshot the age array and calibration alongside the canvas, before
awaiting JPEG encoding. The regression now returns `[11, 'A', true]`.

## Validation

- `npm ci --ignore-scripts --no-audit --no-fund`: succeeded using the lockfile.
- `npm run check`: passed before review changes and after the fixes.
- `node tools/sphere-storage-test.mjs`: original source gives three failures and
  one passing normal-persistence control; patched source passes all four. Each
  case has its own browser context and a 10-second deadline. The server uses
  loopback port **6116** and closes in `finally`, as does Chromium.
- `npm run pages`: regenerated the shipped copy. `web/sphere.js` and
  `docs/sphere.js` match. No UI controls or layout changed.
- Existing test tools were copied, along with the project source they load, into
  isolated temporary directories. Only their hardcoded test ports were changed
  to **6110–6112**, and `FFMPEG=/usr/bin/ffmpeg` selected the installed
  executable. This avoids the previously reported self-test recording deletion
  touching this checkout. No existing test assertion was altered. These full
  browser runs use the original source copied before the fixes.
- `tools/agent-api-selftest.mjs`: 47 checks passed; two voice-answer checks
  failed with `spawn say ENOENT`. This Linux host has no macOS `say`. Capture,
  concurrent-request refusal, upload validation, playback caps, auth, answer
  mapping and button-answer checks passed. No substitute speech executable was
  used to make the two failures pass.
- `tools/strip-scan-test.mjs captures/review --jitter`: passed, including
  panorama width, nonduplicated landmarks, seam straightness (2 px maximum
  deviation), brightness continuity (median 0.41/255), JPEG download, Escape, no
  horizontal overflow at 390 px, no external requests, and no page errors.
- `tools/fake-room-test.mjs captures/review`: passed. Measured lens and tilt
  scale stayed within tolerance; 71 pictures remained after calibration; Sweep
  and both panorama downloads completed; no horizontal overflow at 1440 or 390
  px in dark/light themes; Escape, no external requests and no page errors all
  passed. Both existing browser suites exited 0.

All test browsers and servers were closed. Ports 6110, 6111, 6112 and 6116 were
checked closed, and the isolated temporary trees and synthetic media were
removed. No captures were created in this checkout.

## Delivery

Changes are uncommitted. No fetch, commit, push, tag or publication was
performed. AI-tool credit is included in `NOTICE.md`.

Suggested commit message:
`Fix photo-sphere storage races across bridge changes`.

The requested shared-log append was attempted once and failed with `EROFS`
(read-only filesystem): that path is outside this session's writable roots.
Existing rows were untouched. The exact single row to append is below.

```text
| 2026-12-07 | ghostjack | HEAD 46a0435 (ancestor of prior 109e878) + older web/sphere.js | 2 | 0 P1, 1 P2 (pending sphere save/load crosses bridge identities), 1 P3 (JPEG metadata snapshot mismatch); both proven and fixed locally with browser regressions, uncommitted. Four focused checks and npm run check PASS; existing-tool results and platform limits in repo research/adversarial-review/2026-12-07-ghostjack.md. Verified by reviewer, no second-agent verification. |
```
