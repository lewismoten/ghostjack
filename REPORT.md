# Q1059–Q1066 port report

Ported `c4e72d8bf0679426d53784912d30bdb0b7c97b1d` from
`origin/feature/fix-ghostjack-q1059-q1066` onto current `origin/main`
(`36276f632f6f402ac30106697fce4dac802b4991`). The source commit's parent is
`b646381b69205164113a84ba3676d6828dafa829`. Checked the last 20 commits first;
the worktree started clean. No fetch, commit, or push was performed. All changes
remain uncommitted.

## Changes and rationale

- **Q1059:** Compare the settled, acknowledged endpoint against the requested
  target before declaring arrival. Survey also travels a one-unit difference,
  and preset highlighting requires an actually reached endpoint.
- **Q1060/Q1061:** Add `web/shot-pics.js` and its generated docs copy. Store
  thumbnails in separate localStorage slot records, with legacy-map reads and
  quota-aware replacement. IndexedDB read/write transactions serialize cache
  changes across tabs, including when Web Locks are unavailable. Updating one
  slot preserves unrelated slots and pending quota-limited work.
- **Q1062:** Reserve a per-bridge capture sequence when the snapshot or survey
  request starts. Carry `{ cap, takenAt, order }` through pose frames, thumbnail
  generation, and SET. Thumbnail generation awaits the sequence alongside
  downscaling; request dispatch and panorama painting do not await it. Compare
  durable request order before timestamps to resolve same-millisecond ties.
- **Q1065:** Print selected/total and passed/failed counts; reject unmatched
  explicit `GJ_ONLY` or `SPHERE_TEST_FILTER` selections.
- Port the source regression coverage and adapt the newer Q1067/Q1069 cache
  probes to combine legacy and per-slot storage. Keep the newer frame-less SET
  rename/relocation behavior and await asynchronous clear-record persistence.
- Rebuild `docs/` with `npm run pages` and credit the work in `NOTICE.md`.

## Findings already fixed on current main

- **Q1063:** `web/sphere.js` already tracks capture ownership per pixel with
  `pixelMs`, protects newer pixels from older frames, and fills uncovered
  pixels. No sphere implementation change was needed. Strengthened the existing
  coverage-union regression with frames ten milliseconds apart, different
  colors, and explicit checks that newer pixels and cell ages survive.
- **Q1064:** Survey already tracks `lastReached` separately from successful
  pictures. Preserve that behavior and add the source regression for a failed
  final picture. The Q1059 endpoint check additionally prevents highlighting a
  previous stop after a later clamped move leaves the camera elsewhere.
- **Q1066:** The sphere keypad label already starts with `SPH sphere`; SET and
  ALL use their visible contents as accessible names. No HTML change was needed.
  The full suites exercise axe label checks in dark/light themes at 1440, 390,
  and 320 pixels and verify no horizontal scrolling.

## Survey integration and the reported merge pitfall

Preserved current main's `canPaintFrame`/`paintFrame` extraction, validated
bitmap callback inside `surveyPicture`, and final panorama checkpoint. The
callback paints with the request-time numeric `cap`, while thumbnail and pose
cache paths receive the complete capture object. The snapshot `paintBlob` helper
retains its current-main signature and numeric timestamp. The sequence promise
never gates the profiled fetch or bitmap callback.

The named failure was not reproduced after this port: Q1067 reached the held
profiled-fetch interception and passed; both frame-less Q1069 cases passed. No
test waits or ownership assertions were removed. The newer cache assertions now
read the actual per-slot storage format as well as untouched legacy maps.

## Validation

All three required commands exited 0. Both full browser suites ran without
filters, sequentially, on the final app/test implementation. No browser-closed
errors occurred, so no flake rerun was needed. Tests used synthetic frames and
an ephemeral loopback server.

| Command                              |                                Passed | Failed | Exit |
| ------------------------------------ | ------------------------------------: | -----: | ---: |
| `npm run check`                      | 2 component checks (formatting, lint) |      0 |    0 |
| `node tools/sphere-reload-test.mjs`  |                         315/315 cases |      0 |    0 |
| `node tools/sphere-storage-test.mjs` |                         437/437 cases |      0 |    0 |

The three specifically requested regressions also passed in isolation after
porting (Q1067: 1/1; Q1069: 2/2), as did all five clamped-arrival Q1059 cases.
Both full suites independently passed Q1067 and both Q1069 cases again.

Unmatched explicit selections were verified for both filter names. Each
correctly exited 1 with exactly this output:

```text
Selected 0 of 315 cases.
No cases match "__unmatched_Q1065__".
```

Exact command output follows, including every full-suite case result.

<details>
<summary>npm run check</summary>

```text

> ghostjack@0.1.2 check
> npm run format:check && npm run lint


> ghostjack@0.1.2 format:check
> prettier --check .

Checking formatting...
All matched files use Prettier code style!

> ghostjack@0.1.2 lint
> eslint .
```

</details>

<details>
<summary>node tools/sphere-reload-test.mjs</summary>

