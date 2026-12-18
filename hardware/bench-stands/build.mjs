// Ghost Jack bench stands: writes laser-cut SVG sheets (Glowforge bed),
// PNG previews and an assembly diagram to hardware/bench-stands/out/.
//   node hardware/bench-stands/build.mjs [--thickness 3.1 --fitOffset 0.1 ...]
// See README.md for every setting.

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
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

// Rename a nonempty candidate directory to acquire the publication lock. Unlike
// creating a lock then writing its owner, this never exposes an ownerless lock.
async function lockPublication(stageDir) {
  const lock = join(outDir, '.bench-stands-publish-lock');
  const candidate = join(stageDir, 'lock');
  mkdirSync(candidate);
  writeFileSync(join(candidate, `${process.pid}-${randomUUID()}`), '');
  const deadline = Date.now() + 60_000;
  while (true) {
    try {
      renameSync(candidate, lock);
      // Release by rename too: waiters must never see an empty lock directory
      // while recursive cleanup removes its owner marker.
      return () => renameSync(lock, candidate);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
    try {
      const [owner] = readdirSync(lock);
      if (owner === undefined) continue; // A dead owner's marker was removed.
      if (!/^\d+-[\da-f-]+$/.test(owner)) {
        throw new Error('Invalid bench-stands publication lock');
      }
      try {
        process.kill(Number(owner.split('-')[0]), 0);
      } catch (error) {
        if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
        if (error.code === 'ESRCH') {
          // Unlink only this unique dead owner's marker. A delayed waiter must
          // never remove a newer owner's marker or the lock directory itself.
          // The next acquisition can atomically replace the now-empty lock.
          unlinkSync(join(lock, owner));
          continue;
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for bench-stands publication lock');
    }
    await setTimeout(25);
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
const stageDir = mkdtempSync(join(outDir, '.bench-stands-stage-'));
try {
  for (const s of sheets) replaceFile(join(stageDir, s.file), sheetSvg(s, P));
  replaceFile(
    join(stageDir, diagram),
    assemblySvg(P, P.devices.cyd28, geos.cyd28),
  );

  // Previews: load each staged SVG in the repo's playwright-core Chromium (the
  // bundled one, no channel) and screenshot it on white at 3 pixels per millimeter.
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
        await page.goto(pathToFileURL(join(stageDir, file)).href);
        await page.evaluate((hh) => {
          const svg = document.documentElement;
          svg.setAttribute('width', '495px');
          svg.setAttribute('height', hh + 'px');
          svg.style.background = '#fff';
        }, h);
        const png = await page.screenshot({ type: 'png' });
        replaceFile(join(stageDir, file.replace('.svg', '.png')), png);
      }
    } finally {
      await browser.close();
    }
  }

  const unlock = await lockPublication(stageDir);
  try {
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
    // Record ownership before the first published change. If publication stops
    // midway, the next build can still identify every old and newly introduced file.
    replaceFile(
      manifest,
      JSON.stringify(
        [...new Set([...previousFiles, ...outputFiles])],
        null,
        2,
      ) + '\n',
    );
    for (const file of previousFiles) {
      if (!outputFiles.has(file)) rmSync(join(outDir, file), { force: true });
    }
    for (const file of outputFiles) {
      renameSync(join(stageDir, file), join(outDir, file));
    }

    replaceFile(manifest, JSON.stringify([...outputFiles], null, 2) + '\n');
  } finally {
    unlock();
  }
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}

for (const s of sheets) {
  console.log(
    `${s.file.padEnd(26)} ${String(s.placed.length).padStart(3)} parts  ${s.title}`,
  );
}
console.log(
  `total ${parts.length} parts on ${sheets.length} sheets; ` +
    `${stats.slots} slots, ${stats.engraved} engraved labels; self-check passed`,
);
