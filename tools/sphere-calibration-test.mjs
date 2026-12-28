// Offline integration checks for calibration, Sweep, and the SPH key.
// Run: node tools/sphere-calibration-test.mjs
import assert from 'node:assert/strict';
import { openApp, aimReady, nudgeRight } from './sphere-reload-test.mjs';
import { runSphereTests } from './sphere-test-runner.mjs';

const click = (page, id) => page.locator(id).evaluate((el) => el.click());
async function openView(page) {
  await click(page, '#keySphere');
  await page.locator('.sphereview:visible').waitFor();
}
async function room(page, { savedPan, pan = savedPan ?? 0, tilt = 0 } = {}) {
  const connect = await openApp(page, false, false);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
  await page.evaluate(
    async ({ savedPan, pan, tilt }) => {
      globalThis.probe.aimResponses = {
        A: {
          pan,
          tilt,
          panMin: -175,
          panMax: 175,
          tiltMin: -20,
          tiltMax: 20,
          fovH: 62,
          fovV: 37,
          tiltDegPerUnit: 0.62,
        },
      };
      const tile = document.createElement('canvas');
      const g = tile.getContext('2d');
      g.fillStyle = 'red';
      g.fillRect(0, 0, tile.width, tile.height);
      globalThis.probe.snapshotFrame = await new Promise((done) =>
        tile.toBlob(done),
      );
      if (savedPan !== undefined) {
        const { createSphere, keep } = await import('/sphere.js');
        const sphere = createSphere();
        const storage = keep(sphere);
        await storage.use('gm-sphere:' + location.origin + '/A');
        sphere.paint(tile, savedPan, 0, 62, 37);
        await storage.save();
        // Only the saved room and Find limits contribute pixels in this case.
        const fetch = window.fetch;
        window.fetch = (url, options) =>
          url.endsWith('/snapshot.jpg')
            ? Promise.resolve(
                Response.json(
                  { error: 'main snapshot unavailable' },
                  { status: 503 },
                ),
              )
            : fetch(url, options);
      }
    },
    { savedPan, pan, tilt },
  );
  await connect('A');
  await aimReady(page);
  await page.clock.fastForward(350);
  await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
  return connect;
}
async function panorama(page) {
  // Read the exact download Blob before it leaves the browser.
  return page
    .getByRole('button', { name: /^Save 360°: save the whole sphere/ })
    .evaluate(async (button) => {
      const click = HTMLAnchorElement.prototype.click;
      try {
        let exported;
        HTMLAnchorElement.prototype.click = function () {
          exported = fetch(this.href).then((r) => r.arrayBuffer());
        };
        await button.onclick();
        return Array.from(
          new Uint8Array(await crypto.subtle.digest('SHA-256', await exported)),
        );
      } finally {
        HTMLAnchorElement.prototype.click = click;
      }
    });
}
async function record(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve) => {
      const r = indexedDB.open('ghostjack-sphere', 1);
      r.onsuccess = () => resolve(r.result);
    });
    try {
      const stored = await new Promise((resolve) => {
        const r = db
          .transaction('spheres')
          .objectStore('spheres')
          .get('gm-sphere:' + location.origin + '/A');
        r.onsuccess = () => resolve(r.result);
      });
      return (
        stored && {
          revision: stored.revision,
          cells: stored.ages.filter(Boolean).length,
        }
      );
    } finally {
      db.close();
    }
  });
}
const startSweep = (page) =>
  page.getByRole('button', { name: /^Sweep:/ }).evaluate((b) => b.click());

