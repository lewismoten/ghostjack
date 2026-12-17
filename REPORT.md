# Q997: Preserve paint made by restore listeners

December 17, 2026 (UTC). Changes are uncommitted on
`feature/fix-ghostjack-q997-restore-listener-paint`, starting at `e3d3fa7`.

The first checks were `git log --oneline -20` and
`grep -rn "restore" web/sphere.js | head -30`. No earlier Q997 fix was present.
Both adversarial reviews, `2026-12-17-4e5f007.md` and `2026-12-17-f69f1e1.md`,
were read in full before implementation.

## Change and reasoning

`unpack()` now accepts an optional callback that receives the restored edit
counter after installing the pixels and before dispatching `restore`. The keeper
uses that callback to finalize the stored revision, `savedEdit`, and any
fallback footprint and translated reservations. It no longer reads the live edit
counter after awaiting `unpack()`.

Listener paint therefore receives an edit number above the saved baseline.
Checkpointing includes it, and a stale autosave retains its footprint when
merging another tab's revision. Finalizing fallback bookkeeping before
notification also prevents `markFootprint()` from overwriting the listener's new
edit boundaries.

This small ordering change retains synchronous notification, listener order, and
`unpack()`'s existing return value. Deferring notification would change listener
timing; merely queuing a microtask inside `unpack()` can still run the listener
before the awaiting keeper resumes.

Six synthetic browser regressions cover synchronous and microtask listener paint
for each of these paths:

- Checkpoint, immediate clear and switch to B, then reopen A in a fresh sphere.
- Four-second autosave after another tab commits an overlapping newer tile.
- Reload-timeout fallback recovery, another tab's revision, and an expired held
  save followed by autosave.

They verify both live samples and durable pixels and age cells. The first two
paths reproduce the two reviews; the third protects the associated fallback
bookkeeping. `NOTICE.md` credits the work, and the Pages copy was rebuilt from
`web/`.

## Validation

Counts include the six new regressions in every storage-suite run.

| Run                                                            | Passed | Failed |
| -------------------------------------------------------------- | -----: | -----: |
| Before: full `node tools/sphere-storage-test.mjs`              |    360 |      7 |
| Before: full `node tools/sphere-reload-test.mjs`               |    269 |      0 |
| Before: focused Q997 cases                                     |      0 |      6 |
| Before: isolated Q870 rerun                                    |      1 |      0 |
| After Q997 fix: focused cases                                  |      6 |      0 |
| After Q997 fix: full storage suite                             |    367 |      0 |
| After Q997 fix: full reload attempt 1                          |    268 |      1 |
| After Q997 fix: full reload attempt 2                          |    268 |      1 |
| Final: full storage suite, including Q870 test synchronization |    367 |      0 |
| Final: full reload suite, including Q870 test synchronization  |    269 |      0 |

The before-fix storage failures comprise all six Q997 cases and one timeout in
the existing Q870 quota-limited capture case. Q870 passed when rerun alone
against the unchanged production code. Q997 failures showed the expected missing
checkpoint promise and missing durable listener-painted tiles.

Both initial post-fix standalone reload runs timed out only in Q870. Diagnostic
repetitions reproduced its existing test race: the test clicks slot 4 while a
peer storage event temporarily gates the slots for thumbnail reconciliation. The
ignored click leaves the status at `SET: press a number...`, rather than the
awaited `Shot 4 cleared`. Before synchronization, diagnostic runs passed 14
cases and failed 4 across 18 fresh contexts.

The Q870 test now waits for the peer's thumbnail removal to appear before
clicking the next slot. All original assertions and deadlines remain. Five
diagnostic repetitions then passed with zero failures. This seven-line test
synchronization change is necessary to make the required full-suite validation
reliable; it changes no production feature. Both final complete commands ran
unfiltered and exited successfully with zero failures.

- Scoped Prettier checks passed for all changed files, including this report.
  ESLint passed for the changed source and tests; its configuration ignores the
  generated Pages copy.
- `npm run pages` passed; `cmp web/sphere.js docs/sphere.js` passed.
- `git diff --check` passed. The tracked diff contains only the sphere source,
  its generated copy, regression tests, and attribution; this report is new.

All browser inputs were synthetic, using loopback and throwaway IndexedDB
contexts. No physical camera, bridge, or real media was used. Physical
multi-device timing and uncontrolled operating-system scheduling were not
tested. No fetch, commit, push, or publication was performed; port 5173 was not
used.

Suggested commit message:

```text
Preserve restore-listener paint when saving spheres (Q997)

Finalize the saved edit baseline and fallback footprint before synchronous
restore listeners run, keeping their fresh paint eligible for checkpoint
and cross-tab autosave. Add synchronous and microtask listener regressions
for room switches, concurrent revisions, and fallback recovery.
```
