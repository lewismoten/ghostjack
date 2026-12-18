# Q1016 Find limits on a repeating wall

Suggested commit message:
`Prefer zero displacement on tied Find limits matches (Q1016)`

The branch started at `3e517d4`. `git log --oneline -20` showed no prior fix,
and `git log --all --oneline | grep -i q1016` returned no matches (exit 1). On a
synthetic stationary wall with a 16-pixel repeating texture, the original
matcher kept the first perfect offset in search order. The first pan walk sent
all 220 step requests.

`imageShift` now returns zero displacement when zero and a shifted offset share
the best accepted score. A unique best match still gets subpixel refinement. The
regression checks the actual requests from `findLimits` and verifies that a
genuine eight-pixel pan is still detected. All camera inputs were synthetic.

## Verification

- `node tools/limits-test.mjs` failed before the fix (220 requests, expected 10)
  and passed afterward (five per direction, two backlash steps and three still
  steps each).
- `npm run pages` regenerated the Pages copy. `cmp web/limits.js docs/limits.js`
  and `git diff --check` passed.
- `node tools/strip-matching-test.mjs` passed, including wall detection, uneven
  movement and vertical wobble.
- `node tools/fake-room-test.mjs --calibration-only` could not find the default
  Homebrew FFmpeg.
  `FFMPEG=/usr/bin/ffmpeg node tools/fake-room-test.mjs --calibration-only`
  passed all checks, including horizontal and vertical lens calibration.
  `rm captures/fake-room-pano.jpg` removed the generated test image.
- `npx prettier --check web/limits.js docs/limits.js tools/limits-test.mjs REPORT.md`
  initially flagged the report's wrapping. It passed after
  `npx prettier --write REPORT.md`.
- `npx eslint web/limits.js docs/limits.js tools/limits-test.mjs REPORT.md`
  exited 0. The repo config skips the generated Pages copy and Markdown.
  `npm run lint` also passed.

The offline install
(`npm ci --offline --ignore-scripts --no-audit --no-fund --cache /tmp/ghostjack-q1016-npm-cache`)
missed a cached dependency. `cp -a ../../ghostjack/node_modules/. node_modules/`
supplied the existing dependencies. `npm ls --depth=0` verified their versions.
