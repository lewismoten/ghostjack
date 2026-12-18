// Ghost Jack bench stands: writes laser-cut SVG sheets (Glowforge bed),
// PNG previews and an assembly diagram to hardware/bench-stands/out/.
//   node hardware/bench-stands/build.mjs [--thickness 3.1 --fitOffset 0.1 ...]
// See README.md for every setting.

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseParams } from './params.mjs';
import { buildParts } from './parts.mjs';
import { pack, sheetSvg } from './sheets.mjs';
import { runChecks } from './check.mjs';
import { assemblySvg } from './diagram.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const P = parseParams(process.argv.slice(2));
const outDir = resolve(P.out ?? join(here, 'out'));

// Replace the directory entry so hard-linked snapshots keep their original data.
function replaceFile(target, data) {
  const temp = join(dirname(target), `.bench-stands-${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx');
  try {
    try {
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

const { parts, geos } = buildParts(P);
const sheets = pack(parts);
const stats = runChecks(sheets, P, geos);

mkdirSync(outDir, { recursive: true });
const diagram = 'assembly.svg';
const svgFiles = [...sheets.map((s) => s.file), diagram];
const outputFiles = new Set(svgFiles);
if (!P['no-png']) {
  for (const file of svgFiles) outputFiles.add(file.replace('.svg', '.png'));
}
const manifest = join(outDir, '.bench-stands-manifest.json');
const previousFiles = existsSync(manifest)
  ? JSON.parse(readFileSync(manifest, 'utf8'))
  : [];
// Only accept local output filenames; a bad manifest must not delete elsewhere.
if (
  !Array.isArray(previousFiles) ||
  !previousFiles.every(
    (file) => typeof file === 'string' && /^[^/\\]+\.(svg|png)$/.test(file),
  )
) {
  throw new Error('Invalid bench-stands output manifest');
}
// Without a manifest, preserve all existing files, including older kit output.
for (const file of previousFiles) {
  if (!outputFiles.has(file)) rmSync(join(outDir, file), { force: true });
}
for (const s of sheets) replaceFile(join(outDir, s.file), sheetSvg(s, P));
replaceFile(join(outDir, diagram), assemblySvg(P, P.devices.cyd28, geos.cyd28));

// Previews: load each SVG in the repo's playwright-core Chromium (the bundled
// one, no channel) and screenshot it on white at 3 pixels per millimeter.
if (!P['no-png']) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 495, height: 300 },
      deviceScaleFactor: 3,
    });
    for (const file of svgFiles) {
      const h = file === diagram ? 300 : 279;
      await page.setViewportSize({ width: 495, height: h });
      await page.goto(pathToFileURL(join(outDir, file)).href);
      await page.evaluate((hh) => {
        const svg = document.documentElement;
        svg.setAttribute('width', '495px');
        svg.setAttribute('height', hh + 'px');
        svg.style.background = '#fff';
      }, h);
      const png = await page.screenshot({ type: 'png' });
      replaceFile(join(outDir, file.replace('.svg', '.png')), png);
    }
  } finally {
    await browser.close();
  }
}

replaceFile(manifest, JSON.stringify([...outputFiles], null, 2) + '\n');

for (const s of sheets) {
  console.log(
    `${s.file.padEnd(26)} ${String(s.placed.length).padStart(3)} parts  ${s.title}`,
  );
}
console.log(
  `total ${parts.length} parts on ${sheets.length} sheets; ` +
    `${stats.slots} slots, ${stats.engraved} engraved labels; self-check passed`,
);
