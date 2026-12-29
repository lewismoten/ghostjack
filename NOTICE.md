# Notices

## three.js

The control page (`web/scene.js`, `web/sphereView.js`) imports three.js
0.170.0, copied unchanged from the npm package (`build/three.module.js`) into
`web/vendor/three.module.js` (license in `web/vendor/three.LICENSE`), so the
page needs no outside download and works with no internet.

Copyright (c) 2010-2024 three.js authors. MIT License: permission is granted,
free of charge, to use, copy, modify, merge, publish, distribute, sublicense
and sell copies of the software, provided the copyright notice and this
permission notice are included in all copies. The software is provided "as is",
without warranty of any kind. Full text:
https://github.com/mrdoob/three.js/blob/dev/LICENSE

## Playwright

`playwright-core` 1.64.1 (Apache License 2.0, Microsoft) drives the camera's
own web page.

## axe-core

`axe-core` 4.14.1 (MPL-2.0, Deque Systems) checks the saved-shot keypad's
accessible names in offline browser regression tests. It is a development
dependency and is not included in the page.

## Bench stand kit

The laser-cut bench stands in `hardware/bench-stands/` (generator script, SVG
sheets and previews) were written with Claude (Anthropic, Sonnet 5.5). The
label font is a plain 5x7 pixel grid drawn for this project as rectangles. The
previews use the Playwright entry above.

## Sounds

All sound in the control page is generated in the browser with the Web Audio
API. No samples or recordings are used.

## ffmpeg and macOS say

ffmpeg (LGPL/GPL, ffmpeg.org) is run as an external program for the live
stream, digital zoom and speech; it is not included. Speech uses the macOS
`say` command and the voices installed on your Mac; they are not included
either.

## Perl

The bridge uses Perl's core `Fcntl` module to acquire kernel advisory locks on
inherited file descriptors. Perl is supplied by the operator's system and is
not included in this repository.

## whisper.cpp and Whisper models

