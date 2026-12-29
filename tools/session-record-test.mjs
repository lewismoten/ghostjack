// Offline regressions for question ownership and browser recording completion.
/* global document, window, probe, location */
import axe from 'axe-core';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openApp, playBlueVideo } from './sphere-reload-test.mjs';
import { runSphereTests } from './sphere-test-runner.mjs';

const owned = 'aaaaaaaaaaaa',
  other = 'bbbbbbbbbbbb';
const active = (id) => ({ id, status: 'recording', seconds: 12, max: 600 });
const button = (page, label) =>
  page.getByRole('button', { name: label, exact: true });

// Keep bridge state outside the page so an ordinary reload really drops all
// page memory while the encoder and its download URL survive.
async function recordFixture(page, failure) {
  await openApp(page, false, false);
  const bridge = {
    active: null,
    calls: [],
    files: new Set(),
    receipts: new Map(),
  };
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.split('/api/')[1];
    const json = (body, status = 200) => route.fulfill({ json: body, status });
    if (path === 'status') return json({ night: 'auto', inNightVision: false });
    if (!path.startsWith('record'))
      return json(path === 'voices' ? [] : { ok: true });
    const body = req.postDataJSON();
    bridge.calls.push([req.method(), path, body]);
    if (path === 'record/scoped/start') {
      if (bridge.active) return json({}, 409);
      if (failure !== 'offline' && failure !== '503') {
        bridge.active = owned;
        bridge.files.add(owned);
        bridge.receipts.set(body.attempt, owned);
      }
      if (failure === '503') return json({}, 503);
      if (failure === 'reload pending') {
        await new Promise((resolve) => (bridge.releaseReply = resolve));
      } else if (failure) return route.abort('failed');
      return json(active(owned), 202);
    }
    if (path === 'record/reconcile') {
      if (failure === 'offline' || bridge.unreachable)
        return route.abort('failed');
      const id = bridge.receipts.get(body.attempt);
      return json({ clip: id ? active(id) : null });
    }
    if (path === 'record')
      return json({ recording: bridge.active && active(bridge.active) });
    const stop = /^record\/([0-9a-f]{12})\/stop$/.exec(path);
    if (stop) {
      const id = stop[1];
      if (id === bridge.active) bridge.active = null;
      return json({ id });
    }
    const id = path.split('/')[1];
    if (id === bridge.active) return json({}, 409);
    if (!bridge.files.has(id)) return json({}, 404);
    if (bridge.failRead) return json({}, 503);
    if (req.method() === 'DELETE') {
      bridge.files.delete(id);
      return json({});
    }
    return route.fulfill({ contentType: 'video/mp4', body: id });
  });
  await page.evaluate(() => {
    localStorage.setItem('token', 'test');
    localStorage.setItem('bridge', location.origin + '/A');
  });
  await page.reload();
  await button(page, 'REC').waitFor();
  return bridge;
}
async function assertSaved(page, text) {
  await page
    .locator('#tapeList video[aria-label$=".mp4"]')
    .waitFor({ state: 'attached' });
  const clips = await page.evaluate(async () => {
    const { list } = await import('/tape.js');
    return Promise.all(
      (await list())
        .filter((v) => v.blob.type === 'video/mp4')
        .map((v) => v.blob.text()),
    );
  });
  assert.deepEqual(clips, [text]);
}
async function playTestVideo(page) {
  await page.clock.resume();
  await page.evaluate(() => {
    const video = document.querySelector('#video');
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext('2d');
    let n = 0;
    setInterval(() => {
      ctx.fillStyle = `rgb(${n++ % 255},80,30)`;
      ctx.fillRect(0, 0, 64, 64);
    }, 25);
    // Substitute only the video source. Live, REC, captureStream and
    // MediaRecorder all run through their production paths.
    Object.defineProperty(video, 'src', {
      set() {
        video.srcObject = canvas.captureStream(25);
      },
    });
    document.getElementById('live').click();
  });
  await page.waitForFunction(
    () => document.getElementById('video').currentTime > 0,
  );
}

async function connectedPage(page) {
  const connect = await openApp(page, false, false);
  await connect('A');
  await page.waitForFunction(() => localStorage.getItem('lastFrame'));
}

async function startCappedClip(page, statuses) {
  await connectedPage(page);
  await page.evaluate((statuses) => {
    const original = window.fetch;
    probe.clipCalls = [];
    window.fetch = async (url, opts) => {
      const path = new URL(url).pathname;
      if (!path.includes('/api/record')) return original(url, opts);
      if (path === '/A/api/record/scoped/start')
        return Response.json({ id: 'aaaaaaaaaaaa' }, { status: 202 });
      if (path === '/A/api/record')
        return Response.json({ recording: { id: 'bbbbbbbbbbbb' } });
      probe.clipCalls.push([opts.method ?? 'GET', path]);
      const status = statuses.shift() ?? 200;
      return status === 200
        ? new Response('synthetic clip')
        : Response.json({ error: `download ${status}` }, { status });
    };
  }, statuses);
  await page.locator('#rec').press('Enter');
  await page.waitForFunction(
    () => document.getElementById('rec').textContent === 'Stop REC',
  );
  await page.clock.fastForward(3000);
}

