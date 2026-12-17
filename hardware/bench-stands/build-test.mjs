// Bench-stand geometry and build output regressions.
// Run with: node hardware/bench-stands/build-test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChecks } from './check.mjs';
import { assemblySvg } from './diagram.mjs';
import { bbox, selfIntersects } from './geom.mjs';
import { parseParams } from './params.mjs';
import { buildParts } from './parts.mjs';
import { pack, sheetSvg } from './sheets.mjs';

const outDir = mkdtempSync(join(tmpdir(), 'bench-stands-q1008-'));
const manifest = join(outDir, '.bench-stands-manifest.json');
const build = (...args) =>
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('./build.mjs', import.meta.url)),
      '--out',
      outDir,
      ...args,
    ],
    { encoding: 'utf8', stdio: 'pipe', timeout: 60_000 },
  );
const readManifest = () => JSON.parse(readFileSync(manifest, 'utf8'));

try {
  const custom = parseParams(['--tabWidth', '10']);
  const couponParts = buildParts(custom).parts;
  const bar = couponParts.find((part) => part.id === 'coupon-bar');
  const offsets = ['-0.1', '0.0', '+0.1', '+0.2'];
  assert.equal(bar.holes.length, offsets.length);
  for (const [i, offset] of offsets.entries()) {
    const card = couponParts.find((part) => part.id === 'coupon-card' + offset);
    const [left, , right] = bbox(card.outline.filter(([, y]) => y === card.h));
    const [start, , end] = bbox(bar.holes[i].pts);
    assert.equal(end - start, custom.tabWidth, `slot length at ${offset}`);
    assert.equal(right - left, end - start, `tab and slot match at ${offset}`);
    assert.equal(left, card.w - right, `equal shoulders at ${offset}`);
  }
  console.log(
    'PASS: all four 10 mm coupon tabs are centered and match their slots',
  );

  assert.throws(
    () => build('--pi.length', '60', '--no-png'),
    /pi\.length = 60 mm: ledge notch .*62\.6 mm.*61\.2 mm edge/,
  );
  assert.deepEqual(readdirSync(outDir), []);
  console.log('PASS: a 60 mm Pi reports the notch and writes no cut sheets');

  const shortPi = buildParts(parseParams(['--pi.length', '62']));
  const ledge = shortPi.parts.find((part) => part.id === 'pi-ledge');
  assert.equal(selfIntersects(ledge.outline), false);
  console.log('PASS: a 62 mm Pi leaves room for the ledge notch');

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
    'PASS: first build preserves unrelated files and produces SVGs/PNGs',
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
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