The optional local transcription in `src/ask.mjs` uses `whisper-cli` from
whisper.cpp. The operator supplies the executable and model separately.
[whisper.cpp license (MIT)](https://github.com/ggml-org/whisper.cpp/blob/master/LICENSE)

The default `ggml-large-v3.bin` is a GGML conversion of OpenAI's Whisper
large-v3 weights. Check the model card and license for the specific weights you
install. [GGML model card](https://huggingface.co/ggerganov/whisper.cpp) and
[OpenAI Whisper license](https://github.com/openai/whisper#license).

## Credits for the making

Glassmouth's character sketch came from Lewis Moten's conversation with GPT-6.1
Sol (OpenAI). The code was written with Claude (Anthropic: Opus 5.5 and Sonnet
5.5).

The photo-sphere storage race fixes and browser regression checks were written
with OpenAI Codex.

Initial snapshot fix: OpenAI Codex (exact model ID unavailable in session).

Q714 snapshot Save and Download fix and browser regression checks: OpenAI Codex
(`gpt-6.2-astra`).

Q735/Q736 restore-overwrite and cross-tab paint-merge fixes and browser
regression checks: OpenAI Codex (`gpt-6.2-astra`).

Q739 Forget-the-ICE undelete fix and browser regression check: OpenAI Codex
(exact model ID unavailable in session).

Q737 bridge-switch calibration/overwrite fix and browser regression check:
Claude (Anthropic: Opus 5.5, `claude-opus-5-5`).

Q740 bridge-switch aim-limits inheritance fix and browser regression checks:
OpenAI Codex (exact model ID unavailable in session).

Q738 cross-bridge thumbnail fix and browser regression checks: Claude
(Anthropic: Opus 5.5, `claude-opus-5-5`).

Q741 bridge-switch pending-capture fix and browser regression check: OpenAI
Codex (`gpt-6.2-astra`).

Q742 double-capture-on-early-nudge fix and browser regression checks: OpenAI
Codex (`gpt-6.1-sol`).

Q743 empty-snapshot fix and browser regression checks: OpenAI Codex (exact
model ID unavailable in session).

Q744 stalled-aim-request-recovery fix and browser regression checks: OpenAI
Codex (exact model ID unavailable in session).

Q745 continuous-stills-autosave-ceiling fix and browser regression checks:
Claude (Anthropic: Opus 5.5, `claude-opus-5-5`).

Q746 null JPEG encode fix and browser regression checks: Claude (Anthropic:
Opus 5.5, `claude-opus-5-5`).

Q747 stalled encoder cleanup fix and browser regression checks: OpenAI Codex
(GPT-6; exact model ID unavailable in session).

Q748 scan-start initial-snapshot fix and browser regression check: Claude
(Anthropic: Opus 5.5, `claude-opus-5-5`).

Q749 rebase encode timeout fix and browser regression check: OpenAI Codex
(gpt-6.1-terra).

Q750 in-flight snapshot invalidation on scan start and browser regression
checks: Claude (Anthropic: Opus 5.5, `claude-opus-5-5`).

Q751 scan-generation continuation fix and browser regression check: OpenAI
Codex (gpt-6.1-terra).

Q752 survey ownership fix and browser regression checks: OpenAI Codex
(`gpt-6.1-terra`).

Q753 last-frame bridge and snapshot-order guard and browser regression checks:
Claude (Anthropic: Sonnet 5.5, `claude-sonnet-5-5`), via the CLI.

Q754–Q756 bridge ownership and shared frame ordering fixes and browser
regression checks: OpenAI Codex (GPT-6; exact model ID unavailable in session).

Q757 survey and thumbnail race fixes (trip settling, nudge invalidation,
capture order, survey outcomes and deadline, per-slot tab merge, sphere
checkpoint on switch) and browser regression checks: Claude (Anthropic: Sonnet
5.5, `claude-sonnet-5-5`), via the CLI.

OpenAI Codex (GPT-6) contributed the Q785 and Q786 saved-shot and frame
ownership fixes and their browser regression tests.

OpenAI Codex (GPT-6.1 "sol") contributed the Q797 saved-shot loading recovery
and Q798 disconnected trip pose fixes and their browser regression tests.

Q816 persistent cross-tab sphere ordering verification and browser regression
checks: OpenAI Codex (`gpt-6.1-sol`).

Q817 restore-autosave fix verification and regression tests: OpenAI Codex
(`gpt-6.1-sol`).

Q746–Q748 existing-fix verification and expanded browser regression checks:
OpenAI Codex (`gpt-6.1-sol`).

Q791 shot-save timeout and Q792 thumbnail capture-time fixes and browser
regression tests: Claude (Anthropic: Sonnet 5.5, `claude-sonnet-5-5`).

Q804 thumbnail-clear fix preserving another tab's pictures and browser
regression test: OpenAI Codex (`gpt-6.1-sol`).

Q805 shot-press survey stop, Q806 late-picture sphere seam and Q807 survey
you-are-here key fixes and browser regression tests: Claude (Anthropic: Sonnet
5.5, `claude-sonnet-5-5`).

Q819 displayed-frame Save, Download and thumbnail regression checks, Q820
pending snapshot after Live fix, and Q821 failed aim-read protection and
browser regression checks: OpenAI Codex (`gpt-6.1-sol`).

OpenAI Codex (`gpt-6.2-astra`) corrected the Q819 thumbnail regression test to
use the saved slot's pixels independently of the frame's capture timestamp.

Q822 restore timer regression coverage and Q823 restored-pixel autosave fix and
regression test: OpenAI Codex (`gpt-6.2-astra`).

Q824 reconnect aim controls and Q825 sweep ownership fixes and browser
regression tests: OpenAI Codex (`gpt-6.2-astra`).

OpenAI Codex (`gpt-6.2-astra`) contributed the Q826–Q829 aim persistence fixes
and browser regression tests.

Q830 ALL-response and Q831 displayed-frame thumbnail ownership fix verification
and browser regression tests: OpenAI Codex (`gpt-6.1-sol`).

OpenAI Codex (`gpt-6.1-sol`) investigated Q832 in `70e1b96`. The initial
numbers-mode check missed the Sphere label mismatch in names mode.

OpenAI Codex (`gpt-6.1-sol`) fixed Q832 in `5474b2e` by adding a space between
`SPH` and `sphere`. The same commit added the Q839 axe regression test at
desktop and mobile widths in both themes.

Q833 stale snapshot cleanup ownership regression coverage and Q834 Live timer
test synchronization: OpenAI Codex (`gpt-6.1-sol`).

Q836 snapshot decode validation and Q837 Stills failure reporting fixes and
browser regression tests: OpenAI Codex (GPT-6; exact model ID unavailable in
session).

Q840 partial-body aim timeout and cancellation regression coverage: OpenAI
Codex (GPT-6; exact model ID unavailable in session).

OpenAI Codex contributed the Q841–Q844 sphere autosave scheduling fixes and
browser regression tests for stalled encodes, invalid JPEGs, failed writes and
readable checkpoints.

OpenAI Codex (`gpt-6.2-astra`) contributed the Q845–Q847 sphere retry ordering
and panorama export fixes and browser tests for cross-tab saves, failed
downloads and restored pixels.

Q848–Q851 expired-rebase reservation verification, shared save deadline,
bounded exports and deterministic browser regression checks: OpenAI Codex
(GPT-6; exact model ID unavailable in session).

Q854–Q857 accepted-trip cancellation guards, sphere coverage ordering,
quota-failure thumbnail preservation, bounded arrival probes and browser
regression tests: OpenAI Codex (gpt-6.1-sol).

Q863 saved-shot read deadlines and connection cancellation, Q866 authentication
recovery messaging, and native HTTP/browser regression tests: OpenAI Codex
(GPT-6; exact model ID unavailable in session).

Q860/Q868 atomic saved-shot slot edits and real-bridge browser regression
tests, and Q873 missing Q804 credit: OpenAI Codex (GPT-6; exact model ID
unavailable in session).

Q861 unreadable saved-shots protection, Q864 scene trip cleanup on a bridge
switch, Q869 thumbnail capture pose binding, Q871 cross-tab clear
reconciliation, and their regression tests: Claude (Anthropic: Sonnet 5.5,
`claude-sonnet-5-5`).

Claude (Anthropic: Sonnet 5.5, `claude-sonnet-5-5`) fixed malformed thumbnail
record handling and shot-write queue recovery and added the Q872 browser
regression test.

OpenAI Codex contributed the Q867 and Q870 thumbnail storage fixes and browser
tests for lock contention, reload recovery, and storage quota failures.

OpenAI Codex contributed the Q862 accepted travel displacement fix, the Q865
oversized saved-shot list handling, and their regression tests.

Q874 Find limits snapshot deadlines, Stop/reconnect cancellation, and browser
regression tests: OpenAI Codex (GPT-6).

Q875 timed-out shot-save reconciliation (bridge write ids and abandon fence)
and real-bridge and browser regression tests: Claude (Anthropic: Opus 5.5,
`claude-opus-5-5`).

Q876 shot-press sweep stop regression test and Q877 sphere restore resetting
per-pixel capture times, with its regression test: Claude (Anthropic: Opus 5.5,
`claude-opus-5-5`).

Q852 Find limits survey handoff cleanup and Q853 real-travel, held-decode
browser regression tests: OpenAI Codex (`gpt-6.2-astra`).

OpenAI Codex (GPT-6) fixed the Q878 shot-slot labels, expanded the keypad
regression tests and corrected the Q879 investigation and fix credits.

OpenAI Codex (GPT-6) fixed the Q880 and Q881 saved-shot thumbnail races and
wrote the browser regression tests, including Q882 coverage of both survey
response and cancellation ordering.

OpenAI Codex (GPT-6) contributed the Q883–Q885 aim reconciliation fixes and
browser regression tests.

OpenAI Codex (GPT-6) contributed the Q886–Q889 aim write ordering, range
recovery, session wall state and rejected estimate fixes and browser tests.

OpenAI Codex (`gpt-6.2-astra`) fixed the Q890, Q891 and Q894 preset thumbnail,
still export and live playback bugs and wrote the Q890–Q894 browser regression
tests.

OpenAI Codex (`gpt-6.2-astra`) fixed zoom request cancellation and stage image
names, added browser tests for Q895–Q897, and verified the Q898 Sphere label.

OpenAI Codex (`gpt-6.1-terra`) fixed Q899–Q901 saved-shot reconciliation and
added browser regression tests.

OpenAI Codex (`gpt-6.1-sol`) fixed Q909–Q911 sphere reload reconciliation,
expired reservation canvas retention, and the shared room restoration deadline,
and added browser regression tests.

Correction (Q1297): the co-author trailer on commit 3414c4e names
`gpt-6.2-astra`, but the Q909–Q911 run log and session record show the work was
done by `gpt-6.1-sol`, as credited above. The trailer is wrong; history is left
unchanged.

OpenAI Codex (`gpt-6.2-astra`) fixed Q912–Q914 saved-shot reconciliation,
keyboard recall and survey gating, and added the Q912–Q915 browser regressions.

OpenAI Codex (`gpt-6.2-astra`) fixed Q916–Q922 in snapshot caching and
cancellation, Tape captions, box zoom and keyboard capture, and added browser
and bridge regression tests.

OpenAI Codex (`gpt-6.1-terra`) fixed Q932–Q933 snapshot cancellation and
post-scan stage refresh and added browser regression tests.

OpenAI Codex (GPT-6) contributed the Q934–Q941 bridge fixes, documentation, and
regression tests.

OpenAI Codex (gpt-6.2-astra) contributed the Q942–Q951 panorama, Sweep, and
sphere view fixes and regression tests.

OpenAI Codex (gpt-6.1-terra) corrected the Q947 read-only aim test. OpenAI
Codex contributed the GJR-05–07 bridge fixes and regression tests.

OpenAI Codex (gpt-6.1-terra) contributed the ordinary-stage modified-arrow
guard, the sphere viewport-listener fix and their regression tests (merge
`bd621c7`).

OpenAI Codex (GPT-6; exact model ID unavailable in this session) contributed
partial fixes for the Q952–Q969 strip scan review.

OpenAI Codex (GPT-6) contributed saved-shot reconciliation, survey recall and
thumbnail fixes, sphere timestamp cleanup, and regression tests for Q980–Q988.

OpenAI Codex (`gpt-6.1-sol`) fixed Q989 offline saved-shot supersession
(timeout reconciliation accepting a competing write) and added regression
tests.

OpenAI Codex (`gpt-6.2-astra`) fixed saved-shot recall after readback, travel
reply timeouts, and capture ordering on sphere merges (Q990–Q992), and added
browser regression tests.

OpenAI Codex (GPT-6) fixed Q993 pending snapshot and held thumbnail
invalidation after movement during Live and extended the Q820 browser
regression tests.

OpenAI Codex (GPT-6; exact model ID unavailable in this session) fixed Q994
restored sphere pixel ages and added full-cell repaint and partial-cell capture
ordering regression tests.

OpenAI Codex (`gpt-6.2-astra`) added Q995 browser regressions for delayed
panorama clears and repaints across tabs, including reload timeout recovery.

OpenAI Codex (`gpt-6.1-sol`) fixed Q997 restore-listener paint bookkeeping and
added checkpoint, cross-tab autosave, and fallback recovery browser
regressions, and stabilized the existing Q870 peer-update test wait.

OpenAI Codex (`gpt-6.1-sol`) fixed Q998 capture recovery after explicitly
refused nudges and added browser regressions for pending snapshots, held
thumbnails, first-frame recovery, and accepted or uncertain movement fencing.

OpenAI Codex (`gpt-6.2-astra`) fixed Q999 movement after a failed aim read and
added the saved-shot travel regression.

OpenAI Codex (`gpt-6.2-astra`) fixed the Q838 empty-snapshot regression test,
added held-body coverage, and verified Q816 cross-tab save ordering, Q817
restore autosave suppression, and Q840 aim timeouts after headers.

OpenAI Codex (`gpt-6.2-astra`) fixed Q1008 bench stand output cleanup and added
regression tests for preserving unrelated artwork and replacing tracked kit
files.

OpenAI Codex (`gpt-6.2-astra`) fixed Q1001 self-crossing laser-cut notches in
bench-stand ledges and rails, adding a nonadjacent-edge intersection check per
part outline and a regression test for a shortened Pi board.

OpenAI Codex (GPT-6) fixed deferred sphere autosave ordering (Q1021) and added
two-tab browser regressions for deferred saves and failed write retries
(Q1022).

OpenAI Codex (GPT-6) fixed strip alignment on flat axis score curves (Q1027)
and added synthetic pan, tilt, landmark, and JPEG edge regression tests.

OpenAI Codex (GPT-6) added IndexedDB recovery for deferred sphere paint and
browser regressions for reloads, stalled merge decodes, and retry timing
(Q1023–Q1025).

OpenAI Codex (GPT-6) fixed survey timing for long trips and added movement
timeout and lost-acknowledgment regressions (Q1046–Q1047).

OpenAI Codex (GPT-6) carried snapshot pose, crop, and movement identity through
thumbnail and sphere validation and added late-capture regressions, including
failed destination refreshes (Q1048).

OpenAI Codex (GPT-6) fixed active-trip recovery after reload and reconnect
(Q1045) and added real-bridge browser regressions with synthetic transit
frames.

OpenAI Codex (GPT-6) verified the existing Q1009 Pi ledge notch guard and
extended regression coverage to the exact notch boundary and valid shortened
ledges.

OpenAI Codex (GPT-6) added browser regressions for SET after a transit snapshot
(Q1049) and for a peer clearing a thumbnail before an unrelated capture
(Q1050).

OpenAI Codex (GPT-6) added regression coverage for keyboard shot recall during
travel, restored sphere capture order, and manual Snapshot feedback
(Q1051–Q1053).

OpenAI Codex (GPT-6) staged bench-stand output and serialized publication
(Q1034–Q1035), adding preview-failure, interrupted-publication, and concurrent
writer regressions.

OpenAI Codex (GPT-6) fixed durable sphere capture ordering, failed-save
reservation compaction, restore paint races, and sphere export labels, with
offline regression coverage for Q1036–Q1044.

OpenAI Codex (GPT-6) fixed survey cancellation, preset keyboard handling, and
thumbnail retention on rename, with browser regressions for Q1067–Q1070.

OpenAI Codex (GPT-6) fixed survey panorama persistence and unknown-position
feedback, and added synthetic camera regressions for Q1054–Q1058.

OpenAI Codex (GPT-6) fixed clamped-trip arrival reporting, cross-tab thumbnail
storage and capture ordering, and empty test selections. It verified quota
recovery, panorama seam coverage, preset highlighting, and keypad accessibility
for Q1059–Q1066, and ported the fixes onto the Q1054–Q1058 survey structure.

OpenAI Codex (GPT-6) bounded thumbnail database operations, added a
browser-session fallback, and repaired ordering after counter database deletion
(Q1071–Q1073).

OpenAI Codex (GPT-6) fixed sphere journal replay, checkpoint retries,
replacement cleanup, and blocked-store reservation handling, with browser
regressions for Q1076–Q1079.

OpenAI Codex (GPT-6) fixed recording and authentication handling across bridge
sessions, bounded saved-shot fixture waits, and validated saved-shot files and
responses, with offline regressions for Q1080–Q1084.

Codex (`noreply@openai.com`) fixed question session ownership, recording stop
ownership, and browser recording completion for Q1085–Q1087.

OpenAI Codex (GPT-6) fixed recording recovery and question polling and layout
for Q1097–Q1101 and added browser and bridge regression tests.

OpenAI Codex (GPT-6) fixed recording protocol compatibility, browser clip
completion, download recovery, and encoder shutdown (Q1093–Q1096), and added
offline regression tests.

OpenAI Codex (GPT-6) fixed expired sphere JPEG recovery on reconnect (Q1109)
and added browser regressions for cross-tab edit ordering (Q1108), the rebase
deadline (Q1110), and the Sphere button's accessible name (Q1111).

OpenAI Codex (GPT-6) verified the sphere reconnect and bridge-switch fixes
(Q1113–Q1114) and added browser regression tests for both.

OpenAI Codex (GPT-6.2-astra) fixed question submission feedback and contrast,
recording stop errors, stale-answer test coverage, the agent guide, and
attribution for Q1102–Q1107.

Claude (Anthropic: Opus 5.5, `claude-opus-5-5`) fixed stale-tab thumbnail
captures and reopen-after-clear pictures (Q1122, Q1124), added regression tests
for rejected captures, saved-shot validation and read-error statuses (Q1123,
Q1125, Q1126), strengthened the Jack out scene test (Q1127), and added the
missing Q861/Q864/Q869/Q871 credit (Q1128).

OpenAI Codex (GPT-6.1-sol) isolated startup-test bridge copies and added
recording-sentinel, first-edit recovery, and equal-stamp two-color convergence
regressions for Q1119–Q1121, verifying the existing preset recovery and
deterministic thumbnail ordering fixes.

OpenAI Codex (GPT-6.2-astra) fixed saved-shot recovery across a temporarily
missing file (Q1136), added a zero-byte repair regression (Q1134), and verified
startup test recording isolation (Q1135).

OpenAI Codex (GPT-6.1-sol) fixed travel cancellation cleanup and saved-shot
availability responses and added or strengthened regressions for Q1137–Q1141.

OpenAI Codex (gpt-6.2-astra) bounded and tested blocked sphere writes (Q1092).

OpenAI Codex (gpt-6.2-astra) fixed survey cancellation, waiting for accepted
travel, and early arrival on featureless frames. It added browser regressions
for those paths, preset capture ownership, and clamped travel (Q1142–Q1146).

Claude (Anthropic: Opus 5.5, `claude-opus-5-5`) verified that main already
fixes Q1147–Q1153 (snapshot pose binding across a nudge, same-millisecond
cross-tab capture order, stale-tab slot clears, quota-limited thumbnails, the
survey checkpoint before a bridge switch or reload, and capture-time ordering
of cross-tab sphere saves) and added browser regression tests for each.

OpenAI Codex (gpt-6.1-sol) fixed survey disconnect cleanup, empty-error
reporting, and bounded thumbnail encoding, and added regressions verifying
reached-pose highlighting, overlapping frame coverage, Sphere accessibility,
and test filter selection (Q1154–Q1157).

OpenAI Codex (GPT-6) fixed shot edit cache validation and confirmed-save status
reporting, added browser regressions for both and for rejected shot writes, and
restored the Q872 credit (Q1158–Q1161).

OpenAI Codex (GPT-6) strengthened capture isolation and restart cleanup,
read-only initial aim rendering, movement cooldowns, and image transform error
handling, with regressions for Q1162–Q1166.

Claude Code (Claude Opus 5.5) canceled an ask's spoken question when it is
answered before publishing starts, tightened spoken-answer matching, and added
regressions for the shared capture slot in both start orders, recovery from a
capture directory error, and answering an open ask on the connected page by
keyboard and touch after a reload (Q1167–Q1171).

OpenAI Codex (`gpt-6.2-astra`) fixed goto coordinate validation, settling
thumbnail deadlines, and short clip detection, and added offline regression
tests (Q1172–Q1174).

Claude Code (Claude Opus 5.5) stopped rejected voices from using the shared
speaking allowance (Q1176), added an exact 30-second tone boundary regression
(Q1175, already fixed by Q939), confirmed the existing whisper.cpp credit
(Q1177), and fixed a duplicate import in the agent camera test fixture.

OpenAI Codex (GPT-6.2-astra) fixed saved-shot validation after a hot restore
and aim recovery after accepted travel, and added regressions for both
(Q1178–Q1179).

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) treated travel replies without
a finite accepted displacement and duration as unconfirmed (Q1183), reloaded
saved shots after a slot write met a list needing repair (Q1182), and added
regressions confirming that All Shots never marks a stop it fell short of on
both axes (Q1180) and that a stalled re-center reply ends in an unknown
position (Q1181), both already fixed.

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) fenced saved-shot writes that
never settled across reconnects and reloads, kept the bridge's abandoned and
applied write ids by age instead of count, judged timed-out saves from the
bridge's readback, and added regressions for each (Q1194–Q1196).

OpenAI Codex (`gpt-6.2-astra`) fixed Find calibration persistence, automatic
sweep ownership, stale aim writes after cancellation, and cancellation of
motion requests. It added browser regressions for Q1186–Q1188.

OpenAI Codex (`gpt-6.1-sol`) fixed durable thumbnail clears under storage quota
pressure (Q1185), strengthened the clamped-travel animation regression (Q1184),
and added partial-body abandon race coverage (Q1197) and saved-shot file-size
boundary checks.

OpenAI Codex (`gpt-6.1-sol`) bounded Find limits fixture waits, named its
progress indicator, strengthened overall-cap socket and held-operation coverage
(Q1189, Q1192, Q1193), and added regressions confirming the existing
failure-status and bitmap cleanup fixes (Q1190–Q1191).

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) gave each sphere Sweep picture
a run-owned cancellation signal and deadline covering headers, body and decode
(Q1198), kept each sphere cell's capture subsecond in new saves with an
explicit equal-second policy for older records (Q1199), added regressions for
restored partial-cell ordering (Q1200, already fixed by Q994) and the restored
center cell's age (Q1201), and kept the sphere toolbar inside its stage on
narrow screens (Q1202).

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) made Jack out's pose refresh
render-only so an idle tab cannot overwrite another tab's unconfirmed-travel
record (Q1203), and added a two-tab regression. It added bridge regressions
confirming that a slot edit refuses an unreadable shots file byte-for-byte and
merges into a list changed on disk since the last read (Q1204), already fixed
by Q1178.

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) showed "Position unknown" when
a travel reply is lost after a manual Jack out (Q1205), cleared the model's
moving color when a canceled second touch ends a small-step drag (Q1206), and
made the saved-shot recovery regressions fail if a retry opens a new connection
(Q1207).

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) gave a saved-shots file over
the bridge's byte limit its own repair hint, asking to compact it to 16 KiB
instead of trimming slots (Q1208), and kept blocked sphere writes bounded
across reconnects and room switches by keying them by storage key (Q1209), with
regressions for both.

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) bounded the bridge's open
nudge tickets so lost acknowledgments cannot grow `aim.json` forever, and added
a reload regression confirming an accepted ALL trip is not sent twice (Q1210,
already fixed by Q1178/Q1179). It required newly presented live frames after a
travel acknowledgment (Q1211), required arrival detail spread across the frame
(Q1212), let a survey grid press during a peer refresh end the survey (Q1213)
and kept shots beyond the measured limits out of a survey's pictures and
current slot (Q1214), with regressions for each.

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) marked the pose unknown when
Find limits stops after it has moved, withholding shot thumbnails, sphere
paint, All shots and Sweep until Find measures it again while Snapshot and
Download keep working (Q1216), and added regressions for ALL during the delay
before the automatic sweep (Q1215, already fixed by Q1186), an unread travel
acknowledgment past the movement guard (Q1217, already bounded by Q1057/Q1146)
and a seeded panorama's pixels surviving a canceled Find (Q1218, already fixed
by Q942-Q951).

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) strengthened the Find takeover
regressions: the featureless give-up now proves every step measured nothing, a
new textured-room ending proves a measured range is saved to its owning bridge
and starts the Sweep, and the search-cap ending holds a camera move past the
picture deadline and checks Find 1 ms before the overall cap (Q1219). The
held-decode gate now counts only the survey's own picture bodies (Q1220), the
Stop ending checks the new panorama pixel at the snapshot's pose (Q1221), and
every recovery ending checks the manual Snapshot status and request (Q1222).

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) recorded the exact Codex model
for the Q852/Q853 credit (Q1223), made the keypad accessible-name test find all
nine shot slots through the accessibility tree in both SET states (Q1224),
paused the startup clock before the first connection in the manual-snapshot
count tests and the Q872 shot-clear test (Q1225, Q1226), and gave the browser
tests' panorama seed its own bounded native-encode budget after measuring it
(Q1226).

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) gave each cross-origin Go live
its own abort signal, so Stop and Tape View close a stream that is still
waiting for headers, the init segment or the source to open, and the bridge
stops its stream process (Q1229), with a two-origin loopback regression that
waits for the server to see the response close and then starts Live again.
Forget the ICE now clears the picture on the stage and revokes its address,
whether connected or already jacked out, while Jack out still keeps the last
picture (Q1230), with checks right after Forget, after pending decodes settle
and after reload.

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) kept a nudge's budgeted travel
time from supplying a preset: a manual Snapshot taken while the camera is still
moving can be shown and saved, but SET cannot bind it, and the settled refresh
stays owed so the slot gets the arrival frame (Q1232). It added regressions
confirming an owed first refresh updates the caches without replacing a
selected Tape image, before the refresh timer fires and while it is in flight
(Q1231, already fixed by later snapshot ownership work), and made the two Q890
SET cases start from an empty off-center slot so they fail if SET never writes
its bound thumbnail (Q1233).

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) gave every tracked nudge a
movement ID that the bridge journals with its accepted displacement and ticket
in a bounded part of `aim.json`, so a lost nudge reply is reconciled by that ID
(right away, or on the next Jack in or reload) instead of being dropped, and a
repeated or late ID never moves the camera twice. A receipt the bridge cannot
write now still answers and is retried rather than reported as a failed move
(Q1227). It also gave each re-center and Find limits result a reset ID the
bridge acknowledges, so an unrelated aim write from another browser no longer
discards a reset that hasn't been saved; the page rebases it, while a reset
whose save reply was lost is still recognized as committed (Q1228). Both come
with regressions against a fake camera, including a dropped reply and a failed
receipt write.

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) made the bridge's live stream
own the viewer's disconnect before it asks the camera for the stream address,
so pressing Stop while that lookup is still pending no longer leaves a stream
process running: a viewer already gone gets no process, and one that leaves
later still has its process stopped (Q1236). Its regressions run the real
bridge with a held address lookup and a stand-in stream process, close the
request before and after the address arrives, and require no process left
running either way.

