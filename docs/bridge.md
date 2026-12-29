# The Ghost Jack bridge (the wire) and control page (the deck)

`src/server.mjs` keeps one signed-in session with the camera's own web page
(headless Chromium, through Playwright) and offers a small HTTP API; `web/` is a
static control page for it. In the recommended setup the camera sits on its own
isolated cable; only this service talks to it.

## Run it

```sh
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install   # once; uses Playwright's cached Chromium
npm start                                        # http://127.0.0.1:8787
```

It reads the device id and password from the macOS Keychain item `tethys-camera`
(the item keeps its old name because it is this camera's credential; see the
README) and needs ffmpeg at `/opt/homebrew/bin/ffmpeg` (`FFMPEG=` to change).

**Which ffmpeg:** the regular build is enough (tested with Homebrew's `ffmpeg`
9.0.1); `ffmpeg-full` isn't needed. The bridge uses only: the RTSP demuxer over
TCP, stream copy of H.264 and AAC into fragmented MP4, the AAC encoder (the
camera's speaker plays only AAC 16 kHz), the FLV muxer with RTMP output, and the
`highpass`, `lowpass`, `acompressor`, `volume`, `alimiter` and `concat` filters.
Check a build with `ffmpeg -hide_banner -encoders | grep aac` and
`ffmpeg -hide_banner -protocols | grep rtmp`. If both builds are installed,
Homebrew keeps `ffmpeg-full` out of the path, and
`FFMPEG=/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg npm start` selects it.
Environment: `PORT` (8787), `HOST` (127.0.0.1), `CAMERA_IP` (192.168.187.254).
Open `http://localhost:8787/` for the page.

## The token (the ICE)

On first run the bridge creates `~/.config/ghostjack/token` (mode 0600) and
prints it once. Every `/api` route except `/api/hello` needs it, as
`Authorization: Bearer <token>`. The live stream and snapshots also accept
`?token=` because a `<video>` tag can't send headers; the page uses that for the
stream only. Delete the file to make a new token. A token left in the old
`~/.config/tethys-camera/` folder (the project's earlier name) is moved here on
the first start.

## Recording recovery

The page keeps a completed clip's ID until it saves the clip. Each download
attempt allows at most 30 seconds without progress and five minutes in total,
including headers and the response body. After three failed attempts, REC is
released. Retry clip download, Retrieve clip, or REC retries the retained file.
Choose Defer clip to let REC start a new recording while the old file remains
available through Retrieve clip, subject to the bridge's retention limit. The
tab remembers these choices across reloads.

A committed Tape save lets the page delete the bridge copy automatically. If
Tape storage fails, the page requests a browser download and keeps the bridge
copy. Check that the downloaded MP4 is present and opens, then choose Confirm
downloaded file to remove its bridge copy. If the download was canceled, use
Retrieve clip to request it again. An expired or missing file is reported as
unavailable.

## Endpoints

| Route                                                                  | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/hello`                                                       | No token. `{ok:true}`; lets the page tell a bridge from nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET /api/status`                                                      | Night-vision mode (`auto` or `night`) and whether the IR is on now.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `GET /api/snapshot.jpg?profile=p0&crop=x,y,w,h&width=n`                | A JPEG (p0 is 1920x1080, p1 smaller). `crop` is fractions 0 to 1; the crop is scaled to 1280 wide (digital zoom; the lens has no optical zoom). `width` (64 to 1920) scales the result and keeps the aspect.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `GET /api/snapshot-pose?pan=p&tilt=t`                                  | Returns the current position stamp as a JSON string when the bridge is settled at those coordinates, or `null`. Compare it with the JPEG's `X-GJ-Snapshot-Pose` header before filing a processed snapshot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /api/move` `{dx,dy,speed}`                                       | One small step; +dx right, +dy up. Clamped to 20 and 100, one per second (moves queue in the camera and a stop doesn't cancel them, so keep steps at 10). With `trackAim`, an optional `attempt` ID (1–64 letters, digits, underscores or hyphens) is journaled with the receipt; a repeated or fenced ID gets 409 and never moves.                                                                                                                                                                                                                                                                                                                                                        |
| `POST /api/travel` `{dx,dy}`                                           | One long step at full speed, for going to a saved shot or re-centering; clamped to 480 across and 190 up or down. Returns `{ok, dx, dy, ms, travelId}`: `dx` and `dy` are the accepted (possibly clamped) displacement and are required, `ms` is the estimated trip (70 ms per unit, a guess); with `trackAim` also a `ticket`. The page treats a reply without finite `dx`, `dy` and `ms` as unconfirmed: it keeps the last pose and reconciles the attempt. Other moves get 429 until then, because the camera can't cancel it.                                                                                                                                                          |
| `POST /api/travel/reconcile` `{attempt}`                               | Recover a lost travel or nudge reply (`POST /api/move/reconcile` is the same route). Supply the original `attempt` ID. Returns 429 during the movement guard, then `{outcome, receipt}`: `accepted` with displacement and ticket, `not-dispatched` with `null`, or `unknown` with `null` when the camera may have moved. Never treat `unknown` as a refusal. A late POST with the same ID is fenced. The last 256 IDs stay in memory; the last 64 accepted tracked receipts stay in `aim.json` across restarts.                                                                                                                                                                            |
| `POST /api/travel/done`                                                | Send the matching `{travelId}` when the picture settles to shorten that trip’s movement guard. Without a matching ID the full estimate applies.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /api/night` `{mode:'night'\|'auto'}`                             | Forced infrared, or automatic (the factory value).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET /api/info`                                                        | Read-only: type, software version, network, camera clock, SD card, image settings, microphone, alerts. Serial, MAC and nickname are left out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GET /api/probe?name=ccm_..._get`                                      | Read-only: one of the camera's own "get" messages (the allowed names are listed in the error for a wrong one), with identifiers, addresses and secrets masked. For finding out what the camera can do.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /api/image` `{brightness,contrast,saturation,sharpness}`         | Any of them (0-100; sharpness 0-10); the whole image conf is written back with only those changed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /api/mic` `{level}`                                              | Microphone level 0-100.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /api/clock`                                                      | Sets the camera clock (UTC) from this computer's time (`ccm_date_set`, no timezone field; the camera has no time source).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GET /api/voices`                                                      | English voices installed on this Mac (`say -v '?'`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /api/say` `{text, voice?, level?, rate?, chime?}`                | Speak through the camera's speaker. `text` up to 300 characters; `level` 0.01 to 0.05 (default 0.03); `rate` 90 to 220 words a minute (default 140); `chime` (default true) plays Glassmouth's attention cue first, at `chimeLevel` 0.004 to 0.0316 (peak amplitude, default 0.008, held at least 9 dB under the speech peak, cap -30 dBFS). **Levels are capped in the bridge** (`speechArgs`, right before ffmpeg, so no path bypasses it): the speaker is alarm-loud. Larger values are clamped and the response returns the values used. There is deliberately no alarm, siren or alert feature; the vendor's alert settings are read-only. Returns 202 `{id, status}`. 10 per minute. |
| `GET /api/record`                                                      | Recording state: `{max, recording}` (`max` is the length cap in seconds, `GJ_REC_MAX`, default 600). The cap is also a wall-clock deadline: 5 s after it, a recording whose stream has stalled is stopped the same way as Stop (at most 10 s more) and the camera is free again.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `POST /api/record/scoped/start`                                        | Start an ID-scoped MP4 recording (ffmpeg copies H.264 and AAC). Returns 202 with `{id, status, seconds, max}`, or 409 if capture is busy. Older bridges return 404 for this route. The legacy `POST /api/record/start` returns 426 on this bridge before reserving the camera.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/record/reconcile`                                           | Send the same optional `{attempt}` supplied to `record/scoped/start` after a lost reply. Returns `{clip}` with the original recording status if accepted. A null clip closes the attempt, including a start still acquiring its stream. Use a fresh random attempt for each start.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /api/record/:id/stop`                                            | Finish the recording named by the start response. Concurrent stops share the result. A completed clip returns its status without affecting a newer capture. A forced shutdown, or an encoder that crashed, was killed or exited with an error, returns `failed` and discards the partial file (it has no MP4 index, so no player could open it). Unknown IDs return 404. The legacy `POST /api/record/stop` also requires an explicit `{id}` and rejects an absent or invalid ID with 400.                                                                                                                                                                                                 |
| `GET /api/record/:id`                                                  | Download the finished MP4 (`Content-Disposition: attachment`, name `ghostjack-YYYYMMDD-HHMMSS.mp4`). 409 while it is still recording.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `DELETE /api/record/:id`                                               | Remove the file. The page does this after it has its copy; leftovers are also deleted when the bridge exits or starts. Recordings show the owner's home and are never committed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET /api/say/:id`                                                     | `queued`, `speaking`, `done`, `failed` or `canceled` (an ask's question answered before it played; with `ahead`, how many lines wait first). A `failed` job with `outcome: "unknown"` stopped after its publish began: part of the line may already have played, so do not resend it blindly.                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/goto` `{pan, tilt, crop?, width?}` or `{shot}`              | Agent API. One fast travel move to an absolute pan and tilt (the shared estimated units; clamped to the measured range when known, and to one travel move of 480 across and 190 up or down), waits until the picture settles, then returns a JPEG from the main stream. Headers `X-GJ-Pan`, `X-GJ-Tilt`, `X-GJ-Settled: 1\|0`. `shot: 1` to `9` goes to a saved shot. 429 inside a second of the last move. 409 without moving while the shared position omits a move (open tickets, `evictedUnmeasured` or `poseUnknown`).                                                                                                                                                                |
| `POST /api/clip` `{seconds, width?, audio?}`                           | Agent API. Records 1 to 30 s of the stream and returns an MP4 (H.264 scaled to `width`, default 640, re-encoded; at 1920 the video is copied; AAC audio only with `audio: true`). 409 if a recording or another clip is running.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `POST /api/listen` `{seconds, format?}`                                | Agent API. 1 to 30 s from the camera microphone, as 16 kHz mono WAV (default) or M4A. Shares the one-capture lock with clips and recording.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `POST /api/play?level=&chime=&band=`                                   | Agent API. A raw audio body (`Content-Type: audio/*`, 2 MB, 30 s after decoding) played through the same queue, wake pulse, chime, normalizer, limiter and level cap as say. `band=0` skips the phone band filter. Returns 202 `{id, status}`; poll `GET /api/say/:id`. Counts toward the ten a minute.                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /api/ask` `{question, choices, other?, listen?, voice?, level?}` | Agent API. Says the question and 2 to 4 choices, listens `listen` seconds (default 6, max 15), transcribes with `whisper-cli` (`GJ_WHISPER`, `GJ_WHISPER_MODEL`) and maps the words to a choice. Returns 202 `{id, status}`; 409 while another ask is open.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GET /api/ask/:id`, `GET /api/ask/pending`                             | `{status: asking\|listening\|answered\|timeout\|failed, choice: a\|b\|c\|d\|other\|null, transcript}`; `pending` is the open ask for an API client (`{id: null}` when none).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /api/ask/:id/answer` `{choice, text?}`                           | Submit a manual answer through the API. The first spoken or submitted answer wins (409 after).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /api/stream[?profile=p1]`                                         | The live stream as fragmented MP4 (H.264 and AAC copied). Low latency since 0.1.2: no input buffering, a short probe, and a fragment every 0.5 s (not only at keyframes, which come about every 4.8 s). `profile=p1` is the camera sub-stream (640x360, about 7 fps); the default is the 1080p main stream.                                                                                                                                                                                                                                                                                                                                                                                |
| `GET /api/aim`                                                         | The shared estimated aim: `{pan, tilt, panMin, panMax, tiltMin, tiltMax, updated}` in move units (10 per step); min and max are the neck range the page measured with Find limits, centered on 0. After a measured Find limits it also holds the lens: `fovH` and `fovV` (degrees, picture width and height) and `tiltDegPerUnit` (degrees of tilt per move unit), with two decimals. Kept in `~/.config/ghostjack/aim.json`, outside the repo.                                                                                                                                                                                                                                            |
| `POST /api/aim`                                                        | Store it (small whole numbers; `fovH`, `fovV` and `tiltDegPerUnit` may have two decimals and must be in a sane range; the page sends it after each change).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GET /api/shots`                                                       | The nine saved shots (slot 1 first): `{name, pan, tilt, crop}` or `null` for an empty slot (the page treats an empty slot as the center). Kept in `~/.config/ghostjack/shots.json`, outside the repo.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST /api/shots`                                                      | Store all nine (names up to 24 letters, numbers and simple punctuation; positions in the same estimated units as the aim).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /api/shots/:slot`                                                | Atomically edit one numbered slot (1–9) while preserving the bridge's current values in every other slot. Body: `{name, pan, tilt, crop}`, or `null` to clear. Uses the same validation as the whole-list write and returns the updated list. Optional `?write=<id>` (up to 64 letters, digits, `_` or `-`) tags the write so it can be abandoned.                                                                                                                                                                                                                                                                                                                                         |
| `POST /api/shots/:slot/frame?stamp=<pose stamp>`                       | Save a shot from a snapshot. Accepts the same shot body and optional write ID. The stamp from `X-GJ-Snapshot-Pose` is required. After reading the body, the bridge checks the stamp and the shot's pan and tilt against its settled aim. A mismatch leaves the slot intact and returns 412 with `reason: "stale-frame"`.                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/shots/abandon`                                              | Body `{write}`. Settles a tagged slot write whose answer never came: `{applied: true}` if it already happened, otherwise `{applied: false}` and the bridge refuses it (409) if it arrives later. Ids are kept in memory for 10 minutes, twice Node's 5-minute request timeout, so a late body can't outlast its fence; past 10,000 live fences the abandon is refused (503) instead. A restart forgets applied ids, so the page also compares the attempted shot with the bridge's list. The page keeps any write it couldn't settle and abandons it before its next save, even after a reconnect or reload.                                                                               |

Not implemented on purpose: Wi-Fi setup, reboot, factory restore, firmware
upgrade, disk format and password change. The page lists them as disabled ("not
enabled in this build").

The bridge rereads `shots.json` for each read and immediately before each write.
If an oversized list replaces a valid file while the bridge is running, both
reads and writes return HTTP 409 until the file is repaired. The next slot edit
uses the repaired list.

### Saving aim after a move

`GET /api/aim` also returns a transient `trip`: `null` when no travel guard is
active, otherwise `{travelId, remainingMs}`. `remainingMs` is the bridge's
remaining guard time in milliseconds, or `null` while camera acknowledgment is
pending. This field is not saved to disk. On reconnect, the page defers
pose-tagged captures until a fresh aim read confirms the trip has settled, then
requests a new destination frame.

The page sends `trackAim: true` with a nudge or travel request. On success the
bridge returns the accepted displacement and a numbered `ticket`. The aim record
includes its pose `revision`, the last ticket `issued`, and the `openMoves`
tickets whose displacements still need to be saved. Every aim reply also carries
`boot`, a random ID for the bridge's current run (not saved to disk). Pages
compare `revision` and `issued` only within one `boot`: a bridge restarted with
a restored `aim.json` can report lower counters than a browser remembers, and
its first fresh read replaces the browser's older copy. A Strip scan step also
sends `unmeasured: true`: only a picture can measure how far it moved, so its
ticket is listed in `unmeasured` until a write settles it (with the measured
displacement, or zero after Find limits). Every browser and device reading the
record treats the pose as unknown while a ticket it has not measured itself is
listed there. An untracked step, or a step whose camera acknowledgment was lost,
sets `poseUnknown: true`: the camera may stand anywhere relative to the saved
pose. A write with a reset ID (re-center, Find limits) or a pose write without
`settle` clears it; an ordinary settled save does not. Any open ticket pushed
out of the 32-ticket window sets `poseUnknown`. An evicted Strip scan ticket
also sets `evictedUnmeasured: true`. The pose stays unknown even after all
remaining open tickets settle. A successful Find limits sends its reset ID and
`settle.measuredThrough`, the last ticket issued when it started. The bridge
clears the flag only if that count still matches. A tracked travel commits its
clamped displacement, advances the revision, and returns the resulting `aim`
record with its receipt. Its ticket is already closed. A reconnect can read the
endpoint even if the original page never received the receipt. A tracked move
with an `attempt` ID is also written to a bounded journal in `aim.json` (never
sent to pages), so a page whose reply was lost can reconcile it by ID. If that
write fails after the camera accepted the move, the bridge still replies with
the receipt, keeps it in memory and retries the write every second. Travel
accepts an optional `origin: {pan, tilt}` as a fallback for missing shared
coordinates. The bridge uses its own value for every axis it has.

An open nudge expires after 60 seconds of bridge uptime and sets `poseUnknown`.
On its first restart with that ticket, the bridge gives the page a fresh 60
seconds to replay the measured displacement. A clean shutdown saves the unused
portion of that grace period. If the bridge crashes during grace, the ticket
expires on the next start. Newer tickets still get their own replay window.

Before dispatching an attempt, the bridge atomically writes an uncertainty fence
to `movement-dispatches.json` beside `aim.json`. If the fence cannot be written,
the camera is never called. A camera exception leaves the attempt `unknown`
across restarts; a later reconciliation cannot claim it never moved. Only a
receipt already persisted in `aim.json` can retire its fence. The bridge refuses
new attempts with HTTP 503 at 256 unresolved fences rather than evicting them.
The page bounds nudge headers and JSON together to five seconds, then reconciles
the same ID; an unread or timed-out response keeps movement and Snapshot blocked
across a same-page Jack-in. An unknown dispatch retains its pending ID and shows
Position unknown across Jack-ins and reloads.

The movement guard also survives a bridge restart. Before each camera step the
bridge writes `movement-guard.json` beside `aim.json`; if it cannot, the camera
is never called. While the camera has not yet acknowledged the step the record
has no end, so a restart guards that step's full estimate from startup (and then
records that end, so later restarts do not extend it). Once acknowledged, it
holds the estimated arrival time, and a restart keeps only the time that
remains. A matching `travel/done` shortens it on disk as well. A restored trip
keeps its `travelId`.

Each camera step also gets a number, `motion`, the bridge's movement generation.
It is written to the guard and to `aim.json` before the camera call, and shown
in every aim record. An earlier goto's pending target is carried into the new
number and retired only once the camera accepts the step. A restart that finds
the guard ahead of `aim.json` knows that write never landed: the old pending
target is dropped, and because that step's endpoint was never published the
record drops `pan` and `tilt` and reports `poseUnknown: true`. The bridge also
sets `poseUnknown` when a saved coordinate cannot be read. It is the same flag
as for an untracked step: `goto` answers HTTP 409 without moving, and only a
re-center, Find limits or a pose write without `settle` clears it. A goto checks
its endpoint against the record's limits (±100000) before moving, and commits
its accepted displacement from the record as it stands after the camera
acknowledges, so a re-center during that wait is not overwritten. The record
also counts `untracked` steps, those without a ticket (gotos and moves or trips
without `trackAim`), and `move` and `travel` return the count after their own
step. Find limits sends `settle.untracked` from its final observation: if a step
without a ticket has moved the camera since, the reset gets HTTP 409 even on the
current revision, and the page asks for a new Find instead of rebasing the old
measurement. Tracked moves stay covered by `measuredThrough`.

To save an estimate, send its fields to `POST /api/aim` with
`settle: { boot, revision, tickets }`. Copy `boot` from the aim record used to
calculate the estimate. Settling any ticket requires the current boot. The
bridge writes the pose and consumes those tickets together. HTTP 409 returns the
current record. After a restart, replay a cached displacement only if
`openAttempts[ticket]` matches the original movement attempt ID. A missing or
different ID leaves the open ticket unresolved. On a same-boot conflict or a
lost response, use the current coordinates and add only movements whose tickets
are still open or were issued after that record was read. A page may include a
`writer` identifier in `settle` (1–64 letters, digits, underscores or hyphens).
The committed record echoes it so a page can recognize its own preceding write
when a re-center overlaps a lost response. A re-center or Find limits also sends
`settle.reset`, a unique ID; the record keeps the last 32 in `resets`. A page
whose reset ID is listed knows that reset was committed, even after later
writes. A newer revision without it is an independent write: the page keeps its
reset and saves it again on that revision. An ordinary aim POST without `settle`
replaces the estimate and advances its revision.

Issuing a nudge ticket advances the revision. A reset planned on an earlier
revision gets HTTP 409. Send `settle.measuredThrough` with the `issued` count
observed at the measurement to retire only open tickets through that count. A
count above the current `issued` also gets HTTP 409. A reset with a pose and no
boundary retires all open tickets at its matching revision. An ordinary save
that names open tickets can still use the settled coordinates from before those
nudges if the only intervening revisions issued tickets without eviction.

## Say (Glassmouth's mouth)

Says wait in one queue in `src/say.mjs`, because the camera's speaker takes one
talker at a time. For each line the bridge renders speech with macOS `say` into
`captures/` (git-ignored, deleted afterward), asks the camera for a talk address
(`ccm_talk`, RTMP) and immediately publishes to it with ffmpeg: 1 s of silence,
the attention chime (the camera's amp wakes on sound), 0.4 s of quiet, the
speech normalized to -3 dBFS, 1.5 s of silence. Filter chain:
`highpass=f=300,lowpass=f=3000,acompressor=threshold=-20dB:ratio=3:attack=5:release=100,volume=<level>,alimiter=limit=0.5:level=disabled`;
AAC 16 kHz mono 64k. An address that is requested but never published to jams
the speaker until the camera is power-cycled, so the bridge never requests one
without publishing, and if the publish fails it still sends a short silent
publish to free the slot. `GJ_SAY_PACE=ahead|fast|re` picks how fast ffmpeg
sends (default `ahead`, a little faster than real time; see discovery.md).
Voices: the one function `synthesize()` in `say.mjs` is the boundary where local
voices (Pocket TTS, Kokoro) can be added later; it only has to write an audio
file ffmpeg can read.

## The stream format

Fragmented MP4 over chunked HTTP: ffmpeg reads a fresh RTSP address over TCP and
copies the camera's H.264 and AAC without re-encoding
(`-c copy -movflags frag_keyframe+empty_moov`). A `<video src>` plays it
directly in Chromium; it takes a few seconds to start because the first fragment
waits for a keyframe. Each client gets its own ffmpeg and its own RTSP address
(they work once); ffmpeg is killed when the client disconnects and when the
bridge exits. Headless WebKit did not start playback in testing, so Safari is
unchecked. The MJPEG fallback wasn't needed.

## Using it from another device (Tailscale, a longer wire)

```sh
tailscale serve --bg 8787
```

This gives `https://<mac>.<tailnet>.ts.net` for devices on your tailnet only.
Open that address (it serves the page too), or open the hosted page and type
that address and the token into the Bridge box. The bridge allows cross-origin
requests only from `https://lewismoten.github.io` and answers Private Network
Access preflights. Stop sharing with `tailscale serve reset`.

Who can reach it. Recommended: give the camera its own cable or an isolated
network with no route to the internet (that is how it is tested). If it sits on
your normal network or Wi-Fi it can talk to the maker's cloud, and anything on
that network can reach its web page. Ghost Jack itself doesn't connect the
camera to the internet. Only the bridge talks to it, behind its access token
(the ICE), and the bridge listens on 127.0.0.1 unless you share it. With
`tailscale serve`, your own Tailscale devices can reach it over the internet
through Tailscale's encrypted network, so it is only as private as your tailnet
and the token.

**Warning: never use `tailscale funnel` (or port forwarding) for the bridge.**
That would put the camera's eye, ears and mouth on the public internet.

## GitHub Pages (the demo page)

`web/` is the source of the control page; the bridge serves it. GitHub Pages can
only serve the repository root or `/docs`, so `npm run pages` copies `web/` into
`docs/` (beside the Markdown notes) and that copy is committed. Run it after
changing anything in `web/`. In the repository: Settings, Pages, Deploy from a
branch, `main`, folder `/docs`. The hosted page starts in its demo state (no
bridge, nothing unplugged-looking is hidden) with the bridge address
`http://localhost:8787`; type the bridge address and token to use it with your
own running bridge. Browsers allow an https page to call `http://localhost`, but
not a plain-http address on your network; use Tailscale's https address for
other devices.

To save a shot from a displayed snapshot, update and restart the local bridge if
the hosted page asks for stale-frame protection. Older bridges can still save
coordinate-only shots and clear slots. After a stale-frame rejection, the page
clears the selected location and checks the bridge's aim before recall.

## The page's look and the 3D

`web/` is plain HTML, CSS and JavaScript (no build). The 3D extras load last,
from `scene.js`, which imports the vendored three.js 0.170.0 (`web/vendor/`, no
network needed); if that fails or WebGL is missing, the page keeps its CSS grid
and scanline look. The neon floor behind the panels and the wireframe camera
model render at about 30 fps, stop when the tab is hidden (the model also when
off screen), and hold still with `prefers-reduced-motion`. The model turns to an
estimated pan/tilt counted from the moves sent (the camera can't report its
position); "Re-center estimate" zeroes it. Sound (`sound.js`) is synthesized
with Web Audio, off by default, and starts only after a click. In a headless
test, CPU and dropped frames were the same with the 3D blocked, so the cost is
software video decoding, not the scene.

The page speaks in Glassmouth's voice ([guide](glassmouth.md)): status lines
like "Eye's open", "Lost the angle" and "Back in sight" always carry the plain
meaning too. "Who has the eye" shows You while this page is watching live and
Nobody otherwise, with a relay click (if sound effects are on). The Eye panel
has a working "Glassmouth says" box (text, voice, level, Speak; its status line
says "On air.", "Done. Said it." or "Line's busy.") above the disabled
placeholder for the [voice relay](voice-relay-plan.md).

## The photo sphere and the fake room

Find limits also measures the lens (pan step shifts between 160 x 90 pictures,
pinhole math, pan anchored to 350 degrees). Every picture then paints a 2048 x
1024 sphere kept in the browser (`web/sphere.js`); the SPH key (O) opens the
three.js view (`web/sphereView.js`) with Sweep and panorama downloads.
`node tools/fake-room.mjs` is a fake bridge and room (a known 62 degree lens)
and `node tools/fake-room-test.mjs <outdir>` runs the whole thing headless,
offline and against that fake only, never the camera.

### Strip scan

The sphere view's **Strip scan** (`web/strips.js`, `web/stripView.js`) does not
trust the estimated pose. The camera turns in small steps (4 units); from each
settled picture it keeps a thin vertical strip from the middle (the part the
lens bends least), and each strip's x position is the sum of the sideways shifts
measured between the pictures (coarse on 160 x 90, refined at full size on the
central band). Real measurements: step shifts are uneven (a 10-unit step moved
the picture 5 to 13 px of a 320 px frame), and the first one or two steps after
a turn-around can move nothing (backlash). So a row starts with two throwaway
steps and a wall needs three still measurements in a row. Every row starts at
the left wall (a physical reference), so rows share x near 0 and only a small
refine (+-10 px at 640) corrects the offset. With **Rows** on, the scan never
uses the lens or the old limits: it steps down to the bottom wall by measured
vertical shift, scans a row, steps up until the measured shifts add up to 0.65
of the picture height (the next row goes above, since tilting up moves content
down), makes one fast trip back to the left wall, and stops at the top wall (up
to 8 rows). Rows near the top or bottom are narrower in pixels than the middle
one (a flat picture's pan shift shrinks with the cosine of the pitch). The
panorama lives in memory until you save it. If you select **Paint the sphere**,
the painted imagery is also saved in this browser as part of the photo sphere.
While a scan runs the sphere view does not follow the camera. Find limits uses
the same wall test (3 steps whose measured shift is about 0, after 2 backlash
steps), with the small-gray comparison only for blank views.
`node tools/strip-scan-test.mjs <outdir> [--rows [--quick]]` checks a row, or
Find limits plus a multi-row scan, against the fake room.

`GJ_CAPTURE_DIR` overrides the bridge capture root (default: `captures/` beside
the source tree). Offline test runners set it to a disposable directory shared
by their fake camera and bridge. Agent recordings live in its bridge-owned
`agent-media/` subdirectory. The bridge resolves the root's real path once at
startup. It resolves parent traversal (`..`) through the filesystem before
creating any missing directories. Recordings, downloads and cleanup use the
opened directory even if someone renames it or changes a symlink. If the opened
directory is deleted, new captures require fresh admission of the restored
directory. A running bridge excludes other owners of that root, its ancestors
and its descendants. A refused start leaves movement recovery and its journals
alone.

After a completed admission, startup can remove abandoned agent files, including
audio left by interrupted transcription. Do not store owner files in
`agent-media/`. The bridge atomically publishes completed validation in a
separate `.ghostjack-validated` file, containing a version and the directory's
device and inode. The `.ghostjack-lock` inode stays stable for flock; its mere
existence or old contents never establish validation. An interrupted first scan
or unpublished validation still requires the legacy check. Existing recording
files or a nonempty `agent-media/` directory can belong to a legacy bridge, so
first admission refuses to sweep them regardless of their age. It accepts an
empty directory named like a recording. It also accepts an `agent-media/`
directory containing only a retired child's empty regular lock and matching
validation record, after verifying the lock is idle. The same check runs if the
volume presents a different device or directory inode. When upgrading a bridge
without a completed admission record, finish captures and downloads, stop every
legacy bridge using the root, and then remove any leftover bridge captures
before starting the updated bridge. Never remove files or ownership locks while
a bridge is using them.

Ownership uses kernel advisory file locks, with Perl's core `Fcntl` module as
the system interface. The bridge keeps the locked file descriptors open until
shutdown; process exit releases them even before the process is reaped. The
volume's parent needs no write access. Bridges running as the same user share
`/tmp/ghostjack-capture-locks-<uid>/` even when their `TMPDIR` values differ.
This private directory holds the admission election, owner registrations and
exclusive path locks keyed by canonical root path, so replacing a capture
directory cannot bypass a live owner. A second lock, the capture root's
`.ghostjack-lock`, travels with the volume. The admission election serializes
inspection and registration. Each bridge holds a locked `.owner` registration
that identifies its open capture directory. Admission checks its physical
ancestors even if the directory has moved. Under the election, one helper
removes retired entries from the private index. It checks older, unregistered
path files in the same pass and leaves those files in place. Probes of ancestor
and descendant lock markers open them read-only and take a shared lock, so they
conflict only with exclusive owners and work in a read-only parent. A marker
that is not a regular file refuses startup.

Offline fixtures set `GJ_LOCK_PARENT` to an absolute path in their disposable
tree. The bridge creates the same private per-user directory under that parent.
If a service has a private `/tmp` mount, set `GJ_LOCK_PARENT` for all
cooperating bridges to a directory they can share. Before switching lock
locations, stop all bridges using the old location. This includes upgrades from
versions that placed the locks under a different temporary directory.

Startup lists the root to check local capture names. First admission also checks
the reserved `agent-media/` directory. Only a live bridge without a usable
registration requires a descendant scan. Inspection yields between batches and
has a 100,000-entry scan limit and a ten-second inspection deadline, including
its helpers. The election wait has a separate 30-second deadline; a timeout
reports that another admission attempt appears stuck. `GJ_ADMISSION_WAIT_MS` can
override that wait in milliseconds, capped at 2,147,483,647 ms. A scan that
cannot read a directory, or an incomplete inspection, refuses startup before
recovery or cleanup. Keep both the volume lock and validation record with the
captures so completed admission survives a restart. New media operations and
startup sweeps verify that their inode-bound root still matches the acquired
directory; an identity mismatch refuses the operation. Linux needs access to the
bridge's directory descriptor through procfs. On macOS the capture volume must
support directory lookup by file ID under `/.vol`.

Admission checks for an owning ancestor before creating the child's path lock. A
child refused at this check leaves the private index unchanged. Once a root has
a path lock and registration, a later admission for another root retires the
pair when idle, even if validation refused the registered root. Older
unregistered locks can remain while their roots exist. For offline cleanup,
disable automatic restarts, stop every bridge using the same user's lock
directory, and wait for all admission attempts and their helpers to exit. With
new starts still disabled, remove the `*.ghostjack-lock` and
`*.ghostjack-lock.owner` files in that private lock directory. Future admissions
recreate them. Leave the volume markers and validation records with their
capture directories. Removing a path lock while a participant has it open can
let two processes lock different inodes for the same path.

Elections opportunistically prune idle locks whose recorded roots are gone.
