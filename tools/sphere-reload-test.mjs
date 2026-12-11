// App-level cases for sphere-storage-test.mjs. Each case gets a fresh browser
// context. Serve the real page and answer its bridge calls with synthetic data.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

async function openApp(page) {
  const origin = new URL(page.url()).origin;
  await page.clock.install();
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (
      url.origin !== origin ||
      !/^\/[\w.-]+\.(?:html|css|js|ico)$/.test(url.pathname)
    )
      return route.abort();
    // The optional 3D scene also saves aim when it starts.
    if (url.pathname === '/scene.js') return route.abort();
    return route.fulfill({
      path: fileURLToPath(new URL('../web' + url.pathname, import.meta.url)),
    });
  });
  await page.goto(origin + '/index.html');
  await page.evaluate(async () => {
    const { createSphere, keep } = await import('/sphere.js');
    const key = (bridge) => 'gm-sphere:' + location.origin + '/' + bridge;
    const sphere = createSphere();
    const storage = keep(sphere);
    for (const [bridge, fovH] of [
      ['B', 80],
      ['A', 50],
    ]) {
      await storage.use(key(bridge));
      sphere.painted = 1;
      sphere.ages.fill(17);
      sphere.calib = { fovH, fovV: 40, tiltDegPerUnit: 1 };
      await storage.save();
    }
    const canvas = document.createElement('canvas');
    canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height);
    const frame = await new Promise((resolve) => canvas.toBlob(resolve));
    const state = (globalThis.probe = {
      snapshots: 0,
      posts: [],
      holdSave() {
        const pack = sphere.pack;
        const gate = new Promise((resolve) => (state.release = resolve));
        sphere.pack = async () => {
          const record = await pack();
          await gate;
          return record;
        };
        state.saving = storage.save();
        sphere.pack = pack;
      },
      async storedCorner() {
        const restored = createSphere();
        await keep(restored).use(key('A'));
        return restored.ages[0];
      },
    });
    window.fetch = async (url, options) => {
      const [, bridge, , resource] = new URL(url).pathname.split('/');
      if (resource === 'snapshot.jpg') {
        state.snapshots++;
        return new Response(frame);
      }
      if (resource === 'aim') {
        if (options.method === 'POST')
          state.posts.push([bridge, JSON.parse(options.body).fovH]);
        else
          return Response.json({
            panMin: -100,
            panMax: 100,
            tiltMin: -20,
            tiltMax: 20,
          });
      }
      return Response.json(resource === 'voices' ? [] : { ok: true });
    };
  });
  const connect = (bridge) =>
    page.evaluate((name) => {
      document.getElementById('addr').value = location.origin + '/' + name;
      document.getElementById('conn').requestSubmit();
    }, bridge);
  await connect('A');
  await page.waitForFunction(
    () => globalThis.gjSpherePainted() > 1 && globalThis.probe.posts.length,
  );
  assert.deepEqual(await page.evaluate(() => globalThis.probe.posts), [
    ['A', 50],
  ]);
  await page.evaluate(() => globalThis.probe.holdSave());
  await connect('A');
  await page.waitForFunction(() => globalThis.gjSpherePainted() === 0);
  return connect;
}

async function releaseSave(page) {
  await page.evaluate(() => {
    globalThis.probe.release();
    return globalThis.probe.saving;
  });
}

export const reloadCases = [
  [
    'Snapshot during reload preserves the saved panorama',
    async (page) => {
      await openApp(page);
      const shot = page.locator('#shot');
      const disabled = await shot.isDisabled();
      await shot.evaluate((button) => button.click());
      // Give a frame painted on the empty canvas its full 4-second autosave window.
      if (!disabled)
        await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
      await page.clock.fastForward(4100);
      await releaseSave(page);
      await page.waitForFunction(
        () =>
          globalThis.gjSpherePainted() &&
          !document.getElementById('shot').disabled,
      );
      const result = await page.evaluate(async () => ({
        snapshots: globalThis.probe.snapshots,
        corner: await globalThis.probe.storedCorner(),
      }));
      assert.deepEqual(
        { disabled, ...result },
        { disabled: true, snapshots: 1, corner: 17 },
      );
      await shot.evaluate((button) => button.click());
      await page.waitForFunction(() => globalThis.gjSpherePainted() > 1);
    },
  ],
  [
    'superseded reload cannot enable Snapshot or post its lens to the selected bridge',
    async (page) => {
      const connect = await openApp(page);
      // Pause B inside unpack so A resumes while the canvas still has A's calibration.
      await page.evaluate(() => {
        const decode = window.createImageBitmap;
        window.createImageBitmap = async (...args) => {
          window.createImageBitmap = decode;
          await new Promise(
            (resolve) => (globalThis.probe.resumeDecode = resolve),
          );
          return decode(...args);
        };
      });
      await connect('B');
      await page.waitForFunction(
        () => globalThis.probe.resumeDecode !== undefined,
      );
      await releaseSave(page);
      // Let any aim POST scheduled by A run while B is still loading.
      await page.clock.fastForward(1000);
      const disabled = await page.locator('#shot').isDisabled();
      const pendingPosts = await page.evaluate(() => globalThis.probe.posts);
      await page.evaluate(() => globalThis.probe.resumeDecode());
      await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
      await page.clock.fastForward(1000);
      const posts = await page.evaluate(() => globalThis.probe.posts);
      assert.deepEqual(
        { disabled, pendingPosts, posts },
        {
          disabled: true,
          pendingPosts: [['A', 50]],
          posts: [
            ['A', 50],
            ['B', 80],
          ],
        },
      );
      assert.match(await page.locator('#limitsInfo').textContent(), /80°/);
      assert.equal(await page.locator('#shot').isEnabled(), true);
    },
  ],
];
