# Agent API

A short guide for AI agents that use the camera through the bridge. Every route
is on `http://127.0.0.1:8787` (or the owner's tailnet address) and needs the
same token as the page. Full route list: [bridge.md](bridge.md).

```sh
export GJ_TOKEN=$(cat ~/.config/ghostjack/token)
H="Authorization: Bearer $GJ_TOKEN"
B=http://127.0.0.1:8787
```

## Etiquette first

- Someone is usually in the room and the speaker is loud. Speak rarely, keep
  levels at the default or lower, and one or two short lines at a time. The
  bridge caps level and rate (ten spoken things a minute across say, play and
  ask), but being polite is your job.
- If someone may be working, ask before speaking: use `ask` with a quiet level,
  or put a question to the owner by another channel first.
- One talker at a time. Everything spoken waits in one queue.
- The camera is not for surveillance of people who have not agreed to it. Look
  at what the task needs, then stop.
- The aim is an estimate (counted move steps), not ground truth. It drifts when
  anyone moves the camera by hand or a move is lost. Take a picture after every
  move and check you are looking at what you meant to.

## Look

```sh
# where the camera thinks it is, and its range
curl -s -H "$H" $B/api/aim
# a snapshot, scaled to 640 wide (width 64 to 1920; crop is fractions x,y,w,h)
curl -s -H "$H" "$B/api/snapshot.jpg?width=640" -o look.jpg
curl -s -H "$H" "$B/api/snapshot.jpg?crop=0.5,0.25,0.4,0.4&width=800" -o zoom.jpg
```

To file a snapshot under an estimated position, keep its `X-GJ-Snapshot-Pose`
header. After processing the image, read `GET /api/snapshot-pose?pan=0&tilt=0`
with the expected coordinates. File it only if the header is present and matches
the returned JSON string. A missing header, a failed read, or a different value
(including `null`) leaves the position unverified. Stamps and aim revisions are
compared within one bridge run (`boot`); if a saved revision ever reaches the
largest safe integer, the bridge starts a new run ID and counts again from one.
A move whose dispatch or ticket counter can no longer advance is refused with
503 before it reaches the camera.

## Aim: `POST /api/goto`

One fast move to an absolute pan and tilt in the shared estimated units, then a
picture once it has settled. Supply both coordinates as finite JSON numbers.
Invalid coordinates return 400 before any move. Positive pan is right, positive
tilt is up. The target is clamped to the measured range (`panMin` and friends in
`/api/aim`), and one call can travel at most 480 across and 190 up or down: call
it again for farther.

```sh
curl -s -H "$H" -X POST $B/api/goto \
  -d '{"pan":120,"tilt":-20,"width":960}' -D headers.txt -o shot.jpg
# or a saved shot (1 to 9), keeping its saved crop:
curl -s -H "$H" -X POST $B/api/goto -d '{"shot":3}' -D headers.txt -o shot.jpg
```

Returns a JPEG. Headers: `X-GJ-Pan` and `X-GJ-Tilt` (where it went, after
clamping), `X-GJ-Settled` (`1` when two small pictures in a row matched, `0` if
it gave up at the travel estimate; then take another snapshot). Repeating a goto
that answered `0` to the same target moves nothing and stays `0` until two fresh
pictures match there (it looks for up to 1.5 s). Optional `crop` `[x,y,w,h]` and
`width` (default 1280). A second move inside a second gets 429; wait and retry.
A 409 means the shared position omits a move (another client's nudge awaiting
its save, or an untracked or unacknowledged step, shown as `poseUnknown` in
`/api/aim`): nothing moved. Retry after the page saves the move, or re-center
first. If the caller disconnects, the bridge stops its pictures and conversions
at once, but an unconfirmed trip still holds off other moves for its full
estimate. A final conversion stuck for 10 seconds answers 504.

To set the current view as zero without moving the camera, first confirm it is
at rest and is a safe center. With no saved range or lens calibration, send this
body to `POST /api/aim`. Copy `revision` and `boot` from a fresh `GET /api/aim`,
use its `issued` count for `measuredThrough`, and generate a fresh UUID for
`reset` each time you choose a new center.

```json
{
  "pan": 0,
  "tilt": 0,
  "settle": {
    "revision": 7,
    "boot": "a1b2c3d4e5f6",
    "tickets": [],
    "writer": "agent",
    "reset": "e29717b5-46f5-48f1-b48b-679617e76f3d",
    "measuredThrough": 3
  }
}
```

If you cannot determine a safe reset, ask the owner to re-center the camera by
hand.

## Watch: `POST /api/clip`

```sh
curl -s -H "$H" -X POST $B/api/clip \
  -d '{"seconds":5,"width":640,"audio":true}' -o clip.mp4
```

1 to 30 seconds, an MP4. Video is scaled to `width` (default 640) and
re-encoded; at 1920 it is copied. Audio only with `"audio": true`. One clip,
listen or page recording at a time: 409 otherwise. The bridge deletes its copy
after sending. The bridge uses `ffprobe` alongside `ffmpeg` to check the video
track. If it ends more than 0.2 seconds early, the bridge discards the clip and
returns HTTP 502 with the recorded and requested durations.

## Listen: `POST /api/listen`

```sh
curl -s -H "$H" -X POST $B/api/listen -d '{"seconds":8}' -o heard.wav
curl -s -H "$H" -X POST $B/api/listen -d '{"seconds":8,"format":"m4a"}' -o heard.m4a
```

Microphone only: 16 kHz mono WAV by default, or M4A. Same one-at-a-time rule as
clips.

## Speak: `POST /api/say`

```sh
curl -s -H "$H" -X POST $B/api/say -d '{"text":"Hold the board a little closer."}'
# {"level":0.03,"chimeLevel":0.008,"id":"…","status":"queued"}
curl -s -H "$H" $B/api/say/<id>       # queued, speaking, done, failed or canceled
```

`text` up to 300 characters; optional `voice` (`GET /api/voices`), `level` (0.01
to 0.05, default 0.03), `rate`, `chime`. The reply shows the level actually
used. Avoid words with two pronunciations (live, read, lead, close) and anything
that sounds like an alarm ([glassmouth.md](glassmouth.md)).

## Play a sound: `POST /api/play`

```sh
curl -s -H "$H" -H "Content-Type: audio/wav" --data-binary @note.wav \
  "$B/api/play?level=0.03&chime=1&band=1"
```

Any audio ffmpeg reads, at most 2 MB and 30 seconds after decoding. It goes
through the same queue, wake pulse, chime, normalizer, phone-band filter
(`band=0` skips it, for music) and level cap as `say`. Returns 202 `{id}`; poll
`GET /api/say/:id`.

## Ask the room: `POST /api/ask`

```sh
curl -s -H "$H" -X POST $B/api/ask -d '{
  "question":"Is the soldering iron off?",
  "choices":["Yes","No","Not sure"], "other":true, "listen":6 }'
# {"id":"…","status":"asking"}
curl -s -H "$H" $B/api/ask/<id>
# {"status":"answered","choice":"a","transcript":"yes",…}
```

Says the question, then each choice with its letter ("Say ay for Yes, bee for
No…"), listens `listen` seconds (default 6, max 15) and transcribes locally with
`whisper-cli` (override with `GJ_WHISPER` and `GJ_WHISPER_MODEL`; if either is
missing the transcript is `null`). The words map to a choice: the choice's exact
text (even a single character such as `7`), the choice's text inside a longer
reply, or a letter on its own (a, ay, bee, see, dee), optionally after "say",
"option", "letter", "choice" or "answer" ("option B"). A letter word inside a
longer reply ("a different option", "I see") is not a letter. Anything else is
`other` (if allowed) or `null`.

Status goes `asking`, `listening`, then `answered` (`choice` is `a` to `d` or
`other`), `timeout` (nothing usable heard) or `failed`. One ask at a time (409).
On the connected page, select a choice button or, when Other is allowed, type in
the “Another answer” field and click Send or press Enter.

An authenticated API client can read the open question and choices with
`GET /api/ask/pending` and submit `POST /api/ask/<id>/answer` with
`{"choice":"b"}` or `{"choice":"other","text":"My answer"}`. The first spoken or
submitted answer wins. A submitted answer has `source: "button"`. An answer that
arrives before the spoken question starts playing cancels it (its
`GET /api/say/<id>` status becomes `canceled`); once the camera's talk address
is requested, the question plays to the end. Poll every second or two and give
up after about thirty.

## What this guide cannot promise

Moves, settling and the microphone were tested offline with a fake camera
(`node tools/agent-api-selftest.mjs`). How well the picture-settle check works
on the real camera, how well whisper hears a room, and how long a move really
takes are only known from use.