OpenAI Codex fixed two races between Forget and Jack-in and added browser
regressions for a delayed status response and a held frame lock (Q1237, Q1238).

OpenAI Codex (`gpt-6.2-astra`) bounded Live startup through the first playback
event, closed stalled streams and restored Go live with a retry message
(Q1241). It added browser regressions for stalled headers, init and
source-open, a stopped and replaced attempt, and successful playback.

OpenAI Codex handled live-stream worker spawn errors and added a regression
showing that a missing ffmpeg returns 503 and the bridge still serves aim
requests (Q1244).

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) made Forget the ICE write a
new shared Forget generation to this browser's storage before it confirms, so a
reload can no longer cancel the invalidation along with Forget's locked frame
cleanup. Every capture carries the generation it was issued under; a frame from
an older generation is neither stored nor shown on the FLATLINE screen,
including after reload (Q1246). Its regressions hold another tab's pre-Forget
frame commit behind the frame lock and Forget with and without a reload, write
a pre-Forget record back to storage, confirm a Jack out still shows the held
frame, and require a new capture after Forget to be shown.

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) bound each nudge
reconciliation to the Jack-in that started it: every retry uses that Jack-in's
own bridge address and token, and ownership is checked again after each retry
wait, so a Forget or a Jack-in to another bridge during the wait sends nothing
(Q1247). Its regressions answer the first reconcile with 429, then Forget alone
or Forget and Jack in to bridge B during the retry delay; they require exactly
one reconcile on A, none on B, and the nudge kept unresolved until A's next
Jack in checks it.

