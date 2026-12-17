# Q998 — refused nudge capture recovery

2026-12-17 UTC. Work is limited to
`feature/fix-ghostjack-q998-refused-nudge-discard` and remains uncommitted.

The requested history and `withoutFrame`/`acceptMovement` checks found no
earlier Q998 fix. The worktree started clean. The full adversarial review of
merge `3728114` was read before implementation; this change addresses finding
#1. Re-center and `travel()` (finding #2) are unchanged.

## Change and safety of the fence

Nudges still invalidate held and pending captures before sending their POST. The
error path now retains the parsed response's HTTP status and recognizes HTTP 429
as the bridge's definite refusal before `camera.move()`. It allows the previous
capture generations only if this is still the same connection, movement
generation and un-aborted snapshot controller. This also preserves captures
requested during the pending nudge: the generation counter never rolls back. Any
next movement invalidates the allowance before dispatch; later accepted or
uncertain movement retains the fence. Zoom, scans and reconnects also prevent
recovery. Held captures are restored only when their pose still matches, and a
newer capture wins.

The nudge remembers whether a first frame was owed. A completed snapshot clears
its in-flight signal marker; on a qualifying refusal, an obligation lost with
the rejected capture is re-armed through the existing initial-snapshot
scheduler. A capture still in flight is allowed to finish without a duplicate
request. Accepted moves and ambiguous errors retain their existing behavior,
including their generation fencing and error handling. No thumbnail cleanup
rules, other movement callers or event listeners were changed.

## Regression evidence

All probes use the real page with synthetic red/blue canvas responses and
throwaway loopback fixtures. Twelve Q998 cases cover:

- Reproduction A: a pending red snapshot remains usable after HTTP 429, with
  working Save/Download, a matching thumbnail after SET, unchanged pose and
  exactly one snapshot request.
- A first-frame response completes and is discarded while acknowledgment is
  pending; a later refusal restores the obligation and obtains a fresh blue
  frame without user intervention.
- Reproduction B: a held red thumbnail survives the refusal and keyboard S, 1,
  Enter SET with the unchanged shot definition and no extra snapshot.
- Server and network failures keep both pending and held frames fenced.
- An older refusal cannot recover a held capture after later accepted moves away
  and back, or after a later uncertain move.
- A pending snapshot remains fenced after a refusal followed by accepted moves
  away and back or by an uncertain move; refusal allowances cannot leak across
  subsequent motion.
- A snapshot requested during a pending nudge survives its definite refusal.

Completed full-suite results for `node tools/sphere-storage-test.mjs`:

| Run                                                | Total | Passed | Failed |
| -------------------------------------------------- | ----: | -----: | -----: |
| Original suite and unmodified app                  |   361 |    361 |      0 |
| Expanded suite and unmodified app                  |   373 |    370 |      3 |
| First expanded fixed run, alongside the comparison |   373 |    372 |      1 |
| Final expanded fixed run, sequential               |   373 |    373 |      0 |

The expanded before-fix run used a disposable copy whose app matched `HEAD`
exactly and whose regression tests were byte-identical to the worktree. Its only
failures were reproduction A, the first-frame replacement case, and reproduction
B. Running just the twelve new cases produced 9 passes / 3 failures before the
fix and 12 passes / 0 failures with it.

The first expanded fixed run timed out in the existing Q870 quota test. That
test then passed unchanged in isolation and in the final sequential full run.
The final run exited 0. No assertions or deadlines have been weakened. All
fourteen existing Q993/Q820/Q854 cases passed unchanged: pending accepted moves,
moves away and back, and transit/cancellation fencing remain covered. The full
run also includes the existing accessibility and layout checks.

Final checks:

- `npx prettier --check web/app.js docs/app.js tools/sphere-reload-test.mjs NOTICE.md REPORT.md`:
  passed for all five changed files.
- `npx eslint --no-warn-ignored web/app.js docs/app.js tools/sphere-reload-test.mjs`:
  passed. Repository configuration ignores the generated `docs/` copy; it
  matches the linted source byte for byte.
- `npm run pages`, then `cmp web/app.js docs/app.js`: passed. All nineteen files
  under `web/` also match their generated counterparts in `docs/`.
- `git diff --check`: passed.
- `git diff --stat`: four tracked files, 345 insertions / 7 deletions, plus the
  requested untracked `REPORT.md`. The diff contains only the capture fix, its
  Pages copy, targeted tests, and the required AI credit in `NOTICE.md`.

## Limits

No physical camera, owner media, credentials, speaker or camera settings were
accessed. Real hardware timing and platform-specific streaming were not tested.
The separate Re-center/travel issue remains out of scope. Port 5173 was not
used. No fetch, git configuration change, commit, push, tag or publication was
performed.

Suggested commit message:

Fix capture recovery after refused nudges (Q998)

Restore matching pending and held captures after definite pre-dispatch nudge
refusals, and re-arm a first-frame capture discarded while the reply was
pending. Keep accepted and ambiguous movement fenced. Add regressions for
snapshot recovery, thumbnail preservation and intervening movement.