await runSphereTests(
  [
    ...['cancel', 'frame failure'].map((ending) => [
      `Q942: ${ending} after provisional painting preserves the room on screen and on disk`,
      async (page) => {
        await room(page, { savedPan: 90 });
        const saved = await record(page);
        assert.ok(saved?.cells > 0);
        await openView(page);
        const original = await panorama(page);
        await page.evaluate(() => {
          globalThis.probe.holdMove = true;
          document.getElementById('limitsGo').click();
        });
        await page.waitForFunction(
          () => globalThis.probe.profiledSignals?.length,
        );
        for (let i = 0; i < 20; i++) {
          if (await page.evaluate(() => !!globalThis.probe.resumeMove)) break;
          await page.clock.fastForward(1300);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await page.waitForFunction(() => !!globalThis.probe.resumeMove);
        // An autosave of the provisional first frame would now be on disk.
        await page.clock.fastForward(11000);
        assert.equal(
          await page.locator('#limitsStop').evaluate((el) => el.hidden),
          false,
        );
        assert.notDeepEqual(await panorama(page), original);
        assert.deepEqual(await record(page), saved);
        if (ending === 'cancel') await click(page, '#limitsStop');
        else {
          await page.evaluate(() => {
            globalThis.probe.failProfiledFrom = 0;
            globalThis.probe.resumeMove();
          });
          await page.clock.fastForward(1300);
        }
        await page.waitForFunction(
          () => document.getElementById('limitsStop').hidden,
        );
        assert.deepEqual(await panorama(page), original);
        assert.deepEqual(await record(page), saved);
      },
    ]),
    ...['travel', 'paint'].map((failure) => [
      `Q944: Sweep stops on the first ${failure} failure without counting it`,
      async (page) => {
        await room(page, { pan: -174, tilt: -20 });
        await openView(page);
        await page.evaluate((failure) => {
          if (failure === 'travel') globalThis.probe.travelStatus = 429;
          else {
            const draw = CanvasRenderingContext2D.prototype.drawImage;
            CanvasRenderingContext2D.prototype.drawImage = function (...args) {
              if (this.canvas.width === 480 && args[0] instanceof ImageBitmap)
                throw new Error('unreadable pixels');
              return draw.apply(this, args);
            };
          }
        }, failure);
        await startSweep(page);
        await page.waitForFunction(
          () => globalThis.probe.travelRequests.length,
        );
        if (failure === 'paint') await page.clock.fastForward(2000);
        await page.waitForFunction(() =>
          /failed/i.test(document.querySelector('.spherenote').textContent),
        );
        const note = await page.locator('.spherenote').innerText();
        assert.match(
          note,
          failure === 'travel' ? /too many moves/ : /could not be painted/,
        );
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.travelRequests),
          [{ dx: -1, dy: 0, trackAim: true }],
        );
        if (failure === 'travel')
          assert.equal(
            await page.evaluate(() =>
              globalThis.probe.snapshotUrls.includes('profiled'),
            ),
            false,
          );
      },
    ]),
    [
      'Q944: uncertain travel stops Sweep and reports unknown position',
      async (page) => {
        await room(page, { pan: -174, tilt: -20 });
        await openView(page);
        await page.evaluate(() => (globalThis.probe.travelStatus = 503));
        const snapshots = await page.evaluate(() => globalThis.probe.snapshots);
        await startSweep(page);
        await page.waitForFunction(() =>
          document.body.textContent.includes(
            'Travel reply lost. Position unknown.',
          ),
        );
        const before = await page.evaluate(() => ({
          travels: globalThis.probe.travelRequests.length,
          moves: globalThis.probe.moves,
          snapshots: globalThis.probe.snapshots,
        }));
        assert.equal(before.travels, 1);
        assert.equal(before.moves, 0);
        assert.equal(before.snapshots, snapshots);
        await page.clock.fastForward(10000);
        assert.deepEqual(
          await page.evaluate(() => ({
            travels: globalThis.probe.travelRequests.length,
            moves: globalThis.probe.moves,
            snapshots: globalThis.probe.snapshots,
          })),
          before,
        );
      },
    ],
    [
      'Q946: Stop settles an accepted Sweep trip and ordinary pictures paint again',
      async (page) => {
        await room(page);
        await openView(page);
        await page.evaluate(() => (globalThis.probe.travelMs = 1500));
        await startSweep(page);
        await page.waitForFunction(
          () =>
            globalThis.probe.travelIds?.A &&
            /moving/.test(document.getElementById('pose').textContent),
        );
        await page
          .getByRole('button', { name: 'Stop the sweep' })
          .evaluate((el) => el.click());
        await page.clock.fastForward(1700);
        await page.waitForFunction(() => globalThis.probe.done?.length === 1);
        assert.doesNotMatch(await page.locator('#pose').innerText(), /moving/);
        assert.equal(
          await page.evaluate(() => globalThis.probe.travelRequests.length),
          1,
        );
        const before = await page.evaluate(() => globalThis.gjSpherePainted());
        await click(page, '#shot');
        await page.waitForFunction(
          (n) => globalThis.gjSpherePainted() > n,
          before,
        );
      },
    ],
    [
      "Q947: a range-only aim upgrade never publishes the previous bridge's lens",
      async (page) => {
        const connect = await room(page);
        await page.evaluate(() => {
          globalThis.probe.aimResponses.B = {
            pan: 0,
            tilt: 0,
            panMin: -50,
            panMax: 50,
            tiltMin: -10,
            tiltMax: 10,
          };
        });
        await connect('B');
        await aimReady(page);
        await page.clock.fastForward(1100);
        // A fresh read is read-only (Q1164); a user nudge supplies the write
        // that checks whether B inherited A's lens.
        assert.deepEqual(
          await page.evaluate(() =>
            globalThis.probe.aimPosts.filter(([bridge]) => bridge === 'B'),
          ),
          [],
        );
        await nudgeRight(page);
        await page.clock.runFor(1000);
        const posts = await page.evaluate(() =>
          globalThis.probe.aimPosts
            .filter(([bridge]) => bridge === 'B')
            .map(([, aim]) => aim),
        );
        assert.ok(posts.length);
        for (const aim of posts) {
          assert.equal(aim.pan, 10);
          assert.equal(aim.panMax, 50);
          for (const key of ['fovH', 'fovV', 'tiltDegPerUnit'])
            assert.equal(key in aim, false);
        }
      },
    ],
    [
      'Q948: SPH honors the last toggle during import and Escape closes the only view',
      async (page) => {
        await openApp(page, false, false);
        let release;
        const held = new Promise((resolve) => (release = resolve));
        let requested;
        const loading = new Promise((resolve) => (requested = resolve));
        await page.route('**/sphereView.js', async (route) => {
          requested();
          await held;
          await route.fallback();
        });
        await click(page, '#keySphere');
        await loading;
        await click(page, '#keySphere');
        release();
        await page.locator('.sphereview').waitFor({ state: 'attached' });
        assert.equal(await page.locator('.sphereview:visible').count(), 0);
        await openView(page);
        assert.equal(await page.locator('.sphereview').count(), 1);
        assert.equal(await page.locator('.spherecanvas').count(), 1);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('.sphereview:visible').count(), 0);
        assert.equal(
          await page.locator('#keySphere').getAttribute('aria-pressed'),
          'false',
        );
      },
    ],
    [
      'Q949: two WebGL failures leave SPH focused and never schedule a broken renderer',
      async (page) => {
        await openApp(page, false, false);
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.evaluate(() => {
          const add = EventTarget.prototype.addEventListener;
          globalThis.probe.placeListeners = 0;
          EventTarget.prototype.addEventListener = function (
            type,
            listener,
            options,
          ) {
            if (
              (this === window || this === window.visualViewport) &&
              (type === 'resize' || type === 'scroll') &&
              listener?.name === 'schedulePlace'
            )
              globalThis.probe.placeListeners++;
            return add.call(this, type, listener, options);
          };
          const get = HTMLCanvasElement.prototype.getContext;
          globalThis.probe.glAttempts = 0;
          HTMLCanvasElement.prototype.getContext = function (type, ...options) {
            if (type.includes('webgl')) {
              globalThis.probe.glAttempts++;
              return null;
            }
            return get.call(this, type, ...options);
          };
        });
        const listeners = await page.evaluate(
          () => globalThis.probe.placeListeners,
        );
        await page.locator('#keySphere').focus();
        for (let i = 0; i < 2; i++) {
          const before = await page.evaluate(() => globalThis.probe.glAttempts);
          await page.keyboard.press('Enter');
          await page.waitForFunction(
            (n) =>
              globalThis.probe.glAttempts > n &&
              document.activeElement.id === 'keySphere' &&
              document.getElementById('status').textContent.includes('WebGL'),
            before,
          );
          assert.equal(await page.locator('.sphereview:visible').count(), 0);
          assert.equal(
            await page.evaluate(() => globalThis.probe.placeListeners),
            listeners,
          );
          assert.equal(
            await page.locator('#keySphere').getAttribute('aria-pressed'),
            'false',
          );
          await page.clock.runFor(100);
        }
        assert.deepEqual(errors, []);
      },
    ],
    [
      'Q950: an idle view dims with age while the exported panorama stays at full brightness',
      async (page) => {
        await room(page);
        await page.evaluate(() => {
          const put = CanvasRenderingContext2D.prototype.putImageData;
          CanvasRenderingContext2D.prototype.putImageData = function (
            image,
            ...args
          ) {
            if (image.width === 512 && image.height === 256)
              globalThis.probe.dimAlpha = image.data[4 * (128 * 512 + 256) + 3];
            return put.call(this, image, ...args);
          };
        });
        await openView(page);
        assert.equal(await page.evaluate(() => globalThis.probe.dimAlpha), 0);
        const fresh = await panorama(page);
        await page.clock.fastForward(3 * 60 * 60 * 1000);
        await page.clock.runFor(32);
        assert.equal(await page.evaluate(() => globalThis.probe.dimAlpha), 150);
        assert.deepEqual(await panorama(page), fresh);
      },
    ],
    [
      'Q951: the spoken SPH label and O shortcut operate in numbered and named layouts',
      async (page) => {
        await openApp(page, false, false);
        for (const mode of ['numbers', 'names']) {
          await click(page, `input[name="keylabel"][value="${mode}"]`);
          const button = page.getByRole('button', {
            name: /^SPH\b.*photo sphere.*Key O$/,
          });
          assert.equal(await button.getAttribute('id'), 'keySphere');
          await button.focus();
          await page.keyboard.press('o');
          await page.locator('.sphereview:visible').waitFor();
          await page.keyboard.press('Escape');
          assert.equal(
            await page.evaluate(() => document.activeElement.id),
            'keySphere',
          );
        }
      },
    ],
  ],
  30000,
);