OpenAI Codex (GPT-6) preserved each overlapping nudge's movement ID until its
receipt settles and added browser regressions for Jack-in and reload while
those receipts are pending (Q1235).

OpenAI Codex (GPT-6) tied Live startup completion to the attempt's first video
frame and added a persistent inline timeout notice, with synthetic audio-only,
delayed-video, callback-cancellation and snapshot/Stills browser regressions
(Q1254, Q1255).

OpenAI Codex bounded nudge replies across reconnects and preserved uncertain
camera dispatch outcomes for nudges and travel, with stalled-response and
consumed-move acknowledgment regressions (Q1258, Q1259).

OpenAI Codex fixed Live startup on browsers without video frame callbacks and
added real-media regressions for both fallback checks when the first
`timeupdate` arrives after the deadline (Q1261).

Claude Opus 5.5 (Claude Code) gave each Jack-in its own bounded, cancellable
hello and status reads and its own connection overlay, so Forget closes a
stalled attempt's overlay and a late reply cannot end a newer attempt's, with
stalled-read and Forget-then-reconnect regressions under both motion
preferences (Q1248).

OpenAI Codex preserved directional-button focus during pending nudge replies
and added keyboard regressions for both motion preferences (Q1262).

Claude Opus 5.5 (Claude Code) widened the Jack-in status deadline to cover the
camera's own sign-in and read worst case, keeping the short hello probe and
immediate cancellation, with slow-but-valid status regressions under both
motion preferences (Q1263).

Claude Opus 5.5 (Claude Code) kept a nudge's reconcile retries with the Jack-in
that sent it, so a pending same-address Jack-in no longer inherits them or
their failure; it waits for an in-flight ask, then checks the movement ID
itself, with held-status and held-ask regressions (Q1277).

OpenAI Codex fixed duplicate speech submission across Jack-ins and added
synthetic browser tests for reconnects, address and token changes, and a
delayed speech receipt (Q1278).

OpenAI Codex (gpt-6.2-astra) bounded camera status retries before the Jack-in
deadline (Q1271), gated camera commands and polling on the new bridge's
handshake (Q1272), gated the Live fade and frame samples on the current attempt
(Q1257), and added sphere-reload regressions for Q1241's timeout and retry
guards (Q1256) and Q1251's same-bridge reconcile dedupe (Q1260).

Claude Opus 5.5 (Claude Code) kept a retried Jack-in from counting as a first
connection while a switch from a working one is still pending, so Uplink and
keyboard focus stay put, with a two-Enter regression (Q1283).

OpenAI Codex fixed the handoff of pending movement IDs during Jack-in and added
browser regressions for a lost POST reply and an HTTP 503 (Q1285).

Claude Code (Claude Opus 5.5, `claude-opus-5-5`) made the manual-snapshot count
tests require the click's own request and status while the startup clock is
still paused, with a dead-button negative control (Q1239), and batched the
keypad accessible-name test's role reads so each one proves match count and
slot identity in a single round trip, with an aria-hidden negative control
(Q1242).

OpenAI Codex extended the browser regressions for a travel receipt held for 120
seconds and for saved-shot editing after a write conflict (Q1181, Q1182).

OpenAI Codex (gpt-6.2-astra) fixed and tested nudge receipt validation before
the page updates the saved pose (Q1287).

Codex (gpt-6.2-astra) fixed duplicate speech submissions across equivalent
bridge URLs and tab reloads and added browser regressions (Q1288, Q1289).

Claude Opus 5.5 (Claude Code) made each Live attempt start with its own wall
strikes and noise estimate, so a retry can't finish the stopped attempt's
strike or judge its picture by the stopped stream's noise, with regressions for
both and a fresh-session control (Q1290).

OpenAI Codex made the camera adapter sign out a session that is still signing
in before it closes Chromium, with time-bounded logout and close steps, and
made queued camera work stop after a shutdown, with real-Chromium loopback
sign-in regressions for a shutdown during the final settle and after the SID
timeout (Q1275).

OpenAI Codex bounded each Keychain lookup to 10 seconds even when the caller
has no deadline, so a stalled lookup on a cold info read releases the queue for
the next read, with a regression that runs the real camera adapter on the
page's simulated clock (Q1276).

Claude Opus 5.5 (Claude Code) tied the delayed wall check to the Live attempt
that took its before-frame, so a Stop and retry discards the comparison without
a strike, with regressions for the old attempt's delayed noise samples and for
a cross-attempt wall verdict with a same-attempt control (Q1279).

Claude Opus 5.5 (Claude Code) removed speech jobs from the pending set when
they end while no Jack-in shows them, keeping only the latest verdict line for
each of the four most recent addresses, without its text or credential, for the
next Jack-in there that connects, with a six-address regression (Q1291). It
also made the Q1279 sampler and Q1276 Keychain regressions fail when only the
inner sample check or only the password lookup's timeout is removed (Q1292),
and added the missing credits above (Q1293).

OpenAI Codex (gpt-6.2-astra) stopped surveys when a peer edits a saved
destination (Q1298) and refreshed saved shots and their rollback values from
the bridge while preserving pending local edits (Q1299). It added two-tab
Chromium regressions for both fixes.

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) made a sphere reload show a
refresh that arrives after the shared three-second budget when a waited-for
save committed late, unless newer paint, a save or a room switch fenced it,
with a regression and a fenced control (Q1294). It also made a restored room
reserve afresh instead of reusing a translated reservation that rejected after
the restore, so later saves of that edit reach disk, with a regression (Q1295).

Claude Opus 5.5 (Claude Code) made a speech job that ends unseen leave a fresh
verdict record under its canonical endpoint only, so neither the address as
typed (with any discarded path label) nor the original job object stays in the
verdict cache (Q1307), and strengthened the Q1291 regression to check the
cache's exact keys and records, reject token, alias and text material, and
replay a kept verdict through an equivalent URL with a replacement token, so
keying the cache by the credential-bearing identity now fails it (Q1306).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) replaced the real-time 100 ms
sleeps in four sphere storage regressions (Q909, the Q849 late-write checks and
the in-flight save reload case) with deterministic signals: a wrapped bitmap
decode that resolves once the stored image is restored, and an IndexedDB
barrier that commits after every earlier sphere transaction (Q1296). It also
confirmed the Q909–Q911 model credit and recorded the commit trailer correction
(Q1297).

OpenAI Codex (gpt-6.2-astra) made peer shot refreshes show the existing Uplink
guidance on an expired token and the retry delay on a transient failure
(Q1300). It revalidated the current shot marker after a peer edit (Q1301) and
tested rollback and keyboard recall in both tabs after a delayed shot write
(Q1302).

The Q1300–Q1302 worker log identifies OpenAI Codex (`gpt-6.2-astra`) as the
author of the implementation and tests in `2aaa0f8`. That commit’s co-author
trailer incorrectly credits Claude Opus for this work (Q1320).

OpenAI Codex (gpt-6.2-astra) fixed speech verdict ordering across submissions,
selected the current verdict after Jack-in reconciliation, and kept bridge
diagnostics out of replay while wrapping live status in the Speak form. It
added browser regressions for Q1303, Q1304, and Q1305.

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) stopped a pending speech job
from showing an earlier Jack-in's “On air.” or queue position: Jack out now
says the job may still be running, a resumed Jack-in says it is checking until
its first status read lands, and a queue position is shown only when the bridge
reports a nonnegative safe integer (Q1310). It added a browser regression for
that interval and for −1, missing, string and fractional positions, and a Q1304
case in which a same-token Jack-in's POST is rejected during nudge
reconciliation, which fails if the pending job is selected before
reconciliation ends (Q1311).

Claude Opus 5.5 (Claude Code) resolved the merge conflict in `0b6a65a` by
combining the speech verdict ordering fence (Q1303) with the scrubbing of
unseen jobs (Q1307). It updated the Q1291 and Q1305 regressions to check the
merged record shape.

OpenAI Codex removed two unused fields from cached speech verdicts and updated
their exact-shape assertions (Q1312), and corrected the merge credit (Q1313).

OpenAI Codex fixed saved-shot markers after peer edits and added two-tab
browser regressions for recalls within tolerance and renames during travel
(Q1315, Q1316).

OpenAI Codex fixed the shot-list retry timer and tested its advertised delay
and GET count across a snapshot (Q1317).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) made a peer refresh of the
saved shots show the bridge's repair advice (for example, compacting an
oversized `shots.json` to 16 KiB) by sharing the startup read's error
classification, and added two-tab browser regressions for a 409 and a 503
repair response, a transient 503 and recovery after the file is fixed (Q1318).

OpenAI Codex added two-tab checks for vertical travel and snapshot framing when
keyboard recall follows a rejected shot edit (Q1319).

OpenAI Codex (gpt-6.2-astra) fixed saved-shot recall reporting for empty and
timed-out frame reads. It added two-tab browser checks for retained frames,
capture after arrival, and off-center crop offsets (Q1321–Q1324).

OpenAI Codex (gpt-6.2-astra) carried the recall frame deadline and stale label
through final nudges and recovered trips, and made recall wait for an
acknowledged nudge to settle. It added browser regressions for empty and
stalled destination frames and the 700 ms settlement boundary (Q1325, Q1326).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) stopped a superseded recall's
late frame read from replacing a newer snapshot's error, and made a long recall
select its slot and say it is refreshing the frame as soon as travel is done,
marking the previous picture until the new one arrives. It added browser
regressions for both (Q1327, Q1328).

OpenAI Codex (gpt-6.2-astra) fixed the stale-frame warning's contrast and
tested its label and caption over black and white frames in both themes
(Q1329). It connected HTTP snapshot cancellation to the camera queue and tested
queued and interrupted downloads through the real bridge (Q1330).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) tightened the two-tab recall
regressions so they bound the real timing: no arrival or full capture through
the last millisecond of a 2,000 ms travel receipt, and a frame body still open
one millisecond before its 30-second deadline and aborted just after it
(Q1331). It also made a stale or signal-lost caption keep counting its frame's
age on the HUD clock tick, with a regression that crosses one and ten minutes
with Stills off (Q1332).