```text
Selected 315 of 315 cases.
PASS Q1044: sphere export names include visible labels at 1440px in dark
PASS Q1044: sphere export names include visible labels at 1440px in light
PASS Q1044: sphere export names include visible labels at 390px in dark
PASS Q1044: sphere export names include visible labels at 390px in light
PASS Q959: strip checkbox keeps strips in memory only
PASS Q959: strip checkbox saves paint to IndexedDB
PASS Q967: O closes sphere and its open strip child, then reopens without the child
PASS Q968: strip controls pass axe at desktop and phone widths
PASS Q960: dragging the strip viewer leaves snapshot zoom unchanged
PASS Q954: strip viewer navigation sends no motor moves
PASS Q953: Stop cancels a strip move after a 429
PASS Q953: disconnect cancels a strip move after a 429
PASS Q955: strip first owns the camera
PASS Q955: Find first owns the camera
PASS Q958: Stop aborts a stalled strip snapshot
PASS Aim reconciliation Q883: two browsers reconcile separate axes and a lost save response once
PASS Aim reconciliation Q883: a competing write between read and save forces a rebase
PASS Aim reconciliation Q884: a nudge during an unavailable aim read uses the recovered baseline
PASS Aim reconciliation Q885: held nudge acknowledgment (jack out) belongs to A
PASS Aim reconciliation Q885: held nudge acknowledgment (same address) belongs to A
PASS Aim reconciliation Q885: held nudge acknowledgment (A-B-A) belongs to A
PASS Aim reconciliation Q885: held travel acknowledgment (on B) belongs to A
PASS Aim reconciliation Q885: held travel acknowledgment (A-B-A) belongs to A
PASS Q850: Save sphere recovers from a missing JPEG callback
PASS Q850: Save sphere recovers from a null JPEG callback
PASS Q850: Save sphere recovers from a zero-byte JPEG callback
PASS Q850: Save sphere recovers from a throw JPEG callback
PASS Q850: Save sphere recovers from a wrong-type JPEG callback
PASS Q850: Save 360° recovers from a missing JPEG callback
PASS Q850: Save 360° recovers from a null JPEG callback
PASS Q850: Save 360° recovers from a zero-byte JPEG callback
PASS Q850: Save 360° recovers from a throw JPEG callback
PASS Q850: Save 360° recovers from a wrong-type JPEG callback
PASS Q846: Save sphere reports a null JPEG without starting a download
PASS Q846: Save 360° reports a zero-byte JPEG without starting a download
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 1440px in dark
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 1440px in light
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 390px in dark
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 390px in light
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 320px in dark
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 320px in light
PASS Q826: page reload before the remote write restores the acknowledged nudge
PASS Q826: form reconnect before the remote write restores the acknowledged nudge
PASS Q826: stale shared pose before the remote write restores the acknowledged nudge
PASS Q828: a late nudge belongs to A while B displays and saves its own pose
PASS Q828: A's delayed wall check never samples B's live frame
PASS Q829: an empty browser opens and saves a pose-only bridge record
PASS Q863: saved-shot headers deadline closes HTTP and retries
PASS Q863: jackOut closes stalled saved-shot HTTP headers
PASS Q863: forgetIce closes stalled saved-shot HTTP headers
PASS Q863: reconnect closes stalled saved-shot HTTP headers
PASS Q863: switch closes stalled saved-shot HTTP headers
PASS Q863: saved-shot body deadline closes HTTP and retries
PASS Q863: jackOut closes stalled saved-shot HTTP body
PASS Q863: forgetIce closes stalled saved-shot HTTP body
PASS Q863: reconnect closes stalled saved-shot HTTP body
PASS Q863: switch closes stalled saved-shot HTTP body
PASS Q866: 401 stops saved-shot retries and requests Uplink authentication at 1440px in dark
PASS Q866: 401 stops saved-shot retries and requests Uplink authentication at 1440px in light
PASS Q866: 401 stops saved-shot retries and requests Uplink authentication at 390px in dark
PASS Q866: 401 stops saved-shot retries and requests Uplink authentication at 390px in light
PASS Q866: 503 saved-shot retries retain exponential backoff and the 30-second cap
PASS Q865: a ten-slot response keeps edits disabled until a valid list loads
PASS Q797: saved shots recover after a network load failure
PASS Q797: saved shots recover after a http load failure
PASS Q797: saved shots recover after a json load failure
PASS Q797: retries back off and stop on jackOut
PASS Q797: retries back off and stop on forgetIce
PASS Q797: retries back off and stop on reconnect
PASS Q798: jackOut settles the saved-shot trip (pending)
PASS Q798: jackOut settles the saved-shot trip (accepted)
PASS Q798: jackOut settles the saved-shot trip (refused)
PASS Q798: forgetIce settles the saved-shot trip (pending)
PASS Q798: forgetIce settles the saved-shot trip (accepted)
PASS Q798: forgetIce settles the saved-shot trip (refused)
PASS Q785: A's late save rejection leaves B's keys and single-slot POST intact
PASS Q791: a shot save the bridge never answers times out and frees later saves
PASS Q875: a timed-out save the bridge applied ends up shown as saved
PASS Q875: a timed-out save the bridge did not apply is reported from the bridge
PASS Q792/Q985: saving a new crop replaces its thumbnail, then a newer matching capture wins
PASS Q785: rejecting the older edit preserves the newer edit to the same slot
PASS Q786/Q1056: saving before B's first frame cannot use A's displayed photograph
PASS Q754: saved-shot travel stays on its connection (cooldown)
PASS Q754: saved-shot travel stays on its connection (held acknowledgement)
PASS Q755: a delayed shot list cannot replace the selected bridge survey
PASS Q755: switching clears the old grid and gates presets while shots load
PASS Q756: older tab cannot replace a newer frame
PASS Q756: older tab cannot restore a forgotten frame
PASS Q752: a held survey response cannot overwrite a newer survey
PASS Q752: a held survey response cannot overwrite a new bridge
PASS Q743: a zero-byte 200 JPEG fails the initial snapshot
PASS Q743: a zero-byte 200 JPEG fails the manual snapshot
PASS Q743/Q838: an empty snapshot preserves the last valid frame and Save state (immediate manual capture)
PASS Q743/Q838: an empty snapshot preserves the last valid frame and Save state (held Stills body)
PASS Q836: an undecodable 1100-byte snapshot cannot become an initial usable frame
PASS Q836: an undecodable 1100-byte snapshot preserves the valid frame and Save/Download targets
PASS Q895: a truncated JPEG preserves the previous pixels and Save/Download targets
PASS Q836: validation finishing after bridge switch cannot publish the superseded frame and closes its bitmap
PASS Q836: validation finishing after reconnect cannot publish the superseded frame and closes its bitmap
PASS Q836: validation finishing after newer snapshot cannot publish the superseded frame and closes its bitmap
PASS Q836: validation finishing after Live cannot publish the superseded frame and closes its bitmap
PASS Q836: validation finishing after disconnect cannot publish the superseded frame and closes its bitmap
PASS Q996: a nudge during snapshot validation keeps the source frame out of the destination slot
PASS Q1048: an origin response arriving after a successful destination refresh is discarded
PASS Q1048: an origin response arriving after a failed destination refresh is discarded
PASS Q1048: an origin validation arriving after a successful destination refresh is discarded
PASS Q1048: an origin validation arriving after a failed destination refresh is discarded
PASS Q1048: an origin cache decode arriving after a successful destination refresh is discarded
PASS Q1048: an origin cache decode arriving after a failed destination refresh is discarded
PASS Q837: consecutive empty, HTTP 500 and undecodable Stills failures retain errors until recovery
PASS Q744: a stalled aim GET times out and Snapshot recovers without cached aim
PASS Q744: a stalled aim GET times out and Snapshot recovers with cached aim
PASS Q744/Q840: a stalled aim GET times out and Snapshot recovers without cached aim after headers
PASS Q744/Q840: a stalled aim GET times out and Snapshot recovers with cached aim after headers
PASS Q744: connecting to A aborts A's stalled aim GET immediately
PASS Q744: connecting to B aborts A's stalled aim GET immediately
PASS Q744/Q840: connecting to A aborts A's stalled aim GET immediately after headers
PASS Q744/Q840: connecting to B aborts A's stalled aim GET immediately after headers
PASS Q744/Q840: jack-out aborts A's stalled aim GET immediately after headers
PASS Q824: reconnect holds preset and keyboard movement until aim is restored
PASS Q999: failed aim reload blocks movement until Jack in recovers the shared pose
PASS Q825: switching bridges during a sweep frame response preserves B's sphere and sends no travel
PASS Q825: switching bridges during a sweep frame decode preserves B's sphere and sends no travel
PASS Q742: nudging just after reload shares the initial capture debounce
PASS Q742: retrying a blocked nudge after reload shares the initial capture debounce
PASS a thumbnail decoded after a bridge switch stays out of the new bridge's shots
PASS Q830/Q882: A's ALL response stays out of B when cancellation wins
PASS Q830/Q882: A's ALL response stays out of B when the response wins
PASS Q831: keyboard SET 1 Enter on B cannot save A's displayed pixels
PASS Q880: a rejected SET preserves the saved pose and its picture
PASS Q881: SET retains the first matching picture after reload (frame first)
PASS Q881: SET retains the first matching picture after reload (reply first)
PASS Q880: an acknowledged but superseded SET cannot publish its candidate
PASS Q880: a survey of a pending pose cannot relabel its picture after rejection
PASS Q881: a SET without a frame preserves a matching capture from another tab
PASS a thumbnail decoded on the same bridge still fills its shots
PASS Q740: a fresh bridge with measured never inherits the preceding bridge's aim
PASS Q740: a fresh bridge with defaults never inherits the preceding bridge's aim
PASS Q740: a fresh bridge with range only never inherits the preceding bridge's aim
PASS Q740: aim debounce still saves normally when the bridge stays selected
PASS Forget the ICE prevents a pending frame decode from restoring lastFrame after reload
PASS frames captured after Forget the ICE can still be remembered
PASS Q916: Tape keeps the stage while the first zoom supplies the offline frame
PASS Q917: Jack out closes a cropped response started by Stills during zoom debounce
PASS Q917: Jack out closes a cropped response started by keyboard Snapshot during zoom debounce
PASS Q917: Jack out closes a cropped response started by the settled nudge refresh during zoom debounce
PASS Q918: Jack out keeps an older Tape image and its name without the camera caption
PASS Q919: box zoom maps the visible image through its crop and the slider limits
PASS Q920: a client closing during camera capture skips the crop processor
PASS Q921: canceling a touch selection discards it and the next gesture zooms
PASS Q922: Enter on Snapshot confirms manual capture after a quiet initial refresh
PASS Q896: keyboard zoom coalesces crops and Jack out closes the last request
PASS Q897: the stage names its offline frame, current snapshot and selected Tape item
PASS Q890: SET binds the matching crop before its bridge acknowledgment
PASS Q891: still exports follow the stage through live start, stop and a fresh snapshot
PASS Q892: Forget during thumbnail decode leaves no frame on disconnected reload
PASS Q893: a late response leaves the newer frame on disconnected reload
PASS Q893: a late decode leaves the newer frame on disconnected reload
PASS Q894: Tape View stops playing video and resets Go live
PASS Q819/Q890: Tape View keeps its exports while SET uses the matching camera capture
PASS Q819/Q890: a newer snapshot keeps its exports while SET uses the matching camera capture
PASS Q998: a pending snapshot survives only a definite nudge refusal (refused)
PASS Q998: a pending snapshot survives only a definite nudge refusal (late refusal)
PASS Q998: a pending snapshot survives only a definite nudge refusal (server error)
PASS Q998: a pending snapshot survives only a definite nudge refusal (network error)
PASS Q998: a pending snapshot survives only a definite nudge refusal (refused then accepted)
PASS Q998: a pending snapshot survives only a definite nudge refusal (refused then uncertain)
PASS Q998: a snapshot requested during a pending nudge survives its definite refusal
PASS Q998: SET keeps a held thumbnail only after an isolated definite refusal (refused)
PASS Q998: SET keeps a held thumbnail only after an isolated definite refusal (server error)
PASS Q998: SET keeps a held thumbnail only after an isolated definite refusal (network error)
PASS Q998: SET keeps a held thumbnail only after an isolated definite refusal (later movement)
PASS Q998: SET keeps a held thumbnail only after an isolated definite refusal (later uncertainty)
PASS Q820: an in-flight snapshot displays after Live without movement (stop)
PASS Q993: an in-flight snapshot is rejected after a Live move (stop)
PASS Q993: an in-flight snapshot is rejected after Live moves away and back (stop)
PASS Q993: an in-flight snapshot is rejected before a Live move acknowledgment (stop)
PASS Q820: an in-flight snapshot displays after Live without movement (video error)
PASS Q993: an in-flight snapshot is rejected after a Live move (video error)
PASS Q993: an in-flight snapshot is rejected after Live moves away and back (video error)
PASS Q993: an in-flight snapshot is rejected before a Live move acknowledgment (video error)
PASS Q820: an in-flight snapshot displays after Live without movement (playback failure)
PASS Q993: an in-flight snapshot is rejected after a Live move (playback failure)
PASS Q993: an in-flight snapshot is rejected after Live moves away and back (playback failure)
PASS Q993: an in-flight snapshot is rejected before a Live move acknowledgment (playback failure)
PASS manual snapshot success cannot replace live
PASS manual snapshot failure cannot replace live
PASS initial snapshot success cannot replace live
PASS initial snapshot failure cannot replace live
PASS live spans the initial timer
PASS live is on when reload completes
PASS live fails to start
PASS Q751: a pre-scan decode cannot overwrite scan thumbnails
PASS Q753: a decode from a previous bridge cannot overwrite the last frame
PASS Q753: a decode from before a same-address reconnect cannot overwrite the last frame
PASS Q753: a late decode of an older snapshot on the same bridge is dropped
PASS manual snapshot success consumes the initial obligation
PASS manual snapshot failure consumes the initial obligation
PASS a manual snapshot before supersession and the new bridge's initial frame each fire once
PASS Q874: Stop releases Find limits and closes stalled HTTP headers
PASS Q874: reconnect A releases Find limits and closes stalled HTTP headers
PASS Q874: connect B releases Find limits and closes stalled HTTP headers
PASS Q874: jack-out releases Find limits and closes stalled HTTP headers
PASS Q874: picture deadline releases Find limits and closes stalled HTTP headers
PASS Q874: search cap releases Find limits and closes stalled HTTP headers
PASS Q874: Stop releases Find limits and closes stalled HTTP body
PASS Q874: reconnect A releases Find limits and closes stalled HTTP body
PASS Q874: connect B releases Find limits and closes stalled HTTP body
PASS Q874: jack-out releases Find limits and closes stalled HTTP body
PASS Q874: picture deadline releases Find limits and closes stalled HTTP body
PASS Q874: search cap releases Find limits and closes stalled HTTP body
PASS Q874: Stop ignores a late body from an aborted Find limits run
PASS Q874: connect B ignores a late body from an aborted Find limits run
PASS Q874: the overall search cap releases an operation that ignores cancellation
PASS Q874: responsive Find limits keeps its normal featureless-picture behavior
PASS Q748: live inside the initial window cannot fire a snapshot during Survey
PASS Q748: live inside the initial window cannot fire a snapshot during Find limits
PASS Q933: success before the first frame restores the main picture
PASS Q933: failure before the first frame restores the main picture
PASS Q933: cancel before the first frame restores the main picture
PASS Q933: prior frame before the first frame restores the main picture
PASS Q932/Q750: an in-flight initial snapshot success cannot overwrite a scan
PASS Q932/Q750: an in-flight initial snapshot failure cannot overwrite a scan
PASS disconnect cancels the pending initial snapshot
PASS a stopped live view cannot send a pending snapshot to a superseded connection
PASS a single connection gets one initial snapshot
PASS the selected bridge gets one initial snapshot after a superseded reload
PASS Q741: B displays its own initial frame after superseding A's in-flight capture
PASS Q833: A's stale cleanup cannot consume C's initial snapshot while B is in flight
PASS a pending initial timer waits for the newly selected bridge to finish reload
PASS Snapshot during reload preserves the saved panorama
PASS superseded reload cannot enable Snapshot or post its lens to the selected bridge
PASS Q821: HTTP 500 protects the saved aim until a successful reread (Q827)
PASS Q821: HTTP 502 protects the saved aim until a successful reread (Q827)
PASS Q821: HTTP 503 protects the saved aim until a successful reread (Q827)
PASS Q821: HTTP 404 protects the saved aim until a successful reread (Q827)
PASS a failed aim read cannot save the new bridge's frame over the previous panorama
PASS Q899/Q915/Q1062: equal-time pending captures converge with older request decoded first
PASS Q899/Q915/Q1062: equal-time pending captures converge with newer request decoded first
PASS Q900/Q914: numbered and survey keys wait for the peer thumbnail and destination
PASS Q912: a delayed save/save acknowledgment preserves the newer destination and rollback
PASS Q912: a delayed clear/save acknowledgment preserves the newer destination and rollback
PASS Q912: a delayed save/clear acknowledgment preserves the newer destination and rollback
PASS Q912: a stale peer record cannot replace the slot returned by the bridge
PASS Q913: a quota-limited thumbnail retries while peer edits and keyboard recall work
PASS Q901: a quota-limited per-slot clear survives a peer pending capture
PASS Q901: a quota-limited legacy clear survives a peer pending capture
PASS Q852/Q853: Find limits Stop settles a travelling survey with a held decode
PASS Q852/Q853: Find limits completion settles a travelling survey with a held decode
PASS Q852/Q853: Find limits search cap settles a travelling survey with a held decode
PASS Q867: a held thumbnail lock allows both slot POSTs and cleanup after reload
PASS Q870: an unrelated clear preserves a quota-limited capture until it reaches storage
PASS Q1049: SET after the trip ceiling saves the pose and waits for a settled thumbnail
PASS Q854: cancellation after trip acknowledgment guards transit captures until the ceiling
PASS Q854: cancellation before trip acknowledgment guards transit captures until the ceiling
PASS Q1046: a healthy trip longer than twenty seconds completes both stops
PASS Q1046: the route resumes after a stalled probe and physical trip settle
PASS Q857/Q1057: a travel arrival probe stalled during headers is bounded by the survey deadline
PASS Q857/Q1057: a travel arrival probe stalled during headers is aborted on cancellation
PASS Q857/Q1057: a travel arrival probe stalled during body is bounded by the survey deadline
PASS Q857/Q1057: a travel arrival probe stalled during body is aborted on cancellation
PASS Q857/Q1057: a travel arrival probe stalled during decode is bounded by the survey deadline
PASS Q857/Q1057: a travel arrival probe stalled during decode is aborted on cancellation
PASS Q1050: recalling another shot cannot restore a thumbnail cleared by a peer
PASS Q856: readable empty storage preserves consecutive in-memory thumbnails after quota failures
PASS Q856: readable stale storage preserves consecutive in-memory thumbnails after quota failures
PASS Q981: a recall after All shots taken preserves every validated thumbnail
PASS Q1067: relocating a slot during the first ALL capture cancels its old stop
PASS Q1068: pressing S then a digit opens naming without travel
PASS Q1068: holding S then a digit opens naming without travel
PASS Q1069: a frame-less SET keeps a renamed slot's cached picture
PASS Q1069: a frame-less SET clears a relocated slot's cached picture
PASS Q1070: Escape on the focused Save button cancels naming without a shot POST
PASS Q1051: keyboard recall during an accepted shot trip visits the second destination
PASS Q982: recall waits for a survey trip (accepted) before selecting or taking its frame
PASS Q982: recall waits for a survey trip (refused) before selecting or taking its frame
PASS Q982: recall waits for a survey trip (in transit) before selecting or taking its frame
PASS Q1057: an unanswered travel POST ends ALL with unknown position and no retry
PASS Q991: a deferred recall settles safely after a lost travel reply (headers)
PASS Q991: a deferred recall settles safely after a lost travel reply (body)
PASS Q991: a deferred recall settles safely after a lost travel reply (bridge switch)
PASS Q983: the travel ceiling aborts stalled arrival headers before the destination picture
PASS Q983: the travel ceiling aborts stalled arrival body before the destination picture
PASS Q805/Q1055: recalling the current shot by preset button stops the survey
PASS Q805/Q1055: recalling the current shot by grid cell stops the survey
PASS Q805/Q1055: recalling the current shot by numeric key stops the survey
PASS Q876/Q986: pressing the current shot stops a sweep during fetch
PASS Q876/Q986: pressing the current shot stops a sweep during decode
PASS Q1059: a survey requesting (600, 0) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (481, 0) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (-481, 0) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (0, 191) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (0, -191) stops at the acknowledged endpoint
PASS Q807/Q987/Q1064: exactly one reached shot is current after a successful picture
PASS Q807/Q987/Q1064: exactly one reached shot is current after a failed picture
PASS Q757/Q1054: restarting ALL and taking a snapshot after a held acknowledgment respects the trip ceiling
PASS Q757: a manual nudge (ArrowRight key) leaves a pending survey capture stale
PASS Q757: a manual nudge (arrow button) leaves a pending survey capture stale
PASS Q757: an older snapshot decoded late cannot overwrite newer thumbnails or sphere pixels
PASS Q757: a survey reports a zero-byte picture instead of "All shots taken"
PASS Q757: a survey reports an HTTP 500 instead of "All shots taken"
PASS Q757: a survey reports a refused trip (429) instead of "All shots taken"
PASS Q757: a survey where one stop fails reports the real count
PASS Q757: a survey capture that never answers times out and is reported
PASS Q757: a superseded survey capture timing out does not touch the page
PASS Q757/Q1060: two tabs capturing disjoint slots without Web Locks keep both after null reads
PASS Q804/Q1060: a stale clear preserves another tab's picture
PASS Q869: a capture that starts before another tab clears a slot cannot restore it
PASS Q869: a capture that starts after another tab clears a slot cannot restore it
PASS Q871: without Web Locks, two tabs clearing different slots keep both clears
PASS Q872: a malformed stored picture record cannot stall later shot clears
PASS Q757/Q1058: the survey panorama survives an immediate bridge switch
PASS Q757/Q1058: the survey panorama survives an immediate page reload
PASS Q1058: a failed panorama checkpoint reports the storage failure and retries
PASS Q864: a direct switch ends the previous bridge's trip ring and tether
Passed 315, failed 0.
```

