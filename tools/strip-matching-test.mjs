// Offline regression for ambiguous 640 x 360 frames and uneven image shifts.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route('http://strip.test/**', async (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name) return route.fulfill({ contentType: 'text/html', body: '' });
    const files = {
      'limits.js': '../web/limits.js',
      'strips.js': '../web/strips.js',
      'sphere.js': '../web/sphere.js',
      'strip-seams.mjs': './strip-seams.mjs',
    };
    if (!Object.hasOwn(files, name)) return route.abort();
    let body = await readFile(new URL(files[name], import.meta.url), 'utf8');
    // Disable one production correction at a time, only in the offline replay.
    const disabled = new URL(route.request().url()).searchParams.get('disable');
    if (disabled) {
      const [before, after] =
        disabled === 'exposure'
          ? ['const gain = smooth(gains);', 'const gain = 1;']
          : ['PAD + Math.round(vy)', 'PAD'];
      assert.ok(body.includes(before), `missing ${disabled} correction`);
      body = body.replace(before, after);
    }
    return route.fulfill({ contentType: 'text/javascript', body });
  });
  await page.goto('http://strip.test/');
  const overhangs = await page.evaluate(async () => {
    const { compose } = await import('/strips.js');
    function row(ox, oy, width, color) {
      const c = globalThis.document.createElement('canvas');
      c.width = width;
      c.height = 128;
      const ctx = c.getContext('2d');
      ctx.fillStyle = color;
      ctx.fillRect(0, 14, width, 100);
      return { c, ox, oy, width, h: 100, pad: 14 };
    }
    return [100, 35].map((width) => {
      const c = compose([row(0, 0, 100, 'red'), row(20, 60, width, 'blue')]);
      const pixels = c
        .getContext('2d')
        .getImageData(0, 0, c.width, c.height).data;
      let wrong = 0;
      for (let y = 0; y < c.height; y++)
        for (let x = 0; x < c.width; x++) {
          const red = x < 100 && y < 100;
          const blue = x >= 20 && x < 20 + width && y >= 60;
          const i = (y * c.width + x) * 4;
          if (
            pixels[i + 3] !== (red || blue ? 255 : 0) ||
            (red && !blue && pixels[i] !== 255) ||
            (blue && !red && pixels[i + 2] !== 255)
          )
            wrong++;
        }
      const seam = (79 * c.width + 50) * 4;
      return { wrong, blended: pixels[seam] > 0 && pixels[seam + 2] > 0 };
    });
  });
  assert.deepEqual(overhangs, Array(2).fill({ wrong: 0, blended: true }));
  console.log(
    'PASS Q1031: offset and interrupted rows retain every singly covered pixel',
  );

  const controls = await page.evaluate(async () => {
    const { seamStats } = await import('/strip-seams.mjs');
    const c = globalThis.document.createElement('canvas');
    c.width = 640;
    c.height = 360;
    const g = c.getContext('2d');
    for (let x = 0; x < c.width; x += 32) {
      g.fillStyle = (x / 32) % 2 ? 'rgb(220 220 220)' : 'rgb(80 80 80)';
      g.fillRect(x, 0, 32, c.height);
    }
    g.fillStyle = '#141414';
    g.fillRect(0, 178, c.width, 5);
    const bands = seamStats(c);
    g.fillStyle = '#888';
    g.fillRect(164, 0, c.width - 164, c.height);
    return { bands, missing: seamStats(c) };
  });
  assert.equal(controls.bands.coverage, true);
  assert.equal(controls.bands.brightness, false);
  assert.equal(controls.missing.coverage, false);
  console.log(
    'PASS Q1032: seam checks reject brightness bands and a truncated equator',
  );

  async function replay({ pulse = false, ending = 'done', disable = '' } = {}) {
    return page.evaluate(
      async ({ pulse, ending, disable }) => {
        const { compose, stripScan, paintStrips } = await import(
          '/strips.js' + (disable ? '?disable=' + disable : '')
        );
        const { createSphere } = await import('/sphere.js');
        const { seamStats } = await import('/strip-seams.mjs');
        const w = 640,
          h = 360,
          stride = 24;
        const offsets = [0, 0, 0, 0, 0, 0, 0, 0, 3, 6, 3, 0, 0];
        const scene = globalThis.document.createElement('canvas');
        scene.width = w + 12 * stride;
        scene.height = h + Math.max(...offsets);
        const g = scene.getContext('2d');
        const img = g.createImageData(scene.width, scene.height);
        let seed = 37;
        const pitch = Math.ceil(scene.width / 8);
        const texture = Uint8Array.from(
          { length: pitch * Math.ceil(scene.height / 8) },
          () => {
            seed = (seed * 16807) % 2147483647;
            return 55 + (seed % 150);
          },
        );
        for (let y = 0; y < scene.height; y++)
          for (let x = 0; x < scene.width; x++) {
            const i = (y * scene.width + x) * 4;
            const gray =
              y >= 178 && y < 183
                ? 20
                : y > 305
                  ? 135
                  : texture[(y >> 3) * pitch + (x >> 3)];
            img.data[i] = img.data[i + 1] = img.data[i + 2] = gray;
            img.data[i + 3] = 255;
          }
        g.putImageData(img, 0, 0);
        const bright = globalThis.document.createElement('canvas');
        bright.width = scene.width;
        bright.height = scene.height;
        for (let i = 0; i < img.data.length; i += 4)
          img.data[i] = img.data[i + 1] = img.data[i + 2] = img.data[i] * 1.14;
        bright.getContext('2d').putImageData(img, 0, 0);
        const live = createSphere(),
          painted = new Map();
        const calib = { panDegPerUnit: 0.25, fovH: 62, fovV: 38 };
        let forward = 0,
          position = 0,
          rows = [],
          preview = 0,
          stopped = false,
          error;
        try {
          const result = await stripScan(
            {
              snap() {
                if (ending === 'failure' && position === 9)
                  throw new Error('synthetic snapshot failure');
                const raised = pulse ? position === 5 : position >= 5;
                return globalThis.createImageBitmap(
                  raised ? bright : scene,
                  position * stride,
                  offsets[position],
                  w,
                  h,
                );
              },
              step(dx) {
                if (dx > 0 && ++forward > 2)
                  position = Math.min(position + 1, 12);
              },
              cancelled: () => ending === 'Stop' && position >= 8,
              moved() {},
              pose: () => ({ pan: 0, tilt: 0 }),
              note() {},
              update(state) {
                rows = state.rows;
                paintStrips(rows, 10, painted, live, calib);
                if (!rows[0]?.finalized) preview = live.painted;
              },
            },
            { step: 10, waitMs: 0 },
          );
          stopped = result.cancelled;
        } catch (e) {
          error = e.message;
        }
        const final = createSphere();
        paintStrips(rows, 10, new Map(), final, calib);
        const rgba = (s) =>
          s.canvas
            .getContext('2d')
            .getImageData(0, 0, s.canvas.width, s.canvas.height).data;
        const a = rgba(live),
          b = rgba(final);
        const c = compose(rows);
        const patch = rows[0].strips.map(
          ({ x, w }) =>
            c.getContext('2d').getImageData(x + (w >> 1), h - 30, 1, 1).data[0],
        );
        return {
          patch,
          preview,
          paints: live.painted,
          identical: a.every((v, i) => v === b[i]),
          seams: seamStats(c),
          stopped,
          error,
        };
      },
      { pulse, ending, disable },
    );
  }
  const step = await replay(),
    pulse = await replay({ pulse: true });
  for (const scan of [step, pulse]) {
    assert.equal(scan.patch.length, 13, JSON.stringify(scan));
    assert.deepEqual(scan.patch.slice(0, 5), Array(5).fill(135));
    assert.ok(
      scan.patch.slice(8).every((v) => Math.abs(v - 135) <= 1),
      JSON.stringify(scan.patch),
    );
  }
  console.log(
    'PASS Q1029: sustained and one-frame exposure steps return to the row reference',
  );
  const stop = await replay({ ending: 'Stop' }),
    failure = await replay({ ending: 'failure' });
  assert.equal(step.error, undefined);
  assert.equal(stop.stopped, true);
  assert.match(failure.error, /synthetic snapshot failure/);
  for (const scan of [step, stop, failure]) {
    assert.ok(scan.preview > 0 && scan.preview < scan.paints);
    assert.equal(scan.paints, scan.patch.length);
    assert.equal(scan.identical, true);
  }
  console.log(
    'PASS Q1030: live and finalized sphere pixels match on completion, Stop and snapshot failure',
  );
  const noExposure = await replay({ disable: 'exposure' }),
    noVertical = await replay({ disable: 'vertical' });
  for (const scan of [step, noExposure, noVertical])
    assert.equal(scan.seams.coverage, true, JSON.stringify(scan.seams));
  assert.equal(
    step.seams.straight && step.seams.brightness,
    true,
    JSON.stringify(step.seams),
  );
  assert.equal(
    noExposure.seams.brightness,
    false,
    JSON.stringify(noExposure.seams),
  );
  assert.equal(noExposure.seams.straight, true);
  assert.equal(
    noVertical.seams.straight,
    false,
    JSON.stringify(noVertical.seams),
  );
  assert.equal(noVertical.seams.brightness, true);
  console.log(
    'PASS Q1032: disabling either correction fails its corresponding seam check',
  );
  const wobble = await page.evaluate(async () => {
    const { stripScan } = await import('/strips.js');
    // Q1026 replay: the slanted center band gives a displaced match the
    // same score as zero pan when the crop moves vertically by two pixels.
    const scene = globalThis.document.createElement('canvas');
    scene.width = 640 + 48;
    scene.height = 360 + 2;
    const ctx = scene.getContext('2d');
    const pixels = ctx.createImageData(scene.width, scene.height);
    function gray(n) {
      const u = (Math.imul(n, 747796405) + 2891336453) >>> 0;
      const v = Math.imul(u ^ (u >>> ((u >>> 28) + 4)), 277803737);
      return 60 + (((v ^ (v >>> 22)) >>> 0) % 120);
    }
    const stripe = [0, 17, 17, 0, -17, -17];
    for (let j = 0; j < scene.height; j++) {
      const y = j + 8;
      for (let x = 0; x < scene.width; x++) {
        let n = gray((x >> 2) + 343 * (y >> 2));
        if (y >= 64 && y < 315) {
          const t = 3 * x + y;
          const a = t >> 4;
          const f = (t % 16) / 16;
          n = Math.round((1 - f) * gray(a) + f * gray(a + 1) + stripe[y % 6]);
        }
        const i = (scene.width * j + x) * 4;
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = n;
        pixels.data[i + 3] = 255;
      }
    }
    ctx.putImageData(pixels, 0, 0);
    async function replay(startX) {
      let x = startX;
      let left = 0;
      const marked = [];
      try {
        await stripScan(
          {
            snap: () =>
              globalThis.createImageBitmap(scene, x, 2 * (left % 2), 640, 360),
            step(dx) {
              if (dx < 0) {
                left++;
                x = Math.max(0, x - 24);
              }
            },
            moved(dx) {
              if (dx < 0) marked.push(left);
            },
            pose: () => ({ pan: 0, tilt: 0 }),
            cancelled: () => false,
            update() {},
            note() {},
          },
          { step: 10, waitMs: 0 },
        );
      } catch (error) {
        throw new Error(
          `${left} left commands, ${marked.length} marked as movement: ${error.message}`,
          { cause: error },
        );
      }
      return { left, marked };
    }
    return { stationary: await replay(0), moving: await replay(48) };
  });
  assert.deepEqual(wobble.stationary, { left: 3, marked: [] });
  assert.deepEqual(wobble.moving, { left: 5, marked: [1, 2] });
  console.log('PASS Q1026: vertical wobble preserves wall and pan detection');
  const result = await page.evaluate(async () => {
    const { stripScan, refine, alignRows, compose } =
      await import('/strips.js');
    const canvas = globalThis.document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const g = canvas.getContext('2d');
    g.fillStyle = '#777';
    g.fillRect(0, 0, 640, 360);
    let moves = 0;
    let observed = 0;
    let error = '';
    try {
      await stripScan(
        {
          snap: () => globalThis.createImageBitmap(canvas),
          step: async () => moves++,
          moved: () => observed++,
          pose: () => ({ pan: 0, tilt: 0 }),
          cancelled: () => false,
          note: () => {},
          update: () => {},
        },
        { step: 4, waitMs: 0 },
      );
    } catch (e) {
      error = e.message;
    }
    const w = 160,
      h = 90;
    const a = new Uint8Array(w * h),
      b = new Uint8Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        a[y * w + x] = (x * 37 + y * 61 + x * y * 3) % 256;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w - 13; x++) b[y * w + x] = a[y * w + x + 13];
    // Full scan fixture: two reversal steps are swallowed, then uneven movement.
    const source = globalThis.document.createElement('canvas');
    source.width = 320;
    source.height = 90;
    const sg = source.getContext('2d');
    const pixels = sg.createImageData(320, 90);
    let seed = 17;
    for (let i = 0; i < pixels.data.length; i += 4) {
      seed = (seed * 16807) % 2147483647;
      pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = seed % 256;
      pixels.data[i + 3] = 255;
    }
    sg.putImageData(pixels, 0, 0);
    const frame = globalThis.document.createElement('canvas');
    frame.width = 160;
    frame.height = 90;
    let offset = 0,
      forward = 0;
    const increments = [0, 0, 8, 8, 8, 20, 8];
    const scan = await stripScan(
      {
        snap: async () => {
          frame
            .getContext('2d')
            .drawImage(source, offset, 0, 160, 90, 0, 0, 160, 90);
          return globalThis.createImageBitmap(frame);
        },
        step: async (dx) => {
          if (dx > 0) offset += increments[forward++] || 0;
        },
        moved: () => {},
        pose: () => ({ pan: 0, tilt: 0 }),
        cancelled: () => false,
        note: () => {},
        update: () => {},
      },
      { step: 4, waitMs: 0 },
    );
    let partial = [];
    offset = 0;
    forward = 0;
    let failure = '';
    try {
      await stripScan(
        {
          snap: async () => {
            if (offset >= 24) throw new Error('HTTP 503');
            frame
              .getContext('2d')
              .drawImage(source, offset, 0, 160, 90, 0, 0, 160, 90);
            return globalThis.createImageBitmap(frame);
          },
          step: async (dx) => {
            if (dx > 0) offset += increments[forward++] || 0;
          },
          moved: () => {},
          pose: () => ({ pan: 0, tilt: 0 }),
          cancelled: () => false,
          note: () => {},
          update: (state) => {
            partial = state.rows;
          },
        },
        { step: 4, waitMs: 0 },
      );
    } catch (e) {
      failure = e.message;
    }
    const partialWidth = partial[0]?.width || 0;
    const room = globalThis.document.createElement('canvas');
    room.width = 240;
    room.height = 600;
    const rg = room.getContext('2d'),
      roomPixels = rg.createImageData(room.width, room.height);
    for (let i = 0; i < roomPixels.data.length; i += 4) {
      seed = (seed * 16807) % 2147483647;
      roomPixels.data[i] =
        roomPixels.data[i + 1] =
        roomPixels.data[i + 2] =
          seed % 256;
      roomPixels.data[i + 3] = 255;
    }
    rg.putImageData(roomPixels, 0, 0);
    let px = 0,
      py = 180,
      tilt = 0,
      trips = 0,
      tripError = '',
      tripRows = [];
    try {
      await stripScan(
        {
          snap: async () => {
            frame
              .getContext('2d')
              .drawImage(room, px, py, 160, 90, 0, 0, 160, 90);
            return globalThis.createImageBitmap(frame);
          },
          step: async (dx, dy) => {
            px = Math.max(0, Math.min(32, px + Math.sign(dx) * 8));
            py = Math.max(60, Math.min(180, py - Math.sign(dy) * 15));
          },
          moved: (dx, dy) => {
            tilt += dy;
          },
          pose: () => ({ pan: 0, tilt }),
          travelBy: async () => {
            trips++;
            return false;
          },
          cancelled: () => false,
          note: () => {},
          update: (state) => {
            tripRows = state.rows;
          },
        },
        { step: 4, waitMs: 0, multi: true },
      );
    } catch (e) {
      tripError = e.message;
    }
    // Q962: run the entire multi-row pipeline, including climb, return trip,
    // anchor alignment and composition. Colored latitude bands distinguish rows.
    for (let y = 0; y < room.height; y++)
      for (let x = 0; x < room.width; x++) {
        const i = (y * room.width + x) * 4;
        const value = roomPixels.data[i];
        const channel = y < 120 ? 2 : y < 180 ? 1 : 0;
        for (let c = 0; c < 3; c++)
          roomPixels.data[i + c] =
            c === channel ? 140 + (value % 110) : value % 60;
      }
    rg.putImageData(roomPixels, 0, 0);
    // Only the final twelve pixels above y=60 contain the yellow landmark.
    rg.fillStyle = 'yellow';
    rg.fillRect(0, 48, room.width, 12);
    async function scanRows(topY, bottomY) {
      px = 0;
      py = bottomY;
      tilt = 0;
      let note;
      const result = await stripScan(
        {
          snap: async () => {
            frame
              .getContext('2d')
              .drawImage(room, px, py, 160, 90, 0, 0, 160, 90);
            return globalThis.createImageBitmap(frame);
          },
          step: async (dx, dy) => {
            px = Math.max(0, Math.min(48, px + Math.sign(dx) * 8));
            py = Math.max(topY, Math.min(bottomY, py - Math.sign(dy) * 15));
          },
          moved: (_dx, dy) => {
            tilt += dy;
          },
          pose: () => ({ pan: px / 2, tilt }),
          travelBy: async (dx) => {
            px = Math.max(0, px + dx * 2);
            return true;
          },
          cancelled: () => false,
          note: (t) => {
            note = t;
          },
          update: () => {},
        },
        { step: 4, waitMs: 0, multi: true },
      );
      return { ...result, note };
    }
    const multi = await scanRows(60, 180);
    // Both longer rooms use the production eight-row cap. One clips the
    // seventh climb to twelve pixels; the other still has room above row eight.
    const full = await scanRows(48, 420);
    const fullImage = compose(full.rows);
    const capped = await scanRows(48, 480);
    const panorama = compose(multi.rows);
    const multiPixels = [15, 90, panorama.height - 15].map((y) => [
      ...panorama.getContext('2d').getImageData(panorama.width / 2, y, 1, 1)
        .data,
    ]);
    // Large simulated units shorten the cap fixture; no camera is contacted.
    offset = 64;
    let capMoves = 0,
      capError = '';
    try {
      await stripScan(
        {
          snap: async () => {
            frame
              .getContext('2d')
              .drawImage(source, offset, 0, 160, 90, 0, 0, 160, 90);
            return globalThis.createImageBitmap(frame);
          },
          step: async () => {
            offset -= 8;
            capMoves++;
          },
          moved: () => {},
          pose: () => ({ pan: 0, tilt: 0 }),
          cancelled: () => false,
          note: () => {},
          update: () => {},
        },
        { step: 500, waitMs: 0 },
      );
    } catch (e) {
      capError = e.message;
    }
    // Q963: three complete, textured scan journeys. Each reaches a real row;
    // only the first confirms the right wall. The others must retain partial
    // strips and reject with different causes instead of claiming completion.
    const outcomes = {};
    for (const kind of ['wall', 'cap', 'imagery']) {
      let x = 0,
        sent = 0,
        confirmed = 0,
        rows = [],
        note = '',
        result = null,
        error = '';
      try {
        result = await stripScan(
          {
            snap: async () => {
              // Insufficient imagery is still textured, but jumps too far for
              // a reliable overlap after the first useful strip was collected.
              const crop = kind === 'imagery' && x >= 32 ? x + 80 : x;
              frame
                .getContext('2d')
                .drawImage(source, crop, 0, 160, 90, 0, 0, 160, 90);
              return globalThis.createImageBitmap(frame);
            },
            step: async (dx) => {
              sent++;
              x = Math.max(
                0,
                Math.min(kind === 'wall' ? 24 : 120, x + Math.sign(dx) * 8),
              );
            },
            moved: () => confirmed++,
            pose: () => ({ pan: x, tilt: 0 }),
            cancelled: () => false,
            note: (text) => {
              note = text;
            },
            update: (state) => {
              rows = state.rows;
            },
          },
          { step: 200, waitMs: 0 },
        );
      } catch (e) {
        error = e.message;
      }
      outcomes[kind] = {
        error,
        sent,
        confirmed,
        width: rows[0]?.width || 0,
        rows: rows.length,
        completed: result?.cancelled === false,
        note,
      };
    }
    const upper = new Uint8Array(a.length);
    for (let i = 0; i < upper.length; i++) {
      seed = (seed * 16807) % 2147483647;
      upper[i] = seed % 256;
    }
    const alignment = alignRows(
      { full: a, hi: a },
      { full: upper, hi: upper, w, h },
      -60,
    );
    const makeRow = (color, oy) => {
      const c = globalThis.document.createElement('canvas');
      c.width = 20;
      c.height = h;
      c.getContext('2d').fillStyle = color;
      c.getContext('2d').fillRect(0, 0, 20, h);
      return { c, width: 20, h, ox: 0, oy };
    };
    const combined = compose([
      makeRow('red', 0),
      makeRow('blue', alignment.sy),
    ]);
    const top = [...combined.getContext('2d').getImageData(10, 5, 1, 1).data];
    return {
      multi: {
        rows: multi.rows.map((r) => ({ oy: r.oy, width: r.width })),
        pixels: multiPixels,
        height: panorama.height,
        cancelled: multi.cancelled,
        partial: multi.partial,
        note: multi.note,
      },
      full: {
        rows: full.rows.length,
        height: fullImage.height,
        topPixel: [
          ...fullImage
            .getContext('2d')
            .getImageData(fullImage.width / 2, 5, 1, 1).data,
        ],
        partial: full.partial,
        note: full.note,
      },
      capped: {
        rows: capped.rows.length,
        partial: capped.partial,
        note: capped.note,
      },
      outcomes,
      moves,
      observed,
      error,
      alignment,
      top,
      failure,
      partialWidth,
      trips,
      tripError,
      capMoves,
      capError,
      rowCount: tripRows.length,
      width: scan.rows[0].width,
      shift: refine(a, b, w, h, 13, 0, 3, 1, 'x').sx,
    };
  });
  assert.equal(result.multi.rows.length, 3);
  assert.equal(result.multi.cancelled, false);
  assert.equal(result.multi.partial, false);
  assert.match(result.multi.note, /^Strip scan done\./);
  assert.equal(result.full.rows, 8);
  assert.ok(Math.abs(result.full.height - (90 + 6 * 60 + 12)) <= 3);
  assert.deepEqual(result.full.topPixel, [255, 255, 0, 255]);
  assert.equal(result.full.partial, false);
  assert.match(result.full.note, /^Strip scan done\./);
  assert.equal(result.capped.rows, 8);
  assert.equal(result.capped.partial, true);
  assert.match(result.capped.note, /partial.*8-row limit.*top wall/i);
  assert.ok(result.multi.rows.every((r) => r.width > 0));
  assert.ok(result.multi.rows[2].oy < result.multi.rows[1].oy);
  assert.ok(result.multi.rows[1].oy < result.multi.rows[0].oy);
  assert.ok(Math.abs(result.multi.height - 210) <= 3);
  for (const [i, channel] of [2, 1, 0].entries()) {
    const pixel = result.multi.pixels[i];
    assert.ok(pixel[channel] > 130 && pixel[3] === 255, `row ${i}: ${pixel}`);
    assert.ok(pixel.every((v, c) => c === channel || c === 3 || v < 70));
  }
  for (const outcome of Object.values(result.outcomes)) {
    assert.equal(outcome.rows, 1);
    assert.ok(outcome.width > 0, 'all outcomes retain collected strips');
    assert.ok(outcome.confirmed > 0, 'all fixtures observe actual motion');
  }
  assert.equal(result.outcomes.wall.completed, true);
  assert.equal(result.outcomes.wall.error, '');
  assert.equal(result.outcomes.wall.note, 'Strip scan done.');
  assert.equal(result.outcomes.cap.completed, false);
  assert.equal(result.outcomes.cap.sent, 12);
  assert.match(result.outcomes.cap.error, /Right wall.*safety limit.*partial/i);
  assert.equal(result.outcomes.imagery.completed, false);
  assert.match(
    result.outcomes.imagery.error,
    /Too little image detail.*partial/i,
  );
  assert.notEqual(result.outcomes.cap.error, result.outcomes.imagery.error);
  for (const kind of ['cap', 'imagery'])
    assert.doesNotMatch(result.outcomes[kind].note, /done/i);
  assert.equal(result.moves, 3);
  assert.equal(result.observed, 0);
  assert.match(result.error, /detail/i);
  assert.ok(Math.abs(result.shift - 13) < 0.5);
  assert.equal(result.width, 60);
  assert.match(result.failure, /503/);
  assert.ok(result.partialWidth > 0);
  assert.equal(result.trips, 1);
  assert.match(result.tripError, /next row/);
  assert.equal(result.rowCount, 1);
  assert.equal(result.capMoves, 3);
  assert.match(result.capError, /safety limit/);
  assert.equal(result.alignment.guess, true);
  assert.equal(result.alignment.sy, -60);
  assert.ok(result.top[2] > 200);
  console.log(
    'PASS: blank frames stop after three inconclusive moves without recording motion',
  );
  console.log('PASS: the uneven scan spans 60 pixels');
  console.log('PASS: unrelated rows use the signed upper-row fallback');
  console.log('PASS: a failed snapshot preserves a finalized partial row');
  console.log('PASS: a refused trip prevents the second row from starting');
  console.log(
    'PASS Q962: full multi-row scan keeps blue, green, red in vertical order',
  );
  console.log('PASS Q1017: the final 12-pixel climb adds the yellow band');
  console.log(
    'PASS Q1019: eight rows distinguish top-wall and capped coverage',
  );
  console.log('PASS Q963: textured scan confirms a wall and completes');
  console.log(
    'PASS Q963: textured scan reaches the step cap and retains partial strips',
  );
  console.log(
    'PASS Q963: textured scan loses reliable imagery and retains partial strips',
  );
} finally {
  await browser.close();
}