OpenAI Codex strengthened the recall timing regressions with stepped probes,
completed bitmap decodes and arrival assertions while the clock stays paused
(Q1333). It kept the cached frame's wall-clock capture time separate from its
write-order stamp and added a backward-clock and offline-reload age regression
(Q1334).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) moved the stale and
signal-lost caption out of the stage so no pan button or other stage control
covers it: a strip under the picture on narrow screens, and over the picture's
middle clear of both pan buttons on wide ones. It added a per-glyph overlap
regression from 320 px to 1440 px in both themes (Q1335). It also made the
stale-age regression age the picture five minutes before the refresh fails and
cross the next minute after Jack out, so it tells capture age from time since
the warning appeared (Q1336).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) made every picture restored
from the offline cache carry the signal-lost label, even when its stored time
is missing or unusable, and made the caption say "age unknown" instead of a
made-up age for missing, nonnumeric or out-of-range times. It added browser
regressions for all three (Q1337).

OpenAI Codex kept the offline frame warning clear of the camera controls in
short windows and made the caption report an unknown age when the capture time
is too far ahead of the clock, including after a clock rollback (Q1338–Q1339).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) hid the frame caption while
Sphere is open and made the offline view show a cached picture only after it
decodes. It added a regression that checks the capture age across a delayed
cache write and reload (Q1340–Q1342).

Claude Opus (Claude Code) invalidated a pending offline frame restore when
Jack-in starts, so a late decode cannot replace the connection placeholder or a
fresh snapshot. It added browser regressions for both connection phases
(Q1343).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) kept a frame's age unknown
once the clock is seen before its capture time, so a clock rollback catching up
no longer makes the same picture read "just now". It added browser regressions
for the catch-up boundary and for reloading the same record (Q1344). It also
made the offline restore read the stored frame again when its decode finishes:
it takes that record's time when the picture still matches and restores the
latest record when another tab replaced it meanwhile, with regressions for a
peer writing a different image and the same image (Q1345).

OpenAI Codex preserved the entire prior offline frame record when JPEG encoding
produces no image and kept the question form inside the desktop picture while
reserving space for its stale caption (Q1346, Q1347). It removed covered camera
controls from keyboard and accessibility navigation while Sphere is open and
hid the stale caption under the nine-shot grid, refreshing its age when the
grid closes (Q1348, Q1349). It added browser regressions for these changes.

OpenAI Codex made the offline frame age tests wait for a visible restored image
or caption within the existing case deadline, retaining placeholder and
hidden-image checks for records that should not display (Q1350). It also
repaired the missing Q1338–Q1342 contribution credits (Q1351).

OpenAI Codex gave pending questions their own row while a viewer is open,
waited for a visible replacement frame in the peer-write regression, and
captured Sphere's initiating focus before its lazy import (Q1358–Q1360). It
added pointer, delayed-decode and slow-load keyboard regressions and repaired
the Q1343, Q1346–Q1349 and Q1350 contribution credits above (Q1361).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) kept an open Sphere or All
shots view at a usable size on short desktop windows, letting the picture panel
scroll whether or not the frame caption shows (Q1352). It took the covered
camera image and pan/tilt buttons out of keyboard, pointer and accessibility
navigation while the nine-shot grid is open, moved focus into the grid on open
and back to the opener on close (Q1353). It stopped a held camera pad or arrow
key when Sphere opens and kept modified arrow keys on the panorama from moving
the camera (Q1354). Browser regressions cover each case.

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) made All shots close Sphere
before its survey moves the camera, so the grid and its close control are never
hidden behind the panorama, with regressions for the A key and the ALL button
(Q1355). It made a page remember a capture whose age a clock rollback made
unknown, so a failed or cancelled Jack-in that restores the same record no
longer calls it "just now" (Q1356). It also made a Forget in another tab clear
an offline picture already restored on screen while keeping a newer one, with
regressions for the displayed and the still-decoding picture (Q1357).

OpenAI Codex made keyboard-opened All shots visible on small screens, preserved
focus when Escape cancels the first Sphere import, and tied clock-rollback
observations to individual captures (Q1368–Q1370). It added browser coverage
for those cases and strengthened the travel handoff, grid hit testing, and
delayed replacement frame checks (Q1371–Q1373).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) kept arrow keys on the open
nine-shot grid, plain, modified or held, from moving the camera (Q1362). It
made opening Sphere end a running All shots survey and close its grid before
covering the camera, so a late survey picture can't send another trip behind
the panorama (Q1363), and made it drop a camera-model drag still held down, so
its release sends nothing (Q1364). Browser regressions cover each case.

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) made a Forget in another tab
also clear the camera picture Jack out keeps on stage, whether the Forget came
before or after Jack out, while a capture taken after that Forget stays
(Q1365). It gave a pending desktop question its own row while the nine-shot
grid is open, so the question no longer covers the grid's cells or Close after
Sphere hands off to All shots (Q1366). It voided a pending Strip scan open when
Sphere closes, so a slow module load can no longer cover or take focus from the
grid (Q1367). Browser regressions cover each case.

OpenAI Codex fixed multi-touch ownership on the camera model, kept camera arrow
shortcuts inactive while All shots is visible, revealed keyboard-opened Sphere
on small screens, and suppressed repeated A keydowns during a survey. It added
browser regressions for Q1374–Q1377.

OpenAI Codex fixed capture-age tracking for malformed IDs and legacy frames
restored after Forget (Q1383–Q1384). It added browser regressions for both and
checked that two snapshots with identical pixels and capture times receive
distinct stored IDs and independent ages (Q1385).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) made dropping a camera-model
drag only redraw the pose, so opening Sphere offline no longer overwrites a
newer aim another tab saved for the same bridge and a connected page posts no
aim for a preview that never moved the camera; a canceled preview or one whose
pointer capture is lost takes the same render-only path. It also let go of a
drag held across Jack out (Q1378). It made a Sphere request itself drop a held
model drag and stop the unsent steps of a drag already released, so a slow
Sphere import can no longer let steps run behind the panorama, while a step
already sent settles on its own reply (Q1379). It drops a held model drag
before All shots covers the camera, so releasing it leaves the grid and its
pictures on screen and the camera still (Q1380). Browser regressions cover each
case.

OpenAI Codex revealed a focused Sphere panorama that opened fully offscreen on
narrow phones, kept a held O key from toggling Sphere, and strengthened the
survey keydown and two-finger model-touch regressions (Q1390, Q1392–Q1394).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) retired a canceled survey's
progress line and cleared the current shot once an accepted trip moves the
camera off it (Q1381). It made an interrupted model drag clear its abandoned
target and moving indicator without touching newer motion, including when its
pointer capture is released before it takes effect, so a later stationary click
sends nothing (Q1382, Q1386). It ends a held model preview when another control
moves or claims the camera, so its release cannot undo a pad nudge (Q1388); it
retires a preview with a lost capture at the next press; and it starts a
preview only on the primary button or a touch (Q1391). A preview held from an
earlier connection was already dropped with its line (Q1378), so Q1389 needed
no fix: its regression guards that drop. Browser regressions cover each case,
including a drag held into a running survey (Q1387).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) made canceling All shots right
after a failed stop say the rest of the route was stopped while keeping the
failure, instead of leaving the failure line as if the survey were still
running (Q1396). It marked the earlier-connection check at a model press as
defensive only, corrected the Q1389 credit above, and relabeled its regression
as a guard for Q1378 (Q1395). It added browser regressions that fail without
the guard that keeps a shot's newer steps moving when a held preview ends, and
without the press-time retirement of a preview whose capture never took effect
(Q1397).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) made editing a field cancel a
Sphere opening whose module is still loading, so its late arrival can't take
focus and turn the next letters into camera shortcuts (Q1398). It gave the Find
limits preview its own Cancel Find limits button, wired to the same stop as the
one in Dials (Q1399). It made Sphere reveal its toolbar and as much of the
panorama as fits inside the visual viewport, including under pinch zoom and
when the stage is only partly on screen (Q1400, Q1402), and made Find limits
reveal and focus a Sphere that is already open, with Close returning to a
control rather than the page (Q1401). It made the O, A and S shortcuts follow
the letter typed rather than the physical key, so they match their labels on
any keyboard layout (Q1403), and added the Codex credit above (Q1404). Browser
regressions cover each case.

OpenAI Codex fixed All shots cancellation during the first Sphere load, kept
completed capture results during the final panorama save, and preserved failed
slots and a bounded explanation across later stops (Q1405–Q1407, Q1410). It
added browser coverage for those cases and strengthened the old-finger capture
and canceled-shot reason assertions (Q1408–Q1409).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) made Find limits own its
preview while it runs: an idle Strip scan panel closes, one still loading is
voided, and Strip scan stays off until Find ends, so the panel can't cover the
preview's Cancel (Q1411). It keeps that Cancel at the bottom left of the part
of the preview on screen, narrowed so its label wraps, under pinch zoom and in
landscape (Q1412). It made canceling Find retire the Sphere opening that Find
alone asked for, so a late module can't open Sphere and take focus afterward,
while keeping a Sphere the person asked for or already had open (Q1413). It
made the letter shortcut regressions count activations directly and wait for
Sphere to open instead of sampling after a fixed delay, and added a remapped A
and another letter on physical KeyA (Q1414). Browser regressions cover each
case.

OpenAI Codex fixed late survey thumbnail saves, panorama checkpoint and
startup-frame announcements, and the attribution and truncation of shot
failures. It added browser regressions for Q1415–Q1421.

OpenAI Codex extended the Q1381–Q1385 browser regressions for survey and drag
cancellation, legacy frame ages across restores and Forget, and capture IDs
within and across tabs (Q1429–Q1433).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) made All shots wait for an
outstanding nudge reply and its settling time before it plans its route or
takes its first picture (Q1422). A startup frame owed behind a survey no longer
replaces the survey result or a newer line, and its own failure goes to a
separate frame notice, so a failed panorama save still shows (Q1423). Survey
announcements fit the slot lists and any save warning before the latest reason
and keep surrogate pairs whole (Q1424); slots are grouped by their full
reasons, not shortened copies (Q1425). Each validated frame keeps the infrared
state seen with it for its grid cell and stored thumbnail (Q1426). Browser
regressions cover each case.

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) tightened the Q1429–Q1432
browser regressions. The All shots cancel cases compare every slot's highlight
and current-location state (Q1435). The second-drag cases click the model
through an actionable locator and require that it received the press and
release (Q1434), and the Sphere variant renders the real scene to confirm the
model's moving color settles with its pose (Q1437). A second Forget from a
nonempty generation now has its own frame-age case (Q1436), and those age
checks require the age to be visible beside the restored picture (Q1438).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) tightened the Q1415 browser
regressions so both wait for slot 1's stored thumbnail to change before
checking its color, since the writer also waits for a separate capture-order
transaction (Q1427). A new case starts a second survey on the same bridge while
the first survey's final save is still pending, and confirms the first survey's
late failure leaves the second survey's progress in place (Q1428).

