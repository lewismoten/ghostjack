// Q1027: offline synthetic images; no camera or bridge connection.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

const browser = await chromium.launch();
let result;
try {
  const page = await browser.newPage();
  await page.route('http://strip.test/**', async (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name) return route.fulfill({ contentType: 'text/html', body: '' });
    if (!['strips.js', 'limits.js'].includes(name)) return route.abort();
    return route.fulfill({
      contentType: 'text/javascript',
      body: await readFile(new URL(`../web/${name}`, import.meta.url)),
    });
  });
  await page.goto('http://strip.test/');
  result = await page.evaluate(async () => {
    const { analyze, refine, stripScan, compose } = await import('/strips.js');
    const w = 640,
      h = 360,
      stride = 24,
      travel = stride * 10;
    const scene = globalThis.document.createElement('canvas');
    scene.width = w + travel;
    scene.height = h;
    const ctx = scene.getContext('2d'),
      pixels = ctx.createImageData(scene.width, h);
    function gray(n) {
      const u = (Math.imul(n, 747796405) + 2891336453) >>> 0;
      const v = Math.imul(u ^ (u >>> ((u >>> 28) + 4)), 277803737);
      return 60 + (((v ^ (v >>> 22)) >>> 0) % 120);
    }
    for (let y = 0; y < h; y++)
      for (let x = 0; x < scene.width; x++) {
        // The central band's vertical stripes measure pan precisely but
        // provide no evidence for any vertical correction. Texture outside
        // the band gives the coarse matcher a unique two-dimensional match.
        const n = gray(x + (y >= 64 && y < 300 ? 0 : 343 * y));
        const i = (y * scene.width + x) * 4;
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = n;
        pixels.data[i + 3] = 255;
      }
    ctx.putImageData(pixels, 0, 0);
    ctx.fillStyle = '#ed2020';
    ctx.fillRect(0, 32, scene.width, 4);
    const first = analyze(
      await globalThis.createImageBitmap(scene, 0, 0, w, h),
    );
    const next = analyze(
      await globalThis.createImageBitmap(scene, stride, 0, w, h),
    );
    const forward = refine(first.full, next.full, w, h, stride, 0, 6, 4, 'x');
    const backward = refine(next.full, first.full, w, h, -stride, 0, 6, 4, 'x');
    first.bmp.close();
    next.bmp.close();

    // Mirror the ambiguity: horizontal stripes measure tilt, while pan is
    // unconstrained. Also retain real signed wobble on fully textured frames.
    const stripes = new Uint8Array(w * h),
      texture = new Uint8Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        stripes[y * w + x] = gray(y);
        texture[y * w + x] = gray(x + 343 * y);
      }
    function shifted(a, dx, dy) {
      const b = new Uint8Array(a.length);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++)
          if (x + dx >= 0 && x + dx < w && y + dy >= 0 && y + dy < h)
            b[y * w + x] = a[(y + dy) * w + x + dx];
      return b;
    }
    const tilt = refine(
      stripes,
      shifted(stripes, 0, 24),
      w,
      h,
      0,
      24,
      4,
      6,
      'y',
    );
    const wobble = [-2, 2].map((dy) =>
      refine(texture, shifted(texture, stride, dy), w, h, stride, 0, 6, 4, 'x'),
    );

    let x = 0;
    const scan = await stripScan(
      {
        snap: () => globalThis.createImageBitmap(scene, x, 0, w, h),
        step(dx) {
          x = Math.max(0, Math.min(travel, x + Math.sign(dx) * stride));
        },
        moved() {},
        pose: () => ({ pan: x, tilt: 0 }),
        cancelled: () => false,
        update() {},
        note() {},
      },
      { step: 10, waitMs: 0 },
    );
    const panorama = compose(scan.rows),
      data = panorama
        .getContext('2d')
        .getImageData(0, 0, panorama.width, h).data,
      line = [];
    let transparent = 0;
    for (let px = 0; px < panorama.width; px++) {
      let sum = 0,
        count = 0;
      for (let y = 0; y < h; y++) {
        const i = (y * panorama.width + px) * 4;
        if (data[i + 3] !== 255) transparent++;
        if (data[i] > 150 && data[i + 1] < 60 && data[i + 2] < 60) {
          sum += y;
          count++;
        }
      }
      if (count) line.push(sum / count);
    }
    const jpeg = await globalThis.createImageBitmap(
      await new Promise((resolve) =>
        panorama.toBlob(resolve, 'image/jpeg', 0.95),
      ),
    );
    const exported = globalThis.document.createElement('canvas');
    exported.width = jpeg.width;
    exported.height = jpeg.height;
    const eg = exported.getContext('2d');
    eg.drawImage(jpeg, 0, 0);
    jpeg.close();
    const bottom = eg.getImageData(0, h - 8, exported.width, 8).data;
    let darkestColumn = 255;
    for (let px = 0; px < exported.width; px++) {
      let sum = 0;
      for (let y = 0; y < 8; y++) sum += bottom[(y * exported.width + px) * 4];
      darkestColumn = Math.min(darkestColumn, sum / 8);
    }
    return {
      forward,
      backward,
      tilt,
      wobble,
      width: panorama.width,
      steps: scan.steps,
      lineColumns: line.length,
      bend: Math.max(...line) - Math.min(...line),
      transparent,
      darkestColumn,
    };
  });
} finally {
  await browser.close();
}

console.log('Q1027 synthetic measurements:', JSON.stringify(result));
await test('level forward pan retains horizontal shift with zero vertical correction', () => {
  assert.ok(Math.abs(result.forward.sx - 24) < 0.5);
  assert.equal(result.forward.sy, 0);
});
await test('level reverse pan retains horizontal shift with zero vertical correction', () => {
  assert.ok(Math.abs(result.backward.sx + 24) < 0.5);
  assert.equal(result.backward.sy, 0);
});
await test('tilt retains vertical shift with zero unsupported horizontal correction', () => {
  assert.ok(Math.abs(result.tilt.sy - 24) < 0.5);
  assert.equal(result.tilt.sx, 0);
});
await test('textured frames still measure real vertical wobble in both directions', () => {
  for (const [i, dy] of [-2, 2].entries()) {
    assert.ok(Math.abs(result.wobble[i].sx - 24) < 0.5);
    assert.ok(Math.abs(result.wobble[i].sy - dy) < 0.5);
  }
});
await test('complete level scan preserves coverage and a straight horizontal landmark', () => {
  assert.equal(result.steps, 8);
  assert.ok(Math.abs(result.width - 216) <= 1);
  assert.equal(result.lineColumns, result.width);
  assert.equal(result.bend, 0);
});
await test('complete level scan leaves no transparent edge pixels', () => {
  assert.equal(result.transparent, 0);
});
await test('JPEG export leaves no black edge on the level scan', () => {
  assert.ok(
    result.darkestColumn >= 50,
    `darkest column: ${result.darkestColumn}`,
  );
});
