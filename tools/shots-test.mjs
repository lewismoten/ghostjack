// Saved-shot browser regressions against the real bridge. Each case uses two
// independent browser contexts and a throwaway config; no camera is contacted.
// Run with the rest of the app cases: node tools/sphere-storage-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const shot = (name) => ({ name, pan: 0, tilt: 0, crop: null });
const token = 'offline-saved-shot-test';

async function withBridge(test) {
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
    await symlink(
      fileURLToPath(new URL('../web', import.meta.url)),
      join(home, 'web'),
      'dir',
    );
    await mkdir(config, { recursive: true });
    await writeFile(join(config, 'token'), token);
    await writeFile(file, JSON.stringify([shot('Original'), shot('Second')]));
    // The stub only supports shutdown: an unexpected camera call fails.
    const fake = join(home, 'camera.mjs');
    await writeFile(fake, 'export async function shutdown() {}\n');
    const portServer = createServer();
    portServer.listen(0, '127.0.0.1');
    await once(portServer, 'listening');
    const { port } = portServer.address();
    await new Promise((resolve) => portServer.close(resolve));
    bridge = spawn(process.execPath, [join(home, 'src', 'server.mjs')], {
      env: {
        ...process.env,
        HOME: home,
        HOST: '127.0.0.1',
        PORT: String(port),
        GJ_FAKE_CAMERA: fake,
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
      request,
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

async function openClient(page, base) {
  await page.clock.install();
  await page.route('**/scene.js', (route) => route.abort());
  // Shots, aim, authentication and static assets go to the real bridge.
  // Other API calls cannot reach the camera, including automatic snapshots.
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (/^\/api\/(shots(?:\/.*)?|aim|hello)$/.test(path))
      return route.fallback();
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
const ready = (page) =>
  page.waitForFunction(() => !document.getElementById('keySet').disabled);
async function edit(page, slot, name = null) {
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
