// End-to-end check of Strip scan against tools/fake-room.mjs (never the real camera or the bridge on 8787):
// headless Chromium (Playwright's bundled one) opens the page with all non-local requests blocked, opens the
// real strip view, presses Start for one row (the fake has no limits yet, so the page finds the left
// wall by small steps, then scans to the right wall), and checks the finished panorama: its width against
// the pan travel (a flat picture is 640 / (2 tan(fov/2)) px per radian at its center, so that is the
// expectation; the plain travel / fov x width figure is printed too), that each landmark of the synthetic
// room that is in the row appears once (no repeats), no page errors and no outside requests. Screenshots of
// the live view and the finished one at 1440 and 390 wide (with --screenshots) go into the first argument
// (default captures/strip-test, git-ignored; delete it after looking). Needs ffmpeg with v360.
// --jitter (one row only) adds the seam checks: the equator's grid line stays straight across the panorama
// (at most 2 px off its median) and a reference patch stays level across strip boundaries.
// Run: node tools/strip-scan-test.mjs <outdir> [--rows [--quick]] [--jitter] [--screenshots]   (--quick skips the Find limits part)
// GJ_ONLY=Q956 runs only the Stop/error fake-room pose journeys.
// GJ_ONLY=Q1018 runs the mid-Rows reload with a pending confirmed tilt.
// --rows first runs Find limits and checks its range and lens against the fake's truth (3 still steps = a wall),
// then scans with Rows on (a bottom wall, rows stepped up by measured shifts, a top wall) and checks that the rows
// line up: height and width near the expected, each landmark once, and landmarks at distinct longitudes in latitude order.
import { chromium } from 'playwright-core';
import axe from 'axe-core';
import { seamStats } from './strip-seams.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startFakeRoom, TRUE } from './fake-room.mjs';
import { withBridge } from './shots-test.mjs';

const rows = process.argv.includes('--rows');
const jitter = process.argv.includes('--jitter');
const screenshots = process.argv.includes('--screenshots');
// Isolate the two interrupted pose journeys without repeating the long panorama.
const poseOnly = process.env.GJ_ONLY === 'Q956';
const reloadOnly = process.env.GJ_ONLY === 'Q1018';
const out =
  process.argv.find((a, i) => i > 1 && !a.startsWith('--')) ||
  'captures/strip-test';
mkdirSync(out, { recursive: true });
// with --jitter the fake wobbles each picture up to 2 px and drifts its exposure up to 8 percent, and starts
// level (tilt 95) so the equator's grid line crosses every picture
const room = await startFakeRoom({
  port: 0,
  fast: true,
  jitter,
  ...(jitter ? { startTilt: 95 } : {}),
});
const url = `http://127.0.0.1:${room.port}/`;
// Pose and stitching use 2D canvases. GPU initialization/teardown can block
// reload in headless SwiftShader; real sphere interactions have their own E2E cases.
const browser = await chromium.launch({ args: ['--disable-gpu'] });
const blocked = [],
  fails = [],
  errors = [],
  browserErrors = [];
