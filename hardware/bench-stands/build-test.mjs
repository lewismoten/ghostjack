// Bench-stand geometry and build output regressions.
// Run with: node hardware/bench-stands/build-test.mjs
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { runChecks } from './check.mjs';
import { assemblySvg } from './diagram.mjs';
import { bbox, selfIntersects } from './geom.mjs';
import { parseParams } from './params.mjs';
import { buildParts } from './parts.mjs';
import { pack, sheetSvg } from './sheets.mjs';

const outDir = mkdtempSync(join(tmpdir(), 'bench-stands kit #2-'));
const manifest = join(outDir, '.bench-stands-manifest.json');
const buildArgs = (dir, args) => [
  fileURLToPath(new URL('./build.mjs', import.meta.url)),
  '--out',
  dir,
  ...args,
];
const buildOptions = { encoding: 'utf8', stdio: 'pipe', timeout: 60_000 };
const build = (...args) =>
  execFileSync(process.execPath, buildArgs(outDir, args), buildOptions);
const readManifest = () => JSON.parse(readFileSync(manifest, 'utf8'));

try {
  for (const width of [8.5, 10, 12]) {
    const custom = parseParams(['--tabWidth', String(width)]);
    const couponParts = buildParts(custom).parts;
    const bar = couponParts.find((part) => part.id === 'coupon-bar');
    const offsets = ['-0.1', '0.0', '+0.1', '+0.2'];
    assert.equal(bar.holes.length, offsets.length);
    for (const [i, offset] of offsets.entries()) {
      const card = couponParts.find(
        (part) => part.id === 'coupon-card' + offset,
      );
      const [left, , right] = bbox(
        card.outline.filter(([, y]) => y === card.h),
      );
      const [start, , end] = bbox(bar.holes[i].pts);
      assert.equal(end - start, custom.tabWidth, `slot length at ${offset}`);
      assert.equal(
        right - left,
        end - start,
        `tab and slot match at ${offset}`,
      );
      assert.equal(left, card.w - right, `equal shoulders at ${offset}`);
    }
  }
  console.log(
    'PASS: coupon tabs are centered and match all four slots at 8.5, 10 and 12 mm',
  );

  // Q1009: reject both a crossing notch and one touching the ledge's end.
  // With the default notch and boardClear, length must exceed 62 - 0.6 mm.
  for (const [length, error] of [
    [60, /pi\.length = 60 mm: ledge notch .*62\.6 mm.*61\.2 mm edge/],
    [61.4, /pi\.length = 61\.4 mm: ledge notch .*62\.6 mm.*62\.6 mm edge/],
  ]) {
    const args = ['--pi.length', String(length)];
    assert.throws(() => buildParts(parseParams(args)), error);
    assert.throws(() => build(...args, '--no-png'), error);
    assert.deepEqual(readdirSync(outDir), []);
  }
  console.log(
    'PASS: 60 and 61.4 mm Pi ledges report invalid notches and write no cut sheets',
  );

  assert.throws(
    () => build('--shelfBase', '21', '--no-png'),
    /shelfBase = 21 mm: the low tread must clear the tie bar; use at least 25 mm/,
  );
  assert.deepEqual(readdirSync(outDir), []);
  assert.doesNotThrow(() => buildParts(parseParams(['--shelfBase', '25'])));
  console.log(
    'PASS: the shelf rejects tie bar interference before writing cuts and accepts the clearance boundary',
  );

  for (const length of [61.5, 62, 65]) {
    const P = parseParams(['--pi.length', String(length)]);
    const { parts, geos } = buildParts(P);
    const ledge = parts.find((part) => part.id === 'pi-ledge');
    assert.equal(
      selfIntersects(ledge.outline),
      false,
      `the ${length} mm Pi ledge outline must not cross or touch itself`,
    );
    assert.doesNotThrow(() => runChecks(pack(parts), P, geos));
  }
  console.log(
    'PASS: 61.5, 62 and 65 mm Pi ledges have simple outlines and pass the full self-check',
  );

  assert.throws(
    () => buildParts(parseParams(['--cyd28.width', '25'])),
    /cyd28\.width = 25 mm: rail notch .*35 mm.*34 mm edge/,
  );
  console.log('PASS: a shortened CYD reports the notch beyond its rail');

  // The old 60 mm Pi ledge, with the rear tabs omitted. The notch floor at
  // y = 7 crosses the closing edge at x = 61.2.
  const crossedLedge = {
    id: 'pi-ledge',
    group: 'pi',
    outline: [
      [61.2, 19],
      [62.6, 19],
      [62.6, 7],
      [36.6, 7],
      [36.6, 19],
      [0, 19],
      [0, 3],
      [61.2, 3],
    ],
    w: 62.6,
    h: 19,
    holes: [],
    labels: [],
  };
  assert.throws(
    () => runChecks(pack([crossedLedge]), parseParams([]), {}),
    /pi-1\/pi-ledge: part outline self-intersects/,
  );
  console.log(
    'PASS: the outline self-check catches the crossing independently',
  );

  for (const [value, entry] of [
    ['', 1],
    ['45,', 2],
    ['20, ,50', 2],
    ['nope', 1],
    ['Infinity', 1],
    ['1e999', 1],
    ['0x20', 1],
  ]) {
    assert.throws(
      () => build('--angles', value, '--no-png'),
      new RegExp(
        `--angles entry ${entry} must be a finite decimal number in degrees`,
      ),
    );
  }
  assert.deepEqual(readdirSync(outDir), []);
  assert.deepEqual(parseParams(['--angles', '0, 35.5']).angles, [0, 35.5]);
  console.log(
    'PASS: invalid angle entries fail before writing files and explicit zero is preserved',
  );

  const customAngles = parseParams(['--angles', '20,35,50']);
  const cyd = buildParts(customAngles).geos.cyd28;
  const drawing = assemblySvg(customAngles, customAngles.devices.cyd28, cyd);
  const exploded = drawing.split('Exploded view at 50 degrees')[1];
  assert.ok(
    exploded,
    'the exploded caption selects the configured 50-degree slot',
  );
  const polygons = [...exploded.matchAll(/<polygon points="([^"]+)"/g)].map(
    ([, points]) =>
      points.split(' ').map((pair) => pair.split(',').map(Number)),
  );
  const [plate, , , , strut] = polygons;
  const [ox, oy] = plate[0];
  const radians = (50 * Math.PI) / 180;
  assert.ok(Math.abs(plate[3][0] - ox + cyd.Bh * Math.sin(radians)) < 0.01);
  assert.ok(Math.abs(plate[3][1] - oy + cyd.Bh * Math.cos(radians)) < 0.01);
  // The explode offset is perpendicular to the plate. Project the midpoint
  // of the strut shoulder onto the plate to recover its mounting height.
  const dx = ox - (strut[0][0] + strut[1][0]) / 2;
  const dy = oy - (strut[0][1] + strut[1][1]) / 2;
  const mountHeight = dx * Math.sin(radians) + dy * Math.cos(radians);
  assert.ok(Math.abs(mountHeight - cyd.hs[2]) < 0.01);
  console.log(
    'PASS: exploded caption, plate rotation and strut height agree at 50 degrees',
  );

  const unrelated = ['unrelated.svg', 'unrelated.png', '99-shelf-1.svg'];
  for (const file of unrelated)
    writeFileSync(join(outDir, file), 'user artwork');
  const checkUnrelated = () => {
    for (const file of unrelated) {
      assert.equal(readFileSync(join(outDir, file), 'utf8'), 'user artwork');
    }
  };

  const P = parseParams([]);
  const { parts, geos } = buildParts(P);
  const sheets = pack(parts);
  const expectedSvg = new Map(sheets.map((s) => [s.file, sheetSvg(s, P)]));
  expectedSvg.set('assembly.svg', assemblySvg(P, P.devices.cyd28, geos.cyd28));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    for (const svg of [expectedSvg.get('assembly.svg'), drawing]) {
      await page.setContent(svg);
      const clipped = await page.locator('svg').evaluate((root) => {
        const box = root.viewBox.baseVal;
        return [...root.querySelectorAll('polygon, line, text')]
          .filter((el) => {
            const { x, y, width, height } = el.getBBox();
            const pad = Number(el.getAttribute('stroke-width')) / 2;
            return (
              x - pad < box.x ||
              y - pad < box.y ||
              x + width + pad > box.x + box.width ||
              y + height + pad > box.y + box.height
            );
          })
          .map((el) => el.outerHTML);
      });
      assert.deepEqual(
        clipped,
        [],
        'assembly geometry and annotations fit the viewBox',
      );
    }
  } finally {
    await browser.close();
  }
  console.log(
    'PASS: every polygon and annotation fits the default and custom assembly viewBoxes',
  );

  const expectedFiles = [
    ...expectedSvg.keys(),
    ...[...expectedSvg.keys()].map((file) => file.replace('.svg', '.png')),
  ];

  assert.match(build(), /self-check passed/);
  checkUnrelated();
  assert.deepEqual(readManifest(), expectedFiles);
  const original = new Map();
  for (const file of expectedFiles) {
    const bytes = readFileSync(join(outDir, file));
    if (expectedSvg.has(file)) {
      assert.equal(bytes.toString(), expectedSvg.get(file));
    } else {
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    }
    original.set(file, bytes);
    writeFileSync(join(outDir, file), 'replace this stale output');
  }
  console.log(
    'PASS: preview build writes every SVG and PNG in a path containing a space and #',
  );

  // Simulate sheets from an earlier packing and an already missing tracked file.
  const stale = ['98-shelf-1.svg', '98-shelf-1.png'];
  for (const file of stale) writeFileSync(join(outDir, file), 'old kit output');
  writeFileSync(
    manifest,
    JSON.stringify([...expectedFiles, ...stale, '97-shelf-1.svg']),
  );
  assert.match(build(), /self-check passed/);
  checkUnrelated();
  assert.deepEqual(readManifest(), expectedFiles);
  for (const [file, bytes] of original) {
    assert.deepEqual(readFileSync(join(outDir, file)), bytes);
  }
  for (const file of stale) assert.equal(existsSync(join(outDir, file)), false);
  console.log(
    'PASS: second build replaces kit output and removes only tracked stale files',
  );

  assert.match(build('--no-png'), /self-check passed/);
  checkUnrelated();
  assert.deepEqual(readManifest(), [...expectedSvg.keys()]);
  for (const [file, svg] of expectedSvg) {
    assert.equal(readFileSync(join(outDir, file), 'utf8'), svg);
    assert.equal(existsSync(join(outDir, file.replace('.svg', '.png'))), false);
  }
  console.log(
    'PASS: --no-png removes tracked previews and preserves unrelated artwork',
  );

  const snapshotDir = mkdtempSync(join(tmpdir(), 'bench-stands snapshot-'));
  try {
    const sheet = join(outDir, '02-pi-1.svg');
    const snapshot = join(snapshotDir, '02-pi-1.svg');
    linkSync(sheet, snapshot);
    const bytes = readFileSync(snapshot);
    const inode = statSync(snapshot).ino;

    assert.match(build('--pi.length', '66', '--no-png'), /self-check passed/);
    assert.ok(!readFileSync(sheet).equals(bytes), 'the rebuilt sheet changed');
    assert.ok(
      readFileSync(snapshot).equals(bytes),
      'the snapshot kept its bytes',
    );
    assert.equal(statSync(snapshot).ino, inode);
    assert.notEqual(statSync(sheet).ino, inode);
  } finally {
    rmSync(snapshotDir, { recursive: true, force: true });
  }
  console.log(
    'PASS: a hard-linked Pi sheet keeps its bytes and inode after a rebuild',
  );

  const regressionDir = mkdtempSync(join(tmpdir(), 'bench-stands publish-'));
  try {
    // Q1034: a missing browser must leave the published kit untouched, and a
    // default retry must not strand the larger kit's extra shelf sheet.
    build('--no-png');
    const beforeFailure = new Map(
      readdirSync(outDir).map((file) => [
        file,
        readFileSync(join(outDir, file)),
      ]),
    );
    const emptyBrowsers = join(regressionDir, 'empty-browsers');
    mkdirSync(emptyBrowsers);
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          buildArgs(outDir, ['--shelfBase', '110']),
          {
            ...buildOptions,
            env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: emptyBrowsers },
          },
        ),
      /Executable doesn't exist/,
    );
    assert.deepEqual(readdirSync(outDir), [...beforeFailure.keys()]);
    for (const [file, bytes] of beforeFailure) {
      assert.deepEqual(readFileSync(join(outDir, file)), bytes);
    }
    build('--no-png');
    assert.deepEqual(readdirSync(outDir), [...beforeFailure.keys()]);
    assert.deepEqual(readManifest(), [...expectedSvg.keys()]);
    assert.equal(existsSync(join(outDir, '07-shelf-3.svg')), false);
    checkUnrelated();
    console.log(
      'PASS: Q1034 preview failure preserves the kit and default retry leaves no extra shelf',
    );

    // A subprocess-only hook gives deterministic publication barriers and a
    // real abrupt interruption without adding test switches to the builder.
    const hook = join(regressionDir, 'publish-hook.mjs');
    writeFileSync(
      hook,
      `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
const { BENCH_TEST_OUT: out, BENCH_TEST_MODE: mode,
  BENCH_TEST_MARKER: marker, BENCH_TEST_RELEASE: release } = process.env;
const rename = fs.renameSync;
fs.renameSync = (source, target) => {
  if (mode === 'pause' && target === join(out, 'assembly.svg')) {
    fs.writeFileSync(marker, '');
    while (!fs.existsSync(release)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  if (mode === 'contend' &&
      target === join(out, '.bench-stands-publish-lock')) {
    fs.writeFileSync(marker, '');
  }
  const result = rename(source, target);
  if (mode === 'contend' &&
      target === join(out, '.bench-stands-manifest.json')) {
    fs.writeFileSync(marker, '');
  }
  if (mode === 'crash' && target === join(out, '07-shelf-3.svg')) {
    process.kill(process.pid, 'SIGKILL');
  }
  return result;
};
syncBuiltinESMExports();
`,
    );
    const hookArgs = (dir, args) => [
      '--import',
      pathToFileURL(hook).href,
      ...buildArgs(dir, args),
    ];
    const hookEnv = (dir, mode, marker, release) => ({
      ...process.env,
      BENCH_TEST_OUT: dir,
      BENCH_TEST_MODE: mode,
      BENCH_TEST_MARKER: marker,
      BENCH_TEST_RELEASE: release,
    });
    const kitFiles = (dir) =>
      readdirSync(dir).filter((file) => /\.(svg|png)$/.test(file));
    const compareKit = (actual, expected) => {
      assert.deepEqual(kitFiles(actual), kitFiles(expected));
      for (const file of [
        ...kitFiles(expected),
        '.bench-stands-manifest.json',
      ]) {
        assert.deepEqual(
          readFileSync(join(actual, file)),
          readFileSync(join(expected, file)),
          file,
        );
      }
    };
    const isolatedDefault = join(regressionDir, 'isolated-default');
    execFileSync(
      process.execPath,
      buildArgs(isolatedDefault, ['--no-png']),
      buildOptions,
    );
    const interrupted = join(regressionDir, 'interrupted');
    execFileSync(
      process.execPath,
      buildArgs(interrupted, ['--no-png']),
      buildOptions,
    );
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          hookArgs(interrupted, ['--shelfBase', '110', '--no-png']),
          {
            ...buildOptions,
            env: hookEnv(interrupted, 'crash'),
          },
        ),
      (error) => error.signal === 'SIGKILL',
    );
    assert.ok(existsSync(join(interrupted, '07-shelf-3.svg')));
    assert.ok(
      JSON.parse(
        readFileSync(join(interrupted, '.bench-stands-manifest.json'), 'utf8'),
      ).includes('07-shelf-3.svg'),
      'ownership is recorded before introducing the extra shelf',
    );
    execFileSync(
      process.execPath,
      buildArgs(interrupted, ['--no-png']),
      buildOptions,
    );
    compareKit(interrupted, isolatedDefault);
    console.log(
      'PASS: Q1034 killed publication retains ownership and default retry recovers automatically',
    );

    // Q1035: pause the preview writer while it publishes, then make the second
    // writer reach publication before releasing the first. On the old builder,
    // the second writer finishes first and the resumed writer strands its sheet.
    const isolatedShelf = join(regressionDir, 'isolated-shelf');
    execFileSync(
      process.execPath,
      buildArgs(isolatedShelf, ['--shelfBase', '110', '--no-png']),
      buildOptions,
    );
    const shared = join(regressionDir, 'two-writers');
    const paused = join(regressionDir, 'paused');
    const ready = join(regressionDir, 'ready');
    const release = join(regressionDir, 'release');
    const execAsync = promisify(execFile);
    const first = execAsync(process.execPath, hookArgs(shared, []), {
      ...buildOptions,
      env: hookEnv(shared, 'pause', paused, release),
    });
    // Attach handlers immediately so a failed child cannot reject unobserved
    // while the parent is waiting for a publication barrier.
    const firstResult = first.then(
      (result) => result,
      (error) => ({ error }),
    );
    let second;
    let secondResult;
    const waitFor = async (file) => {
      const deadline = Date.now() + 30_000;
      while (!existsSync(file)) {
        assert.ok(Date.now() < deadline, `timed out waiting for ${file}`);
        await setTimeout(10);
      }
    };
    try {
      await waitFor(paused);
      second = execAsync(
        process.execPath,
        hookArgs(shared, ['--shelfBase', '110', '--no-png']),
        {
          ...buildOptions,
          env: hookEnv(shared, 'contend', ready),
        },
      );
      secondResult = second.then(
        (result) => result,
        (error) => ({ error }),
      );
      await waitFor(ready);
      writeFileSync(release, '');
      for (const result of await Promise.all([firstResult, secondResult])) {
        if (result.error) throw result.error;
        assert.match(result.stdout, /self-check passed/);
      }
      compareKit(shared, isolatedShelf);
      execFileSync(
        process.execPath,
        buildArgs(shared, ['--no-png']),
        buildOptions,
      );
      compareKit(shared, isolatedDefault);
    } finally {
      first.child.kill('SIGKILL');
      second?.child.kill('SIGKILL');
      await Promise.all([firstResult, secondResult]);
    }
    console.log(
      'PASS: Q1035 overlapping writers match one isolated kit, and a default retry leaves no stranded files',
    );
  } finally {
    rmSync(regressionDir, { recursive: true, force: true });
  }
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
