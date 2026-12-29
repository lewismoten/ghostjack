// Saved-shot browser regressions against the real bridge. Each case uses a
// throwaway configuration and a camera stand-in.
// Run with the rest of the app cases: node tools/sphere-storage-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const shot = (name) => ({ name, pan: 0, tilt: 0, crop: null });
const token = 'offline-saved-shot-test';

export async function withBridge(
  test,
  initialShots = [shot('Original'), shot('Second')],
  {
    cameraSource,
    mediaSource,
    shotsSource,
    shotsMode,
    aimSource,
    serverSource,
    observeBody = false,
    testPort = 0,
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), 'ghostjack-shots-'));
  const config = join(home, '.config', 'ghostjack');
  const file = join(config, 'shots.json');
  let bridge;
  try {
    // Keep the bridge's captures directory temporary too: its startup sweep
    // must never inspect or delete recordings from the working copy.
    await cp(new URL('../src', import.meta.url), join(home, 'src'), {
      recursive: true,
    });
    if (serverSource)
      await writeFile(join(home, 'src', 'server.mjs'), serverSource);
    if (observeBody) {
      const server = join(home, 'src', 'server.mjs');
      const source = await readFile(server, 'utf8');
      const marker = '    n += c.length;';
      assert.ok(source.includes(marker));
      await writeFile(
        server,
        source.replace(
          marker,
          "    writeFileSync(join(homedir(), 'body-progress'), req.url);\n" +
            marker,
        ),
      );
    }
    await symlink(
      fileURLToPath(new URL('../web', import.meta.url)),
      join(home, 'web'),
      'dir',
    );
    await mkdir(config, { recursive: true });
    await writeFile(join(config, 'token'), token);
    if (initialShots !== null)
      await writeFile(file, shotsSource ?? JSON.stringify(initialShots));
    if (shotsMode !== undefined) await chmod(file, shotsMode);
    if (aimSource !== undefined)
      await writeFile(join(config, 'aim.json'), aimSource);
    // Each test runs its own camera stand-in in the disposable bridge.
    const fake = join(home, 'camera.mjs');
    await writeFile(
      fake,
      cameraSource ??
        'export async function move() {}\nexport async function shutdown() {}\n',
    );
    if (mediaSource)
      await writeFile(join(home, 'src', 'media.mjs'), mediaSource);
    const portServer = createServer();
    portServer.listen(testPort, '127.0.0.1');
    await once(portServer, 'listening');
    const { port } = portServer.address();
    await new Promise((resolve) => portServer.close(resolve));
    bridge = spawn(process.execPath, [join(home, 'src', 'server.mjs')], {
      env: {
        ...process.env,
        HOME: home,
        TMPDIR: home,
        GJ_LOCK_PARENT: home,
        HOST: '127.0.0.1',
        PORT: String(port),
        GJ_FAKE_CAMERA: fake,
        GJ_CAPTURE_DIR: join(home, 'captures'),
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('bridge startup timed out')),
        3000,
      );
      const finish = (error) => {
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      bridge.once('error', finish);
      bridge.once('exit', () =>
        finish(new Error('bridge exited before startup')),
      );
      bridge.stdout.on('data', (data) => {
        if (data.toString().includes('bridge on')) finish();
      });
    });
    const base = `http://127.0.0.1:${port}`;
    const request = (path = '/api/shots', options = {}) =>
      fetch(base + path, {
        ...options,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...options.headers,
        },
      });
    await test({
      base,
      home,
      request,
      file,
      persisted: async () => JSON.parse(await readFile(file, 'utf8')),
    });
  } finally {
    if (bridge && bridge.exitCode === null && bridge.signalCode === null) {
      const exited = once(bridge, 'exit');
      bridge.kill('SIGTERM');
      await exited;
    }
    await rm(home, { recursive: true, force: true });
  }
}

async function openClient(
  page,
  base,
  withScene = false,
  observeTravel = false,
) {
  await page.clock.install();
  if (!withScene) await page.route('**/scene.js', (route) => route.abort());
  if (observeTravel)
    await page.route('**/scene.js', async (route) => {
      const source = await readFile(
        new URL('../web/scene.js', import.meta.url),
        'utf8',
      );
      const marker = '    travel(p, t, ms) {';
      assert.ok(source.includes(marker));
      await route.fulfill({
        contentType: 'text/javascript',
        body: source
          .replace(
            '  const api = {',
            '  globalThis.sceneReady = true;\n  globalThis.sceneTravels ??= [];\n  const api = {',
          )
          .replace(
            marker,
            marker + '\n      globalThis.sceneTravels.push([p, t, ms]);',
          ),
      });
    });
  // Shots, aim, authentication and static assets go to the real bridge.
  // Other API calls cannot reach the camera, including automatic snapshots.
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (/^\/api\/(shots(?:\/.*)?|aim|hello|snapshot-pose)$/.test(path))
      return route.fallback();
    if (path === '/api/status')
      return route.fulfill({ json: { night: 'auto', inNightVision: false } });
    if (path === '/api/snapshot.jpg')
      return route.fulfill({ status: 503, json: { error: 'no test camera' } });
    return route.fulfill({
      json: path === '/api/voices' ? [] : { ok: true, mode: 'auto' },
    });
  });
  await page.goto(base);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
  await page.evaluate(
    ([base, token]) => {
      document.getElementById('addr').value = base;
      document.getElementById('token').value = token;
      document.getElementById('conn').requestSubmit();
    },
    [base, token],
  );
}
// These synthetic frames stand in for a snapshot of the center. Use the
// disposable bridge's actual position and movement stamp at capture time.
async function centerFrameHeaders(request) {
  const stamp = await (await request('/api/snapshot-pose?pan=0&tilt=0')).json();
  return stamp ? { 'X-GJ-Snapshot-Pose': stamp } : {};
}
const ready = (page) =>
  page.waitForFunction(() => !document.getElementById('keySet').disabled);
async function submitEdit(page, slot, name) {
  await page.evaluate(
    ([slot, name]) => {
      document.getElementById('keySet').click();
      document.querySelector(`#keys [data-slot="${slot}"]`).click();
      if (name === null) document.getElementById('shotClear').click();
      else {
        document.getElementById('shotName').value = name;
        document.getElementById('shotForm').requestSubmit();
      }
    },
    [slot, name],
  );
}

async function edit(page, slot, name = null) {
  await submitEdit(page, slot, name);
  await page.waitForFunction(
    ({ slot, name }) =>
      document
        .getElementById('status')
        .textContent.startsWith(
          name === null
            ? `Shot ${slot} cleared.`
            : `Shot ${slot} saved: ${name}.`,
        ),
    { slot, name },
  );
}