const check = (ok, msg) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`);
  if (!ok) fails.push(msg);
};
const clickBtn = (page, sel, text) =>
  page.locator(sel).filter({ hasText: text }).click();
// count blobs of each landmark color in the panorama canvas (in the page)
const countLandmarks = (c = globalThis.gjStrip()) => {
  if (!c) return null;
  const d = c
    .getContext('2d', { willReadFrequently: true })
    .getImageData(0, 0, c.width, c.height).data;
  const cols = {
    magenta: [200, 60, 220],
    cyan: [30, 210, 210],
    blue: [50, 90, 240],
    green: [40, 200, 70],
    red: [230, 40, 40],
    yellow: [240, 220, 40],
    orange: [240, 120, 20],
  };
  const width = c.width,
    height = c.height;
  const CELL = 8,
    cw = Math.ceil(width / CELL),
    ch = Math.ceil(height / CELL),
    found = {},
    cy = {},
    cx = {};
  for (const [name, col] of Object.entries(cols)) {
    const cnt = new Uint16Array(cw * ch);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        if (
          Math.abs(d[i] - col[0]) < 22 &&
          Math.abs(d[i + 1] - col[1]) < 22 &&
          Math.abs(d[i + 2] - col[2]) < 22
        )
          cnt[((y / CELL) | 0) * cw + ((x / CELL) | 0)]++;
      }
    const on = (i) => cnt[i] >= 50,
      seen = new Set();
    let blobs = 0;
    for (let i = 0; i < cnt.length; i++) {
      if (!on(i) || seen.has(i)) continue;
      let size = 0;
      const q = [i];
      seen.add(i);
      while (q.length) {
        const k = q.pop();
        size++;
        const kx = k % cw,
          ky = (k / cw) | 0;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const nx = kx + dx,
              ny = ky + dy,
              n = ny * cw + nx;
            if (
              nx < 0 ||
              ny < 0 ||
              nx >= cw ||
              ny >= ch ||
              seen.has(n) ||
              !on(n)
            )
              continue;
            seen.add(n);
            q.push(n);
          }
      }
      if (size >= 20) blobs++;
    }
    found[name] = blobs;
    let sy = 0,
      sx = 0,
      sn = 0;
    for (let i = 0; i < cnt.length; i++)
      if (cnt[i] >= 50) {
        sy += ((i / cw) | 0) * cnt[i];
        sx += (i % cw) * cnt[i];
        sn += cnt[i];
      }
    cy[name] = sn ? (sy / sn) * CELL : null;
    cx[name] = sn ? (sx / sn) * CELL : null;
  }
  return { w: c.width, h: c.height, found, cy, cx };
};
// The six visible landmarks are 45 degrees apart from west to east. Allow
// for perspective at different tilts, but require their order and overall span.
const westToEast = ['blue', 'magenta', 'red', 'orange', 'green', 'cyan'];
const allSix = (stats) => westToEast.every((name) => stats.found[name] === 1);
function longitudeSpread({ cx, w }) {
  const xs = westToEast.map((name) => cx[name]);
  const expectedSpan = ((45 * (xs.length - 1)) / TRUE.panDegrees) * w;
  return (
    xs.every((x, i) => Number.isFinite(x) && (!i || x > xs[i - 1])) &&
    xs.at(-1) - xs[0] >= 0.75 * expectedSpan
  );
}
try {
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
  });
  await ctx.route('**/*', (r) => {
    const u = new URL(r.request().url());
    if (
      u.hostname === '127.0.0.1' ||
      u.protocol === 'data:' ||
      u.protocol === 'blob:'
    )
      return r.continue();
    blocked.push(u.href);
    return r.abort();
  });
  await ctx.addInitScript(
    ([u]) => {
      localStorage.setItem('bridge', u.replace(/\/$/, ''));
      localStorage.setItem('token', 'fake');
      localStorage.setItem('gm-theme', 'dark');
    },
    [url],
  );
  // The fake has no physical motor. Shorten only the strip sender's pacing
  // so the user-journey check does not take several minutes per run.
  await ctx.route('**/app.js', async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const pacing =
      'while (current() && Date.now() - lastMove < 1100) await sleep(100);';
    if (!source.includes(pacing))
      throw new Error('strip sender pacing was not found');
    await route.fulfill({
      response,
      body:
        source.replace(
          pacing,
          'while (current() && Date.now() - lastMove < 100) await sleep(10);',
        ) + '\nglobalThis.testOpenStrips = openStrips;\n',
    });
  });
  // The decorative 3D scene is unrelated to scan/pose behavior. Omitting it
  // avoids allocating two additional WebGL contexts on every test reload.
  await ctx.route('**/scene.js', (route) => route.abort());
  const page = await ctx.newPage();
  page.on('console', (message) => {
    if (message.type() === 'error') browserErrors.push(message.text());
  });
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error('page error:', e.message);
  });
  await page.goto(url);
  await page.waitForFunction(
    () => !document.getElementById('limitsGo').disabled,
    null,
    { timeout: 20000 },
  );
  if (rows) {
    // Vary only longitude or presence. Preserve blob size and latitude order.
    for (const [kind, spacing, count] of [
      ['spread', 96, 6],
      ['collapsed', 8, 6],
      ['missing', 96, 5],
    ]) {
      const canvas = await page.evaluateHandle(
        ([spacing, count]) => {
          const c = document.createElement('canvas');
          c.width = 800;
          c.height = 384;
          const g = c.getContext('2d');
          const marks = [
            ['#f07814', 3],
            ['#28c846', 4],
            ['#e62828', 2],
            ['#325af0', 0],
            ['#1ed2d2', 5],
            ['#c83cdc', 1],
          ];
          marks.slice(0, count).forEach(([color, x], y) => {
            g.fillStyle = color;
            g.fillRect(376 + (x - 2.5) * spacing, y * 64, 48, 48);
          });
          return c;
        },
        [spacing, count],
      );
      const stats = await page.evaluate(countLandmarks, canvas);
      await canvas.dispose();
      check(
        allSix(stats) === (count === 6) &&
          longitudeSpread(stats) === (kind === 'spread'),
        `Q1020 landmark checks classify the ${kind} panorama`,
      );
    }
  }
  if (!poseOnly && !reloadOnly) {
    if (rows && !process.argv.includes('--quick')) {
      // Find limits first: range and lens from real travel, against the fake's truth
      await page.evaluate(() => {
        document.getElementById('limitsSweep').checked = false;
      });
      await page.evaluate(() => document.getElementById('tab-rig')?.click());
      await page.evaluate(() => document.getElementById('limitsGo').click());
      await page.waitForFunction(
        () =>
          /Lens about/.test(document.getElementById('limitsInfo').textContent),
        null,
        { timeout: 15 * 60 * 1000, polling: 1000 },
      );
      const info = await page.evaluate(
        () => document.getElementById('limitsInfo').textContent,
      );
      console.log(info);
      await page.waitForTimeout(1500);
      const m = /pan (\d+) steps.*tilt (\d+) steps/.exec(info),
        aim = room.aim(),
        near = (v, t, tol) => Math.abs(v - t) / t <= tol;
      check(
        !!m && near(+m[1], TRUE.panUnits / 10, 0.1),
        `Find limits pan ${m?.[1]} steps vs true ${TRUE.panUnits / 10} (10%)`,
      );
      check(
        !!m && near(+m[2], TRUE.tiltUnits / 10, 0.1),
        `Find limits tilt ${m?.[2]} steps vs true ${TRUE.tiltUnits / 10} (10%)`,
      );
      check(near(aim.fovH, TRUE.fovH, 0.1), `fovH ${aim.fovH} vs ${TRUE.fovH}`);
      check(
        near(aim.fovV, TRUE.fovV, 0.1),
        `fovV ${aim.fovV} vs ${TRUE.fovV.toFixed(1)}`,
      );
      // the camera is back in the middle; the scan must find its own walls
    }
    // Open the actual strip panel directly. The real sphere button -> child
    // panel -> O/Escape route is covered in sphere-reload-test.mjs (Q967).
    await page.evaluate(() => globalThis.testOpenStrips());
    await page.waitForSelector('.stripview', {
      state: 'visible',
      timeout: 10000,
    });
    check(
      await page.evaluate(() => !document.querySelector('.stripview').hidden),
      'Strip scan opens its view',
    );
    await page.addScriptTag({ content: axe.source });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ['dark', 'light']) {
        await page.evaluate(
          (value) => (document.documentElement.dataset.theme = value),
          theme,
        );
        const violations = await page.evaluate(async () =>
          (await globalThis.axe.run('.stripview')).violations.map((v) => v.id),
        );
        check(
          violations.length === 0,
          `axe strip panel at ${width}px ${theme}: ${violations.join(', ') || 'no violations'}`,
        );
        check(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          `no horizontal scroll at ${width}px ${theme}`,
        );
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(
      () => (document.documentElement.dataset.theme = 'dark'),
    );
    if (rows) {
      await page.evaluate(() => {
        const l = [...document.querySelectorAll('.stripbar label')].find((x) =>
          x.textContent.includes('Rows'),
        );
        l.querySelector('input').click();
        const sel = document.querySelector('.stripbar select');
        sel.value = '10';
        sel.dispatchEvent(new Event('change'));
      });
    }
    await clickBtn(page, '.stripbar button', 'Start');
    const t0 = Date.now();
    await page.waitForTimeout(25000);
    if (screenshots)
      await page.screenshot({ path: join(out, 'live-1440.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(600);
    const scroll = await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    );
    check(scroll <= 0, `no horizontal scroll at 390 (${scroll})`);
    await page.locator('#stage').scrollIntoViewIfNeeded();
    if (screenshots) await page.screenshot({ path: join(out, 'live-390.png') });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForFunction(
      () =>
        /Strip scan (done|stopped|failed|partial)/.test(
          document.querySelector('.stripnote')?.textContent,
        ),
      null,
      { timeout: 45 * 60 * 1000, polling: 1000 },
    );
    check(
      (await page.locator('.stripnote').textContent()).includes(
        'Strip scan done.',
      ),
      'scan completed successfully',
    );
    console.log(
      `scan took about ${Math.round((Date.now() - t0) / 1000)} s (fast waits)`,
    );
    console.log(
      await page.evaluate(
        () => document.querySelector('.stripnote').textContent,
      ),
    );
    await page.waitForTimeout(800);
    if (screenshots)
      await page.screenshot({ path: join(out, 'done-1440.png') });
    const stats = await page.evaluate(countLandmarks);
    check(!!stats, 'a panorama exists');
    if (stats) {
      const k =
          (640 / (2 * Math.tan((TRUE.fovH * Math.PI) / 360))) * (Math.PI / 180),
        expect = TRUE.panDegrees * k,
        plain = (TRUE.panDegrees / TRUE.fovH) * 640;
      console.log(
        `panorama ${stats.w} x ${stats.h}; expected ${Math.round(expect)} (flat-picture center scale), plain travel/fov*width ${Math.round(plain)}; landmarks`,
        JSON.stringify(stats.found),
      );
      // level (--jitter, tilt 95) the picture is not squeezed by the look-down, so the plain figure fits better
      const ew = jitter ? plain : expect;
      check(
        Math.abs(stats.w - ew) / ew < 0.1,
        `width ${stats.w} within 10% of ${Math.round(ew)}`,
      );
      if (rows) {
        // rows: height from the tilt travel (the bottom wall to the top wall plus one picture), landmarks in order
        const kv =
            (360 / (2 * Math.tan((TRUE.fovV * Math.PI) / 360))) *
            (Math.PI / 180),
          eh = (TRUE.tiltUnits * TRUE.tiltDegPerUnit + TRUE.fovV) * kv;
        console.log(`height ${stats.h}, expected about ${Math.round(eh)}`);
        check(
          Math.abs(stats.h - eh) / eh < 0.15,
          `height ${stats.h} within 15% of ${Math.round(eh)} (bottom and top walls found)`,
        );
        const lat = {
            orange: 35,
            green: 10,
            red: 0,
            blue: -10,
            cyan: -25,
            magenta: -30,
          },
          got = Object.keys(lat).filter((c) => stats.cy[c] !== null);
        check(
          allSix(stats),
          `all six expected landmarks appear exactly once (${got.length} found)`,
        );
        const byY = [...got].sort((a, b) => stats.cy[a] - stats.cy[b]),
          byLat = [...got].sort((a, b) => lat[b] - lat[a]);
        check(
          byY.join() === byLat.join(),
          `landmarks top to bottom ${byY.join(' ')} (expected ${byLat.join(' ')})`,
        );
        check(
          longitudeSpread(stats),
          `longitude order and spread across ${stats.w}px (west to east: ${westToEast.map((name) => Math.round(stats.cx[name])).join(', ')})`,
        );
      }
      if (!rows && !jitter) {
        const expected = ['blue', 'magenta', 'cyan'];
        check(
          expected.every((name) => stats.found[name] === 1),
          `visible landmarks each appear once: ${expected.join(', ')}`,
        );
        check(
          expected.every(
            (name, i) => i === 0 || stats.cx[expected[i - 1]] < stats.cx[name],
          ),
          `visible landmarks are in expected left-to-right order: ${expected.join(', ')}`,
        );
      }
      if (jitter) {
        const q = await page.evaluate(seamStats);
        check(
          q.coverage,
          `equator detected across the panorama (${q.detected} columns, longest gap ${q.longestGap} px)`,
        );
        check(
          q.straight,
          `equator deviates by at most 2 px (measured ${q.deviation})`,
        );
        check(
          q.brightness,
          `gray patch stays within 13 levels of the first strip (measured ${q.brightnessError.toFixed(1)})`,
        );
      }
      const total = Object.values(stats.found).reduce((a, b) => a + b, 0);
      check(
        total >= (rows ? 6 : 2) &&
          Object.values(stats.found).every((n) => n <= 1),
        `each landmark in the row appears at most once, ${total} found`,
      );
      const dl = page.waitForEvent('download');
      await clickBtn(page, '.stripbar button', /Save (partial )?strips/);
      const d = await dl;
      await d.saveAs(join(out, d.suggestedFilename()));
      check(
        /^ghostjack-strips-\d{8}-\d{6}\.jpg$/.test(d.suggestedFilename()),
        `download named ${d.suggestedFilename()}`,
      );
    }
    await page.keyboard.press('Escape');
    check(
      await page.evaluate(() => document.querySelector('.stripview').hidden),
      'Escape closes the strip view',
    );
  }
  if (!rows && !jitter && !reloadOnly) {
    async function verifyPose(ending) {
      const pose = async () => {
        const text = await page.locator('#pose').textContent();
        const match = /Pan ([+-]?\d+) · Tilt ([+-]?\d+)/.exec(text);
        return match ? { pan: Number(match[1]), tilt: Number(match[2]) } : null;
      };
      const shown = await pose();
      // Wait for the bridge write itself, rather than assuming a delay saved it.
      for (let i = 0; i < 100; i++) {
        const saved = room.aim();
        if (saved.pan === shown?.pan && saved.tilt === shown?.tilt) break;
        await page.waitForTimeout(50);
      }
      const saved = { pan: room.aim().pan, tilt: room.aim().tilt };
      const truth = room.truth();
      const expected = { pan: truth.panU - 130, tilt: truth.tiltU - 60 };
      const nearTruth = (p) =>
        p &&
        Math.abs(p.pan - expected.pan) <= 4 &&
        Math.abs(p.tilt - expected.tilt) <= 4;
      check(
        nearTruth(shown),
        `Q956 ${ending}: displayed pose ${JSON.stringify(shown)} tracks truth ${JSON.stringify(expected)} within one step`,
      );
      check(
        nearTruth(saved),
        `Q956 ${ending}: saved pose tracks fake-room truth`,
      );
      check(
        JSON.stringify(shown) === JSON.stringify(saved),
        `Q956 ${ending}: displayed and saved pose agree`,
      );
      try {
        console.log(`Q956 ${ending}: reloading`);

        await page.reload();
        console.log(`Q956 ${ending}: page loaded`);
        await page.waitForFunction(
          () => !document.getElementById('limitsGo').disabled,
          null,
          { timeout: 20000 },
        );
      } catch (error) {
        // A reload regression must be diagnosed, not silently treated as load.
        const diagnostic = await page.evaluate(() => ({
          pose: document.getElementById('pose')?.textContent,
          status: document.getElementById('status')?.textContent,
          connected: document.getElementById('keySphere')?.disabled === false,
          scripts: [...document.scripts].map(
            (s) => new URL(s.src, location.href).pathname,
          ),
        }));
        console.error('reload diagnostics:', diagnostic, browserErrors);
        throw new Error(
          `Q956 ${ending} reload failed: ${error.message}; ${JSON.stringify(diagnostic)}`,
          { cause: error },
        );
      }
      const reloaded = await pose();
      check(
        nearTruth(reloaded),
        `Q956 ${ending}: reloaded pose tracks fake-room truth`,
      );
      check(
        JSON.stringify(reloaded) === JSON.stringify(saved),
        `Q956 ${ending}: reload preserves the saved pan and tilt`,
      );
    }
    if (!poseOnly) await verifyPose('success');
    for (const ending of ['Stop', 'error']) {
      // Each interruption starts from known fake-room coordinates, so the
      // previous scenario's allowed final unmeasured step cannot compound.
      const truth = room.truth();
      const response = await fetch(url + 'api/aim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...room.aim(),
          pan: truth.panU - 130,
          tilt: truth.tiltU - 60,
        }),
      });
      if (!response.ok) throw new Error('could not seed the fake aim');
      await page.evaluate(() =>
        document.getElementById('conn').requestSubmit(),
      );
      await page.waitForFunction(
        () => !document.getElementById('limitsGo').disabled,
      );
      // The real strip panel/controller is sufficient for pose reconciliation;
      // sphere shortcut/focus behavior is exercised in sphere-reload-test.mjs.
      await page.evaluate(() => globalThis.testOpenStrips());
      await page.locator('.stripview').waitFor({ state: 'visible' });
      const before = room.truth().panU;
      let moves = 0;
      // Count only acknowledged fake moves. Both paths interrupt after actual
      // travel; the scanner may have one last, unmeasured four-unit step.
      await page.route('**/api/move', async (route) => {
        const response = await route.fetch();
        moves++;
        await route.fulfill({ response });
      });
      if (ending === 'error')
        await page.route('**/api/snapshot.jpg?profile=*', (route) =>
          moves >= 6
            ? route.fulfill({
                status: 503,
                json: { error: 'synthetic snapshot failure' },
              })
            : route.continue(),
        );
      await clickBtn(page, '.stripbar button', 'Start');
      if (ending === 'Stop') {
        for (let i = 0; i < 600 && moves < 6; i++)
          await page.waitForTimeout(50);
        check(moves >= 6, 'Q956 Stop: camera traveled before Stop');
        await clickBtn(page, '.stripbar button', 'Stop');
      }
      await page.waitForFunction(
        () => document.querySelector('.stripbar button').textContent !== 'Stop',
        null,
        { timeout: 30000 },
      );
      const note = await page.locator('.stripnote').textContent();
      check(
        ending === 'Stop'
          ? /stopped/i.test(note)
          : /failed.*synthetic snapshot failure/i.test(note),
        `Q956 ${ending}: expected scan ending (${note})`,
      );
      check(
        room.truth().panU < before - 12,
        `Q956 ${ending}: fake room confirms travel`,
      );
      await page.unroute('**/api/move');
      if (ending === 'error')
        await page.unroute('**/api/snapshot.jpg?profile=*');
      await page.keyboard.press('Escape');
      await verifyPose(ending);
    }
  }

  if (rows || reloadOnly) {
    // Use the real aim store and movement receipts with the synthetic room's
    // pictures. Interrupt the bottom-wall search after one observed tilt step.
    await withBridge(async ({ request }) => {
      if (room.truth().tiltU < 4) {
        // Even a previous scan that stopped at the bottom must leave this
        // independent test a full downward step in the fake room.
        await fetch(url + 'api/move', {
          method: 'POST',
          body: JSON.stringify({ dx: 0, dy: 4 }),
        });
      }
      const read = async () => (await request('/api/aim')).json();
      const seed = (pan) =>
        request('/api/aim', {
          method: 'POST',
          body: JSON.stringify({ pan, tilt: 30 }),
        });
      await seed(10);
      let saving = false,
        dropReply = true,
        steps = 0,
        release;
      const gate = new Promise((resolve) => (release = resolve));
      await page.route('**/api/aim', async (route) => {
        const req = route.request();
        if (req.method() === 'POST' && !saving) return route.abort();
        const r = await request('/api/aim', {
          method: req.method(),
          body: req.postData(),
        });
        if (req.method() === 'POST' && r.ok && dropReply) {
          dropReply = false;
          return route.abort();
        }
        return route.fulfill({ status: r.status, json: await r.json() });
      });
      await page.route('**/api/move', async (route) => {
        if (++steps > 1) {
          await gate;
          return route.abort();
        }
        const r = await request('/api/move', {
          method: 'POST',
          body: route.request().postData(),
        });
        await route.fetch(); // advance the fake room's camera for the next frame
        return route.fulfill({ status: r.status, json: await r.json() });
      });
      try {
        await page.reload();
        const ready = () =>
          page.waitForFunction(
            () => !document.getElementById('limitsGo').disabled,
          );
        await ready();
        await page.evaluate(() => globalThis.testOpenStrips());
        await page.getByRole('checkbox', { name: 'Rows', exact: true }).check();
        await clickBtn(page, '.stripbar button', 'Start');
        await page.waitForFunction(() =>
          document.getElementById('pose').textContent.includes('Tilt +26'),
        );
        check(
          (await read()).tilt === 30,
          'Q1018 confirmed tilt is pending when the page reloads',
        );
        await seed(20); // another writer changes pan before reconnect
        const lostReply = page.waitForEvent('requestfailed', {
          predicate: (req) =>
            !dropReply &&
            req.url().endsWith('/api/aim') &&
            req.method() === 'POST',
        });
        page.once('framenavigated', () => (saving = true));
        await page.reload();
        await ready();
        check(
          /Pan \+20 · Tilt \+26/.test(
            await page.locator('#pose').textContent(),
          ),
          'Q1018 reload combines the newer shared pan with the confirmed strip tilt',
        );
        await lostReply;
        const saved = await read();
        check(
          saved.pan === 20 &&
            saved.tilt === 26 &&
            saved.issued === 1 &&
            saved.openMoves.length === 0,
          'Q1018 the bridge settles the confirmed strip receipt exactly once',
        );
        await page.reload();
        await ready();
        check(
          /Pan \+20 · Tilt \+26/.test(
            await page.locator('#pose').textContent(),
          ),
          'Q1018 a lost save reply does not replay the tilt on the next reload',
        );
      } finally {
        release();
        await page.unroute('**/api/move');
        await page.unroute('**/api/aim');
      }
    });
  }
  check(
    blocked.length === 0,
    `no outside requests (${blocked.slice(0, 3).join(', ')})`,
  );
  check(
    errors.length === 0,
    `no page errors (${errors.slice(0, 2).join(' | ')})`,
  );
} catch (error) {
  console.error(error);
  throw error;
} finally {
  await browser.close();
  await room.close();
}
process.exit(fails.length ? 1 : 0);