Claude Opus 5.5 (Claude Code, `claude-opus-5-5`) made All shots classify and
clamp its stops against the limits only after an earlier nudge has settled, so
a nudge reply that shifts the measured range cannot send a trip to an excluded
shot (Q1439). Strip scan steps now join the same movement wait, and a step
stopped before it was measured stops the survey instead of picturing a stop
beside its shot (Q1440). The refresh an earlier nudge still owes updates the
frame without replacing a later survey result (Q1441). The frame notice wraps
long unbroken text on phones like the status line (Q1442). Survey and snapshot
frames keep the infrared state seen when their bytes arrived, not one polled
during their decode (Q1443). The Q1422 cases now hold the transit picture until
1 ms before the settling deadline (Q1444). Browser regressions cover each case.

Hermes Agent / OpenAI Codex (`gpt-6.2-astra`) added browser coverage for
unchanged frame ages after Forget, successive Forget generations, and visible
caption text. It also checked the model's rendered colors, pointer capture on a
stationary press, and keyboard focus on saved-shot buttons (Q1445–Q1450).

Codex (gpt-6.2-astra) fixed All shots travel after a shared range change and
kept unmeasured Strip scan steps with the camera pose across Stop and reload.
Browser regressions cover the range conflict and the survey, startup and manual
snapshot paths that could save pictures under the wrong pose (Q1451–Q1453).

Claude Opus (Claude Code, `claude-opus-5-5`) kept the settled refresh a scan
holds back owed on its connection, so it runs once the survey grid closes
(Q1454). Strip scan picture decodes now end at cancellation or a deadline, and
a late bitmap is closed unused (Q1455). A canceled Strip scan notes its stop in
its own panel without replacing a newer status line (Q1456). A step measured
still at a wall is settled as a zero move, so All shots no longer reports it as
unmeasured (Q1457). An owed refresh keeps any line written after a survey spoke
and reports its failure in the frame notice (Q1458). A displayed still keeps
the infrared tint of the moment its bytes arrived, while live video follows the
camera (Q1459). Browser regressions cover each case.

Claude Opus (Claude Code, `claude-opus-5-5`) kept a settled refresh owed while
its read is in flight, so a survey that aborts it runs it again once the grid
closes (Q1463). An owed refresh carries the stage permission that armed it: a
Tape image viewed since then keeps the stage, and the refresh updates only the
caches (Q1464). An owed arrival refresh keeps its 30-second deadline and marks
the retained picture stale, reporting the failure in the frame notice (Q1465).
Browser regressions cover each case.

Codex fixed Strip scan's treatment of significant reverse image shifts so
uncertain movement cannot settle as zero or confirm a wall (Q1466), removed the
unreachable still callback (Q1473), and added signed-shift regressions and real
bridge ticket settlement checks for stationary steps (Q1474).

Claude Opus (Claude Code, `claude-opus-5-5`) kept a stopped Strip scan step
unmeasured for every tab and device on the bridge: the bridge lists its ticket
as unmeasured until a measurement or Find limits settles it, and another tab's
write no longer clears it from the shared browser cache (Q1460). All shots now
files a picture only while the pose it was asked from still stands at its stop
within the current limits, so a shared aim change during the read is recorded
as a failed stop (Q1461). Shot keys and SET refuse an unmeasured pose, with no
current-location mark, while clearing a slot still works (Q1462). Browser
regressions cover two tabs, a fresh browser, the current and next survey stops,
and the shot keys.

Codex fixed expanding-range All shots routing, bounded unresolved Strip scan
retries, preserved Tape still infrared metadata, closed scan bitmaps on failed
captures, announced calibration cancellation and released retired refresh
connection descriptors (Q1467–Q1472). Browser regressions cover all six cases.

Claude Opus (Claude Code, `claude-opus-5-5`) made Strip scan's left-wall
search, bottom-wall search and climb to the next row treat a significant image
shift against the commanded step as unmeasured, like the positive-pan path, so
contrary motion leaves the bridge ticket open instead of settling a wrong pose
(Q1475). Real-bridge regressions cover all three directions. Four older survey
race cases now pass the All shots handler the click event it reads, so they
reach their stale-response assertions (Q1476), and the dropped-nudge reconcile
case advances the page clock only until the receipt arrives, with a variant for
a reconcile that reaches the bridge after its movement guard (Q1477).

Claude Opus (Claude Code, `claude-opus-5-5`) ended All shots as soon as its
pose became unmeasured, checking again after each travel pacing wait, so no
further travel starts from a lost position (Q1478). A connected tab or device
now reads the bridge's shared aim before All shots plans its route and again
before each picture is painted or filed, so another browser's stopped Strip
scan step or trip refuses the run instead of filing off-target thumbnails
(Q1479). Any reconciliation that changes the effective pose invalidates held
pictures, even when a later one returns the estimate to the same coordinates
(Q1480). The browser's aim cache keeps the bridge's last known unmeasured
tickets, and only a successful bridge read or write clears them, so a reload
whose aim read fails still shows the warning (Q1481). Browser regressions cover
each case, including an idle tab, a separate device and a partial outage across
a reload.

Hermes Agent (OpenAI Codex, `gpt-6.2-astra`) kept unmeasured Strip scan steps
visible across ticket eviction, blocked repeat scans from a fresh browser, and
cleared the selected shot when its location became uncertain. Jack in recovers
from malformed cached steps. Survey tests mark the held frame, and route
planning skips a redundant range check (Q1482–Q1487).

Claude Opus (Claude Code, `claude-opus-5-5`) added a two-color bridge-to-Tape
regression for zoomed snapshots: with a working crop processor the saved image
holds only the cropped pixels and their crop, and when the processor exits
without an image the bridge's error leaves the uncropped frame on stage, saved
as uncropped (Q1488). A saved-shot recall that needs no move, or whose trip is
refused, no longer loses a new connection's first frame: a snapshot timer whose
controller the recall renewed no longer counts as the pending capture (Q1489).
A camera frame that arrives while a box selection is held, such as a Stills
tick, waits for the pointer to lift, so the selection still zooms on release;
disconnects, Live and Tape still cancel it (Q1490). A nudge's settled refresh
leaves the stage to a Tape image viewed after the nudge started, even when the
nudge's reply arrives later, while still refreshing the caches; a zoom asked
for during the reply still reaches the stage (Q1491). Browser regressions cover
each case.

Codex (`gpt-6.2-astra`) fixed goto so it keeps checking for arrival after a
failed thumbnail (Q1496) and made travel completion return a clean 400 for a
JSON null body (Q1497). Bridge regressions cover thumbnail recovery, the
settling deadline, and the validation response.

Claude Opus (Anthropic, `claude-opus-5-5`) gave every camera snapshot a
30-second deadline covering its request and body, so a held or partial JPEG
times out, keeps the last good picture and lets Stills retry (Q1492). Tape
images saved before crops were recorded keep View, Download and Save but refuse
box zoom until a fresh camera frame, and their copies stay unmarked instead of
claiming a full-sensor crop (Q1493). Four zoomed-area buttons move the digital
crop by keyboard or click without moving the camera, and the zoom range keeps
the chosen center (Q1494). A saved shot whose crop lies beyond or between the
range's zoom steps is recalled at the nearest step around the same center, with
a status line saying so, so the request, the readout and the range agree; the
stored shot is unchanged (Q1495).

Claude Opus (`claude-opus-5-5`) made the browser keep the bridge's
evicted-uncertainty flag in its cached aim, with the revision that showed it,
so a reload whose aim read fails still warns and refuses All shots; a stale
peer's write cannot drop the flag, and only a newer bridge record that no
longer carries it clears it (Q1498). All shots now refuses to plan when its
shared aim read fails, and a failed read before a picture is filed rejects that
picture and ends the run, leaving the grid, thumbnails and panorama unchanged
until a retry (Q1499). Browser regressions cover the eviction, reload and
outage sequence and an idle peer whose planning or picture read fails.

Claude Opus 5.5 (`claude-opus-5-5`) made All shots end the same way on its last
stop as on earlier ones when the pose is found lost there, so the
current-location mark is never restored on an unmeasured pose by coordinate
equality alone, even when all nine slots share one stop (Q1500). It also made
Find limits read the bridge's ticket count at Start instead of copying an idle
connection's stale record, so one Find clears evicted uncertainty, and made
Find report a range saved with a step still unmeasured rather than announcing
recovery (Q1501). Browser regressions cover the shared final stop and a remote
ticket issued before and during Find.

Codex (`gpt-6.2-astra`) bound All shots travel to the shared aim revision and
movement counter checked before motor dispatch (Q1502). The page retries aim
reads overtaken by a write or reconciliation (Q1503), stops while a peer nudge
awaits settlement (Q1504), and checks the movement counter before filing a
picture, including when a peer has returned to the same stop (Q1505). Browser
regressions check motor calls, the aim warning and cache, and durable thumbnail
pixels using a camera stand-in.

Claude Opus 5.5 (`claude-opus-5-5`) merged that fix with the failed-read
refusal (Q1499): All shots ends for either reason, and a run refused for both
names both.

Codex (`gpt-6.2-astra`) fixed aim settlement after a startup outage, refreshes
from older bridges, ordering of shared Strip scan warnings across tabs, and
motion feedback while All shots waits for a peer's trip. Browser regressions
cover each fix (Q1506–Q1509).

Claude Opus 5.5 (`claude-opus-5-5`) made a repeated goto to a target whose
arrival timed out stay unsettled until two fresh pictures match there, instead
of reporting a confirmed arrival from the unchanged estimate (Q1510); only a
goto to that same target waits, and the pending target is now saved with the
shared aim (Q1522, Q1526). A goto now stops its settling pauses, preview reads
and thumbnail conversions as soon as the requester disconnects, while the
unconfirmed trip keeps its full movement guard (Q1511). The final picture's
conversion, for goto and for snapshots, stops when the requester leaves and has
its own 10-second limit, answering 504 instead of hanging (Q1512). Bridge
regressions cover the same-target retry, a reload mid-goto and a stalled final
encoder with and without a waiting client.

OpenAI Codex (GPT-6) strengthened the goto tests to check recovery after one
failed preview and the wait for the main frame when every preview fails
(Q1513). It also fixed travel completion so a zero-byte request receives a 400
and tested that an empty object or a stale trip ID preserves the movement guard
(Q1514).

