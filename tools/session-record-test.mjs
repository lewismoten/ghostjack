// Offline regressions for question ownership and browser recording completion.
/* global document, window, probe */
import assert from 'node:assert/strict';
import axe from 'axe-core';
import { openApp, playBlueVideo } from './sphere-reload-test.mjs';
import { runSphereTests } from './sphere-test-runner.mjs';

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

const cases = [
  [
    'Q1089 capped download failure resets REC and permits a fresh start',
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
          if (url.endsWith('/api/record/aaaaaaaaaaaa'))
            return Response.json(
              { error: 'clip unavailable' },
              { status: 500 },
            );
          return original(url, options);
        };
      });
      await connect('A');
      await page.locator('#rec').click();
      await page.waitForFunction(() => probe.starts === 1);
      // Poll interval (3s) detects the mismatch, then finishBridge retries
      // the failing download DOWNLOAD_ATTEMPTS times with 1s/2s backoff
      // before giving up (Q1095) -- advance well past that total.
      await page.clock.runFor(9000);
      await page.waitForFunction(
        () =>
          document.getElementById('rec').getAttribute('aria-pressed') ===
          'false',
      );
      assert.equal(await page.locator('#rec').textContent(), 'REC');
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
        await page.addScriptTag({ content: axe.source });
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 900 });
          for (const theme of ['dark', 'light']) {
            await page.evaluate((theme) => {
              if (document.documentElement.dataset.theme !== theme)
                document.getElementById('theme').click();
            }, theme);
            assert.deepEqual(
              await page.evaluate(async () =>
                (await window.axe.run('.retryRecording')).violations.map(
                  (v) => v.id,
                ),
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
  ...['draft', 'in flight'].map((stage) => [
    `Q1085 question ownership across a direct switch (${stage})`,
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
          if (probe.holdAnswer)
            await new Promise((resolve) => (probe.releaseAnswer = resolve));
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
      if (stage === 'in flight') {
        await page.evaluate(() => {
          probe.holdAnswer = true;
          document.getElementById('askBar').requestSubmit();
        });
        await page.waitForFunction(() => probe.answers?.length === 1);
      }
      await connect('B');
      assert.equal(await page.locator('#askBar').isHidden(), true);
      await page.clock.fastForward(2100);
      await page.waitForFunction(
        () => document.getElementById('askQ').textContent === 'Question B',
      );
      if (stage === 'in flight') {
        await page.evaluate(async () => {
          probe.holdAnswer = false;
          probe.releaseAnswer();
          await Promise.resolve();
          await Promise.resolve();
        });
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