</details>

<details>
<summary>node tools/sphere-storage-test.mjs</summary>

```text
Selected 437 of 437 cases.
PASS Q1036: four-second autosaves reserve in reverse capture order at 11/22 seconds
PASS Q1036: four-second autosaves reserve in reverse capture order at 120.1/120.4 seconds
PASS Q1036: equal capture times use reservation order with ordered JPEG callbacks
PASS Q1036: equal capture times use reservation order with reversed JPEG callbacks
PASS Q1036: a same-reservation retry adopts a later capture without advancing the highest sequence
PASS Q1038: failed identical footprints compact disjoint boundaries and preserve frozen snapshots and disjoint peer paint
PASS Q1038: failed identical footprints compact overwritten boundaries and preserve frozen snapshots and disjoint peer paint
PASS Q1038: failed identical footprints compact clear boundaries and preserve frozen snapshots and disjoint peer paint
PASS Q1039: older real JPEG callback cannot replace a newer same-key save
PASS Q1040: same-key reload waits for a pending JPEG commit without restoring an older record
PASS Q1037: superseded save adopts the winner
PASS Q1037: superseded save adopts the winner while preserving newer local paint
PASS Q1041: same-key restore preserves paint made during bitmap decode
PASS Q886: five nudges coalesce and late delivery after timeout cannot undo the committed pose
PASS Q886: a committed POST with a stalled response body cannot undo a queued re-center
PASS Q887: a nudge followed by immediate reconnect shifts both range endpoints
PASS Q887: a nudge acknowledged on B shifts both range endpoints
PASS Q888: B accepts a right nudge after A records one strike
PASS Q888: B accepts a right nudge after A records a confirmed wall
PASS Q889: reconnect recovers a permanently rejected maximum-coordinate nudge
PASS Q889: reconnect preserves a nudge after a transient outage
PASS Q1045: reload keeps transit frames out of all nine destination slots
PASS Q1045: same-address form reconnect keeps transit frames out of all nine destination slots
PASS Q862: clamped travel acknowledgment before Jack out preserves both accepted axes
PASS Q862: clamped travel acknowledgment after Jack out preserves both accepted axes
PASS Q865: an oversized shots file blocks reads and both writes until repaired
PASS Q860/Q868: slot writes validate edits, serialize concurrent saves and preserve whole-list support
PASS Q875: an abandoned slot write is refused if it arrives, and an applied one is reported
PASS Q980: a committed clear with a lost reply survives a queued save and offline readback
PASS Q989: a committed save with offline readback handles a competing pose write
PASS Q989: a committed save with offline readback handles a competing name write
PASS Q989: a committed save with offline readback handles a competing clear write
PASS Q989: a committed save with offline readback handles a competing different slot write
PASS Q989: a committed save with offline readback handles an untouched normalized definition
PASS Q991: reconnect fences a travel request that reaches the bridge after readback
PASS Q990: an unrelated timeout readback during recall sees a matching destination
PASS Q990: an unrelated timeout readback during recall sees a renamed destination
PASS Q868: two independent clients clear different slots without restoring either
PASS Q860: a held retry cannot undo another client rename when saving elsewhere
PASS Q911: mocked bridge readiness resolves within one sphere restoration budget while the store stays locked
PASS Q911: stored read and late decode share one budget and cannot repaint a later room
PASS Q909: reload and retry preserve disjoint regions when the pending save expires
PASS Q909: reload and retry preserve disjoint regions when the pending save completes
PASS Q910: five expired reservations release snapshot canvases under a held transaction and retain retry order
PASS Q911: one reload budget covers a held store without a fallback and fences a late room result
PASS Q911: one reload budget covers a held store with pending paint and fences a late room result
PASS Q1023: deferred paint survives a held JPEG until reload
PASS Q1023: deferred paint survives a held JPEG until release
PASS Q1023: two deferred checkpoints restore disjoint paint and the newer overlap before any JPEG exists
PASS Q1024: the save deadline drains queued paint while the old merge decode is still held
PASS Q1021: a center autosave deferred behind a held left JPEG keeps newer peer paint
PASS Q1021: a center autosave deferred behind a held left JPEG keeps newer peer paint alongside a later right edit
PASS Q1022: a quiet retry keeps the newer center and writes the disjoint part of the failed edit
PASS Q848: expired rebase manual retry retains dirty pixel reservations
PASS Q848: expired rebase automatic retry retains dirty pixel reservations
PASS Q848: expired rebase same-edit retry retains dirty pixel reservations
PASS Q848: expired rebase fallback retry retains dirty pixel reservations
PASS Q849: one save deadline bounds split and rejects late continuations
PASS Q849: one save deadline bounds decode and rejects late continuations
PASS Q849: revision retries share the first save deadline
PASS Q849: a queued reservation expires without a late write
PASS Q849: a queued commit expires without a late write
PASS Q851: rebase JPEG released just before the deadline still commits
PASS Q845: retry after a null encode keeps the newer tab's overlapping paint
PASS Q845: retry after a zero-byte encode keeps the newer tab's overlapping paint
PASS Q816: newer overlapping capture wins when two tabs write in capture order
PASS Q816: newer overlapping capture wins when two tabs write in reverse capture order
PASS Q789: clearing and repainting a stale sphere removes old paint from both tabs
PASS Q858: delayed clear and repaint survive a newer remote save
PASS Q858: delayed clear and repaint survive newer remote and local saves
PASS Q995: a delayed clear keeps its disjoint repaint when another tab commits first
PASS Q995: a delayed clear keeps its disjoint repaint after a reload timeout and autosave
PASS Q992: a same-second peer merge protects adopted pixels and retains local capture times
PASS Q790: the next save after a merge preserves both tabs without another decode
PASS Q749: a stalled rebase expires and its late callback cannot commit
PASS Q747: stalled encoders expire across keys and ignore late callbacks
PASS Q747: an expired real JPEG callback cannot replace a newer same-key save
PASS restoring an older sphere leaves the newer JPEG and sequence intact after four seconds
PASS Q746/Q1044: a null JPEG keeps the previous sphere readable until retry
PASS Q746/Q1044: a zero-byte JPEG keeps the previous sphere readable until retry
PASS Q815: a newer null JPEG encode cannot suppress an older pending save
PASS Q815: a newer zero-byte JPEG encode cannot suppress an older pending save
PASS two tabs preserve distinct painted regions when saves finish in order
PASS two tabs preserve distinct painted regions when saves finish in reverse order
PASS a second paint while encoding retains the original order of overlapping pixels
PASS a save retries if the stored revision changes during its rebase
PASS Q1028 transparent strip samples preserve sphere colors, ages and edit footprints
PASS a waiting reload cannot replace a later bridge selection
PASS reloading a bridge waits for its in-flight save before autosaving
PASS Q855/Q1063: reversed overlapping captures preserve the full coverage union and newer cell ages
PASS Q1052: an older frame from the same rounded second preserves restored pixels
PASS Q877/Q1052: a newer frame replaces restored pixels on a previously painted sphere
PASS Q994: restored cell refreshes all 16 pixels after one newer capture
PASS Q994: restored cell refreshes all 16 pixels after two consecutive newer captures
PASS Q994: a partial-cell capture preserves untouched restored pixel ages for a delayed frame
PASS Q806/Q984: late older coverage keeps newer edge pixels and their restored cell age
PASS a stalled autosave reloads its painted pixels after a bounded wait
PASS a slow older save cannot overwrite a newer save for the same bridge
PASS a slow save in one tab cannot overwrite a sphere committed by another tab
PASS a failed newer encode still lets an older save commit
PASS save keeps the bridge key from before encoding
PASS a late decode cannot replace the newly selected bridge
PASS pack snapshots ages and calibration with its JPEG
PASS normal saves restore the selected room
PASS Q1044: sphere export names include visible labels at 1440px in dark
PASS Q1044: sphere export names include visible labels at 1440px in light
PASS Q1044: sphere export names include visible labels at 390px in dark
PASS Q1044: sphere export names include visible labels at 390px in light
PASS Q959: strip checkbox keeps strips in memory only
PASS Q959: strip checkbox saves paint to IndexedDB
PASS Q967: O closes sphere and its open strip child, then reopens without the child
PASS Q968: strip controls pass axe at desktop and phone widths
PASS Q960: dragging the strip viewer leaves snapshot zoom unchanged
PASS Q954: strip viewer navigation sends no motor moves
PASS Q953: Stop cancels a strip move after a 429
PASS Q953: disconnect cancels a strip move after a 429
PASS Q955: strip first owns the camera
PASS Q955: Find first owns the camera
PASS Q958: Stop aborts a stalled strip snapshot
PASS Aim reconciliation Q883: two browsers reconcile separate axes and a lost save response once
PASS Aim reconciliation Q883: a competing write between read and save forces a rebase
PASS Aim reconciliation Q884: a nudge during an unavailable aim read uses the recovered baseline
PASS Aim reconciliation Q885: held nudge acknowledgment (jack out) belongs to A
PASS Aim reconciliation Q885: held nudge acknowledgment (same address) belongs to A
PASS Aim reconciliation Q885: held nudge acknowledgment (A-B-A) belongs to A
PASS Aim reconciliation Q885: held travel acknowledgment (on B) belongs to A
PASS Aim reconciliation Q885: held travel acknowledgment (A-B-A) belongs to A
PASS Q850: Save sphere recovers from a missing JPEG callback
PASS Q850: Save sphere recovers from a null JPEG callback
PASS Q850: Save sphere recovers from a zero-byte JPEG callback
PASS Q850: Save sphere recovers from a throw JPEG callback
PASS Q850: Save sphere recovers from a wrong-type JPEG callback
PASS Q850: Save 360° recovers from a missing JPEG callback
PASS Q850: Save 360° recovers from a null JPEG callback
PASS Q850: Save 360° recovers from a zero-byte JPEG callback
PASS Q850: Save 360° recovers from a throw JPEG callback
PASS Q850: Save 360° recovers from a wrong-type JPEG callback
PASS Q846: Save sphere reports a null JPEG without starting a download
PASS Q846: Save 360° reports a zero-byte JPEG without starting a download
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 1440px in dark
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 1440px in light
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 390px in dark
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 390px in light
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 320px in dark
PASS Q832/Q839/Q878: keypad accessible names include their visible labels at 320px in light
PASS Q826: page reload before the remote write restores the acknowledged nudge
PASS Q826: form reconnect before the remote write restores the acknowledged nudge
PASS Q826: stale shared pose before the remote write restores the acknowledged nudge
PASS Q828: a late nudge belongs to A while B displays and saves its own pose
PASS Q828: A's delayed wall check never samples B's live frame
PASS Q829: an empty browser opens and saves a pose-only bridge record
PASS Q863: saved-shot headers deadline closes HTTP and retries
PASS Q863: jackOut closes stalled saved-shot HTTP headers
PASS Q863: forgetIce closes stalled saved-shot HTTP headers
PASS Q863: reconnect closes stalled saved-shot HTTP headers
PASS Q863: switch closes stalled saved-shot HTTP headers
PASS Q863: saved-shot body deadline closes HTTP and retries
PASS Q863: jackOut closes stalled saved-shot HTTP body
PASS Q863: forgetIce closes stalled saved-shot HTTP body
PASS Q863: reconnect closes stalled saved-shot HTTP body
PASS Q863: switch closes stalled saved-shot HTTP body
PASS Q866: 401 stops saved-shot retries and requests Uplink authentication at 1440px in dark
PASS Q866: 401 stops saved-shot retries and requests Uplink authentication at 1440px in light
PASS Q866: 401 stops saved-shot retries and requests Uplink authentication at 390px in dark
PASS Q866: 401 stops saved-shot retries and requests Uplink authentication at 390px in light
PASS Q866: 503 saved-shot retries retain exponential backoff and the 30-second cap
PASS Q865: a ten-slot response keeps edits disabled until a valid list loads
PASS Q797: saved shots recover after a network load failure
PASS Q797: saved shots recover after a http load failure
PASS Q797: saved shots recover after a json load failure
PASS Q797: retries back off and stop on jackOut
PASS Q797: retries back off and stop on forgetIce
PASS Q797: retries back off and stop on reconnect
PASS Q798: jackOut settles the saved-shot trip (pending)
PASS Q798: jackOut settles the saved-shot trip (accepted)
PASS Q798: jackOut settles the saved-shot trip (refused)
PASS Q798: forgetIce settles the saved-shot trip (pending)
PASS Q798: forgetIce settles the saved-shot trip (accepted)
PASS Q798: forgetIce settles the saved-shot trip (refused)
PASS Q785: A's late save rejection leaves B's keys and single-slot POST intact
PASS Q791: a shot save the bridge never answers times out and frees later saves
PASS Q875: a timed-out save the bridge applied ends up shown as saved
PASS Q875: a timed-out save the bridge did not apply is reported from the bridge
PASS Q792/Q985: saving a new crop replaces its thumbnail, then a newer matching capture wins
PASS Q785: rejecting the older edit preserves the newer edit to the same slot
PASS Q786/Q1056: saving before B's first frame cannot use A's displayed photograph
PASS Q754: saved-shot travel stays on its connection (cooldown)
PASS Q754: saved-shot travel stays on its connection (held acknowledgement)
PASS Q755: a delayed shot list cannot replace the selected bridge survey
PASS Q755: switching clears the old grid and gates presets while shots load
PASS Q756: older tab cannot replace a newer frame
PASS Q756: older tab cannot restore a forgotten frame
PASS Q752: a held survey response cannot overwrite a newer survey
PASS Q752: a held survey response cannot overwrite a new bridge
PASS Q743: a zero-byte 200 JPEG fails the initial snapshot
PASS Q743: a zero-byte 200 JPEG fails the manual snapshot
PASS Q743/Q838: an empty snapshot preserves the last valid frame and Save state (immediate manual capture)
PASS Q743/Q838: an empty snapshot preserves the last valid frame and Save state (held Stills body)
PASS Q836: an undecodable 1100-byte snapshot cannot become an initial usable frame
PASS Q836: an undecodable 1100-byte snapshot preserves the valid frame and Save/Download targets
PASS Q895: a truncated JPEG preserves the previous pixels and Save/Download targets
PASS Q836: validation finishing after bridge switch cannot publish the superseded frame and closes its bitmap
PASS Q836: validation finishing after reconnect cannot publish the superseded frame and closes its bitmap
PASS Q836: validation finishing after newer snapshot cannot publish the superseded frame and closes its bitmap
PASS Q836: validation finishing after Live cannot publish the superseded frame and closes its bitmap
PASS Q836: validation finishing after disconnect cannot publish the superseded frame and closes its bitmap
PASS Q996: a nudge during snapshot validation keeps the source frame out of the destination slot
PASS Q1048: an origin response arriving after a successful destination refresh is discarded
PASS Q1048: an origin response arriving after a failed destination refresh is discarded
PASS Q1048: an origin validation arriving after a successful destination refresh is discarded
PASS Q1048: an origin validation arriving after a failed destination refresh is discarded
PASS Q1048: an origin cache decode arriving after a successful destination refresh is discarded
PASS Q1048: an origin cache decode arriving after a failed destination refresh is discarded
PASS Q837: consecutive empty, HTTP 500 and undecodable Stills failures retain errors until recovery
PASS Q744: a stalled aim GET times out and Snapshot recovers without cached aim
PASS Q744: a stalled aim GET times out and Snapshot recovers with cached aim
PASS Q744/Q840: a stalled aim GET times out and Snapshot recovers without cached aim after headers
PASS Q744/Q840: a stalled aim GET times out and Snapshot recovers with cached aim after headers
PASS Q744: connecting to A aborts A's stalled aim GET immediately
PASS Q744: connecting to B aborts A's stalled aim GET immediately
PASS Q744/Q840: connecting to A aborts A's stalled aim GET immediately after headers
PASS Q744/Q840: connecting to B aborts A's stalled aim GET immediately after headers
PASS Q744/Q840: jack-out aborts A's stalled aim GET immediately after headers
PASS Q824: reconnect holds preset and keyboard movement until aim is restored
PASS Q999: failed aim reload blocks movement until Jack in recovers the shared pose
PASS Q825: switching bridges during a sweep frame response preserves B's sphere and sends no travel
PASS Q825: switching bridges during a sweep frame decode preserves B's sphere and sends no travel
PASS Q742: nudging just after reload shares the initial capture debounce
PASS Q742: retrying a blocked nudge after reload shares the initial capture debounce
PASS a thumbnail decoded after a bridge switch stays out of the new bridge's shots
PASS Q830/Q882: A's ALL response stays out of B when cancellation wins
PASS Q830/Q882: A's ALL response stays out of B when the response wins
PASS Q831: keyboard SET 1 Enter on B cannot save A's displayed pixels
PASS Q880: a rejected SET preserves the saved pose and its picture
PASS Q881: SET retains the first matching picture after reload (frame first)
PASS Q881: SET retains the first matching picture after reload (reply first)
PASS Q880: an acknowledged but superseded SET cannot publish its candidate
PASS Q880: a survey of a pending pose cannot relabel its picture after rejection
PASS Q881: a SET without a frame preserves a matching capture from another tab
PASS a thumbnail decoded on the same bridge still fills its shots
PASS Q740: a fresh bridge with measured never inherits the preceding bridge's aim
PASS Q740: a fresh bridge with defaults never inherits the preceding bridge's aim
PASS Q740: a fresh bridge with range only never inherits the preceding bridge's aim
PASS Q740: aim debounce still saves normally when the bridge stays selected
PASS Forget the ICE prevents a pending frame decode from restoring lastFrame after reload
PASS frames captured after Forget the ICE can still be remembered
PASS Q916: Tape keeps the stage while the first zoom supplies the offline frame
PASS Q917: Jack out closes a cropped response started by Stills during zoom debounce
PASS Q917: Jack out closes a cropped response started by keyboard Snapshot during zoom debounce
PASS Q917: Jack out closes a cropped response started by the settled nudge refresh during zoom debounce
PASS Q918: Jack out keeps an older Tape image and its name without the camera caption
PASS Q919: box zoom maps the visible image through its crop and the slider limits
PASS Q920: a client closing during camera capture skips the crop processor
PASS Q921: canceling a touch selection discards it and the next gesture zooms
PASS Q922: Enter on Snapshot confirms manual capture after a quiet initial refresh
PASS Q896: keyboard zoom coalesces crops and Jack out closes the last request
PASS Q897: the stage names its offline frame, current snapshot and selected Tape item
PASS Q890: SET binds the matching crop before its bridge acknowledgment
PASS Q891: still exports follow the stage through live start, stop and a fresh snapshot
PASS Q892: Forget during thumbnail decode leaves no frame on disconnected reload
PASS Q893: a late response leaves the newer frame on disconnected reload
PASS Q893: a late decode leaves the newer frame on disconnected reload
PASS Q894: Tape View stops playing video and resets Go live
PASS Q819/Q890: Tape View keeps its exports while SET uses the matching camera capture
PASS Q819/Q890: a newer snapshot keeps its exports while SET uses the matching camera capture
PASS Q998: a pending snapshot survives only a definite nudge refusal (refused)
PASS Q998: a pending snapshot survives only a definite nudge refusal (late refusal)
PASS Q998: a pending snapshot survives only a definite nudge refusal (server error)
PASS Q998: a pending snapshot survives only a definite nudge refusal (network error)
PASS Q998: a pending snapshot survives only a definite nudge refusal (refused then accepted)
PASS Q998: a pending snapshot survives only a definite nudge refusal (refused then uncertain)
PASS Q998: a snapshot requested during a pending nudge survives its definite refusal
PASS Q998: SET keeps a held thumbnail only after an isolated definite refusal (refused)
PASS Q998: SET keeps a held thumbnail only after an isolated definite refusal (server error)
PASS Q998: SET keeps a held thumbnail only after an isolated definite refusal (network error)
PASS Q998: SET keeps a held thumbnail only after an isolated definite refusal (later movement)
PASS Q998: SET keeps a held thumbnail only after an isolated definite refusal (later uncertainty)
PASS Q820: an in-flight snapshot displays after Live without movement (stop)
PASS Q993: an in-flight snapshot is rejected after a Live move (stop)
PASS Q993: an in-flight snapshot is rejected after Live moves away and back (stop)
PASS Q993: an in-flight snapshot is rejected before a Live move acknowledgment (stop)
PASS Q820: an in-flight snapshot displays after Live without movement (video error)
PASS Q993: an in-flight snapshot is rejected after a Live move (video error)
PASS Q993: an in-flight snapshot is rejected after Live moves away and back (video error)
PASS Q993: an in-flight snapshot is rejected before a Live move acknowledgment (video error)
PASS Q820: an in-flight snapshot displays after Live without movement (playback failure)
PASS Q993: an in-flight snapshot is rejected after a Live move (playback failure)
PASS Q993: an in-flight snapshot is rejected after Live moves away and back (playback failure)
PASS Q993: an in-flight snapshot is rejected before a Live move acknowledgment (playback failure)
PASS manual snapshot success cannot replace live
PASS manual snapshot failure cannot replace live
PASS initial snapshot success cannot replace live
PASS initial snapshot failure cannot replace live
PASS live spans the initial timer
PASS live is on when reload completes
PASS live fails to start
PASS Q751: a pre-scan decode cannot overwrite scan thumbnails
PASS Q753: a decode from a previous bridge cannot overwrite the last frame
PASS Q753: a decode from before a same-address reconnect cannot overwrite the last frame
PASS Q753: a late decode of an older snapshot on the same bridge is dropped
PASS manual snapshot success consumes the initial obligation
PASS manual snapshot failure consumes the initial obligation
PASS a manual snapshot before supersession and the new bridge's initial frame each fire once
PASS Q874: Stop releases Find limits and closes stalled HTTP headers
PASS Q874: reconnect A releases Find limits and closes stalled HTTP headers
PASS Q874: connect B releases Find limits and closes stalled HTTP headers
PASS Q874: jack-out releases Find limits and closes stalled HTTP headers
PASS Q874: picture deadline releases Find limits and closes stalled HTTP headers
PASS Q874: search cap releases Find limits and closes stalled HTTP headers
PASS Q874: Stop releases Find limits and closes stalled HTTP body
PASS Q874: reconnect A releases Find limits and closes stalled HTTP body
PASS Q874: connect B releases Find limits and closes stalled HTTP body
PASS Q874: jack-out releases Find limits and closes stalled HTTP body
PASS Q874: picture deadline releases Find limits and closes stalled HTTP body
PASS Q874: search cap releases Find limits and closes stalled HTTP body
PASS Q874: Stop ignores a late body from an aborted Find limits run
PASS Q874: connect B ignores a late body from an aborted Find limits run
PASS Q874: the overall search cap releases an operation that ignores cancellation
PASS Q874: responsive Find limits keeps its normal featureless-picture behavior
PASS Q748: live inside the initial window cannot fire a snapshot during Survey
PASS Q748: live inside the initial window cannot fire a snapshot during Find limits
PASS Q933: success before the first frame restores the main picture
PASS Q933: failure before the first frame restores the main picture
PASS Q933: cancel before the first frame restores the main picture
PASS Q933: prior frame before the first frame restores the main picture
PASS Q932/Q750: an in-flight initial snapshot success cannot overwrite a scan
PASS Q932/Q750: an in-flight initial snapshot failure cannot overwrite a scan
PASS disconnect cancels the pending initial snapshot
PASS a stopped live view cannot send a pending snapshot to a superseded connection
PASS a single connection gets one initial snapshot
PASS the selected bridge gets one initial snapshot after a superseded reload
PASS Q741: B displays its own initial frame after superseding A's in-flight capture
PASS Q833: A's stale cleanup cannot consume C's initial snapshot while B is in flight
PASS a pending initial timer waits for the newly selected bridge to finish reload
PASS Snapshot during reload preserves the saved panorama
PASS superseded reload cannot enable Snapshot or post its lens to the selected bridge
PASS Q821: HTTP 500 protects the saved aim until a successful reread (Q827)
PASS Q821: HTTP 502 protects the saved aim until a successful reread (Q827)
PASS Q821: HTTP 503 protects the saved aim until a successful reread (Q827)
PASS Q821: HTTP 404 protects the saved aim until a successful reread (Q827)
PASS a failed aim read cannot save the new bridge's frame over the previous panorama
PASS Q899/Q915/Q1062: equal-time pending captures converge with older request decoded first
PASS Q899/Q915/Q1062: equal-time pending captures converge with newer request decoded first
PASS Q900/Q914: numbered and survey keys wait for the peer thumbnail and destination
PASS Q912: a delayed save/save acknowledgment preserves the newer destination and rollback
PASS Q912: a delayed clear/save acknowledgment preserves the newer destination and rollback
PASS Q912: a delayed save/clear acknowledgment preserves the newer destination and rollback
PASS Q912: a stale peer record cannot replace the slot returned by the bridge
PASS Q913: a quota-limited thumbnail retries while peer edits and keyboard recall work
PASS Q901: a quota-limited per-slot clear survives a peer pending capture
PASS Q901: a quota-limited legacy clear survives a peer pending capture
PASS Q852/Q853: Find limits Stop settles a travelling survey with a held decode
PASS Q852/Q853: Find limits completion settles a travelling survey with a held decode
PASS Q852/Q853: Find limits search cap settles a travelling survey with a held decode
PASS Q867: a held thumbnail lock allows both slot POSTs and cleanup after reload
PASS Q870: an unrelated clear preserves a quota-limited capture until it reaches storage
PASS Q1049: SET after the trip ceiling saves the pose and waits for a settled thumbnail
PASS Q854: cancellation after trip acknowledgment guards transit captures until the ceiling
PASS Q854: cancellation before trip acknowledgment guards transit captures until the ceiling
PASS Q1046: a healthy trip longer than twenty seconds completes both stops
PASS Q1046: the route resumes after a stalled probe and physical trip settle
PASS Q857/Q1057: a travel arrival probe stalled during headers is bounded by the survey deadline
PASS Q857/Q1057: a travel arrival probe stalled during headers is aborted on cancellation
PASS Q857/Q1057: a travel arrival probe stalled during body is bounded by the survey deadline
PASS Q857/Q1057: a travel arrival probe stalled during body is aborted on cancellation
PASS Q857/Q1057: a travel arrival probe stalled during decode is bounded by the survey deadline
PASS Q857/Q1057: a travel arrival probe stalled during decode is aborted on cancellation
PASS Q1050: recalling another shot cannot restore a thumbnail cleared by a peer
PASS Q856: readable empty storage preserves consecutive in-memory thumbnails after quota failures
PASS Q856: readable stale storage preserves consecutive in-memory thumbnails after quota failures
PASS Q981: a recall after All shots taken preserves every validated thumbnail
PASS Q1067: relocating a slot during the first ALL capture cancels its old stop
PASS Q1068: pressing S then a digit opens naming without travel
PASS Q1068: holding S then a digit opens naming without travel
PASS Q1069: a frame-less SET keeps a renamed slot's cached picture
PASS Q1069: a frame-less SET clears a relocated slot's cached picture
PASS Q1070: Escape on the focused Save button cancels naming without a shot POST
PASS Q1051: keyboard recall during an accepted shot trip visits the second destination
PASS Q982: recall waits for a survey trip (accepted) before selecting or taking its frame
PASS Q982: recall waits for a survey trip (refused) before selecting or taking its frame
PASS Q982: recall waits for a survey trip (in transit) before selecting or taking its frame
PASS Q1057: an unanswered travel POST ends ALL with unknown position and no retry
PASS Q991: a deferred recall settles safely after a lost travel reply (headers)
PASS Q991: a deferred recall settles safely after a lost travel reply (body)
PASS Q991: a deferred recall settles safely after a lost travel reply (bridge switch)
PASS Q983: the travel ceiling aborts stalled arrival headers before the destination picture
PASS Q983: the travel ceiling aborts stalled arrival body before the destination picture
PASS Q805/Q1055: recalling the current shot by preset button stops the survey
PASS Q805/Q1055: recalling the current shot by grid cell stops the survey
PASS Q805/Q1055: recalling the current shot by numeric key stops the survey
PASS Q876/Q986: pressing the current shot stops a sweep during fetch
PASS Q876/Q986: pressing the current shot stops a sweep during decode
PASS Q1059: a survey requesting (600, 0) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (481, 0) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (-481, 0) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (0, 191) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (0, -191) stops at the acknowledged endpoint
PASS Q807/Q987/Q1064: exactly one reached shot is current after a successful picture
PASS Q807/Q987/Q1064: exactly one reached shot is current after a failed picture
PASS Q757/Q1054: restarting ALL and taking a snapshot after a held acknowledgment respects the trip ceiling
PASS Q757: a manual nudge (ArrowRight key) leaves a pending survey capture stale
PASS Q757: a manual nudge (arrow button) leaves a pending survey capture stale
PASS Q757: an older snapshot decoded late cannot overwrite newer thumbnails or sphere pixels
PASS Q757: a survey reports a zero-byte picture instead of "All shots taken"
PASS Q757: a survey reports an HTTP 500 instead of "All shots taken"
PASS Q757: a survey reports a refused trip (429) instead of "All shots taken"
PASS Q757: a survey where one stop fails reports the real count
PASS Q757: a survey capture that never answers times out and is reported
PASS Q757: a superseded survey capture timing out does not touch the page
PASS Q757/Q1060: two tabs capturing disjoint slots without Web Locks keep both after null reads
PASS Q804/Q1060: a stale clear preserves another tab's picture
PASS Q869: a capture that starts before another tab clears a slot cannot restore it
PASS Q869: a capture that starts after another tab clears a slot cannot restore it
PASS Q871: without Web Locks, two tabs clearing different slots keep both clears
PASS Q872: a malformed stored picture record cannot stall later shot clears
PASS Q757/Q1058: the survey panorama survives an immediate bridge switch
PASS Q757/Q1058: the survey panorama survives an immediate page reload
PASS Q1058: a failed panorama checkpoint reports the storage failure and retries
PASS Q864: a direct switch ends the previous bridge's trip ring and tether
PASS Q997: synchronous restore-listener paint is checkpointed before a room switch
PASS Q997: synchronous restore-listener paint autosaves across another tab's revision
PASS Q997: synchronous restore-listener paint retains its footprint after fallback recovery
PASS Q997: microtask restore-listener paint is checkpointed before a room switch
PASS Q997: microtask restore-listener paint autosaves across another tab's revision
PASS Q997: microtask restore-listener paint retains its footprint after fallback recovery
PASS Q945: a one-second capture during encoding reaches disk as soon as the encoder is free
PASS Q817/Q822/Q1041: paint during restore cannot autosave over another tab's newer capture
PASS Q817: a fresh capture immediately after restore still autosaves the newer pixels
PASS Q823: a disjoint autosave after restore preserves the other tab's newer capture
PASS Q745/Q1043: another tab sees checkpoints while one-second stills continue
PASS Q745: a short burst of stills still waits for four quiet seconds
PASS Q841: paints coalesce across deadlines until the held JPEG is released
PASS Q841: paints coalesce across deadlines until the held JPEG is expired
PASS Q842: a null deadline JPEG preserves the previous checkpoint on reload
PASS Q842: a zero-byte deadline JPEG preserves the previous checkpoint on reload
PASS Q843: aborting 1 deadline write(s) permits one quiet retry
PASS Q843: aborting 2 deadline write(s) permits one quiet retry
Passed 437, failed 0.
```

</details>

<details>
<summary>GJ_ONLY="Q1067: relocating a slot during the first ALL capture" node tools/sphere-reload-test.mjs</summary>

```text
Selected 1 of 315 cases.
PASS Q1067: relocating a slot during the first ALL capture cancels its old stop
Passed 1, failed 0.
```

</details>

<details>
<summary>GJ_ONLY="Q1069" node tools/sphere-reload-test.mjs</summary>

```text
Selected 2 of 315 cases.
PASS Q1069: a frame-less SET keeps a renamed slot's cached picture
PASS Q1069: a frame-less SET clears a relocated slot's cached picture
Passed 2, failed 0.
```

</details>

<details>
<summary>GJ_ONLY="Q1059" node tools/sphere-reload-test.mjs</summary>

```text
Selected 5 of 315 cases.
PASS Q1059: a survey requesting (600, 0) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (481, 0) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (-481, 0) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (0, 191) stops at the acknowledged endpoint
PASS Q1059: a survey requesting (0, -191) stops at the acknowledged endpoint
Passed 5, failed 0.
```

</details>

## Suggested commit message

`Fix survey arrival and cross-tab thumbnail ordering on current main (Q1059-Q1066)`