Claude (`claude-opus-5-5`) made each tab restore this browser's shared aim
record when a peer's interleaved write drops a newer warning or accepted move,
gave each bridge run a `boot` ID so a restored bridge's lower counters set a
new baseline that older tabs cannot overwrite, and kept another tab's accepted
nudge with its displacement until the bridge shows it settled. Browser
regressions cover each fix (Q1515–Q1517).

Codex (`gpt-6.2-astra`) fixed eviction clears and peer-trip aim (Q1518, Q1519).

Claude Opus 5.5 (`claude-opus-5-5`) kept the movement guard across a bridge
restart: it is saved before each camera step and restored at startup (Q1520). A
departed goto now gives up its active preview read so the next snapshot is not
blocked (Q1521).

OpenAI Codex (gpt-6.2-astra) fixed goto confirmation across bridge restarts and
peer re-centers, the reconnect pose warning, and All shots recovery after a
peer trip finishes early (Q1522–Q1525). Regression tests cover all four.

OpenAI Codex reconciled the Q1515–Q1517 shared aim cache changes with
Q1518–Q1525, retaining one boot-aware warning resolver, peer cache repair,
accepted nudge displacement, and reconnect recovery.

Claude Opus 5.5 (`claude-opus-5.5`), in an adversarial review, found that a
goto's unconfirmed arrival outlived later trips, so every later goto that
needed no move waited for matching previews and reported it was unsettled.
Claude Opus (Fable) fixed it: the saved flag now names the pending target, only
a goto to that target waits, and the next camera step or an observed trip
arrival retires it. A re-center carries the pending target into its new
coordinates, and an older saved flag applies to the saved pose (Q1526). Bridge
regressions cover a trip after a timed-out goto and an older saved flag.

OpenAI Codex (gpt-6.2-astra), in an adversarial review, found three ways a goto
could report a settled arrival from a stale shared estimate after Q1526. Claude
Opus 5.5 (`claude-opus-5-5`) fixed them. Goto now answers 409 without moving
while the shared position omits a move: an open nudge ticket, an untracked step
or a step whose acknowledgment was lost. The last two set `poseUnknown` until a
re-center, Find limits or a direct pose write publishes a new pose (Q1527,
Q1528). Settling an older ticket now corrects the pending target in the same
write (Q1528). Only a step the camera accepted retires the pending target: a
call refused before the motor command keeps it (Q1529). Bridge regressions
cover the peer nudge, untracked move and travel, an open ticket with a restart
and re-center, an older saved record, and both camera failure points.

OpenAI Codex (`gpt-6.2-astra`) fixed shared aim-cache repair after a peer
settles a move or a legacy tab overwrites warning counters. The browser now
pauses tracked movement at the bridge's 32-receipt window. Browser regressions
cover settlement, reconnect warnings and outage recovery. Node regressions
check receipt merge cost and convergence across bridge boots (Q1540–Q1543).

OpenAI Codex (gpt-6.2-astra), in an adversarial review of the Q1526 merge,
found five goto and aim-record faults. Claude Opus 5.5 (`claude-opus-5-5`)
fixed them: a goto commits its accepted displacement from the record as it
stands after the camera acknowledges, so a re-center during that wait is kept
(Q1530); a Find limits reset carries the count of ticketless steps at its final
observation, and the bridge and page refuse to rebase it once such a step has
moved the camera (Q1531); a goto checks its endpoint against the record's
bounds before moving (Q1532); aim.json is validated as a whole before use, with
unreadable coordinates reported as an unknown position (`poseUnknown`) (Q1533);
and the movement guard and aim record share a dispatch generation, so a restart
after a failed aim write cannot revive a retired pending target (Q1534). Bridge
and page regressions cover each case.

Claude Opus 5.5 (`claude-opus-5-5`) fixed three shared aim cache faults found
in the adversarial review of 66b1ff9. Pending nudge IDs in the browser's shared
record are now kept one by one: a tab adds its own and removes only those it
has seen answered, so a peer's automatic repair can no longer drop a nudge
whose reply is still pending (Q1537). A page aim read or save that a peer
overtook by reading a newer bridge run is read again, or left out of the
baseline, before it can replace that run's warnings (Q1538). The record now
stores the settled coordinates with their run, revision and tickets, and a
writer starts from the latest of these before adding outstanding displacements
once each (Q1539). Browser regressions cover a held peer reply, a delayed read
from a retired run and unequal tab starting positions.

Claude Opus 5.5 (`claude-opus-5-5`), in the adversarial review of dc7fa7b,
found that orphaned nudge tickets permanently blocked goto and that the real
camera adapter retried motor commands after a lost acknowledgment. OpenAI Codex
(GPT-6) fixed both (Q1545, Q1546). An origin reset retires all covered tickets,
and open tickets expire after 60 seconds into an unknown pose that a re-center
can clear. Ticket deadlines persist across restarts. The camera adapter refuses
to resend a dispatched motor command and reports whether it was sent; safe
session recovery for reads remains available. Regressions cover reset recovery,
ticket boundaries and expiration, and the real adapter's lost-reply path with a
synthetic transport.

Claude Opus 5.5 reviewed the 12d6771 merge and identified Q1557–Q1560. OpenAI
Codex (`gpt-6.2-astra`) fixed camera session recovery before motor dispatch,
stale re-centers after a nudge, ticket replay after bridge downtime, and
unknown-pose reporting when the open-ticket window evicts a tracked move.

OpenAI Codex (`gpt-6.2-astra`), in the adversarial review of ed17d84, found
three shared aim-cache faults that Claude Opus 5.5 (`claude-opus-5-5`) fixed.
Each unresolved nudge now also keeps its own bridge-scoped browser entry,
written before the move is sent and removed only on a definitive answer, so an
overlapping whole-record write from another tab can no longer erase its
recovery ID (Q1549). A record from a page before Q1539, which carries counters
but no settled base, now yields its base when its coordinates and listed
displacements establish one; otherwise its newer pose is kept and the bridge is
read again (Q1550). A page aim read now carries the bridge run it observed
through to publication and is checked again after the panorama restore, so a
peer's newer run is read again or kept rather than overwritten (Q1551). Browser
regressions cover a held cleanup write, a real first-parent writer, an
unsplittable older record and a held panorama transaction.

Claude Opus 5.5 (`claude-opus-5-5`), in an adversarial review of the Q997 merge
(19cbebf), found that a restore listener subscribed before `keep()` could paint
during the restore notification and then have its autosave timers cleared by
the keeper's own restore cleanup. Claude Opus 5.5 (`claude-opus-5-5`) fixed it
(Q1548): the sphere counts restores before notifying listeners, and the keeper
runs its restore cleanup on the first notification it receives after a restore
began, so a paint made during that notification keeps its timers whatever the
subscription order. A clean restore still writes nothing (Q817). Browser
regressions cover listeners subscribed before and after the keeper, with
synchronous, microtask and no paint.

OpenAI Codex (`gpt-6.2-astra`) found the cross-client saved-shot race in the
adversarial review of `e3d3fa7`. OpenAI Codex (GPT-6) fixed Q1544 and added
two-client regressions with a synthetic camera.

OpenAI Codex (`gpt-6.2-astra`) fixed the trip-completion poll and shared
unknown-position warning from Claude Opus 5.5's adversarial review of `ed17d84`
(Q1552, Q1553). Trip polls reject replies from a bridge run that a peer has
superseded and retain the movement guard while checking the current run. Bridge
pose uncertainty now carries its run, dispatch generation and revision through
unrelated cache writes; a later bridge observation can confirm recovery.
Browser regressions cover an acknowledged trip, completion, repeated stale
polls, failed reads, a refused nudge and a confirmed re-center. Cache
regressions cover observation ordering, storage repair and recovery across
bridge runs.

Claude Opus 5.5 (`claude-opus-5-5`) merged Q1552–Q1553 with Q1548–Q1551: a
read's run (Q1551) and its freshness at receipt (Q1553) now pass together
through `reconcileAim`, so the shared observation is taken with both in force,
and trip polls carry the run they were sent under like every other aim read.

Claude Opus 5.5 (`claude-opus-5-5`) traced two suite-only browser test flakes
(Q1355, Q1406) to the tests, not the page. A retried Playwright click can
scroll the phone viewport until the All-shots grid sits above it, so Q1355 now
hit-tests the middle cell after scrolling it into view. The panorama save can
take several seconds of real time on a loaded host, so `savedSphere` now waits
up to the runner's native budget as a native phase.

OpenAI Codex (`gpt-6.2-astra`) fixed three aim-cache findings from the
adversarial review of `ed17d84`. A successful legacy read retires the old
settled base (Q1554). A settled pose carries its range and lens through cache
repair (Q1555). Each tracked nudge reserves room in the shared pending-ID
journal before dispatch (Q1556). Synthetic browser tests cover failed-read
reloads and concurrent senders at the journal limit.

OpenAI Codex (`gpt-6.1-sol`) fixed Q1561 and Q1562 from the adversarial review
of `3c0fe79`. All shots now verifies the response's bridge pose stamp after
decoding, before publishing its pixels. SET retires rejected pose frames,
requires the exact displayed camera capture, and rechecks its proof before
saving the slot and filing its thumbnail. Regressions use a disposable bridge
and synthetic red and blue JPEGs to cover peer moves away and back, delayed
delivery and decoding, a displayed mismatch, queued saves, and fresh verified
captures.

Claude Opus 5.5 (`claude-opus-5-5`) fixed four findings from the adversarial
review of `3c0fe79` (Q1563–Q1566). An ordinary snapshot is shown as soon as it
is validated; only its saved-shot and panorama filing waits for the bridge's
pose lookup, and a newer capture still wins (Q1563). A bridge regression now
holds the camera's move acknowledgment and requires no stamp and no center
match until the move has settled (Q1564). The camera-dispatch case bounds its
polls and always releases the fake camera, and a new test proves a dispatch
that never happens fails the case and exits cleanly (Q1565). An aim revision at
the largest safe integer starts a new bridge run ID instead of repeating, and
an exhausted movement counter refuses the move (Q1566).

Claude Opus 5.5 (`claude-opus-5-5`) merged the Q1561–Q1562 and Q1563–Q1566
fixes. A snapshot's pose proof is now recorded by its delayed filing, and SET
on a still whose filing is still out waits for that still's own lookup before
saving or refusing it.

