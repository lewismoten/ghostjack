// Offline regressions for question ownership and browser recording completion.
/* global document, window, probe */
import assert from 'node:assert/strict';
import { openApp } from './sphere-reload-test.mjs';
import { runSphereTests } from './sphere-test-runner.mjs';

const cases = [
  [
    'Q1089 capped download failure resets REC and permits a fresh start',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        const original = window.fetch;
        window.fetch = async (url, options) => {
          if (url.endsWith('/api/record/start')) {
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
      await page.clock.runFor(3000);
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
    'Q1086 the page includes the starting clip ID in its stop request',
    async (page) => {
      await openApp(page, false, false);
      const body = await page.evaluate(async () => {
        const { createRecorder } = await import('/record.js');
        let stopBody;
        const recorder = createRecorder({
          api: async (path, options) => {
            if (path.endsWith('/start'))
              return Response.json({ id: 'aaaaaaaaaaaa', max: 5 });
            if (path.endsWith('/stop')) {
              stopBody = JSON.parse(options.body);
              return Response.json({ id: 'aaaaaaaaaaaa' });
            }
            return new Response(new Blob(['clip']));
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
        await recorder.stop();
        return stopBody;
      });
      assert.deepEqual(body, { id: 'aaaaaaaaaaaa' });
    },
  ],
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
        await rec.stop();
        const info = await done;
        const saved = (await tape.list())[0].blob;
        const expected = new Blob(emitted);
        clearInterval(paint);
        stream.getTracks().forEach((track) => track.stop());
        return {
          size: info.size,
          saved: Array.from(new Uint8Array(await saved.arrayBuffer())),
          expected: Array.from(new Uint8Array(await expected.arrayBuffer())),
        };
      });
      assert.ok(result.size > 0);
      assert.deepEqual(result.saved, result.expected);
    },
  ],
];
await runSphereTests(cases, 15000);
