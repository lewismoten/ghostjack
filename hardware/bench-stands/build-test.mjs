// Q1008: rebuilds preserve unrelated artwork and only prune tracked kit output.
// Run with: node hardware/bench-stands/build-test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assemblySvg } from './diagram.mjs';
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
    { encoding: 'utf8', timeout: 60_000 },
  );
const readManifest = () => JSON.parse(readFileSync(manifest, 'utf8'));

try {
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