Claude Opus 5.5 (`claude-opus-5-5`) reviewed the c589230 merge and identified
Q1567 and Q1568, then fixed Q1567. At the largest safe aim revision, a refused
or unsaved aim write no longer starts a new bridge run ID: the new ID is
adopted only once the write is committed, so earlier frame stamps still match
and open nudge tickets still settle. Regressions cover an invalid lens value
and a failed disk write against a disposable bridge. Q1568 (the Q1563 test's
pose-filing wrapper returning a number instead of the filing promise) had
already been fixed when the Q1561–Q1562 branch was merged.

OpenAI Codex fixed Q1572 and Q1574–Q1576 from the adversarial review
`review-gj-9e99b31` by OpenAI Codex (`gpt-6.2-astra`). Saved-shot writes
preserve the previous list after a short write. All shots distinguishes a
failed position check from a changed position. The disposable camera fixture
bounds its route waits and uses its existing shot forwarding.

OpenAI Codex (`gpt-6.2-astra`) found, and Claude Opus 5.5 (`claude-opus-5-5`)
fixed, three SET pose-proof findings from the adversarial review of `9e99b31`
(Q1569, Q1570, Q1573). A SET that waits for a still's position check stays
bound to the still that was on stage when it was submitted, and is refused with
feedback if that still's proof fails instead of saving a newer still under its
name (Q1569). A frame-backed slot write now carries its capture's pose stamp,
and the bridge applies it only if its settled stamp and coordinates still match
once the body has arrived; a stale frame gets a distinct 412 `stale-frame`
answer that rolls back just that edit (Q1570). A SET superseded by a newer edit
of the same slot no longer retires the still's shared proof (Q1573).
Disposable-bridge browser tests replace a held red still with a blue one, hold
the slot POST across a peer move, and save three times from one still.

OpenAI Codex fixed Q1577 and Q1578 from the adversarial review
`review-gj-08b1554` by OpenAI Codex (`gpt-6.2-astra`). The page reconciles
camera position after a stale-frame refusal and uses a dedicated bridge route
for snapshot-backed saves. Disposable-bridge regressions cover recall after a
peer move and a current page paired with the server from `923a56a`.

OpenAI Codex (`gpt-6.2-astra`) found, and Claude Opus 5.5 (`claude-opus-5-5`)
fixed, Q1571 from the adversarial review `review-gj-9e99b31`. A SET waiting for
a still's position check is now bound to the slot definition and peer-edit
marker the user saw when submitting it, as the open form already was. When this
tab reconciles another window's edit of that slot during the wait, the wait is
cancelled and the status names the slot's new contents instead of saving over
it. A disposable-bridge test with two tabs in one browser context holds the
first tab's pose lookups while the second saves the slot, then checks the peer
edit survives.

OpenAI Codex (`gpt-6.2-astra`) fixed Q1584 and Q1585 from `review-gj-8f8343c`
by Claude Opus 5.5. Canceling a stale snapshot save now releases any canceled
short-motion target and explains why movement stopped. Position checks retry
with bounded backoff on the current connection and recover after a failed read
or an open peer nudge, without recalling a shot. Disposable-bridge regressions
cover a drag, a short move, a single failed aim read, and a peer nudge that
settles later.

OpenAI Codex fixed Q1579–Q1583 from the adversarial review `review-gj-08b1554`
by OpenAI Codex (`gpt-6.2-astra`). SET reads back a rejected slot,
distinguishes an unconfirmed save from a lost success reply, and keeps the
still for an explicit retry after a position-check outage. Disposable bridge
tests cover numeric stamped coordinates and a pose change after the bridge has
received the first ten bytes of a slot write.

Claude Opus 5.5 (`claude-opus-5-5`) integrated Q1579–Q1583 with Q1571, Q1577
and Q1578. After a stale-frame refusal, SET now both fences recall until the
shared aim is read again and reads back only the affected slot, with the aim
check running alongside the readback. A waiting SET reports a peer's edit of
its slot before the proof result. The bridge tests for numeric coordinates and
a partial request body also cover the frame route.

Claude Opus 5.5 (`claude-opus-5-5`) integrated Q1584 and Q1585 with the
Q1579–Q1583 merge. A stale-frame refusal now stops any unsent movement and says
so, starts a fresh bounded-backoff position check, and still reads back only
the affected slot alongside that check.

Claude Opus 5.5 (`claude-opus-5-5`) fixed Q1587 and Q1588 from the adversarial
review `review-gj-6fcaa08` (Claude Opus 5.5). When a waiting SET is cancelled
before this tab has checked a peer's edit against the bridge, the status now
says the check is running instead of naming the slot's replaced contents, and
names the peer's shot once the check lands. New disposable-bridge tests release
the position lookup while that check is held, for a filled and an empty slot.

Claude Opus 5.5 (`claude-opus-5-5`) fixed Q1589 from the adversarial review
`review-gj-b5b039a` (Claude Opus 5.5). A stale-frame refusal now also releases
a held arrow key or pad, so the camera stops nudging and the status says
movement stopped. New disposable-bridge tests hold a key and a pad across the
refusal.

Claude Opus 5.5 (`claude-opus-5-5`) fixed Q1590 from the adversarial review
`review-gj-b5b039a` (Claude Opus 5.5). A stale-frame refusal that arrives
during a Sweep now closes the Sweep's picture read at once instead of leaving
it open until its 20-second deadline, and stops an All shots run even when its
shot list was replaced. A new stalled-sweep test holds a SET's refusal until
the Sweep is running.

Claude Opus 5.5 (`claude-opus-5-5`) fixed findings 5 and 7 from the adversarial
review `review-gj-8388996` (OpenAI Codex `gpt-6.2-astra`). A talk-address
request whose reply is lost is no longer sent again: the speech job fails with
the outcome marked unknown, as the motor path already does. The image and
microphone routes now refuse null, string and NaN settings with 400 instead of
zeroing them, and still accept zero. New tests cover both.

OpenAI Codex (GPT-6; exact model ID unavailable in session) fixed the four HIGH
GJR-08 ownership review findings: canonical capture paths, overlapping roots,
ownership-gated movement recovery and safe legacy cutover, with regression
tests.

OpenAI Codex contributed the GJR-08 capture-root implementation and regression
tests.

OpenAI Codex fixed GJR-08 review findings 5–12 and added regression tests.

OpenAI Codex addressed the capture admission and directory identity findings
from the review of `cf00b2b` and added regression tests.

OpenAI Codex addressed findings 1 and 2 from the review of `72fffaa`: atomic
validation records separate from flock files, current-owner inode checks, and
regressions for interrupted validation and renamed capture roots.

OpenAI Codex contributed the fixes and regression tests for findings 4–6 and
9–11 from the review of `72fffaa`.

OpenAI Codex implemented bounded capture ownership inspection and saved-session
startup retries for findings 7 and 8 in the review of `72fffaa`, with offline
regression tests.

OpenAI Codex (gpt-6.1-terra) fixed the admission election deadline and added
regression tests for finding 1 in the review of `ae5c0ce`.

OpenAI Codex (gpt-6.1-sol) added the concurrent parent/child capture-root
election regression for finding 5 in the review of `ae5c0ce`.

OpenAI Codex (gpt-6.1-sol) made the fake camera's startup deadline configurable
and allowed reinitialization after shutdown for finding 3 in the review of
`ae5c0ce`.

OpenAI Codex fixed the TMPDIR-dependent capture admission lock namespace and
added regression coverage for Q1589 in the review of `ae5c0ce`.

OpenAI Codex fixed Q1595 from the review of `c744ed5` and added a regression
test for path locks left by refused child roots.

OpenAI Codex strengthened the capture admission election tests for Q1594.

OpenAI Codex fixed session-only saved-shot reconciliation after a peer edit and
added the Q1596 cross-page regression test.

Claude Opus 5.5 (`claude-opus-5-5`) fixed Q1598 from the adversarial review of
`52bb17a`. A speech publish that fails after it has started is now reported as
an unknown outcome (the line may have partly played) instead of a clean failure
that invites a retry, both live and when a reloaded page resumes the job. A
publisher killed by a signal no longer counts as finished. New
disposable-bridge tests run a stand-in publisher that writes marker bytes and
then fails.

OpenAI Codex added Q1598's confirmed cancellation verdict, explicit repeat
action, and partial-delivery warning on replay, with offline browser tests.

OpenAI Codex fixed Q1599's bridge-switch speech-job retention by following
inactive accepted receipts through the existing bounded verdict cleanup, with
browser regressions for eight endpoints, active jobs, late and restored
receipts, and timed-out status reads.

OpenAI Codex fixed Q1600's compact desktop preview collapse and added offline
browser regressions for four-line speech errors in both themes.

OpenAI Codex fixed Q1601's failed-save naming form regression and added browser
tests that preserve the entered name and real error through rollback and retry.

OpenAI Codex (gpt-6.2-astra) fixed Q1088-Q1091 (sphere calibration, recording
recovery, and saved-shot validation); e7274a3 was missing its itemized credit.

OpenAI Codex fixed Q1603's late sphere calibration adoption and added offline
browser regressions for pose persistence, aim publishing, limits text,
same-address reconnect, and preservation of an authoritative calibration.

OpenAI Codex fixed Q1604's recording recovery by persisting completed clip
handles, bounding the entire download, and making REC retry an uncollected
clip. Synthetic browser regressions cover stalled and endlessly trickling
bodies, retained bridge files, transient 503 recovery, and later recordings.

OpenAI Codex fixed Q1607, Q1608, Q1609 and Q1610 in recording recovery and
added offline Chromium tests for canceled downloads, ready clips after reload,
deferred transfers and expired clips.

OpenAI Codex fixed Q1611–Q1618's sphere recovery races: conditional lens
publication, durable source and retry markers, provisional painting guards,
validated metadata, and Dials status ownership. Offline Chromium regressions
use synthetic paints and disposable legacy and revision-aware bridges.

OpenAI Codex fixed provisional lens publication and scan recovery for
Q1621–Q1628 and added browser regressions for peer writes, tab closure, lost
responses, scan deadlines, range validation, and active Sweep resumption.

OpenAI Codex (`gpt-6.2-astra`) fixed Q1629's provisional Sweep grid validation
and added browser regressions for recovered and settled oversized ranges.

OpenAI Codex fixed Q1630's pending-recovery Sweep range validation and added
browser regressions preserving live video and camera ownership, and restored
the missing Q1629 credit (Q1631).

OpenAI Codex fixed touch-initiated All shots opening with the grid offscreen
and added first-travel viewport regressions for both themes, including scroll
preservation when the grid is already visible.

OpenAI Codex verified the existing Q1632/Q1633 fixes (previously Q1619/Q1620)
and strengthened regressions for independent durable calibration, snapshot
display during recovery, and reconnect/reload after newer peer publications.