// A bridge clip whose download either stalls after 16 of a declared 2,048
// bytes or keeps trickling chunks on the page clock (review 8388996, #4).
async function slowClipFixture(page, body) {
  const connect = await openApp(page, false, false);
  await connect('A');
  await page.waitForFunction(() => localStorage.getItem('lastFrame'));
  await page.evaluate((body) => {
    const original = window.fetch;
    probe.clipCalls = [];
    probe.body = body;
    probe.startIds = [];
    probe.files = [];
    probe.canceledBodies = 0;
    probe.canceledChunks = [];
    let active = null;
    window.fetch = async (url, opts = {}) => {
      const path = new URL(url).pathname;
      if (!path.includes('/api/record')) return original(url, opts);
      if (path === '/A/api/record/scoped/start') {
        active = probe.startIds.length ? 'bbbbbbbbbbbb' : 'aaaaaaaaaaaa';
        probe.startIds.push(active);
        probe.files.push(active);
        return Response.json(
          { id: active, status: 'recording', seconds: 0, max: 600 },
          { status: 202 },
        );
      }
      if (path === '/A/api/record')
        return Response.json({
          max: 600,
          recording: active && { id: active, status: 'recording' },
        });
      if (path.endsWith('/stop')) {
        active = null;
        return Response.json({ id: 'aaaaaaaaaaaa', status: 'ready' });
      }
      probe.clipCalls.push([opts.method ?? 'GET', path]);
      if (opts.method === 'DELETE') {
        probe.files = probe.files.filter((id) => !path.endsWith(id));
        return Response.json({});
      }
      if (!probe.files.some((id) => path.endsWith(id)))
        return Response.json({ error: 'no such recording' }, { status: 404 });
      if (probe.body === '503' && probe.clipCalls.length === 1)
        return Response.json({ error: 'try again' }, { status: 503 });
      const enc = new TextEncoder();
      let sent = 0;
      const stream =
        probe.body === 'stall'
          ? new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(16));
              }, // and never closes
              cancel() {
                probe.canceledBodies++;
              },
            })
          : ['endless trickle', 'slow finite'].includes(probe.body)
            ? new ReadableStream({
                start(controller) {
                  this.timer = setInterval(() => {
                    if (probe.body === 'slow finite') {
                      controller.enqueue(new Uint8Array(1024));
                      if (++sent === 16) {
                        clearInterval(this.timer);
                        controller.close();
                      }
                    } else controller.enqueue(enc.encode('partial;'));
                  }, 20000);
                },
                cancel() {
                  clearInterval(this.timer);
                  probe.canceledBodies++;
                  probe.canceledChunks.push(sent);
                },
              })
            : probe.body === 'trickle'
              ? new ReadableStream({
                  // Eight chunks, 20 s apart: 160 s in all, each gap inside
                  // the inactivity bound.
                  async pull(controller) {
                    await new Promise((resolve) => setTimeout(resolve, 20000));
                    if (sent === 8) return controller.close();
                    controller.enqueue(enc.encode(`chunk${sent++};`));
                  },
                })
              : enc.encode('synthetic clip');
      return new Response(stream, {
        headers: {
          'Content-Type': 'video/mp4',
          ...(probe.body === 'slow finite'
            ? { 'Content-Length': '16384' }
            : {}),
          ...(probe.body === 'stall' ? { 'Content-Length': '2048' } : {}),
        },
      });
    };
  }, body);
  await button(page, 'REC').press('Enter');
  await button(page, 'Stop REC').waitFor();
  await button(page, 'Stop REC').press('Enter');
  await page.waitForFunction(() => probe.clipCalls.length === 1);
  return connect;
}
async function savedClips(page) {
  return page.evaluate(async () =>
    Promise.all(
      (await (await import('/tape.js')).list()).map((c) => c.blob.text()),
    ),
  );
}
const gets = (page) =>
  page.evaluate(
    () => probe.clipCalls.filter(([method]) => method === 'GET').length,
  );

async function checkRecoveryControls(page, selector) {
  await page.addScriptTag({ content: axe.source });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['dark', 'light']) {
      await page.evaluate((theme) => {
        if (document.documentElement.dataset.theme !== theme)
          document.getElementById('theme').click();
      }, theme);
      assert.deepEqual(
        await page.evaluate(
          async (selector) =>
            (await window.axe.run(selector)).violations.map((v) => v.id),
          selector,
        ),
        [],
      );
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      );
    }
  }
}

const journalIds = (page) =>
  page.evaluate(() =>
    JSON.parse(
      sessionStorage.getItem('gm-record:' + location.origin + '/A') || '[]',
    ).map(({ id }) => id),
  );

