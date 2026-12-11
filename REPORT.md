# GJD-02b — cross-tab sphere save ordering

Time zone: America/New_York (EST, UTC-05:00).

## Prior work

The worktree started at `a6550ed`. The last ten commits include the same-page
save ordering fix merged in `6281fa5` and the reload fix merged in `a6550ed`.
The GameMaker-SandboxEdition log at
`.for-lewis/research/adversarial-review/log.md` records the independent-tab
overwrite as a separate finding. The other requested path,
`.for-lewis/research/reviews/adversarial/log.md`, was absent.

## Changes

- In `web/sphere.js`, each save queues a short IndexedDB transaction to reserve
  the next sequence for its bridge before calling `pack()`. The counter uses an
  array key in the existing `spheres` store. Sphere records keep their original
  string keys. Encoding can proceed while the reservation completes.
- When the snapshot is ready, one read-write transaction compares its sequence
  with the committed sphere's sequence and writes the snapshot and sequence
  together only if the snapshot is newer. Existing records without a sequence
  count as zero. A failed encode leaves the last committed sequence intact.
- The page still tracks pending saves so a reload can wait for them. IndexedDB
  now orders writes across keepers and tabs. `npm run pages` copied the change
  into `docs/sphere.js`.
- In `tools/sphere-storage-test.mjs`, two imports with distinct URL fragments
  create independent module instances sharing one database. The test holds the
  first encode open, saves and reloads the second snapshot, then releases the
  first encode and reloads again. Before the fix those reads returned
  `['new', 'old']`. With the fix they return `['new', 'new']`. A second test
  covers a newer encode failure while an older save is pending. All seven
  original cases and assertions are unchanged.

## Verification

Each command exited with status 0.

### `node tools/sphere-storage-test.mjs`

```text
PASS a waiting reload cannot replace a later bridge selection
PASS reloading a bridge waits for its in-flight save before autosaving
PASS a slow older save cannot overwrite a newer save for the same bridge
PASS a slow save in one tab cannot overwrite a sphere committed by another tab
PASS a failed newer encode still lets an older save commit
PASS save keeps the bridge key from before encoding
PASS a late decode cannot replace the newly selected bridge
PASS pack snapshots ages and calibration with its JPEG
PASS normal saves restore the selected room
```

### `npm run check`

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

### `npm run pages`

```text

> ghostjack@0.1.2 pages
> node tools/build-pages.mjs

web/ copied into docs/
```

The recursive comparison excluded the top-level entries unique to `docs/`. It
produced no output. Every source file matched its Pages copy byte-for-byte.

```bash
diff -rq --exclude-from=<(comm -13 <(ls -1A web | sort) <(ls -1A docs | sort)) web docs
```

## Suggested commit message

`Prevent stale sphere saves from overwriting newer saves across tabs`