export const savedShotCases = [
  [
    'Q1204: a slot edit never writes a stale cached list over an unreadable or changed file',
    async () => {
      await withBridge(
        async ({ request, file, persisted }) => {
          const post = (path, value) =>
            request(path, { method: 'POST', body: JSON.stringify(value) });
          const loaded = await request();
          assert.equal(loaded.status, 200);
          assert.deepEqual(await loaded.json(), [shot('Cached A')]);

          // (a) Restored out of band, then unreadable: no read, no write.
          const restored = [shot('Restored A'), shot('Restored B')];
          const raw = Buffer.from(JSON.stringify(restored, null, 2) + '\n');
          await writeFile(file, raw);
          await chmod(file, 0o200);
          try {
            const read = await request();
            assert.equal(read.status, 503);
            const refused = await post('/api/shots/2', shot('Edited B'));
            assert.equal(refused.status, 503);
            assert.doesNotMatch(await refused.text(), /Cached A/);
          } finally {
            await chmod(file, 0o600);
          }
          assert.ok((await readFile(file)).equals(raw));

          // (b) Changed on disk again since the last successful read: the
          // edit merges into what is on disk now, not into a cached copy.
          const changed = [shot('Changed A'), null, shot('Changed C')];
          await writeFile(file, JSON.stringify(changed));
          const edit = await post('/api/shots/2', shot('Edited B'));
          assert.equal(edit.status, 200);
          const expected = [shot('Changed A'), shot('Edited B'), changed[2]];
          assert.deepEqual(await edit.json(), expected);
          assert.deepEqual(await persisted(), expected);

          // A later out-of-band change is merged too, not just the first edit.
          const later = [shot('Later A'), shot('Edited B'), shot('Later C')];
          await writeFile(file, JSON.stringify(later));
          const again = await post('/api/shots/3', shot('Edited C'));
          assert.equal(again.status, 200);
          later[2] = shot('Edited C');
          assert.deepEqual(await persisted(), later);
        },
        [shot('Cached A')],
      );
    },
  ],
  ...['read', 'slot edit', 'list replacement'].map((operation) => [
    `Q1178: a hot restore blocks the first ${operation} and preserves all ten slots`,
    async () => {
      await withBridge(async ({ request, file, persisted }) => {
        assert.equal((await (await request()).json()).length, 2);
        const ten = Array.from({ length: 10 }, (_, i) =>
          shot(`Restored ${i + 1}`),
        );
        const raw = Buffer.from(JSON.stringify(ten, null, 2) + '\n');
        await writeFile(file, raw);
        const post = (path, value) =>
          request(path, { method: 'POST', body: JSON.stringify(value) });
        const changed = shot('Edited');
        const response =
          operation === 'read'
            ? await request()
            : operation === 'slot edit'
              ? await post('/api/shots/2', changed)
              : await post('/api/shots', []);
        assert.deepEqual(
          [response.status, (await readFile(file)).equals(raw)],
          [409, true],
        );

        const repaired = ten.slice(0, 9);
        await writeFile(file, JSON.stringify(repaired));
        // The slot edit must see every repaired neighbor without an intervening GET.
        const edit = await post('/api/shots/2', changed);
        repaired[1] = changed;
        assert.equal(edit.status, 200);
        assert.deepEqual(await edit.json(), repaired);
        assert.deepEqual(await persisted(), repaired);
        assert.deepEqual(await (await request()).json(), repaired);
        assert.equal((await post('/api/shots', [])).status, 200);
        assert.deepEqual(await persisted(), []);
      });
    },
  ]),
  ...['same-address reconnect', 'reload', 'reload with a cached pan'].map(
    (path) => [
      `Q1179: ${path} recovers clamped travel before its acknowledgment arrives`,
      async (page) => {
        await withBridge(
          async ({ base, request }) => {
            const start = { pan: -300, tilt: 120 };
            const post = (path, value) =>
              request(path, { method: 'POST', body: JSON.stringify(value) });
            if (path === 'reload with a cached pan') {
              // Older aim records can omit an axis the page already knows.
              delete start.pan;
              await page.addInitScript(() => {
                const key = 'gm-aim:' + location.origin;
                if (!localStorage.getItem(key))
                  localStorage.setItem(
                    key,
                    JSON.stringify({ pan: -300, tilt: 0, trusted: true }),
                  );
              });
            }
            assert.equal((await post('/api/aim', start)).status, 200);
            await openClient(page, base);
            await ready(page);
            let holdTravel;
            const pending = new Promise((resolve) => (holdTravel = resolve));
            await page.route('**/api/travel', holdTravel);
            await page
              .locator('#keys [data-slot="1"]')
              .evaluate((key) => key.click());
            const route = await pending;
            const response = await route.fetch();
            assert.equal(response.status(), 200);
            const { dx, dy, travelId } = await response.json();
            assert.deepEqual([dx, dy], [480, -190]);

            if (path.startsWith('reload')) await page.reload();
            else {
              await page.locator('#jackOut').evaluate((b) => b.click());
              await page
                .locator('#conn')
                .evaluate((form) => form.requestSubmit());
            }
            await ready(page);
            const endpoint = 'Pan +180 · Tilt -70';
            const moving = endpoint + ' (estimated, moving)';
            assert.equal(await page.locator('#pose').textContent(), moving);
            const held = await (await request('/api/aim')).json();
            assert.deepEqual(
              [held.pan, held.tilt, held.openMoves],
              [180, -70, []],
            );
            await route.fulfill({ response });
            await page.clock.runFor(1000);
            assert.equal(await page.locator('#pose').textContent(), moving);
            // End only the disposable bridge's physical guard. Let the reconnected
            // page read the settled pose and run any delayed save.
            assert.equal(
              (await post('/api/travel/done', { travelId })).status,
              200,
            );
            while ((await (await request('/api/aim')).json()).trip)
              await new Promise((resolve) => setTimeout(resolve, 50));
            await page.clock.fastForward(60000);
            await page.waitForFunction(
              () =>
                !document.getElementById('pose').textContent.includes('moving'),
            );
            await page.clock.runFor(1000);
            assert.equal(
              await page.locator('#pose').textContent(),
              endpoint + ' (estimated)',
            );
            const shared = await (await request('/api/aim')).json();
            assert.deepEqual(
              [shared.pan, shared.tilt, shared.openMoves],
              [180, -70, []],
            );
          },
          [{ ...shot('Far corner'), pan: 300, tilt: -120 }],
        );
      },
    ],
  ),
  [
    'Q1164: fresh page reads absolute aim without limits or startup writes',
    async (page) => {
      await withBridge(
        async ({ base, home, request }) => {
          const moved = await request('/api/goto', {
            method: 'POST',
            body: JSON.stringify({ pan: 30, tilt: 0 }),
          });
          assert.equal(moved.status, 200);
          await moved.arrayBuffer();
          const before = await (await request('/api/aim')).json();
          assert.equal(before.pan, 30);
          assert.equal(before.panMax, undefined);
          let writes = 0;
          page.on('request', (r) => {
            if (
              new URL(r.url()).pathname === '/api/aim' &&
              r.method() === 'POST'
            )
              writes++;
          });
          // Hold the optional scene until after the pose is loaded, so its
          // later initial render must also stay read-only.
          let showScene;
          const sceneGate = new Promise((resolve) => {
            showScene = resolve;
          });
          await page.route('**/scene.js', async (route) => {
            await sceneGate;
            return route.fulfill({
              contentType: 'text/javascript',
              body: `export async function start() {
                globalThis.testSceneStarted = true;
                return { setPose() {}, setMoving() {}, arrive() {} };
              }`,
            });
          });
          await openClient(page, base, true);
          await ready(page);
          await page.waitForFunction(() =>
            document.getElementById('pose').textContent.includes('Pan +30'),
          );
          await page.clock.runFor(2000);
          showScene();
          await page.clock.runFor(1500);
          await page.waitForFunction(() => globalThis.testSceneStarted);
          await page.clock.runFor(1000);
          assert.equal(
            writes,
            0,
            'initial page and scene rendering are read-only',
          );
          assert.deepEqual(await (await request('/api/aim')).json(), before);
          assert.equal(await readFile(join(home, 'moves'), 'utf8'), '[30,0]');

          // A later page write based on this read cannot replace a newer API aim.
          let release;
          const gate = new Promise((resolve) => {
            release = resolve;
          });
          let intercepted;
          const held = new Promise((resolve) => {
            intercepted = resolve;
          });
          await page.route('**/api/aim', async (route) => {
            if (route.request().method() !== 'POST') return route.fallback();
            intercepted();
            await gate;
            return route.continue();
          });
          // A nudge's settlement is an ordinary write. (A re-center is an
          // explicit new origin that rebases over a competing write: Q1228.)
          await page
            .locator('.pad [data-dx="10"][data-dy="0"]')
            .evaluate((button) => button.click());
          await page.waitForFunction(() =>
            document.getElementById('pose').textContent.includes('Pan +40'),
          );
          await page.clock.runFor(900);
          await held;
          const newer = { ...before, pan: 60 };
          assert.equal(
            (
              await request('/api/aim', {
                method: 'POST',
                body: JSON.stringify(newer),
              })
            ).status,
            200,
          );
          const rebased = page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === '/api/aim' &&
              r.request().method() === 'POST' &&
              r.status() === 200,
          );
          let landed = false;
          rebased.then(() => (landed = true));
          release();
          // The conflict reply arrives in real time; its retry waits on the
          // paused clock.
          for (let i = 0; i < 40 && !landed; i++) {
            await page.clock.runFor(100);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          await rebased;
          // The nudge lands on top of the API's newer aim instead of replacing it.
          assert.match(await page.locator('#pose').textContent(), /^Pan \+70 /);
          const after = await (await request('/api/aim')).json();
          assert.deepEqual([after.pan, after.openMoves], [70, []]);
        },
        [],
        {
          cameraSource: `
          import { appendFileSync } from 'node:fs';
          export async function move(dx, dy) { appendFileSync(new URL('./moves', import.meta.url), JSON.stringify([dx, dy])); }
          export async function snapshot() { return Buffer.from('synthetic'); }
          export async function shutdown() {}
        `,
          mediaSource: `
          export { parseCrop } from '../web/saved-shots.js';
          export const clampWidth = () => 1280;
          export const waitSettled = async () => true;
          export const reshapeJpeg = async (jpg) => jpg;
          export const children = new Set();
          export async function cleanup() {}
        `,
        },
      );
    },
  ],
  ...[
    ['a primitive slot', '[42]'],
    ['ten empty slots', JSON.stringify(Array(10).fill(null))],
    ['4096 empty slots', JSON.stringify(Array(4096).fill(null))],
  ].map(([label, raw]) => [
    `Q1138: startup rejects ${label}, preserves bytes and accepts legacy repair`,
    async () => {
      await withBridge(
        async ({ request, file, persisted }) => {
          assert.equal((await request()).status, 503);
          for (const [path, body] of [
            ['/api/shots', [shot('Valid edit')]],
            ['/api/shots/2', shot('Valid edit')],
          ]) {
            const response = await request(path, {
              method: 'POST',
              body: JSON.stringify(body),
            });
            assert.equal(response.status, 503);
            assert.match((await response.json()).error, /Repair shots\.json/);
          }
          assert.equal(await readFile(file, 'utf8'), raw);
          // Legacy lists may omit crop and have fewer than nine slots.
          const legacy = [{ name: 'Legacy', pan: 5, tilt: 2 }];
          await writeFile(file, JSON.stringify(legacy));
          const recovered = await request();
          assert.equal(recovered.status, 200);
          assert.deepEqual(await recovered.json(), legacy);
          const response = await request('/api/shots/2', {
            method: 'POST',
            body: JSON.stringify(shot('Valid edit')),
          });
          assert.equal(response.status, 200);
          assert.deepEqual(await persisted(), [
            { ...legacy[0], crop: null },
            shot('Valid edit'),
          ]);
        },
        [],
        { shotsSource: raw },
      );
    },
  ]),
  [
    'Q1140: one unreadable file returns 503 on GET, list POST and slot POST until repaired',
    async () => {
      const owner = [shot('Owner view')];
      await withBridge(
        async ({ request, file }) => {
          const response = await request();
          assert.equal(response.status, 503);
          const message = (await response.json()).error;
          for (const [path, body] of [
            ['/api/shots', [shot('Changed')]],
            ['/api/shots/2', shot('Changed')],
          ]) {
            const blocked = await request(path, {
              method: 'POST',
              body: JSON.stringify(body),
            });
            assert.equal(blocked.status, 503);
            assert.equal((await blocked.json()).error, message);
          }
          await chmod(file, 0o600);
          assert.equal(await readFile(file, 'utf8'), JSON.stringify(owner));
          const recovered = await request();
          assert.equal(recovered.status, 200);
          assert.deepEqual(await recovered.json(), owner);
          assert.equal(
            (
              await request('/api/shots/2', {
                method: 'POST',
                body: JSON.stringify(shot('Changed')),
              })
            ).status,
            200,
          );
        },
        owner,
        { shotsMode: 0o000 },
      );
    },
  ],
  ...[
    ['Q1120', 'truncated', '[{"name":', shot('Second')],
    ['Q1134', 'zero-byte', '', null],
  ].map(([id, damage, shotsSource, previous]) => [
    `${id}: the first slot POST after ${damage}-file repair preserves recovered neighbors`,
    async () => {
      await withBridge(
        async ({ request, file, persisted }) => {
          assert.equal((await request()).status, 503);
          const recovered = [shot('One'), previous, shot('Three')];
          await writeFile(file, JSON.stringify(recovered));
          // No GET or retry wait between repairing the file and this slot edit.
          const response = await request('/api/shots/2', {
            method: 'POST',
            body: JSON.stringify(shot('Two')),
          });
          assert.equal(response.status, 200);
          const expected = [recovered[0], shot('Two'), recovered[2]];
          assert.deepEqual(await response.json(), expected);
          assert.deepEqual(await persisted(), expected);
        },
        [],
        {
          shotsSource,
          // Keep background recovery dormant: only the first POST can reload.
          cameraSource: `
          export async function shutdown() {}
          const timeout = globalThis.setTimeout;
          globalThis.setTimeout = (callback, delay, ...args) =>
            timeout(callback, callback.name === 'loadShots' ? 60000 : delay, ...args);
        `,
        },
      );
    },
  ]),
  [
    'Q1136: a missing file during repair keeps shots unavailable until restored',
    async () => {
      await withBridge(
        async ({ request, file, persisted }) => {
          assert.equal((await request()).status, 503);
          await rename(file, file + '.broken');
          assert.equal((await request()).status, 503);
          const edit = { method: 'POST', body: JSON.stringify(shot('Two')) };
          assert.equal((await request('/api/shots/2', edit)).status, 503);
          await assert.rejects(readFile(file), { code: 'ENOENT' });

          const owner = [shot('Owner')];
          await writeFile(file, JSON.stringify(owner));
          const restored = await request();
          assert.equal(restored.status, 200);
          assert.deepEqual(await restored.json(), owner);
          const saved = await request('/api/shots/2', edit);
          assert.equal(saved.status, 200);
          const expected = [...owner, shot('Two')];
          assert.deepEqual(await saved.json(), expected);
          assert.deepEqual(await persisted(), expected);
        },
        [],
        { shotsSource: '{' },
      );
    },
  ],
  [
    'Q1136: a missing file on first startup allows the first save',
    async () => {
      await withBridge(async ({ request, file, persisted }) => {
        const empty = await request();
        assert.equal(empty.status, 200);
        assert.deepEqual(await empty.json(), []);
        await assert.rejects(readFile(file), { code: 'ENOENT' });
        const saved = await request('/api/shots/1', {
          method: 'POST',
          body: JSON.stringify(shot('One')),
        });
        assert.equal(saved.status, 200);
        assert.deepEqual(await persisted(), [shot('One')]);
      }, null);
    },
  ],
  ...['reload', 'same-address form reconnect'].map((path) => [
    `Q1045: ${path} keeps transit frames out of all nine destination slots`,
    async (page) => {
      await page.addInitScript(() => {
        globalThis.slotWrites = [];
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith('gm-shotpics:'))
            globalThis.slotWrites.push(JSON.parse(value));
          return setItem.call(this, key, value);
        };
      });
      await withBridge(
        async ({ base, request }) => {
          assert.equal(
            (
              await request('/api/aim', {
                method: 'POST',
                body: JSON.stringify({ pan: -100, tilt: 0 }),
              })
            ).status,
            200,
          );
          await openClient(page, base);
          await ready(page);
          const frames = await page.evaluate(async () => {
            const canvas = document.createElement('canvas');
            const context = canvas.getContext('2d');
            const frames = [];
            for (const color of ['red', 'blue']) {
              context.fillStyle = color;
              context.fillRect(0, 0, canvas.width, canvas.height);
              const blob = await new Promise((resolve) =>
                canvas.toBlob(resolve),
              );
              frames.push(Array.from(new Uint8Array(await blob.arrayBuffer())));
            }
            return frames;
          });
          let frame = frames[0],
            holdTransit = false,
            releaseTransit,
            held;
          let fullSnapshots = 0;
          const transitHeld = new Promise((resolve) => (held = resolve));
          await page.route('**/api/snapshot.jpg*', async (route) => {
            const captured = frame;
            const headers = await centerFrameHeaders(request);
            if (!new URL(route.request().url()).searchParams.has('profile'))
              fullSnapshots++;
            if (holdTransit) {
              holdTransit = false;
              await new Promise((resolve) => {
                releaseTransit = resolve;
                held();
              });
            }
            await route.fulfill({
              contentType: 'image/png',
              headers,
              body: Buffer.from(captured),
            });
          });
          await page.route('**/api/travel', (route) => route.continue());
          const accepted = page.waitForResponse('**/api/travel');
          await page.locator('#keys [data-slot="1"]').press('1');
          const response = await accepted;
          assert.equal(response.status(), 200);
          const receipt = await response.json();
          await page.waitForFunction(() =>
            /Pan 0 .*moving/.test(document.getElementById('pose').textContent),
          );
          const active = (await (await request('/api/aim')).json()).trip;
          assert.equal(active.travelId, receipt.travelId);
          assert.ok(active.remainingMs > 0 && active.remainingMs <= receipt.ms);
          if (path === 'reload') await page.reload();
          else
            await page
              .locator('#conn')
              .evaluate((form) => form.requestSubmit());
          await page.waitForFunction(
            () => !document.getElementById('shot').disabled,
          );
          await page.clock.runFor(350);
          assert.match(await page.locator('#pose').textContent(), /moving/);
          assert.equal(await page.locator('.pad button:enabled').count(), 0);
          assert.equal(
            fullSnapshots,
            0,
            'startup must defer its destination frame',
          );
          const pictures = () =>
            page.evaluate(() =>
              JSON.parse(
                globalThis.testStoredPictures(
                  'gm-shotpics:' + location.origin,
                ) || '{}',
              ),
            );
          // An explicit transit snapshot may be displayed, but may not fill slots.
          await page.locator('#shot').evaluate((button) => button.onclick());
          assert.deepEqual(await pictures(), {});
          holdTransit = true;
          const lateTransit = page
            .locator('#shot')
            .evaluate((button) => button.onclick());
          await transitHeld;
          frame = frames[1];
          // Only the disposable bridge's synthetic move is shortened here.
          assert.equal(
            (
              await request('/api/travel/done', {
                method: 'POST',
                body: JSON.stringify({ travelId: receipt.travelId }),
              })
            ).status,
            200,
          );
          while ((await (await request('/api/aim')).json()).trip)
            await new Promise((resolve) => setTimeout(resolve, 50));
          await page.clock.runFor(receipt.ms + 1000);
          await page.waitForFunction(
            () =>
              !document.getElementById('pose').textContent.includes('moving'),
          );
          await page.clock.runFor(350);
          await page.waitForFunction(
            () =>
              Object.keys(
                JSON.parse(
                  globalThis.testStoredPictures(
                    'gm-shotpics:' + location.origin,
                  ) || '{}',
                ),
              ).length === 9,
          );
          releaseTransit();
          await lateTransit;
          await page.evaluate(() =>
            navigator.locks.request('gm-shotpics', () => {}),
          );
          assert.equal(Object.keys(await pictures()).length, 9);
          // Inspect every persisted version, so a transient bad write cannot be
          // hidden by the subsequent settled destination capture.
          const colors = await page.evaluate(async () => {
            const colors = [];
            for (const picture of globalThis.slotWrites) {
              if (!picture.u) continue;
              const image = new Image();
              image.src = picture.u;
              await image.decode();
              const canvas = document.createElement('canvas');
              const context = canvas.getContext('2d');
              context.drawImage(image, 0, 0, 1, 1);
              colors.push(Array.from(context.getImageData(0, 0, 1, 1).data));
            }
            return colors;
          });
          assert.ok(colors.length >= 9);
          for (const [red, green, blue, alpha] of colors)
            assert.ok(
              red < 10 && green < 10 && blue > 240 && alpha === 255,
              `destination stored transit pixels: ${red},${green},${blue},${alpha}`,
            );
        },
        Array.from({ length: 9 }, (_, index) =>
          shot(`Destination ${index + 1}`),
        ),
      );
    },
    15000,
  ]),
  ...['before', 'after'].map((order) => [
    `Q862: clamped travel acknowledgment ${order} Jack out preserves both accepted axes`,
    async (page) => {
      await withBridge(
        async ({ base, request }) => {
          const start = {
            pan: -300,
            tilt: 120,
            panMin: -360,
            panMax: 360,
            tiltMin: -150,
            tiltMax: 150,
          };
          assert.equal(
            (
              await request('/api/aim', {
                method: 'POST',
                body: JSON.stringify(start),
              })
            ).status,
            200,
          );
          // Q1184: observe the real scene while the owning connection is active.
          await page.addInitScript(() => (globalThis.sceneTravels = []));
          await openClient(page, base, order === 'before', order === 'before');
          if (order === 'before') {
            await page.clock.runFor(3001);
            await page.waitForFunction(() => globalThis.sceneReady);
          }
          await ready(page);
          let holdTravel;
          const pending = new Promise((resolve) => (holdTravel = resolve));
          await page.route('**/api/travel', holdTravel);
          await page.evaluate(() =>
            document.querySelector('#keys [data-slot="1"]').click(),
          );
          const route = await pending;
          const { attempt, ...movement } = route.request().postDataJSON();
          assert.match(attempt, /^[\w-]{1,64}$/);
          assert.deepEqual(movement, {
            dx: 600,
            dy: -240,
            trackAim: true,
          });
          const response = await route.fetch();
          const { dx, dy } = await response.json();
          assert.deepEqual([dx, dy], [480, -190]);
          const disconnect = () =>
            page.evaluate(() => document.getElementById('jackOut').click());
          if (order === 'after') await disconnect();
          await route.fulfill({ response });
          // Wait for the acknowledgment to change the estimate without assuming the result.
          await page.waitForFunction(
            () => localStorage.getItem('gm-pan') !== '-300',
          );
          if (order === 'before') {
            await page.waitForFunction(
              () => globalThis.sceneTravels.length === 1,
            );
            const [angle, tilt, duration] = await page.evaluate(
              () => globalThis.sceneTravels[0],
            );
            assert.equal(angle, (180 * 350) / 720);
            assert.equal(tilt, (-70 * 350) / 720);
            assert.equal(duration, (480 + 190 / 2) * 20 + 250);
            await disconnect();
          }
          assert.equal(
            await page.locator('#pose').textContent(),
            'Pan +180 · Tilt -70 (estimated)',
          );
          const cached = await page.evaluate(() =>
            JSON.parse(localStorage.getItem('gm-aim:' + location.origin)),
          );
          assert.deepEqual(
            [cached.pan, cached.tilt],
            [start.pan + dx, start.tilt + dy],
          );
        },
        [{ ...shot('Far corner'), pan: 300, tilt: -120 }],
      );
    },
  ]),
  [
    'Q865: an oversized shots file blocks reads and both writes until repaired',
    async (page) => {
      const ten = Array.from({ length: 10 }, (_, i) => shot(`Shot ${i + 1}`));
      await withBridge(async ({ base, request, persisted, file }) => {
        const original = await readFile(file);
        assert.equal((await request()).status, 503);
        for (const [path, body] of [
          ['/api/shots', []],
          ['/api/shots/2', shot('Changed')],
        ]) {
          assert.equal(
            (
              await request(path, {
                method: 'POST',
                body: JSON.stringify(body),
              })
            ).status,
            503,
          );
        }
        assert.deepEqual(await readFile(file), original);
        await openClient(page, base);
        await page.waitForFunction(
          () => !document.getElementById('shotsLoadStatus').hidden,
        );
        assert.match(
          await page.locator('#shotsLoadStatus').textContent(),
          /shots\.json/,
        );
        assert.ok(await page.locator('#keySet').isDisabled());
        const nine = ten.slice(0, 9);
        await writeFile(file, JSON.stringify(nine));
        // A slot write can be the first request to see the repaired file.
        assert.equal(
          (
            await request('/api/shots/2', {
              method: 'POST',
              body: JSON.stringify(shot('Changed')),
            })
          ).status,
          200,
        );
        nine[1] = shot('Changed');
        assert.deepEqual(await persisted(), nine);
        await page.clock.runFor(1000);
        await ready(page);
        assert.equal(
          await page.locator('#keys [data-slot="9"]').getAttribute('title'),
          '9: Shot 9',
        );
      }, ten);
    },
  ],
  ...['startup', 'hot restore'].map((when) => [
    `Q1184: the shots file byte limit preserves a full Unicode list at ${when}`,
    async () => {
      const limit = 16 * 1024;
      const nine = Array.from({ length: 9 }, () => ({
        ...shot('é'.repeat(24)),
        pan: 10000,
        tilt: -10000,
        crop: [0, 0, 1, 1],
      }));
      const json = JSON.stringify(nine, null, 2).replaceAll('é', '\\u00e9');
      const boundary = json + ' '.repeat(limit - Buffer.byteLength(json));
      const oversized = boundary + ' ';
      await withBridge(
        async ({ request, file }) => {
          if (when === 'hot restore') {
            assert.equal((await request()).status, 200);
            await writeFile(file, oversized);
          }
          for (const [path, options] of [
            ['/api/shots', {}],
            ['/api/shots', { method: 'POST', body: '[]' }],
            [
              '/api/shots/1',
              { method: 'POST', body: JSON.stringify(shot('Changed')) },
            ],
          ]) {
            const response = await request(path, options);
            assert.equal(response.status, when === 'startup' ? 503 : 409);
            assert.match((await response.json()).error, /file too large/);
            assert.equal(await readFile(file, 'utf8'), oversized);
          }
          await writeFile(file, boundary);
          assert.deepEqual(await (await request()).json(), nine);
        },
        when === 'startup' ? nine : [],
        {
          shotsSource: when === 'startup' ? oversized : undefined,
        },
      );
    },
  ]),
  ...['startup', 'hot restore'].map((when) => [
    `Q1208: a shots file over the byte limit asks for a size repair at ${when}`,
    async (page) => {
      // A valid empty list padded one byte past 16 KiB: only whitespace is
      // in excess, so slot-count advice could never repair it.
      const limit = 16 * 1024;
      const oversized = '[]' + ' '.repeat(limit - 1);
      assert.equal(Buffer.byteLength(oversized), limit + 1);
      const sizeHint = /compact it to 16 KiB or less/;
      const slotHint = /nine/;
      await withBridge(
        async ({ base, request, file }) => {
          await openClient(page, base);
          if (when === 'hot restore') {
            await ready(page);
            await writeFile(file, oversized);
            // A slot write is the first request to meet the oversized file.
            await submitEdit(page, 1, null);
            await page.waitForFunction(() =>
              /^Shot not saved/.test(
                document.getElementById('status').textContent,
              ),
            );
            const status = await page.locator('#status').textContent();
            assert.match(status, sizeHint);
            assert.doesNotMatch(status, slotHint);
            assert.equal((await request()).status, 409);
          } else assert.equal((await request()).status, 503);
          // The load (and its retries) explain the size problem too.
          await page.waitForFunction(() =>
            /Retrying/.test(
              document.getElementById('shotsLoadStatus').textContent,
            ),
          );
          const load = await page.locator('#shotsLoadStatus').textContent();
          assert.match(load, sizeHint);
          assert.doesNotMatch(load, slotHint);
          assert.ok(await page.locator('#keySet').isDisabled());
          assert.equal(await readFile(file, 'utf8'), oversized);
          // Compacting to the limit repairs it.
          await writeFile(file, '[]');
          await page.clock.runFor(31000);
          await ready(page);
          assert.equal(await page.locator('#shotsLoadStatus').isHidden(), true);
        },
        when === 'startup' ? [] : [shot('Original')],
        { shotsSource: when === 'startup' ? oversized : undefined },
      );
    },
  ]),
  [
    'Q1083/Q1125: an oversized or malformed shots file is preserved until repaired',
    async () => {
      const damaged = Array(10000).fill(null);
      damaged[0] = shot('x'.repeat(64000));
      damaged[1] = {};
      await withBridge(async ({ request, file }) => {
        // The whitespace-only excess isolates the byte limit from the schema.
        for (const raw of [
          JSON.stringify(damaged),
          ' '.repeat(64000) + '[]',
          '[{}]',
          JSON.stringify([shot('x'.repeat(25))]),
          // Q1125: one unusable crop value makes the whole list unusable.
          JSON.stringify([{ ...shot('Bad crop'), crop: [null, 0, 0.5, 0.5] }]),
        ]) {
          await writeFile(file, raw);
          assert.equal((await request()).status, 503);
          assert.equal(
            (
              await request('/api/shots/3', {
                method: 'POST',
                body: JSON.stringify(shot('Valid edit')),
              })
            ).status,
            503,
          );
          assert.equal(await readFile(file, 'utf8'), raw);
        }
        await writeFile(file, '[]');
        const empty = await request();
        assert.equal(empty.status, 200);
        assert.deepEqual(await empty.json(), []);
      }, damaged);
    },
  ],
  [
    'Q860/Q868: slot writes validate edits, serialize concurrent saves and preserve whole-list support',
    async () => {
      await withBridge(async ({ request, persisted }) => {
        const post = (path, body, headers) =>
          request(path, {
            method: 'POST',
            body: JSON.stringify(body),
            headers,
          });
        const original = await persisted();
        assert.equal(
          (
            await post('/api/shots/1', null, {
              Authorization: 'Bearer wrong-test-token',
            })
          ).status,
          401,
        );
        for (const slot of ['0', '10', '1.5', 'invalid'])
          assert.equal((await post(`/api/shots/${slot}`, null)).status, 400);
        for (const invalid of [
          {},
          shot(''),
          { ...shot('Bad'), pan: 10001 },
          { ...shot('Bad'), crop: [0, 0, 2, 1] },
        ])
          assert.equal((await post('/api/shots/1', invalid)).status, 400);
        assert.deepEqual(await persisted(), original);
        assert.deepEqual(await (await request()).json(), original);
        const responses = await Promise.all([
          post('/api/shots/1', shot('Renamed')),
          post('/api/shots/9', shot('Ninth')),
        ]);
        assert.deepEqual(
          responses.map((response) => response.status),
          [200, 200],
        );
        const expected = [
          shot('Renamed'),
          original[1],
          ...Array(6).fill(null),
          shot('Ninth'),
        ];
        assert.deepEqual(await (await request()).json(), expected);
        assert.deepEqual(await persisted(), expected);
        // Other API users can still explicitly replace the complete list.
        assert.equal(
          (await post('/api/shots', [shot('Replacement')])).status,
          200,
        );
        assert.deepEqual(await (await request()).json(), [shot('Replacement')]);
        assert.deepEqual(await persisted(), [shot('Replacement')]);
      });
    },
  ],
  [
    'Q875: an abandoned slot write is refused if it arrives, and an applied one is reported',
    async () => {
      await withBridge(async ({ request, persisted }) => {
        const post = (path, body) =>
          request(path, { method: 'POST', body: JSON.stringify(body) });
        const abandon = async (write) =>
          (await post('/api/shots/abandon', { write })).json();
        const original = await persisted();
        // An already abandoned id must not overwrite a later save.
        assert.deepEqual(await abandon('late-1'), { applied: false });
        assert.equal(
          (await post('/api/shots/1?write=good-1', shot('Confirmed'))).status,
          200,
        );
        const late = await post('/api/shots/1?write=late-1', shot('Late'));
        assert.equal(late.status, 409);
        const expected = [shot('Confirmed'), original[1]];
        assert.deepEqual(await persisted(), expected);
        // Applied first: abandoning only reports that it already happened.
        assert.equal(
          (await post('/api/shots/2?write=slow-1', shot('Slow'))).status,
          200,
        );
        assert.deepEqual(await abandon('slow-1'), { applied: true });
        assert.deepEqual(await persisted(), [shot('Confirmed'), shot('Slow')]);
        // Writes without an id keep working; malformed ids are refused.
        assert.equal((await post('/api/shots/2', shot('Plain'))).status, 200);
        assert.equal(
          (await post('/api/shots/2?write=bad%20id', shot('No'))).status,
          400,
        );
        assert.equal(
          (await post('/api/shots/abandon', { write: 'x'.repeat(65) })).status,
          400,
        );
        assert.deepEqual(await persisted(), [shot('Confirmed'), shot('Plain')]);
      });
    },
  ],
  [
    'Q1582: stamped slots require finite numeric coordinates, including at center',
    async () => {
      await withBridge(async ({ request, file, persisted }) => {
        const original = await readFile(file);
        const stamp = await (
          await request('/api/snapshot-pose?pan=0&tilt=0')
        ).json();
        assert.ok(stamp);
        // Both stamped routes are checked: the frame route current pages use
        // (Q1578) and the stamped plain route older pages still send.
        const save = (pan, tilt, route = '/api/shots/1') =>
          request(route + '?stamp=' + encodeURIComponent(stamp), {
            method: 'POST',
            body: JSON.stringify({ ...shot('Center'), pan, tilt }),
          });
        for (const route of ['/api/shots/1', '/api/shots/1/frame']) {
          for (const [pan, tilt] of [
            [null, null],
            ['', ''],
            [[], false],
            [0, false],
            ['0', 0],
            [0, undefined],
          ]) {
            assert.equal((await save(pan, tilt, route)).status, 400, route);
            assert.deepEqual(await readFile(file), original);
          }
          const mismatch = await save(10, 0, route);
          assert.equal(mismatch.status, 412, route);
          assert.equal((await mismatch.json()).reason, 'stale-frame');
          assert.deepEqual(await readFile(file), original);
        }
        assert.equal((await save(0, 0, '/api/shots/1/frame')).status, 200);
        assert.deepEqual((await persisted())[0], shot('Center'));
      });
    },
  ],
  ...[
    [
      'Q1197: abandoning a slot write during its partial body leaves shots.json unchanged',
      false,
    ],
    [
      'Q1583: a pose change during a partial stamped slot body leaves shots.json unchanged',
      true,
    ],
    [
      'Q1583: a pose change during a partial frame-route slot body leaves shots.json unchanged',
      true,
      '/frame',
    ],
  ].map(([name, stamped, suffix = '']) => [
    name,
    async () => {
      await withBridge(
        async ({ base, home, request, file }) => {
          const original = await readFile(file);
          let path = `/api/shots/1${suffix}?write=partial-body`;
          if (stamped) {
            const stamp = await (
              await request('/api/snapshot-pose?pan=0&tilt=0')
            ).json();
            assert.ok(stamp);
            path += '&stamp=' + encodeURIComponent(stamp);
          }
          const body = JSON.stringify(shot('Late partial write'));
          const upload = httpRequest(base + path, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
            },
          });
          const reply = once(upload, 'response');
          try {
            upload.write(body.slice(0, 10));
            // Observe a consumed chunk, so the handler has reached readBody.
            let started = false;
            for (let i = 0; i < 100; i++) {
              try {
                started =
                  (await readFile(join(home, 'body-progress'), 'utf8')) ===
                  path;
              } catch {
                /* the chunk has not been consumed yet */
              }
              if (started) break;
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert.ok(started, 'bridge did not start reading the partial body');
            if (stamped) {
              const moved = await request('/api/aim', {
                method: 'POST',
                body: JSON.stringify({ pan: 10, tilt: 0 }),
              });
              assert.equal(moved.status, 200);
              assert.equal((await moved.json()).pan, 10);
            } else {
              const abandoned = await request('/api/shots/abandon', {
                method: 'POST',
                body: JSON.stringify({ write: 'partial-body' }),
              });
              assert.equal(abandoned.status, 200);
              assert.deepEqual(await abandoned.json(), { applied: false });
            }
            upload.end(body.slice(10));
            const [response] = await reply;
            assert.equal(response.statusCode, stamped ? 412 : 409);
            let result = '';
            for await (const chunk of response) result += chunk;
            if (stamped) assert.equal(JSON.parse(result).reason, 'stale-frame');
            assert.deepEqual(await readFile(file), original);
          } finally {
            upload.destroy();
            await reply.catch(() => {});
          }
        },
        undefined,
        { observeBody: true },
      );
    },
  ]),
  [
    'Q1195: an abandoned write stays refused after 256 newer abandons',
    async () => {
      await withBridge(async ({ request, persisted }) => {
        const post = (path, body) =>
          request(path, { method: 'POST', body: JSON.stringify(body) });
        const abandon = async (write) =>
          (await post('/api/shots/abandon', { write })).json();
        const original = await persisted();
        assert.deepEqual(await abandon('fence-0'), { applied: false });
        for (let i = 1; i <= 256; i++)
          assert.deepEqual(await abandon(`fence-${i}`), { applied: false });
        const late = await post('/api/shots/1?write=fence-0', shot('Late'));
        assert.equal(late.status, 409);
        assert.deepEqual(await persisted(), original);
        // The applied record outlasts 256 newer tagged writes too (Q1196).
        assert.equal(
          (await post('/api/shots/2?write=applied-x', shot('Kept'))).status,
          200,
        );
        for (let i = 0; i < 256; i++)
          assert.equal(
            (await post(`/api/shots/3?write=more-${i}`, shot(`More ${i}`)))
              .status,
            200,
          );
        assert.deepEqual(await abandon('applied-x'), { applied: true });
      });
    },
  ],
  ...['same-address reconnect', 'reload'].map((path) => [
    `Q1194: a ${path} fences an unsettled save before a newer save to its slot`,
    async (page) => {
      await withBridge(async ({ base, request, persisted }) => {
        await openClient(page, base);
        await ready(page);
        // Hold the first slot 1 write: the bridge never sees its body yet.
        let stale, holding;
        const held = new Promise((resolve) => (holding = resolve));
        await page.route('**/api/shots/1?*', (route) => {
          if (stale) return route.fallback();
          const url = new URL(route.request().url());
          stale = { path: url.pathname + url.search };
          stale.body = route.request().postData();
          holding();
        });
        // The abandon call fails too, as it would on a bridge this slow.
        let offline = true;
        await page.route('**/api/shots/abandon', (route) =>
          offline ? route.abort() : route.fallback(),
        );
        await submitEdit(page, 1, 'Stale');
        await held;
        await page.clock.runFor(5500);
        await page.waitForFunction(() =>
          document.getElementById('status').textContent.includes('unconfirmed'),
        );
        offline = false;
        if (path === 'reload') await page.reload();
        else {
          await page.locator('#jackOut').evaluate((b) => b.click());
          await page.locator('#conn').evaluate((form) => form.requestSubmit());
        }
        await ready(page);
        await edit(page, 1, 'Newer');
        assert.equal((await persisted())[0].name, 'Newer');
        // The held body finally reaches the bridge.
        const late = await request(stale.path, {
          method: 'POST',
          body: stale.body,
        });
        assert.equal(late.status, 409);
        assert.equal((await persisted())[0].name, 'Newer');
        assert.deepEqual(
          await page.evaluate(() =>
            Object.keys(sessionStorage).filter((key) =>
              key.startsWith('gm-shotwrites:'),
            ),
          ),
          [],
        );
      });
    },
  ]),
  ...['saved', 'changed elsewhere'].map((outcome) => [
    `Q1196: a forgotten applied write is reported as ${outcome} from the readback`,
    async (page) => {
      await withBridge(async ({ base, request, persisted }) => {
        await openClient(page, base);
        await ready(page);
        let confirmSave;
        const committed = new Promise((resolve) => (confirmSave = resolve));
        await page.route('**/api/shots/1?*', async (route) => {
          confirmSave((await route.fetch()).status());
          // Commit on the bridge, then lose only the HTTP response.
        });
        // A restarted bridge no longer remembers the applied write id.
        await page.route('**/api/shots/abandon', (route) =>
          route.fulfill({ json: { applied: false } }),
        );
        await submitEdit(page, 1, 'Mine');
        assert.equal(await committed, 200);
        if (outcome === 'changed elsewhere')
          assert.equal(
            (
              await request('/api/shots/1', {
                method: 'POST',
                body: JSON.stringify(shot('Other client')),
              })
            ).status,
            200,
          );
        await page.clock.runFor(5500);
        await page.waitForFunction(() =>
          /^Shot 1 (saved|not saved|was changed)/.test(
            document.getElementById('status').textContent,
          ),
        );
        const status = await page.locator('#status').textContent();
        const expected = outcome === 'saved' ? 'Mine' : 'Other client';
        assert.equal(
          status,
          outcome === 'saved'
            ? 'Shot 1 saved: Mine.'
            : 'Shot 1 was changed by another write. Reloaded from the bridge.',
        );
        assert.equal((await persisted())[0].name, expected);
        assert.equal(
          await page.locator('#keys [data-slot="1"]').getAttribute('title'),
          `1: ${expected}`,
        );
      });
    },
  ]),
  [
    'Q980: a committed clear with a lost reply survives a queued save and offline readback',
    async (page) => {
      await withBridge(async ({ base, request, persisted }) => {
        await openClient(page, base);
        await ready(page);
        let confirmClear;
        const committed = new Promise((resolve) => (confirmClear = resolve));
        await page.route('**/api/shots/1?*', async (route) => {
          const reply = await route.fetch();
          confirmClear(reply.status());
          // The real bridge has written shots.json. Withhold its answer from
          // the page so the save can only settle through the timeout path.
        });
        let offline = true;
        await page.route('**/api/shots', (route) =>
          offline ? route.abort() : route.fallback(),
        );
        await submitEdit(page, 1, null);
        assert.equal(await committed, 200);
        assert.equal((await persisted())[0], null);
        await submitEdit(page, 2, 'After');
        await page.clock.runFor(5500);
        await page.waitForFunction(() =>
          document.getElementById('status').textContent.includes('unconfirmed'),
        );
        assert.equal((await persisted())[1].name, 'Second');
        assert.equal(
          await page.locator('#keys [data-slot="2"]').getAttribute('title'),
          '2: After',
        );
        offline = false;
        await page.clock.runFor(1100);
        await page.waitForFunction(() =>
          document
            .getElementById('status')
            .textContent.startsWith('Shot 2 saved:'),
        );
        const expected = [null, shot('After')];
        assert.deepEqual(await persisted(), expected);
        assert.deepEqual(await (await request()).json(), expected);
        assert.equal(
          await page.locator('#keys [data-slot="1"]').getAttribute('title'),
          '1: center (empty)',
        );
      });
    },
  ],
  ...['pose', 'name', 'clear', 'different slot', 'unchanged'].map((change) => [
    `Q989: a committed save with offline readback handles ${change === 'unchanged' ? 'an untouched normalized definition' : `a competing ${change} write`}`,
    async (page) => {
      await withBridge(
        async ({ base, request, persisted }) => {
          await openClient(page, base);
          await ready(page);
          await page
            .locator('input[name="keylabel"][value="pics"]')
            .evaluate((input) => input.click());
          const frame = await page.evaluate(() => {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 16;
            const g = canvas.getContext('2d');
            g.fillStyle = 'red';
            g.fillRect(0, 0, 16, 16);
            return canvas.toDataURL('image/png').split(',')[1];
          });
          await page.route('**/api/snapshot.jpg*', async (route) =>
            route.fulfill({
              contentType: 'image/png',
              headers: await centerFrameHeaders(request),
              body: Buffer.from(frame, 'base64'),
            }),
          );
          await page.locator('#shot').evaluate((button) => button.click());
          await page.waitForFunction(() =>
            document
              .getElementById('status')
              .textContent.includes('Snapshot taken'),
          );
          let confirmSave;
          const committed = new Promise((resolve) => (confirmSave = resolve));
          await page.route('**/api/shots/1/frame?*', async (route) => {
            const reply = await route.fetch();
            confirmSave(reply.status());
            // Commit on the actual bridge, then lose only the HTTP response.
          });
          let offline = true;
          await page.route('**/api/shots', (route) =>
            offline ? route.abort() : route.fallback(),
          );
          const name = change === 'unchanged' ? 'Mine:!' : 'Mine';
          await submitEdit(page, 1, name);
          assert.equal(await committed, 200);
          assert.deepEqual((await persisted())[0], shot('Mine'));
          await page.clock.runFor(5500);
          await page.waitForFunction(() =>
            document
              .getElementById('status')
              .textContent.includes('unconfirmed'),
          );
          const replacement =
            change === 'clear'
              ? null
              : { ...shot('Other client'), pan: change === 'name' ? 0 : 90 };
          const slot = change === 'different slot' ? 2 : 1;
          if (change !== 'unchanged')
            assert.equal(
              (
                await request(`/api/shots/${slot}`, {
                  method: 'POST',
                  body: JSON.stringify(replacement),
                })
              ).status,
              200,
            );
          // This API client shares no localStorage notification with the page.
          offline = false;
          await page.clock.runFor(1100);
          const superseded = slot === 1 && change !== 'unchanged';
          await page.waitForFunction(
            () =>
              !document
                .getElementById('status')
                .textContent.includes('unconfirmed'),
          );
          const status = await page.locator('#status').textContent();
          if (superseded) assert.match(status, /superseded/);
          else assert.equal(status, `Shot 1 saved: ${name}.`);
          const expected = superseded ? replacement : shot('Mine');
          assert.deepEqual((await persisted())[0], expected);
          assert.deepEqual((await (await request()).json())[0], expected);
          const key = page.locator('#keys [data-slot="1"]');
          assert.equal(
            await key.getAttribute('title'),
            `1: ${expected?.name ?? 'center (empty)'}`,
          );
          assert.equal(
            await key.getAttribute('aria-current'),
            superseded ? null : 'location',
          );
          const cached = await page.evaluate(() => ({
            pic: JSON.parse(
              globalThis.testStoredPictures('gm-shotpics:' + location.origin),
            )?.[1],
            edit: localStorage.getItem(
              'gm-shotedit:gm-shotpics:' + location.origin + ':1',
            ),
          }));
          if (superseded) {
            assert.equal(
              cached.pic,
              undefined,
              'stale frame published for the competing write',
            );
            assert.equal(
              cached.edit,
              null,
              'superseded save published a thumbnail edit',
            );
            assert.equal(
              await key.evaluate((button) => button.style.backgroundImage),
              '',
            );
          } else {
            await page.waitForFunction(
              () =>
                JSON.parse(
                  globalThis.testStoredPictures(
                    'gm-shotpics:' + location.origin,
                  ),
                )?.[1]?.u,
            );
            const picture = await page.evaluate(async () => {
              const entry = JSON.parse(
                globalThis.testStoredPictures('gm-shotpics:' + location.origin),
              )[1];
              const image = new Image();
              image.src = entry.u;
              await image.decode();
              const canvas = document.createElement('canvas');
              const g = canvas.getContext('2d');
              g.drawImage(image, 0, 0);
              return {
                pose: entry.pose,
                pixel: [...g.getImageData(0, 0, 1, 1).data],
              };
            });
            assert.equal(picture.pose, '0,0,');
            const [red, green, blue, alpha] = picture.pixel;
            assert.ok(red > 240 && green < 10 && blue < 10 && alpha === 255);
          }
        },
        [
          { ...shot('Original'), pan: 30 },
          { ...shot('Second'), pan: 60 },
        ],
      );
    },
  ]),
  [
    'Q991: reconnect fences a travel request that reaches the bridge after readback',
    async () => {
      await withBridge(async ({ request }) => {
        const post = (path, body) =>
          request(path, { method: 'POST', body: JSON.stringify(body) });
        const attempt = 'late-travel';
        const read = await post('/api/travel/reconcile', { attempt });
        assert.equal(read.status, 200);
        assert.deepEqual(await read.json(), {
          outcome: 'not-dispatched',
          receipt: null,
        });
        const late = await post('/api/travel', {
          attempt,
          dx: 30,
          dy: 0,
          trackAim: true,
        });
        assert.equal(late.status, 409);
        assert.deepEqual(
          (await (await request('/api/aim')).json()).openMoves,
          [],
        );
      });
    },
  ],
  ...[false, true].map((renamed) => [
    `Q990: an unrelated timeout readback during recall sees a ${renamed ? 'renamed' : 'matching'} destination`,
    async (page) => {
      const target = {
        ...shot('Window'),
        pan: 30,
        crop: [0.25, 0.25, 0.5, 0.5],
      };
      await withBridge(
        async ({ base, request }) => {
          await openClient(page, base);
          await ready(page);
          // Let the real abandon fence win for slot 2. Hold the receipt for
          // slot 1's accepted move until the page has reconciled that write.
          await page.route('**/api/shots/2?*', () => {});
          const write = page.waitForRequest('**/api/shots/2?*');
          await submitEdit(page, 2, 'Desk');
          await write;
          let receive;
          const travel = new Promise((resolve) => (receive = resolve));
          await page.route('**/api/travel', async (route) => {
            const response = await route.fetch();
            receive({ route, response });
          });
          await page.locator('#keys [data-slot="1"]').press('1');
          const { route, response } = await travel;
          assert.equal(response.status(), 200);
          if (renamed)
            assert.equal(
              (
                await request('/api/shots/1', {
                  method: 'POST',
                  body: JSON.stringify({ ...target, name: 'Door' }),
                })
              ).status,
              200,
            );
          await page.clock.runFor(5500);
          await page.waitForFunction(() =>
            document
              .getElementById('status')
              .textContent.startsWith('Shot 2 not saved:'),
          );
          assert.equal(
            await page.locator('#keys [data-slot="1"]').getAttribute('title'),
            renamed ? '1: Door' : '1: Window',
          );
          await route.fulfill({ response });
          await page.waitForFunction(() =>
            document.getElementById('pose').textContent.startsWith('Pan +30'),
          );
          await page.clock.runFor(3000);
          await page.waitForFunction(() =>
            document.getElementById('status').textContent.startsWith('There.'),
          );
          for (const selector of ['.at', '[aria-current="location"]'])
            assert.deepEqual(
              await page
                .locator('#keys ' + selector)
                .evaluateAll((keys) => keys.map((key) => key.dataset.slot)),
              renamed ? [] : ['1'],
            );
        },
        [target, shot('Second')],
      );
    },
  ]),
  [
    'Q868: two independent clients clear different slots without restoring either',
    async (page) => {
      await withBridge(async ({ base, request, persisted }) => {
        const otherContext = await page.context().browser().newContext();
        try {
          const other = await otherContext.newPage();
          await openClient(page, base);
          await ready(page);
          await openClient(other, base);
          await ready(other);
          // Both pages have the original two shots cached before either edit.
          for (const client of [page, other]) {
            assert.equal(
              await client
                .locator('#keys [data-slot="1"]')
                .getAttribute('title'),
              '1: Original',
            );
            assert.equal(
              await client
                .locator('#keys [data-slot="2"]')
                .getAttribute('title'),
              '2: Second',
            );
          }
          await edit(page, 1);
          assert.equal((await (await request()).json())[0], null);
          await edit(other, 2);
          assert.deepEqual((await (await request()).json()).slice(0, 2), [
            null,
            null,
          ]);
          assert.deepEqual((await persisted()).slice(0, 2), [null, null]);
        } finally {
          await otherContext.close();
        }
      });
    },
  ],
  [
    'Q860: a held retry cannot undo another client rename when saving elsewhere',
    async (page) => {
      await withBridge(async ({ base, request, persisted }) => {
        const otherContext = await page.context().browser().newContext();
        let release, retryTimeout;
        try {
          const other = await otherContext.newPage();
          await openClient(other, base);
          await ready(other);
          let reads = 0;
          let held;
          const pending = new Promise((resolve, reject) => {
            held = resolve;
            retryTimeout = setTimeout(
              () => reject(new Error('saved-shot retry never arrived')),
              3000,
            );
          });
          // The initial request runs before this promise is awaited.
          pending.catch(() => {});
          const gate = new Promise((resolve) => (release = resolve));
          await page.route('**/api/shots', async (route) => {
            if (route.request().method() !== 'GET') return route.fallback();
            if (++reads === 1)
              return route.fulfill({
                status: 503,
                json: { error: 'retry test' },
              });
            const response = await route.fetch();
            const body = await response.body();
            held();
            await gate;
            await route.fulfill({ response, body });
          });
          await openClient(page, base);
          await page.waitForFunction(
            () => !document.getElementById('shotsLoadStatus').hidden,
          );
          await page.clock.runFor(1100);
          await pending;
          clearTimeout(retryTimeout);
          await edit(other, 1, 'Other browser');
          assert.equal(
            (await (await request()).json())[0].name,
            'Other browser',
          );
          release();
          await ready(page);
          assert.match(
            await page.locator('#keys [data-slot="1"]').getAttribute('title'),
            /Original/,
          );
          await edit(page, 2, 'Mine');
          const expected = [shot('Other browser'), shot('Mine')];
          assert.deepEqual(
            (await (await request()).json()).slice(0, 2),
            expected,
          );
          assert.deepEqual((await persisted()).slice(0, 2), expected);
        } finally {
          clearTimeout(retryTimeout);
          release?.();
          await otherContext.close();
        }
      });
    },
  ],
];