const cases = [
  [
    'Q1607 a canceled fallback download retains the clip until confirmation',
    async (page) => {
      // Fail after the add request succeeds but before the transaction commits.
      await page.addInitScript(() => {
        const proto = globalThis.IDBObjectStore.prototype;
        const add = proto.add;
        proto.add = function (...args) {
          const req = add.apply(this, args);
          if (this.transaction.db.name === 'ghostjack-tape')
            req.addEventListener('success', () => this.transaction.abort());
          return req;
        };
      });
      const b = await recordFixture(page);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Page.setDownloadBehavior', { behavior: 'deny' });
      await button(page, 'REC').press('Enter');
      b.failRead = true;
      await button(page, 'Stop REC').press('Enter');
      for (
        let i = 0;
        i < 15 && !(await button(page, 'Retry clip download').count());
        i++
      )
        await page.clock.runFor(1000);
      await button(page, 'Retry clip download').waitFor();
      assert.equal(b.files.has(owned), true);
      b.failRead = false;
      const denied = page.waitForEvent('download');
      await button(page, 'REC').press('Enter');
      assert.match(await (await denied).failure(), /canceled/i);
      assert.deepEqual(await journalIds(page), [owned]);
      assert.ok(!b.calls.some(([method]) => method === 'DELETE'));
      assert.deepEqual(await savedClips(page), []);
      assert.ok(b.files.has(owned));
      assert.match(await page.locator('#status').textContent(), /requested/i);
      await button(page, 'Retrieve clip').waitFor();
      await checkRecoveryControls(page, '#confirmRec');
      await page.reload();
      const confirm = button(page, 'Confirm downloaded file');
      await confirm.waitFor();
      await page.clock.runFor(9000);
      const reads = () =>
        b.calls.filter(([m, p]) => m === 'GET' && p.endsWith(owned)).length;
      assert.equal(reads(), 4);
      page.once('dialog', (dialog) => dialog.dismiss());
      await confirm.press('Enter');
      assert.deepEqual(await journalIds(page), [owned]);
      assert.ok(b.files.has(owned));
      // The operator retries, verifies the downloaded file and confirms it.
      const dir = await mkdtemp(join(tmpdir(), 'ghostjack-download-'));
      try {
        await cdp.send('Page.setDownloadBehavior', {
          behavior: 'allow',
          downloadPath: dir,
        });
        const offered = page.waitForEvent('download');
        await button(page, 'Retrieve clip').press('Enter');
        const file = await offered;
        assert.equal(await file.failure(), null);
        assert.equal(
          await readFile(join(dir, file.suggestedFilename()), 'utf8'),
          owned,
        );
        assert.ok(b.files.has(owned));
        assert.deepEqual(await journalIds(page), [owned]);
        let prompt;
        page.once('dialog', (dialog) => {
          prompt = dialog.message();
          return dialog.accept();
        });
        await confirm.press('Enter');
        await page.waitForFunction(
          () => !sessionStorage.getItem('gm-record:' + location.origin + '/A'),
        );
        await confirm.waitFor({ state: 'hidden' });
        assert.ok(prompt.includes(file.suggestedFilename()));
        assert.equal(b.files.size, 0);
        assert.deepEqual(await journalIds(page), []);
        assert.equal(b.calls.filter(([m]) => m === 'DELETE').length, 1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  ],
  [
    'Q1608 REC retrieves a clip completed during reload before starting another',
    async (page) => {
      const b = await recordFixture(page);
      await button(page, 'REC').press('Enter');
      await button(page, 'Stop REC').waitFor();
      b.active = null;
      await page.reload();
      await button(page, 'Retrieve clip').waitFor();
      const before = b.calls.length;
      await button(page, 'REC').press('Enter');
      await page.waitForFunction(
        () =>
          document.querySelector('#tapeList video') ||
          document.getElementById('rec').textContent === 'Stop REC',
      );
      const starts = () =>
        b.calls.filter(([, path]) => path === 'record/scoped/start').length;
      assert.equal(starts(), 1);
      assert.ok(
        b.calls
          .slice(before)
          .some(
            ([method, path]) => method === 'GET' && path === 'record/' + owned,
          ),
      );
      await assertSaved(page, owned);
      await button(page, 'REC').press('Enter');
      await button(page, 'Stop REC').waitFor();
      assert.equal(starts(), 2);
    },
  ],
  [
    'Q1609 a finite transfer over the deadline can be deferred for a new REC',
    async (page) => {
      await slowClipFixture(page, 'slow finite');
      for (let i = 0; i < 100 && !(await page.locator('#rec').isEnabled()); i++)
        await page.clock.runFor(10000);
      assert.equal(await gets(page), 3);
      const canceled = await page.evaluate(() => probe.canceledChunks);
      assert.equal(canceled.length, 3);
      assert.ok(canceled.every((chunks) => chunks >= 14 && chunks < 16));
      assert.deepEqual(await savedClips(page), []);
      const defer = button(page, 'Defer clip');
      assert.ok(await defer.isVisible());
      await checkRecoveryControls(page, '#deferRec');
      await defer.press('Enter');
      await button(page, 'REC').press('Enter');
      await button(page, 'Stop REC').waitFor();
      await page.clock.runFor(6000);
      assert.deepEqual(await page.evaluate(() => probe.startIds), [
        owned,
        other,
      ]);
      assert.equal(await gets(page), 3);
      assert.deepEqual(await journalIds(page), [owned, other]);
      assert.deepEqual(await page.evaluate(() => probe.files), [owned, other]);
      await page.evaluate(() => (probe.body = 'whole'));
      await button(page, 'Retrieve clip').press('Enter');
      await page.waitForFunction(() => probe.files.length === 1);
      assert.deepEqual(await savedClips(page), ['synthetic clip']);
      assert.deepEqual(await journalIds(page), [other]);
      assert.deepEqual(await page.evaluate(() => probe.files), [other]);
      assert.ok(await button(page, 'Stop REC').isEnabled());
    },
    30000,
  ],
  ...['REC', 'Retrieve clip'].map((action) => [
    `Q1610 terminal 404 through ${action} removes the old retry action`,
    async (page) => {
      await slowClipFixture(page, 'stall');
      await page.clock.runFor(100000);
      const retry = button(page, 'Retry clip download');
      await retry.waitFor();
      await page.evaluate(() => (probe.files = []));
      await button(page, action).press('Enter');
      await page.waitForFunction(() =>
        document
          .getElementById('status')
          .textContent.includes('no such recording'),
      );
      assert.deepEqual(await journalIds(page), []);
      assert.ok(await button(page, 'Retrieve clip').isHidden());
      assert.ok(await retry.isHidden());
      assert.deepEqual(await savedClips(page), []);
      assert.equal(await gets(page), 4);
    },
  ]),
  ...['stall', 'endless trickle'].map((body) => [
    `Q1604 ${body} releases REC and retains the completed clip for retry`,
    async (page) => {
      await slowClipFixture(page, body);
      assert.ok(await button(page, 'Stop REC').isDisabled());
      // Even a body that keeps supplying bytes has a total deadline. Three
      // bounded attempts must release the UI without saving partial bytes.
      for (let n = 0; n < 100 && !(await page.locator('#rec').isEnabled()); n++)
        await page.clock.runFor(10000);
      assert.ok(await button(page, 'REC').isEnabled());
      assert.deepEqual(await savedClips(page), []);
      assert.equal(await gets(page), 3);
      assert.deepEqual(
        await page.evaluate(() => ({
          starts: probe.startIds,
          files: probe.files,
          canceled: probe.canceledBodies,
          journal: JSON.parse(
            sessionStorage.getItem('gm-record:' + location.origin + '/A'),
          ).map(({ id }) => id),
        })),
        {
          starts: [owned],
          files: [owned],
          canceled: 3,
          journal: [owned],
        },
      );
      await page.clock.runFor(30000);
      assert.equal(await gets(page), 3); // polling cannot restart the loop
      await button(page, 'Retrieve clip').waitFor();
      await button(page, 'Retry clip download').waitFor();
      await page.evaluate(() => (probe.body = 'whole'));
      // REC must retry the pending clip instead of replacing its handle.
      await button(page, 'REC').press('Enter');
      await page.waitForFunction(() =>
        document.querySelector('#tapeList video'),
      );
      assert.deepEqual(await savedClips(page), ['synthetic clip']);
      assert.equal(await gets(page), 4);
      assert.deepEqual(await page.evaluate(() => probe.startIds), [owned]);
      await page.waitForFunction(() => probe.files.length === 0);
      assert.ok(await button(page, 'Retrieve clip').isHidden());
      assert.equal(await button(page, 'Retry clip download').count(), 0);
    },
    30000,
  ]),
  [
    'Q1604 one 503 retries the same clip once and leaves the next REC independent',
    async (page) => {
      await slowClipFixture(page, '503');
      assert.deepEqual(await savedClips(page), []);
      assert.deepEqual(await page.evaluate(() => probe.files), [owned]);
      await page.clock.runFor(1500);
      await page.waitForFunction(() =>
        document.querySelector('#tapeList video'),
      );
      assert.deepEqual(await savedClips(page), ['synthetic clip']);
      await page.waitForFunction(() => probe.files.length === 0);
      assert.deepEqual(
        await page.evaluate(() => probe.clipCalls),
        ['GET', 'GET', 'DELETE'].map((method) => [
          method,
          '/A/api/record/aaaaaaaaaaaa',
        ]),
      );
      assert.equal(
        await page.evaluate(() =>
          sessionStorage.getItem('gm-record:' + location.origin + '/A'),
        ),
        null,
      );
      await button(page, 'REC').press('Enter');
      await button(page, 'Stop REC').waitFor();
      await page.clock.runFor(6000);
      assert.deepEqual(await page.evaluate(() => probe.startIds), [
        owned,
        other,
      ]);
      assert.equal(await gets(page), 2);
      assert.ok(await button(page, 'Stop REC').isEnabled());
      await button(page, 'Stop REC').press('Enter');
      await page.waitForFunction(() => probe.files.length === 0);
      assert.deepEqual(await savedClips(page), [
        'synthetic clip',
        'synthetic clip',
      ]);
      assert.deepEqual(
        await page.evaluate(() => probe.clipCalls.slice(3)),
        ['GET', 'DELETE'].map((method) => [
          method,
          '/A/api/record/bbbbbbbbbbbb',
        ]),
      );
      assert.ok(await button(page, 'REC').isEnabled());
    },
  ],
  [
    '8388996-F4 a stalled clip body releases REC across same-address reconnection',
    async (page) => {
      const connect = await slowClipFixture(page, 'stall');
      assert.ok(await page.locator('#rec').isDisabled());
      // Jack in again to the same bridge while the body is held open.
      await connect('A');
      await page.waitForFunction(
        () => document.getElementById('hConn').textContent === 'JACKED IN',
      );
      assert.ok(await page.locator('#rec').isDisabled());
      // Three attempts of 30 s inactivity each, with 1 s and 2 s backoffs,
      // then the next status poll hands the clip to this connection.
      for (let n = 0; n < 25 && !(await page.locator('#rec').isEnabled()); n++)
        await page.clock.runFor(5000);
      assert.ok(await page.locator('#rec').isEnabled());
      assert.equal(await gets(page), 3);
      // The clip ID is kept: Retrieve collects it once the bridge answers.
      await page.evaluate(() => (probe.body = 'whole'));
      await button(page, 'Retrieve clip').press('Enter');
      await page.waitForFunction(() =>
        document.querySelector('#tapeList video'),
      );
      assert.deepEqual(await savedClips(page), ['synthetic clip']);
      assert.equal(await gets(page), 4);
      await page.waitForFunction(() =>
        probe.clipCalls.some(([method]) => method === 'DELETE'),
      );
      assert.ok(await button(page, 'Retrieve clip').isHidden());
    },
  ],
  [
    '8388996-F4 a long clip download that keeps making progress is not cut off',
    async (page) => {
      await slowClipFixture(page, 'trickle');
      for (
        let n = 0;
        n < 60 && !(await page.locator('#tapeList video').count());
        n++
      )
        await page.clock.runFor(5000);
      await page.waitForFunction(() =>
        document.querySelector('#tapeList video'),
      );
      assert.deepEqual(await savedClips(page), [
        Array.from({ length: 8 }, (_, i) => `chunk${i};`).join(''),
      ]);
      assert.equal(await gets(page), 1);
      assert.ok(await page.locator('#rec').isEnabled());
      assert.equal(
        await page.getByRole('button', { name: 'Retry clip download' }).count(),
        0,
      );
    },
  ],
  ...['active', 'ready', 'retry', 'unrelated'].map((state) => [
    `Q1097 reload with ${state} bridge clip`,
    async (page) => {
      const b = await recordFixture(page);
      if (state !== 'unrelated') {
        await page.locator('#rec').click();
        await button(page, 'Stop REC').waitFor();
      }
      if (state === 'unrelated') b.active = other;
      if (state === 'ready') b.active = null;
      if (state === 'retry') {
        b.active = other;
        b.failRead = true;
      }
      await page.reload();
      if (state === 'active') {
        await button(page, 'Stop REC').click();
        await assertSaved(page, owned);
        assert.equal(
          b.calls.filter(([, path]) => path === 'record/scoped/start').length,
          1,
        );
        assert.equal(b.active, null);
      } else if (state === 'ready' || state === 'retry') {
        await button(page, 'Retrieve clip').waitFor();
        b.failRead = false;
        await button(page, 'Retrieve clip').click();
        await assertSaved(page, owned);
        assert.equal(b.active, state === 'ready' ? null : other);
      } else {
        await page.locator('#rec').click();
        await page.waitForFunction(() =>
          document
            .getElementById('status')
            .textContent.includes('already recording'),
        );
        assert.equal(b.active, other);
      }
      assert.ok(
        !b.calls.some(
          ([, path, body]) => path.includes(other) || body?.id === other,
        ),
      );
    },
  ]),
  [
    'Q1097 a different bridge with the same active ID inherits no Stop or Retrieve',
    async (page) => {
      const b = await recordFixture(page);
      await button(page, 'REC').click();
      await button(page, 'Stop REC').waitFor();
      await page.evaluate(() =>
        localStorage.setItem('bridge', location.origin + '/B'),
      );
      await page.reload();
      await page.waitForFunction(
        () => document.getElementById('hConn').textContent === 'JACKED IN',
      );
      await page.clock.runFor(3100);
      assert.ok(await button(page, 'REC').isEnabled());
      assert.equal(b.calls.length, 1);
      assert.ok(await button(page, 'Retrieve clip').isHidden());
      await page.evaluate(() => {
        document.getElementById('addr').value = location.origin + '/A';
        document.getElementById('conn').requestSubmit();
      });
      await button(page, 'Stop REC').click();
      await assertSaved(page, owned);
    },
  ],
  [
    'Q1101 reload before the start acknowledgement recovers only the accepted attempt',
    async (page) => {
      const b = await recordFixture(page, 'reload pending');
      const sent = page.waitForRequest('**/api/record/scoped/start');
      await button(page, 'REC').click();
      await sent;
      await page.reload();
      await button(page, 'Stop REC').waitFor();
      b.releaseReply();
      await button(page, 'Stop REC').click();
      await assertSaved(page, owned);
      assert.equal(
        b.calls.filter(([, path]) => path === 'record/scoped/start').length,
        1,
      );
    },
  ],
  [
    'Q1098 automatically collects the original while a replacement is recording',
    async (page) => {
      const b = await recordFixture(page);
      await button(page, 'REC').click();
      await button(page, 'Stop REC').waitFor();
      b.active = other;
      await page.clock.runFor(3100);
      await assertSaved(page, owned);
      await page.waitForFunction(
        () =>
          !Object.keys(sessionStorage).some((k) => k.startsWith('gm-record:')),
      );
      assert.equal(b.active, other);
      assert.ok(
        !b.calls.some(
          ([, path]) => path.endsWith('/stop') || path.includes(other),
        ),
      );
      assert.equal(
        b.calls.filter(
          ([method, path]) => method === 'GET' && path.endsWith(owned),
        ).length,
        1,
      );
    },
  ],
  ...[
    'offline',
    '503',
    'accepted',
    'accepted while offline',
    'recovered after Stop',
  ].map((failure) => [
    `Q1101 real REC with ${failure} start response`,
    async (page) => {
      const b = await recordFixture(page, failure);
      b.unreachable =
        failure === 'accepted while offline' ||
        failure === 'recovered after Stop';
      await playTestVideo(page);
      await button(page, 'REC').click();
      await button(page, 'Stop REC').waitFor();
      const bridgeMode = failure === 'accepted';
      assert.match(
        await page.locator('#status').textContent(),
        bridgeMode ? /bridge \(MP4\)/ : /browser \(WebM\)/,
      );
      if (failure === 'accepted while offline') {
        b.unreachable = false;
        await assertSaved(page, owned);
      }
      await button(page, 'Stop REC').click();
      if (bridgeMode) await assertSaved(page, owned);
      else {
        await page
          .locator('#tapeList video[aria-label$=".webm"]')
          .waitFor({ state: 'attached' });
        const bytes = await page.evaluate(
          async () =>
            (await (await import('/tape.js')).list()).find((v) =>
              v.blob.type.startsWith('video/webm'),
            )?.size,
        );
        assert.ok(bytes > 0);
      }
      if (failure === 'recovered after Stop') {
        b.unreachable = false;
        await page.reload();
        await assertSaved(page, owned);
      }
      assert.equal(
        b.calls.filter(([, path]) => path === 'record/scoped/start').length,
        1,
      );
      assert.equal(b.active, null);
    },
  ]),
  [
    'Q1099 a delayed empty poll preserves the newer focused draft',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        const original = window.fetch;
        window.fetch = async (url, options) => {
          if (!url.endsWith('/ask/pending')) return original(url, options);
          if (!probe.releaseOld) {
            await new Promise((r) => (probe.releaseOld = r));
            return Response.json({ id: null });
          }
          return Response.json({
            id: 'question',
            question: 'Which view?',
            other: true,
          });
        };
      });
      await connect('A');
      await page.clock.runFor(4100);
      const draft = page.getByRole('textbox', { name: 'Another answer' });
      await draft.fill('my draft');
      await page.evaluate(() => probe.releaseOld());
      await page.clock.runFor(2100);
      assert.equal(await draft.inputValue(), 'my draft');
      assert.ok(await draft.evaluate((el) => el === document.activeElement));
    },
  ],
  ...[
    [401, 'token needed'],
    [503, 'bridge unavailable'],
    [409, 'already answered'],
  ].map(([status, error]) => [
    `Q1102 Enter submits an answer and handles HTTP ${status}`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(
        ({ status, error }) => {
          const original = window.fetch;
          probe.answers = [];
          window.fetch = async (url, options) => {
            if (url.endsWith('/ask/pending'))
              return Response.json({
                id: 'q',
                question: 'Which view?',
                other: true,
              });
            if (url.endsWith('/ask/q/answer')) {
              probe.answers.push(JSON.parse(options.body));
              return probe.answers.length === 1
                ? Response.json({ error }, { status })
                : Response.json({ ok: true });
            }
            return original(url, options);
          };
        },
        { status, error },
      );
      await connect('A');
      await page.clock.runFor(2100);
      const draft = page.getByRole('textbox', { name: 'Another answer' });
      await draft.fill('the window');
      await draft.press('Enter');
      const result = page.locator('#status');
      if (status === 409) {
        await result.filter({ hasText: 'This question is closed' }).waitFor();
      } else {
        await result.filter({ hasText: `HTTP ${status} — ${error}` }).waitFor();
        await page.clock.runFor(2100);
        assert.equal(await draft.inputValue(), 'the window');
        assert.ok(await draft.evaluate((el) => el === document.activeElement));
        await draft.press('Enter');
        await result.filter({ hasText: 'Answer sent.' }).waitFor();
      }
      assert.ok(await page.locator('#askBar').isHidden());
      assert.deepEqual(
        await page.evaluate(() => probe.answers),
        Array(status === 409 ? 1 : 2).fill({
          choice: 'other',
          text: 'the window',
        }),
      );
    },
  ]),
  ...[
    ['timeout', 'Question timed out without an answer.'],
    ['failed', 'Question failed before an answer was recorded.'],
    ['answered', 'Already answered (by voice or another screen).'],
  ].map(([status, message]) => [
    `question conflict reports ${status}`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate((status) => {
        const original = window.fetch;
        window.fetch = async (url, options) => {
          if (url.endsWith('/ask/pending'))
            return Response.json({
              id: 'q',
              question: 'Which view?',
              choices: ['Window'],
            });
          if (url.endsWith('/ask/q/answer'))
            return Response.json(
              { error: 'already answered', status },
              { status: 409 },
            );
          return original(url, options);
        };
      }, status);
      await connect('A');
      await page.clock.runFor(2100);
      await page.getByRole('button', { name: 'A: Window' }).press('Enter');
      await page.locator('#status').filter({ hasText: message }).waitFor();
      assert.ok(await page.locator('#askBar').isHidden());
    },
  ]),
  [
    'question partial 503 body is bounded and retryable',
    async (page) => {
      const url = new URL('/question-fixture', page.url()).href;
      await page.addInitScript(() => {
        globalThis.nativeQuestionFetch = window.fetch.bind(window);
      });
      const connect = await openApp(page, false, false);
      await page.route(url, (route) => route.continue());
      await page.evaluate((url) => {
        const original = window.fetch;
        window.fetch = async (path, options) => {
          if (path.endsWith('/ask/pending'))
            return Response.json({
              id: 'q',
              question: 'Which view?',
              other: true,
            });
          if (path.endsWith('/ask/q/answer'))
            return globalThis.nativeQuestionFetch(url, options);
          return original(path, options);
        };
      }, url);
      await connect('A');
      await page.clock.runFor(2100);
      const draft = page.getByRole('textbox', { name: 'Another answer' });
      await draft.fill('the window');
      const first = page.waitForResponse(
        (res) => res.url() === url && res.request().method() === 'POST',
      );
      await draft.press('Enter');
      await first;
      await page.clock.runFor(6000);
      await page
        .locator('#status')
        .filter({ hasText: 'Answer not sent: HTTP 503' })
        .waitFor({ timeout: 2000 });
      assert.equal(await draft.inputValue(), 'the window');
      const second = page.waitForResponse(
        (res) => res.url() === url && res.request().method() === 'POST',
      );
      await draft.press('Enter');
      await second;
      await page.clock.runFor(6000);
      await page
        .locator('#status')
        .filter({ hasText: 'Answer not sent: HTTP 503' })
        .waitFor();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const third = page.waitForResponse(
        (res) => res.url() === url && res.request().method() === 'POST',
      );
      await draft.press('Enter');
      await third;
      await connect('B');
      await new Promise((resolve) => setTimeout(resolve, 100));
      const stats = await (
        await fetch(new URL('/question-fixture-stats', url))
      ).json();
      assert.deepEqual(stats, { partialAnswers: 3, closedAnswers: 3 });
    },
  ],
  ...[
    [320, 'dark'],
    [390, 'dark'],
    [390, 'light'],
    [1440, 'dark'],
    [1440, 'light'],
  ].map(([width, theme]) => [
    `Q1100/Q1103 maximum question at ${width}px in ${theme}`,
    async (page) => {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
      const connect = await openApp(page, false, false);
      await page.evaluate(
        ({ theme, owned }) => {
          // Display the restored clip control alongside the pending question.
          sessionStorage.setItem(
            'gm-record:' + location.origin + '/A',
            JSON.stringify([{ id: owned }]),
          );
          if (document.documentElement.dataset.theme !== theme)
            document.getElementById('theme').click();
          const original = window.fetch;
          probe.answers = [];
          window.fetch = async (url, options) => {
            if (url.endsWith('/api/record'))
              return Response.json({ recording: null });
            if (url.endsWith('/pending'))
              return Response.json({
                id: 'question-' + probe.answers.length,
                question: 'Which picture do you want to keep today?',
                choices: Array(4).fill('W'.repeat(60)),
                other: true,
              });
            if (url.endsWith('/answer')) {
              probe.answers.push(JSON.parse(options.body).choice);
              return Response.json({});
            }
            return original(url, options);
          };
        },
        { theme, owned },
      );
      await connect('A');
      await page.clock.runFor(2100);
      const prompt = page.locator('#askQ');
      await prompt.waitFor();
      await button(page, 'Retrieve clip').waitFor();
      assert.equal((await prompt.textContent()).length + 4 * 60, 280);
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      );
      if (width === 320) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
        await prompt.scrollIntoViewIfNeeded();
        assert.ok(
          await prompt.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return [r.top + 1, r.bottom - 1].every(
              (y) => document.elementFromPoint(r.x + r.width / 2, y) === el,
            );
          }),
        );
        for (let i = 0; i < 4; i++) {
          const choice = page.locator('#askChoices button').nth(i);
          await choice.scrollIntoViewIfNeeded();
          const box = await choice.boundingBox();
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [
              { x: box.x + box.width / 2, y: box.y + box.height / 2 },
            ],
          });
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchEnd',
            touchPoints: [],
          });
          await page.waitForFunction((n) => probe.answers.length === n, i + 1);
          await page.clock.runFor(2100);
        }
        assert.deepEqual(await page.evaluate(() => probe.answers), [
          'a',
          'b',
          'c',
          'd',
        ]);
      } else {
        await page.clock.resume();
        await page.addScriptTag({ content: axe.source });
        // Compute the contrast over black and white frames even when axe
        // cannot sample the animated stage during its page-wide audit.
        const contrast = await prompt.evaluate((el) => {
          const { Color, flattenColors, getContrast } =
            window.axe.commons.color;
          const parse = (css) => {
            const color = new Color();
            color.parseString(css);
            return color;
          };
          const bar = parse(
            window.getComputedStyle(el.parentElement).backgroundColor,
          );
          const style = window.getComputedStyle(el);
          const background = flattenColors(parse(style.backgroundColor), bar);
          return [0, 255].map((v) =>
            getContrast(
              flattenColors(background, new Color(v, v, v, 1)),
              parse(style.color),
            ),
          );
        });
        console.log(
          `Question contrast (${width}px ${theme}, black/white): ${contrast.map((r) => r.toFixed(2)).join(' / ')}`,
        );
        for (const ratio of contrast)
          assert.ok(ratio >= 4.5, `contrast ${ratio}`);
        assert.deepEqual(
          await page.evaluate(async () =>
            (
              await window.axe.run({
                runOnly: {
                  type: 'tag',
                  values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
                },
              })
            ).violations.map((v) => v.id),
          ),
          [],
        );
      }
    },
  ]),

  [
    'Q1089 capped failure resets REC and retrieves the old clip before a fresh start',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        const original = window.fetch;
        window.fetch = async (url, options) => {
          if (url.endsWith('/api/record/scoped/start')) {
            probe.starts = (probe.starts ?? 0) + 1;
            return Response.json({ id: 'aaaaaaaaaaaa', max: 5 });
          }
          if (url.endsWith('/api/record'))
            return Response.json({ recording: false });
          if (url.endsWith('/api/record/aaaaaaaaaaaa')) {
            if (options?.method === 'DELETE') return Response.json({});
            probe.downloads = (probe.downloads ?? 0) + 1;
            return probe.clipReady
              ? new Response('recovered capped clip')
              : Response.json({ error: 'clip unavailable' }, { status: 500 });
          }
          return original(url, options);
        };
      });
      await connect('A');
      await page.locator('#rec').click();
      await page.waitForFunction(() => probe.starts === 1);
      // Poll interval (3s) detects the mismatch, then collection retries
      // the failing download DOWNLOAD_ATTEMPTS times with 1s/2s backoff
      // before giving up (Q1095) -- advance well past that total.
      await page.clock.runFor(9000);
      await page.waitForFunction(
        () =>
          document.getElementById('rec').getAttribute('aria-pressed') ===
          'false',
      );
      assert.equal(await page.locator('#rec').textContent(), 'REC');
      assert.equal(await page.evaluate(() => probe.downloads), 3);
      await page.evaluate(() => (probe.clipReady = true));
      await page.locator('#rec').click();
      await page.waitForFunction(() =>
        document.querySelector('#tapeList video'),
      );
      assert.deepEqual(await savedClips(page), ['recovered capped clip']);
      assert.equal(await page.evaluate(() => probe.downloads), 4);
      assert.equal(await page.evaluate(() => probe.starts), 1);
      await page.locator('#rec').click();
      await page.waitForFunction(() => probe.starts === 2);
    },
  ],
  [
    'Q1086/Q1093 the page uses a scoped start and stops its own clip by URL',
    async (page) => {
      await openApp(page, false, false);
      const paths = await page.evaluate(async () => {
        const { createRecorder } = await import('/record.js');
        const calls = [];
        const recorder = createRecorder({
          api: async (path, options) => {
            calls.push([options?.method ?? 'GET', path]);
            if (path.endsWith('/start') || path.endsWith('/stop'))
              return Response.json({ id: 'aaaaaaaaaaaa', max: 5 });
            return new Response('clip');
          },
          video: {},
          isLive: () => true,
          on: {
            start() {},
            tick() {},
            end() {},
            error(m) {
              throw new Error(m);
            },
          },
        });
        await recorder.start();
        await Promise.all([recorder.stop(), recorder.stop()]);
        return calls;
      });
      assert.deepEqual(paths, [
        ['POST', '/api/record/scoped/start'],
        ['POST', '/api/record/aaaaaaaaaaaa/stop'],
        ['GET', '/api/record/aaaaaaaaaaaa'],
        ['DELETE', '/api/record/aaaaaaaaaaaa'],
      ]);
    },
  ],
  [
    'Q1093/Q1094 REC on a legacy bridge saves one WebM when playback ends',
    async (page) => {
      await connectedPage(page);
      await page.clock.resume();
      await page.evaluate(() => {
        const original = window.fetch;
        probe.recordPaths = [];
        window.fetch = async (url, opts) => {
          const path = new URL(url).pathname;
          if (!path.includes('/api/record')) return original(url, opts);
          probe.recordPaths.push(path);
          // The legacy route would begin a real bridge capture.
          if (path === '/A/api/record/start')
            return Response.json({ id: 'aaaaaaaaaaaa' }, { status: 202 });
          return Response.json({ error: 'no such route' }, { status: 404 });
        };
      });
      await playBlueVideo(page);
      await page.locator('#rec').press('Enter');
      await page.waitForFunction(
        () => document.getElementById('rec').textContent === 'Stop REC',
      );
      await page.waitForFunction(
        () =>
          document.getElementById('video').ended &&
          document.querySelector('#tapeList video'),
      );
      assert.deepEqual(await page.evaluate(() => probe.recordPaths), [
        '/A/api/record/scoped/start',
      ]);
      assert.equal(await page.locator('#rec').textContent(), 'REC');
      assert.equal(
        await page.locator('#rec').getAttribute('aria-pressed'),
        'false',
      );
      const clips = await page.evaluate(async () =>
        (await (await import('/tape.js')).list()).map(({ name, blob }) => [
          name,
          blob.size,
        ]),
      );
      assert.equal(clips.length, 1);
      assert.match(clips[0][0], /\.webm$/);
      assert.ok(clips[0][1] > 0);
    },
  ],
  ...[
    ['one transient 503', [503, 200]],
    ['automatic retry limit and manual retry', [503, 503, 503, 200]],
    ['terminal 404', [404]],
  ].map(([name, statuses]) => [
    'Q1095 capped clip download after ' + name,
    async (page) => {
      await startCappedClip(page, statuses);
      const manual = statuses.length === 4;
      const terminal = statuses[0] === 404;
      if (!terminal) await page.clock.runFor(3100);
      await page.waitForFunction(
        () => document.getElementById('rec').textContent === 'REC',
      );
      assert.ok(await page.locator('#rec').isEnabled());
      const retry = page.getByRole('button', { name: 'Retry clip download' });
      if (manual) {
        await page.clock.fastForward(30000);
        assert.equal(await page.evaluate(() => probe.clipCalls.length), 3);
        await checkRecoveryControls(page, '.retryRecording');
        await retry.press('Enter');
      }
      if (terminal) {
        assert.match(
          await page.locator('#status').textContent(),
          /download 404/,
        );
        assert.equal(await page.locator('#tapeList video').count(), 0);
      } else {
        await page.waitForFunction(() =>
          document.querySelector('#tapeList video'),
        );
        const saved = await page.evaluate(async () => {
          const clips = await (await import('/tape.js')).list();
          return Promise.all(clips.map((c) => c.blob.text()));
        });
        assert.deepEqual(saved, ['synthetic clip']);
      }
      assert.equal(await retry.count(), 0);
      const methods = statuses.map(() => 'GET');
      if (!terminal) methods.push('DELETE');
      assert.deepEqual(
        await page.evaluate(() => probe.clipCalls),
        methods.map((m) => [m, '/A/api/record/aaaaaaaaaaaa']),
      );
    },
  ]),
  ...['draft', 'resolve', 'reject'].map((stage) => [
    `Q1085/Q1105 question ownership across a direct switch (${stage})`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        const oldFetch = window.fetch;
        window.fetch = async (url, options) => {
          if (!url.includes('/api/ask/')) return oldFetch(url, options);
          const bridge = new URL(url).pathname.split('/')[1];
          if (url.endsWith('/pending'))
            return Response.json({
              id: bridge === 'A' ? 'aaaaaaaaaaaa' : 'bbbbbbbbbbbb',
              question: `Question ${bridge}`,
              other: true,
            });
          (probe.answers ??= []).push({ bridge, url, body: options.body });
          if (bridge === 'A')
            await new Promise((resolve, reject) => {
              probe.releaseAnswer = { resolve, reject };
            });
          return Response.json({ ok: true });
        };
      });
      await connect('A');
      await page.waitForFunction(
        () => document.getElementById('hConn').textContent === 'JACKED IN',
      );
      await page.clock.fastForward(2100);
      await page.waitForFunction(
        () => document.getElementById('askQ').textContent === 'Question A',
      );
      await page.locator('#askChoices input').fill('draft for A');
      if (stage !== 'draft') {
        await page.locator('#askChoices input').press('Enter');
        await page.waitForFunction(() => probe.answers?.length === 1);
      }
      await connect('B');
      assert.equal(await page.locator('#askBar').isHidden(), true);
      await page.clock.fastForward(2100);
      await page.waitForFunction(
        () => document.getElementById('askQ').textContent === 'Question B',
      );
      if (stage !== 'draft') {
        const status = await page.locator('#status').textContent();
        await page.evaluate((stage) => {
          probe.releaseAnswer[stage](new Error('stale answer failed'));
          // A new task runs after the fetch and answer handler's promise
          // continuations, regardless of the number of intervening awaits.
          return new Promise((done) => {
            const { port1, port2 } = new MessageChannel();
            port1.onmessage = () => {
              port1.close();
              port2.close();
              done();
            };
            port2.postMessage(null);
          });
        }, stage);
        assert.equal(await page.locator('#status').textContent(), status);
        assert.equal(await page.locator('#askBar').isHidden(), false);
        assert.equal(await page.locator('#askQ').textContent(), 'Question B');
      }
      await page.locator('#askChoices input').fill('answer for B');
      await page.evaluate(() =>
        document.getElementById('askBar').requestSubmit(),
      );
      await page.waitForFunction(
        (n) => probe.answers.length === n,
        stage === 'draft' ? 1 : 2,
      );
      const answers = await page.evaluate(() => probe.answers);
      assert.deepEqual(
        answers.map((a) => [a.bridge, JSON.parse(a.body).text]),
        stage === 'draft'
          ? [['B', 'answer for B']]
          : [
              ['A', 'draft for A'],
              ['B', 'answer for B'],
            ],
      );
      assert.ok(answers.at(-1).url.includes('/bbbbbbbbbbbb/answer'));
    },
  ]),
  [
    'Q1087 short browser recording saves the final emitted bytes',
    async (page) => {
      await openApp(page, false, false);
      await page.clock.resume();
      const result = await page.evaluate(async () => {
        const { createRecorder } = await import('/record.js');
        const tape = await import('/tape.js');
        await tape.clear();
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 64;
        const ctx = canvas.getContext('2d');
        let n = 0;
        const paint = setInterval(() => {
          ctx.fillStyle = `rgb(${n++ % 255},30,80)`;
          ctx.fillRect(0, 0, 64, 64);
        }, 20);
        const stream = canvas.captureStream(30);
        const NativeRecorder = window.MediaRecorder;
        const emitted = [];
        window.MediaRecorder = class extends NativeRecorder {
          constructor(...args) {
            super(...args);
            this.addEventListener('dataavailable', (e) => {
              if (e.data.size) emitted.push(e.data);
            });
          }
        };
        let finish;
        const done = new Promise((resolve, reject) => {
          finish = { resolve, reject };
        });
        const rec = createRecorder({
          api: async () => new Response('', { status: 503 }),
          video: { captureStream: () => stream },
          isLive: () => true,
          on: {
            start() {},
            tick() {},
            end: finish.resolve,
            error: finish.reject,
          },
        });
        await rec.start();
        await new Promise((resolve) => setTimeout(resolve, 380));
        await Promise.all([rec.stop(), rec.stop()]);
        const info = await done;
        const clips = await tape.list();
        const saved = clips[0].blob;
        const expected = new Blob(emitted);
        clearInterval(paint);
        stream.getTracks().forEach((track) => track.stop());
        return {
          count: clips.length,
          size: info.size,
          saved: Array.from(new Uint8Array(await saved.arrayBuffer())),
          expected: Array.from(new Uint8Array(await expected.arrayBuffer())),
        };
      });
      assert.equal(result.count, 1);
      assert.ok(result.size > 0);
      assert.deepEqual(result.saved, result.expected);
    },
  ],
];
await runSphereTests(cases, 15000);
