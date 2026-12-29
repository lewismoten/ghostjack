// Offline browser regressions for photo-sphere persistence. Only synthetic canvas
// images, a loopback module server and throwaway test bridges are used; no camera
// or owner's bridge is contacted. This also runs sphere-reload-test.mjs cases.
// Run: node tools/sphere-storage-test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import axe from 'axe-core';
import { runSphereTests } from './sphere-test-runner.mjs';
import {
  reloadCases,
  surveyRaceCases,
  openApp,
  aimReady,
  cachedAim,
  nudgeRight,
  withAimBridge,
} from './sphere-reload-test.mjs';
import { savedShotCases, withBridge } from './shots-test.mjs';

async function openPainter(page, key = 'A') {
  await page.evaluate(async (key) => {
    const { createSphere, keep, EPOCH, AW, H } = await import('/sphere.js');
    const sphere = createSphere();
    const storage = keep(sphere);
    await storage.use(key);
    const tile = document.createElement('canvas');
    const brush = tile.getContext('2d');
    globalThis.painter = {
      sphere,
      storage,
      paint(color, yaw, age, newestOnly = false) {
        brush.fillStyle = color;
        brush.fillRect(0, 0, tile.width, tile.height);
        sphere.paint(tile, yaw, 0, 60, 40, (EPOCH + age) * 1000, newestOnly);
      },
      holdSave() {
        const pack = sphere.pack;
        const gate = new Promise((resolve) => (this.release = resolve));
        sphere.pack = async (...args) => {
          const record = await pack(...args);
          await gate;
          return record;
        };
        this.saving = storage.save();
        sphere.pack = pack;
      },
      center() {
        const [r, g, b, alpha] = sphere.canvas
          .getContext('2d')
          .getImageData(1024, 512, 1, 1).data;
        return {
          painted: sphere.painted,
          age: sphere.ages[128 * 512 + 256],
          red: r > 240 && g < 10 && b < 10,
          alpha,
        };
      },
      async read(key) {
        const db = await new Promise((resolve, reject) => {
          const r = indexedDB.open('ghostjack-sphere', 1);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const record = await new Promise((resolve, reject) => {
          const r = db.transaction('spheres').objectStore('spheres').get(key);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        db.close();
        return record;
      },
      async stored(xs) {
        const record = await this.read('A');
        const restored = createSphere();
        await restored.unpack(record);
        return {
          sequence: record.sequence,
          samples: this.samples(xs, restored),
        };
      },
      samples(xs, target = sphere) {
        const cx = target.canvas.getContext('2d');
        const y = H / 2;
        return xs.map((x) => {
          const [r, g, b, a] = cx.getImageData(x, y, 1, 1).data;
          let color = [r, g, b, a];
          if (a === 0) color = 'empty';
          if (a === 255 && r > 240 && g < 10 && b < 10) color = 'red';
          if (a === 255 && b > 240 && r < 10 && g < 10) color = 'blue';
          return [color, target.ages[(y >> 2) * AW + (x >> 2)]];
        });
      },
    };
  }, key);
}
async function secondPainter(page) {
  const other = await page.context().newPage();
  await other.goto(page.url());
  await openPainter(other);
  return other;
}
const liveSamples = (page) =>
  page.evaluate(() => globalThis.painter.samples([512, 1024, 1536]));
// Q745: Stills every second keep restarting the four-second quiet timer.
async function storedSequence(page, key = 'A') {
  return page.evaluate(
    async (key) => (await globalThis.painter.read(key))?.sequence ?? 0,
    key,
  );
}
async function clockPainter(page) {
  await page.clock.install();
  await page.reload();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
  await openPainter(page);
  // Count saves as they start; pack runs synchronously inside save().
  await page.evaluate(() => {
    const painter = globalThis.painter;
    const pack = painter.sphere.pack;
    painter.saves = [];
    painter.sphere.pack = (...args) => {
      const packing = pack(...args);
      painter.saves.push(packing);
      return packing;
    };
  });
}
// A save commits after its JPEG; poll in real time until the record lands.
async function waitForSequence(page, expected, key) {
  let sequence;
  for (let tries = 0; tries < 60; tries++) {
    sequence = await storedSequence(page, key);
    if (sequence >= expected) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(sequence, expected);
}
const settledSaves = (page) =>
  page.evaluate(async () => {
    await Promise.all(globalThis.painter.saves);
    return globalThis.painter.saves.length;
  });
async function paintSeconds(page, color, firstAge, lastAge) {
  for (let age = firstAge; age <= lastAge; age++) {
    await page.evaluate(
      ([color, age]) => globalThis.painter.paint(color, 0, age),
      [color, age],
    );
    await page.clock.runFor(1000);
  }
}
async function assertCheckpoint(page, sequence, color, age) {
  await waitForSequence(page, sequence);
  assert.deepEqual(
    await page.evaluate(() => globalThis.painter.stored([1024])),
    { sequence, samples: [[color, age]] },
  );
}
async function seedCheckpoint(page) {
  await clockPainter(page);
  await page.evaluate(async () => {
    const { painter } = globalThis;
    painter.paint('blue', 0, 1);
    await painter.storage.save();
    painter.saves = [];
  });
}
async function holdNextJpeg(page) {
  await page.evaluate(() => {
    const { painter } = globalThis;
    const native = HTMLCanvasElement.prototype.toBlob;
    painter.held = new Promise((ready) => {
      HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
        HTMLCanvasElement.prototype.toBlob = native;
        native.call(
          this,
          (blob) => {
            painter.release = () => callback(blob);
            ready();
          },
          ...args,
        );
      };
    });
  });
}
async function abortSphereWrites(page, failures) {
  await page.evaluate((failures) => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (record, key) {
      const request = put.call(this, record, key);
      if (key === 'A' && --failures >= 0) this.transaction.abort();
      return request;
    };
  }, failures);
}
async function waitForAttempt(page) {
  await page.evaluate(async () => {
    const { testPendingSaves } = await import('/sphere.js');
    await Promise.all(
      Array.from(testPendingSaves.get('A') ?? [], (entry) => entry.done),
    );
  });
}
const attemptCount = (page) =>
  page.evaluate(() => globalThis.painter.saves.length);
async function restoreOverPaintThenSaveFromOtherTab(page) {
  await clockPainter(page);
  await page.evaluate(async () => {
    const { painter } = globalThis;
    painter.paint('red', 0, 11);
    await painter.storage.save();
    painter.saves = [];
    painter.changes = [];
    painter.sphere.onChange((reason) => painter.changes.push(reason));
    const restoring = painter.storage.use('A');
    // Fresh paint now fences the restore (Q1041) and keeps its autosave timers.
    painter.paint('red', 0, 15);
    await restoring;
  });
  assert.deepEqual(await page.evaluate(() => globalThis.painter.changes), [
    'paint',
  ]);
  assert.equal(
    await page.evaluate(() => globalThis.painter.sphere.ages[128 * 512 + 256]),
    15,
  );
  const other = await secondPainter(page);
  await other.evaluate(() => {
    const { painter } = globalThis;
    painter.paint('blue', 0, 22);
    return painter.storage.save();
  });
  assert.deepEqual(
    await page.evaluate(() => globalThis.painter.stored([1024])),
    {
      sequence: 2,
      samples: [['blue', 22]],
    },
  );
}
const autosaveCases = [
  [
    'Q1113: reconnect restores the in-flight capture and the next save keeps it',
    async (page) => {
      await openPainter(page);
      const { restored, saved } = await page.evaluate(async () => {
        const p = globalThis.painter;
        const xs = [512, 1024, 1536];
        p.paint('blue', -90, 11);
        await p.storage.save();
        p.paint('red', 0, 22);
        p.holdSave();
        p.sphere.clear();
        await p.storage.use('B'); // B can open while A is still encoding.
        const reconnect = p.storage.use('A');
        p.release();
        await Promise.all([reconnect, p.saving]);
        const restored = p.samples(xs);
        p.paint('blue', 90, 33);
        await p.storage.save();
        return { restored, saved: (await p.stored(xs)).samples };
      });
      const previous = [
        ['blue', 11],
        ['red', 22],
      ];
      assert.deepEqual(restored, [...previous, ['empty', 0]]);
      assert.deepEqual(saved, [...previous, ['blue', 33]]);
    },
  ],
  ...['synchronous', 'microtask'].flatMap((timing) => [
    [
      `Q997: ${timing} restore-listener paint is checkpointed before a room switch`,
      async (page) => {
        await clockPainter(page);
        await page.evaluate(async (timing) => {
          const { painter } = globalThis;
          painter.paint('red', 0, 11);
          await painter.storage.save();
          painter.sphere.clear();
          painter.sphere.onChange((reason) => {
            if (reason !== 'restore') return;
            const paint = () => painter.paint('blue', 90, 22);
            if (timing === 'microtask') queueMicrotask(paint);
            else paint();
          });
          await painter.storage.use('A');
        }, timing);
        assert.deepEqual(await liveSamples(page), [
          ['empty', 0],
          ['red', 11],
          ['blue', 22],
        ]);
        const result = await page.evaluate(async () => {
          const { createSphere, keep } = await import('/sphere.js');
          const { painter } = globalThis;
          // Match the app: snapshot now, clear immediately, then select B.
          const saving = painter.storage.checkpoint();
          painter.sphere.clear();
          await painter.storage.use('B');
          await saving;
          const reopened = createSphere();
          await keep(reopened).use('A');
          return {
            checkpointed: saving instanceof Promise,
            samples: painter.samples([1024, 1536], reopened),
          };
        });
        assert.deepEqual(result, {
          checkpointed: true,
          samples: [
            ['red', 11],
            ['blue', 22],
          ],
        });
        assert.equal(await storedSequence(page), 2);
      },
    ],
    [
      `Q997: ${timing} restore-listener paint autosaves across another tab's revision`,
      async (page) => {
        await clockPainter(page);
        await page.evaluate(async () => {
          const { painter } = globalThis;
          painter.paint('red', 0, 11);
          await painter.storage.save();
          painter.saves = [];
        });
        const other = await secondPainter(page);
        await page.evaluate(async (timing) => {
          const { painter } = globalThis;
          painter.sphere.onChange((reason) => {
            if (reason !== 'restore') return;
            const paint = () => painter.paint('red', 90, 30);
            if (timing === 'microtask') queueMicrotask(paint);
            else paint();
          });
          await painter.storage.use('A');
        }, timing);
        assert.deepEqual(await liveSamples(page), [
          ['empty', 0],
          ['red', 11],
          ['red', 30],
        ]);
        await other.evaluate(() => {
          const { painter } = globalThis;
          painter.paint('blue', 0, 22);
          return painter.storage.save();
        });
        await page.clock.runFor(3999);
        assert.equal(await attemptCount(page), 0);
        await page.clock.runFor(1);
        await waitForAttempt(page);
        assert.deepEqual(
          await page.evaluate(() => globalThis.painter.stored([1024, 1536])),
          {
            sequence: 3,
            samples: [
              ['blue', 22],
              ['red', 30],
            ],
          },
        );
        assert.equal(await settledSaves(page), 1);
      },
    ],
    [
      `Q997: ${timing} restore-listener paint retains its footprint after fallback recovery`,
      async (page) => {
        await clockPainter(page);
        await page.evaluate(async () => {
          const { painter } = globalThis;
          painter.paint('red', 0, 11);
          await painter.storage.save();
          painter.paint('red', 90, 15);
          painter.holdSave();
        });
        assert.equal(
          await page.evaluate(() => globalThis.painter.read(['A'])),
          2,
        );
        const other = await secondPainter(page);
        await page.evaluate((timing) => {
          const { painter } = globalThis;
          painter.sphere.clear();
          painter.sphere.onChange((reason) => {
            if (reason !== 'restore') return;
            const paint = () => painter.paint('blue', -90, 30);
            if (timing === 'microtask') queueMicrotask(paint);
            else paint();
          });
          painter.restoring = painter.storage.use('A');
        }, timing);
        await page.clock.runFor(3000);
        await page.evaluate(() => globalThis.painter.restoring);
        assert.deepEqual(await liveSamples(page), [
          ['blue', 30],
          ['red', 11],
          ['red', 15],
        ]);
        await other.evaluate(() => {
          const { painter } = globalThis;
          painter.paint('blue', 0, 22);
          return painter.storage.save();
        });
        // Let the held save expire; the fallback and listener paint must both
        // survive the ensuing autosave merge with the other tab's revision.
        await page.clock.fastForward(27000);
        await waitForAttempt(page);
        assert.deepEqual(
          await page.evaluate(() =>
            globalThis.painter.stored([512, 1024, 1536]),
          ),
          {
            sequence: 4,
            samples: [
              ['blue', 30],
              ['blue', 22],
              ['red', 15],
            ],
          },
        );
        await page.evaluate(() => {
          const { painter } = globalThis;
          painter.release();
          return painter.saving;
        });
      },
    ],
  ]),
  // Q1548: listeners run in subscription order. A restore listener that
  // subscribed before keep() and paints synchronously arms the keeper's
  // timers before the keeper sees the restore; that restore must not erase
  // them. 'no' paint keeps Q817: a clean restore still writes nothing.
  ...['before', 'after'].flatMap((order) =>
    ['synchronous', 'microtask', 'no'].map((timing) => [
      `Q1548: restore listener subscribed ${order} keep(), ${timing} paint, autosaves exactly as needed`,
      async (page) => {
        await clockPainter(page);
        await page.evaluate(async () => {
          const { painter } = globalThis;
          painter.paint('red', 0, 11);
          await painter.storage.save();
        });
        assert.equal(await storedSequence(page), 1);
        await page.evaluate(
          async ([order, timing]) => {
            const { createSphere, keep, EPOCH } = await import('/sphere.js');
            const sphere = createSphere();
            const tile = document.createElement('canvas');
            const brush = tile.getContext('2d');
            const listen = () =>
              sphere.onChange((reason) => {
                if (reason !== 'restore' || timing === 'no') return;
                const paint = () => {
                  brush.fillStyle = 'blue';
                  brush.fillRect(0, 0, tile.width, tile.height);
                  sphere.paint(tile, 90, 0, 60, 40, (EPOCH + 22) * 1000);
                };
                if (timing === 'microtask') queueMicrotask(paint);
                else paint();
              });
            if (order === 'before') listen();
            const storage = keep(sphere);
            if (order === 'after') listen();
            const pack = sphere.pack;
            const fresh = (globalThis.fresh = { sphere, packs: [] });
            sphere.pack = (...args) => {
              const packing = pack(...args);
              fresh.packs.push(packing);
              return packing;
            };
            await storage.use('A');
          },
          [order, timing],
        );
        const painted = timing !== 'no';
        assert.deepEqual(
          await page.evaluate(() =>
            globalThis.painter.samples([1024, 1536], globalThis.fresh.sphere),
          ),
          [['red', 11], painted ? ['blue', 22] : ['empty', 0]],
        );
        const packs = () =>
          page.evaluate(async () => {
            await Promise.all(globalThis.fresh.packs);
            return globalThis.fresh.packs.length;
          });
        await page.clock.runFor(3999);
        assert.equal(await packs(), 0);
        await page.clock.runFor(1);
        await waitForAttempt(page);
        assert.equal(await packs(), painted ? 1 : 0);
        // Past the ten-second ceiling: no duplicate or late extra writes.
        await page.clock.runFor(56000);
        await waitForAttempt(page);
        assert.equal(await packs(), painted ? 1 : 0);
        assert.deepEqual(
          await page.evaluate(() => globalThis.painter.stored([1024, 1536])),
          {
            sequence: painted ? 2 : 1,
            samples: [['red', 11], painted ? ['blue', 22] : ['empty', 0]],
          },
        );
      },
    ]),
  ),
  [
    'Q945: a one-second capture during encoding reaches disk as soon as the encoder is free',
    async (page) => {
      await clockPainter(page);
      await page.evaluate(() => {
        const native = HTMLCanvasElement.prototype.toBlob;
        HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
          HTMLCanvasElement.prototype.toBlob = native;
          native.call(
            this,
            (blob) => {
              globalThis.painter.release = () => callback(blob);
            },
            ...args,
          );
        };
      });
      await paintSeconds(page, 'red', 1, 10);
      await page.waitForFunction(() => !!globalThis.painter.release);
      await paintSeconds(page, 'blue', 11, 11);
      assert.equal(await attemptCount(page), 1);
      await page.evaluate(() => globalThis.painter.release());
      // The clock stays paused before the next quiet period or ceiling.
      await assertCheckpoint(page, 2, 'blue', 11);
      await page.reload();
      await openPainter(page);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.samples([1024])),
        [['blue', 11]],
      );
    },
  ],
  [
    "Q817/Q822/Q1041: paint during restore cannot autosave over another tab's newer capture",
    async (page) => {
      await restoreOverPaintThenSaveFromOtherTab(page);
      await page.clock.runFor(4000);
      assert.equal(await settledSaves(page), 1);
      await waitForAttempt(page);
      await page.clock.runFor(10000);
      assert.equal(await settledSaves(page), 1);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        { sequence: 2, samples: [['blue', 22]] },
      );
    },
  ],
  [
    'Q817: a fresh capture immediately after restore still autosaves the newer pixels',
    async (page) => {
      await clockPainter(page);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        await painter.storage.save();
        painter.saves = [];
        painter.changes = [];
        painter.sphere.onChange((reason) => painter.changes.push(reason));
        await painter.storage.use('A');
        painter.paint('blue', 0, 22);
      });
      assert.deepEqual(await page.evaluate(() => globalThis.painter.changes), [
        'restore',
        'paint',
      ]);
      await page.clock.runFor(3999);
      assert.equal(await settledSaves(page), 0);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        { sequence: 1, samples: [['red', 11]] },
      );
      await page.clock.runFor(1);
      assert.equal(await settledSaves(page), 1);
      await waitForSequence(page, 2);
      await page.clock.runFor(10000);
      assert.equal(await settledSaves(page), 1);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        { sequence: 2, samples: [['blue', 22]] },
      );
    },
  ],
  [
    "Q823: a disjoint autosave after restore preserves the other tab's newer capture",
    async (page) => {
      await restoreOverPaintThenSaveFromOtherTab(page);
      await page.evaluate(() => globalThis.painter.paint('red', 90, 30));
      await page.clock.runFor(4000);
      assert.equal(await settledSaves(page), 1);
      await waitForSequence(page, 3);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024, 1536])),
        {
          sequence: 3,
          samples: [
            ['blue', 22],
            ['red', 30],
          ],
        },
      );
    },
  ],
  [
    'Q745/Q1043: another tab sees checkpoints while one-second stills continue',
    async (page) => {
      await clockPainter(page);
      const reader = await secondPainter(page);
      await paintSeconds(page, 'red', 1, 9);
      assert.equal(await attemptCount(page), 0);
      await paintSeconds(page, 'red', 10, 10);
      await assertCheckpoint(reader, 1, 'red', 10);

      await paintSeconds(page, 'blue', 11, 19);
      assert.equal(await attemptCount(page), 1);
      await paintSeconds(page, 'blue', 20, 20);
      await assertCheckpoint(reader, 2, 'blue', 20);
      await paintSeconds(page, 'blue', 21, 25);
      assert.equal(await attemptCount(page), 2);
    },
  ],
  [
    'Q745: a short burst of stills still waits for four quiet seconds',
    async (page) => {
      await clockPainter(page);
      await paintSeconds(page, 'red', 1, 3);
      // The last paint was one second ago; the quiet timer has 3 s left.
      await page.clock.runFor(2999);
      assert.equal(await settledSaves(page), 0);
      await page.clock.runFor(1);
      assert.equal(await settledSaves(page), 1);
      await assertCheckpoint(page, 1, 'red', 3);
      // The ceiling was cancelled by that save, so nothing else fires.
      await page.clock.runFor(20000);
      assert.equal(await settledSaves(page), 1);
    },
  ],
  ...['released', 'expired'].map((outcome) => [
    `Q841: paints coalesce across deadlines until the held JPEG is ${outcome}`,
    async (page) => {
      await seedCheckpoint(page);
      await holdNextJpeg(page);
      await paintSeconds(page, 'red', 2, 11);
      await page.evaluate(() => globalThis.painter.held);
      await paintSeconds(page, 'blue', 12, 31);
      assert.equal(await attemptCount(page), 1);
      await assertCheckpoint(page, 1, 'blue', 1);

      // Two ceilings reserved the waiting paint (3 and 4) during one encode.
      // Expiry must drain the waiting paint even if the encoder never calls back.
      await page.clock.runFor(4000);
      if (outcome === 'released')
        await page.evaluate(() => globalThis.painter.release());
      else await page.clock.runFor(6000);
      await assertCheckpoint(page, 4, 'blue', 31);
      if (outcome === 'expired')
        await page.evaluate(() => globalThis.painter.release());
      await page.clock.runFor(30000);
      assert.equal(await attemptCount(page), 2);
      await assertCheckpoint(page, 4, 'blue', 31);
    },
  ]),
  ...['null', 'zero-byte'].map((result) => [
    `Q842: a ${result} deadline JPEG preserves the previous checkpoint on reload`,
    async (page) => {
      await seedCheckpoint(page);
      await page.evaluate((result) => {
        const native = HTMLCanvasElement.prototype.toBlob;
        HTMLCanvasElement.prototype.toBlob = function (callback) {
          HTMLCanvasElement.prototype.toBlob = native;
          callback(
            result === 'null' ? null : new Blob([], { type: 'image/jpeg' }),
          );
        };
      }, result);
      await paintSeconds(page, 'red', 2, 11);
      assert.equal(await attemptCount(page), 1);
      await waitForAttempt(page);
      await assertCheckpoint(page, 1, 'blue', 1);

      const fresh = await secondPainter(page);
      assert.deepEqual(
        await fresh.evaluate(() => {
          const { sphere } = globalThis.painter;
          const [r, g, b, a] = sphere.canvas
            .getContext('2d')
            .getImageData(1024, 512, 1, 1).data;
          return [
            sphere.painted,
            sphere.ages[128 * 512 + 256],
            r < 10 && g < 10 && b > 240,
            a,
          ];
        }),
        [1, 1, true, 255],
      );

      // An older capture that changes no pixels must not renew the reservation.
      await page.evaluate(() => globalThis.painter.paint('blue', 0, 1, true));
      await page.clock.runFor(4000);
      await assertCheckpoint(page, 2, 'red', 11);
    },
  ]),
  ...[1, 2].map((failures) => [
    `Q843: aborting ${failures} deadline write(s) permits one quiet retry`,
    async (page) => {
      await seedCheckpoint(page);
      await abortSphereWrites(page, failures);
      await paintSeconds(page, 'red', 2, 11);
      assert.equal(await attemptCount(page), 1);
      await waitForAttempt(page);
      await assertCheckpoint(page, 1, 'blue', 1);
      await page.clock.runFor(3999);
      assert.equal(await attemptCount(page), 1);
      await assertCheckpoint(page, 1, 'blue', 1);
      await page.clock.runFor(1);
      await waitForAttempt(page);
      assert.equal(await attemptCount(page), 2);
      await page.clock.runFor(60000);
      assert.equal(await attemptCount(page), 2);
      if (failures === 1) await assertCheckpoint(page, 2, 'red', 11);
      else {
        await assertCheckpoint(page, 1, 'blue', 1);
        // The retry budget is exhausted, but the edit is still dirty.
        await page.evaluate(() => globalThis.painter.storage.checkpoint());
        await assertCheckpoint(page, 2, 'red', 11);
      }
    },
  ]),
];
// Gate real JPEGs/bitmaps, so late callbacks exercise the normal continuation.
async function holdRebase(page, phase = 'encode') {
  await page.evaluate(async (phase) => {
    const { testPendingSaves } = await import('/sphere.js');
    const native =
      phase === 'decode'
        ? globalThis.createImageBitmap
        : HTMLCanvasElement.prototype.toBlob;
    let ready;
    const test = (globalThis.rebaseTest = {
      testPendingSaves,
      calls: 0,
      ready: new Promise((resolve) => (ready = resolve)),
    });
    if (phase === 'decode') {
      globalThis.createImageBitmap = async (...args) => {
        globalThis.createImageBitmap = native;
        const bitmap = await native(...args);
        const close = bitmap.close.bind(bitmap);
        bitmap.close = () => {
          test.closed = true;
          close();
        };
        return new Promise((resolve) => {
          test.release = () => resolve(bitmap);
          ready();
        });
      };
    } else {
      HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
        const call = ++test.calls;
        native.call(
          this,
          (blob) => {
            if (
              (phase === 'retries' && call >= 2) ||
              call === (phase === 'split' ? 1 : 2)
            ) {
              test.release = () => callback(blob);
              test.readyRound = call;
              ready();
            } else if (phase === 'split' && call === 2) {
              test.releaseSecond = () => callback(blob);
              test.secondReady = true;
            } else callback(blob);
          },
          ...args,
        );
      };
      test.restore = () => (HTMLCanvasElement.prototype.toBlob = native);
    }
    globalThis.painter.paint('blue', 90, 22);
    test.saving = globalThis.painter.storage
      .save()
      .then(() => (test.settled = true));
    await test.ready;
  }, phase);
}
// rebaseTest.decoded resolves once the page's next createImageBitmap call has
// drawn and closed its bitmap, i.e. a stored JPEG has been decoded and restored.
async function watchNextDecode(page) {
  await page.evaluate(() => {
    const native = globalThis.createImageBitmap;
    globalThis.rebaseTest.decoded = new Promise((resolve) => {
      globalThis.createImageBitmap = async (...args) => {
        globalThis.createImageBitmap = native;
        const bitmap = await native(...args);
        const close = bitmap.close.bind(bitmap);
        bitmap.close = () => {
          close();
          resolve();
        };
        return bitmap;
      };
    });
  });
}
// Without a real-time sleep, prove a late write did not land: a real (unfaked)
// task boundary drains pending continuations, then an empty readwrite
// transaction completes only after every sphere transaction queued before it.
async function settleSphereWrites(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        resolve();
      };
      port2.postMessage(null);
    });
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('ghostjack-sphere', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('spheres', 'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  });
}
const rebasePending = (page) =>
  page.evaluate(
    () => globalThis.rebaseTest.testPendingSaves.get('A')?.size ?? 0,
  );
async function rebasePair(page) {
  await openPainter(page);
  const other = await secondPainter(page);
  await other.clock.install();
  await other.clock.pauseAt(await other.evaluate(() => Date.now() + 1000));
  await page.evaluate(() => {
    globalThis.painter.paint('red', -90, 11);
    return globalThis.painter.storage.save();
  });
  return other;
}
// Keep a real transaction open without blocking the browser's event loop.
async function holdSphereStore(page) {
  await page.evaluate(async () => {
    const { testPendingSaves } = await import('/sphere.js');
    const test = (globalThis.rebaseTest ??= { testPendingSaves });
    const db = await new Promise((resolve) => {
      const request = indexedDB.open('ghostjack-sphere', 1);
      request.onsuccess = () => resolve(request.result);
    });
    const tx = db.transaction('spheres', 'readwrite');
    test.blocked = true;
    test.unblock = () => (test.blocked = false);
    test.drained = new Promise((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    });
    const store = tx.objectStore('spheres');
    const hold = () => {
      if (test.blocked) store.get(['held']).onsuccess = hold;
    };
    hold();
  });
}
const queuedCases = [
  ...[
    [11, 22],
    [120.1, 120.4],
  ].map(([older, newer]) => [
    `Q1036: four-second autosaves reserve in reverse capture order at ${older}/${newer} seconds`,
    async (page) => {
      await clockPainter(page);
      const peer = await secondPainter(page);
      await page.evaluate(
        (age) => globalThis.painter.paint('red', 0, age),
        older,
      );
      await peer.evaluate(
        (age) => globalThis.painter.paint('blue', 0, age),
        newer,
      );
      await page.clock.runFor(1000);
      await page.evaluate(() => globalThis.painter.paint('red', 90, 133));
      await page.clock.runFor(3000);
      await waitForSequence(peer, 1);
      await page.clock.runFor(1000);
      await waitForAttempt(page);
      assert.deepEqual(
        (await page.evaluate(() => globalThis.painter.stored([1024]))).samples,
        [['blue', Math.round(newer)]],
      );
    },
  ]),
  ...[false, true].map((reverse) => [
    `Q1036: equal capture times use reservation order with ${reverse ? 'reversed' : 'ordered'} JPEG callbacks`,
    async (page) => {
      await openPainter(page);
      const peer = await secondPainter(page);
      for (const [tab, color] of [
        [page, 'red'],
        [peer, 'blue'],
      ]) {
        await tab.evaluate((color) => {
          const { painter } = globalThis;
          painter.paint(color, 0, 120.1);
          painter.holdSave();
        }, color);
        await tab.waitForFunction(
          async () => (await globalThis.painter.read(['A'])) > 0,
        );
      }
      const finish = (tab) =>
        tab.evaluate(async () => {
          const { painter } = globalThis;
          painter.release();
          await painter.saving;
        });
      await finish(reverse ? peer : page);
      await finish(reverse ? page : peer);
      assert.deepEqual(
        (await page.evaluate(() => globalThis.painter.stored([1024]))).samples,
        [['blue', 120]],
      );
    },
  ]),
  [
    'Q1036: a same-reservation retry adopts a later capture without advancing the highest sequence',
    async (page) => {
      await openPainter(page);
      const peer = await secondPainter(page);
      await peer.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 22);
        painter.holdSave();
      });
      await peer.waitForFunction(
        async () => (await globalThis.painter.read(['A'])) === 1,
      );
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        painter.holdSave();
        const releaseFirst = painter.release;
        const first = painter.saving;
        painter.holdSave();
        releaseFirst();
        await first;
      });
      await peer.evaluate(async () => {
        const { painter } = globalThis;
        painter.release();
        await painter.saving;
      });
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.release();
        await painter.saving;
      });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.samples([1024])),
        [['blue', 22]],
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        { sequence: 2, samples: [['blue', 22]] },
      );
    },
  ],
  ...['disjoint', 'overwritten', 'clear'].map((mode) => [
    `Q1038: failed identical footprints compact ${mode} boundaries and preserve frozen snapshots and disjoint peer paint`,
    async (page) => {
      await openPainter(page);
      const peer = await secondPainter(page);
      const counts = await page.evaluate(async (mode) => {
        const { painter } = globalThis;
        const { testPendingSaves } = await import('/sphere.js');
        if (mode === 'clear') painter.sphere.clear();
        painter.paint('red', -90, 11);
        painter.holdSave();
        const frozen = [...testPendingSaves.get('A')][0].snapshot;
        const pack = painter.sphere.pack;
        const counts = [];
        painter.sphere.pack = async () => {
          throw new Error('injected encode failure');
        };
        try {
          for (let i = 0; i < 24; i++) {
            painter.paint('red', mode === 'disjoint' ? 90 : -90, 30 + i);
            const saving = painter.storage.save();
            const entry = [...testPendingSaves.get('A')].at(-1);
            counts.push(entry.snapshot.reservations.length);
            await saving;
          }
        } finally {
          painter.sphere.pack = pack;
        }
        return [Math.max(...counts), frozen.reservations.length];
      }, mode);
      assert.deepEqual(counts, [mode === 'overwritten' ? 1 : 2, 1]);
      await peer.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 22);
        await painter.storage.save();
      });
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.release();
        await painter.saving;
        await painter.storage.save();
      });
      const expected = [
        ['red', mode === 'disjoint' ? 11 : 53],
        ['blue', 22],
        mode === 'disjoint' ? ['red', 53] : ['empty', 0],
      ];
      assert.deepEqual(await liveSamples(page), expected);
      assert.deepEqual(
        (
          await peer.evaluate(() =>
            globalThis.painter.stored([512, 1024, 1536]),
          )
        ).samples,
        expected,
      );
    },
    30000,
  ]),
  [
    'Q1039: older real JPEG callback cannot replace a newer same-key save',
    async (page) => {
      await openPainter(page);
      await holdNextJpeg(page);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        painter.saving = painter.storage.save();
        await painter.held;
        painter.paint('blue', 0, 22);
        await painter.storage.save();
        painter.release();
        await painter.saving;
      });
      assert.deepEqual(
        (await page.evaluate(() => globalThis.painter.stored([1024]))).samples,
        [['blue', 22]],
      );
    },
  ],
  [
    'Q1040: same-key reload waits for a pending JPEG commit without restoring an older record',
    async (page) => {
      await clockPainter(page);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        await painter.storage.save();
      });
      await holdNextJpeg(page);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 22);
        painter.saving = painter.storage.save();
        await painter.held;
        painter.loading = painter.storage.use('A');
        painter.loaded = false;
        painter.loading.then(() => {
          painter.loaded = true;
        });
      });
      // An IndexedDB read gives the ungated load time to finish if it is broken.
      await page.evaluate(() => globalThis.painter.read('A'));
      assert.equal(await page.evaluate(() => globalThis.painter.loaded), false);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.release();
        await Promise.all([painter.saving, painter.loading]);
      });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.samples([1024])),
        [['blue', 22]],
      );
      await page.clock.runFor(4000);
      assert.deepEqual(
        (await page.evaluate(() => globalThis.painter.stored([1024]))).samples,
        [['blue', 22]],
      );
    },
  ],
  ...[false, true].map((continuing) => [
    `Q1037: superseded save adopts the winner${continuing ? ' while preserving newer local paint' : ''}`,
    async (page) => {
      await openPainter(page);
      const peer = await secondPainter(page);
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        painter.holdSave();
      });
      await page.waitForFunction(
        async () => (await globalThis.painter.read(['A'])) === 1,
      );
      await peer.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 22);
        await painter.storage.save();
      });
      await page.evaluate(async (continuing) => {
        const { painter } = globalThis;
        if (continuing) painter.paint('red', 90, 33);
        painter.release();
        await painter.saving;
      }, continuing);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.samples([1024, 1536])),
        [['blue', 22], continuing ? ['red', 33] : ['empty', 0]],
      );
      assert.equal(
        await page.evaluate(() => {
          const { sphere } = globalThis.painter;
          const pixel = sphere
            .crop(null)
            .getContext('2d')
            .getImageData(1024, 512, 1, 1).data;
          return pixel[2] > 240 && pixel[0] < 10;
        }),
        true,
      );
    },
  ]),
  [
    'Q1041: same-key restore preserves paint made during bitmap decode',
    async (page) => {
      await clockPainter(page);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        await painter.storage.save();
        const decode = globalThis.createImageBitmap;
        let ready;
        const decoding = new Promise((resolve) => (ready = resolve));
        globalThis.createImageBitmap = async (...args) => {
          globalThis.createImageBitmap = decode;
          await new Promise((resolve) => {
            painter.release = resolve;
            ready();
          });
          return decode(...args);
        };
        painter.loading = painter.storage.use('A');
        await decoding;
        painter.paint('blue', 0, 22);
        painter.release();
        await painter.loading;
      });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.samples([1024])),
        [['blue', 22]],
      );
      await page.clock.runFor(4000);
      await waitForAttempt(page);
      assert.deepEqual(
        (await page.evaluate(() => globalThis.painter.stored([1024]))).samples,
        [['blue', 22]],
      );
    },
  ],
];

const reservationReloadCases = [
  [
    'Q1108: an expired initial JPEG keeps the first reservation for overlapping paint',
    async (page) => {
      await clockPainter(page);
      const peer = await secondPainter(page);
      await holdNextJpeg(page);
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', -90, 11);
        painter.paint('red', 0, 11);
        painter.saving = painter.storage.save();
        return painter.held;
      });
      await peer.evaluate(() => {
        const { painter } = globalThis;
        // The overlap ties on capture time, so only the reservation decides it.
        painter.paint('blue', 0, 11);
        painter.paint('blue', 90, 22);
        return painter.storage.save();
      });
      await page.clock.runFor(30001);
      assert.equal(await page.evaluate(() => globalThis.painter.saving), false);
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', -150, 33);
        return painter.storage.save();
      });
      assert.deepEqual(
        await peer.evaluate(() =>
          globalThis.painter.stored([170, 512, 1024, 1536]),
        ),
        {
          sequence: 3,
          samples: [
            ['red', 33],
            ['red', 11],
            ['blue', 11],
            ['blue', 22],
          ],
        },
      );
    },
  ],
  ...['reconnect', 'quiet retry', 'second expiry'].map((outcome) => [
    `Q1109: initial JPEG expiry preserves quiet paint through ${outcome}`,
    async (page) => {
      await seedCheckpoint(page);
      await holdNextJpeg(page);
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', 0, 22);
        painter.saving = painter.storage.save();
        return painter.held;
      });
      await page.clock.runFor(30001);
      assert.equal(await page.evaluate(() => globalThis.painter.saving), false);
      await assertCheckpoint(page, 1, 'blue', 1);
      if (outcome === 'reconnect') {
        await page.evaluate(async () => {
          const { painter } = globalThis;
          painter.sphere.clear();
          await painter.storage.use('A');
        });
        assert.deepEqual((await liveSamples(page))[1], ['red', 22]);
      }
      if (outcome === 'second expiry') await holdNextJpeg(page);
      await page.clock.runFor(4000);
      assert.equal(await attemptCount(page), 2);
      if (outcome === 'second expiry') {
        await page.evaluate(() => globalThis.painter.held);
        await page.clock.runFor(60001);
        await waitForAttempt(page);
        assert.equal(await attemptCount(page), 2);
        await assertCheckpoint(page, 1, 'blue', 1);
      } else await assertCheckpoint(page, 2, 'red', 22);
    },
  ]),
  [
    'Q1109: expired JPEG fallbacks keep the newest snapshot for up to two rooms',
    async (page) => {
      await clockPainter(page);
      const reselect = (key) =>
        page.evaluate(async (key) => {
          const { painter } = globalThis;
          painter.sphere.clear();
          await painter.storage.use(key);
          return painter.samples([1024])[0];
        }, key);
      for (const [key, age] of [
        ['A', 11],
        ['A', 22],
        ['B', 33],
        ['C', 44],
      ]) {
        await reselect(key);
        await holdNextJpeg(page);
        await page.evaluate((age) => {
          const { painter } = globalThis;
          painter.paint('red', 0, age);
          painter.saving = painter.storage.save();
          return painter.held;
        }, age);
        await page.clock.runFor(30001);
        assert.equal(
          await page.evaluate(() => globalThis.painter.saving),
          false,
        );
        assert.deepEqual(await reselect(key), ['red', age]);
      }
      assert.deepEqual(await reselect('A'), ['empty', 0]);
      assert.deepEqual(await reselect('B'), ['red', 33]);
      assert.deepEqual(await reselect('C'), ['red', 44]);
    },
  ],
  [
    'Q1110: a rebase JPEG released after 60001 ms leaves the durable revision intact',
    async (page) => {
      const other = await rebasePair(page);
      await holdRebase(other);
      assert.equal(await rebasePending(other), 1);
      await other.clock.runFor(60001);
      assert.equal(
        await other.evaluate(() => globalThis.rebaseTest.settled),
        true,
      );
      assert.equal(await rebasePending(other), 0);
      await other.evaluate(() => {
        const test = globalThis.rebaseTest;
        test.restore();
        test.release();
      });
      assert.deepEqual(
        await page.evaluate(async () => {
          const { painter } = globalThis;
          return [
            (await painter.read('A')).revision,
            await painter.stored([512, 1536]),
          ];
        }),
        [
          1,
          {
            sequence: 1,
            samples: [
              ['red', 11],
              ['empty', 0],
            ],
          },
        ],
      );
    },
  ],
  [
    'Q911: mocked bridge readiness resolves within one sphere restoration budget while the store stays locked',
    async (page) => {
      const connect = await openApp(page, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      await holdSphereStore(page);
      await page.evaluate(() => {
        const native = IDBObjectStore.prototype.get;
        globalThis.rebaseTest.reads = 0;
        IDBObjectStore.prototype.get = function (key) {
          if (
            this.name === 'spheres' &&
            typeof key === 'string' &&
            key.startsWith('gm-sphere:')
          )
            globalThis.rebaseTest.reads++;
          return native.call(this, key);
        };
      });
      await connect('A');
      await page.waitForFunction(() => globalThis.rebaseTest.reads > 0);
      await page.clock.runFor(2999);
      assert.equal(await page.locator('#shot').isDisabled(), true);
      await page.clock.runFor(2);
      await aimReady(page);
      assert.equal(
        await page.evaluate(() => globalThis.rebaseTest.blocked),
        true,
      );
      const reads = await page.evaluate(() => globalThis.rebaseTest.reads);
      await connect('B');
      await page.waitForFunction(
        (reads) => globalThis.rebaseTest.reads > reads,
        reads,
      );
      await page.clock.runFor(3001);
      await aimReady(page);
      await page.evaluate(async () => {
        globalThis.rebaseTest.unblock();
        await globalThis.rebaseTest.drained;
      });
      await nudgeRight(page);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 1);
    },
  ],
  [
    'Q911: stored read and late decode share one budget and cannot repaint a later room',
    async (page) => {
      await clockPainter(page);
      await page.evaluate(() => {
        globalThis.painter.paint('red', 0, 11);
        return globalThis.painter.storage.save();
      });
      await holdSphereStore(page);
      await page.evaluate(() => {
        const { painter, rebaseTest } = globalThis;
        const native = globalThis.createImageBitmap;
        globalThis.createImageBitmap = async (...args) => {
          globalThis.createImageBitmap = native;
          const bitmap = await native(...args);
          rebaseTest.bitmap = bitmap;
          return new Promise((resolve) => {
            rebaseTest.releaseDecode = () => resolve(bitmap);
            rebaseTest.decoding = true;
          });
        };
        painter.sphere.clear();
        rebaseTest.loading = painter.storage.use('A').then(() => {
          rebaseTest.ready = true;
        });
      });
      await page.clock.runFor(2000);
      await page.evaluate(async () => {
        globalThis.rebaseTest.unblock();
        await globalThis.rebaseTest.drained;
      });
      await page.waitForFunction(() => globalThis.rebaseTest.decoding);
      await page.clock.runFor(999);
      assert.equal(
        await page.evaluate(() => !!globalThis.rebaseTest.ready),
        false,
      );
      await page.clock.runFor(2);
      assert.equal(
        await page.evaluate(() => !!globalThis.rebaseTest.ready),
        true,
      );
      await page.evaluate(async () => {
        const { painter, rebaseTest } = globalThis;
        painter.sphere.clear();
        await painter.storage.use('B');
        painter.paint('blue', 0, 33);
        rebaseTest.releaseDecode();
      });
      await page.waitForFunction(
        () => globalThis.rebaseTest.bitmap.width === 0,
      );
      assert.deepEqual((await liveSamples(page))[1], ['blue', 33]);
    },
  ],

  ...['expires', 'completes'].map((outcome) => [
    `Q909: reload and retry preserve disjoint regions when the pending save ${outcome}`,
    async (page) => {
      const other = await rebasePair(page);
      await holdRebase(other);
      const saveCenter = () =>
        page.evaluate(() => {
          globalThis.painter.paint('red', 0, 33);
          return globalThis.painter.storage.save();
        });
      await saveCenter();
      await other.evaluate(async () => {
        const { painter } = globalThis;
        painter.sphere.clear();
        await painter.storage.use('B');
        painter.sphere.clear();
      });
      // Native IndexedDB and bitmap work runs on real time, independently of
      // Playwright's paused clock. Signal when the stored image has decoded.
      await watchNextDecode(other);
      await other.evaluate(() => {
        const { painter, rebaseTest } = globalThis;
        rebaseTest.loading = painter.storage.use('A');
      });
      // Let the available stored image decode before advancing the
      // pending-save deadline in one jump. The next command arrives as a new
      // task, after the reload's queued microtasks have kept that image.
      await other.evaluate(() => globalThis.rebaseTest.decoded);
      await other.clock.runFor(3001);
      await other.evaluate(() => globalThis.rebaseTest.loading);
      const samples = [
        ['red', 11],
        ['red', 33],
        ['blue', 22],
      ];
      assert.deepEqual(await liveSamples(other), samples);
      if (outcome === 'expires') await other.clock.runFor(27000);
      await other.evaluate(async () => {
        const { painter, rebaseTest } = globalThis;
        rebaseTest.restore();
        rebaseTest.release();
        await rebaseTest.saving;
        painter.paint('blue', -50, 44);
        await painter.storage.save();
      });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1024, 1536])),
        { sequence: 4, samples },
      );
      await other.reload();
      await openPainter(other);
      assert.deepEqual(await liveSamples(other), samples);
    },
  ]),
  [
    'Q910: five expired reservations release snapshot canvases under a held transaction and retain retry order',
    async (page) => {
      const other = await rebasePair(page);
      await holdSphereStore(other);
      await other.evaluate(() => {
        const { painter, rebaseTest } = globalThis;
        rebaseTest.canvases = [];
        const pack = painter.sphere.pack;
        painter.sphere.pack = (onSnapshot, expires) => {
          const packing = pack((data) => {
            rebaseTest.canvases.push(new WeakRef(data.canvas));
            onSnapshot?.(data);
          }, expires);
          rebaseTest.encoded = packing.then(() => true);
          return packing;
        };
      });
      const cdp = await other.context().newCDPSession(other);
      for (let attempt = 0; attempt < 5; attempt++) {
        await other.evaluate((attempt) => {
          const { painter, rebaseTest } = globalThis;
          painter.paint('blue', 90, 22 + attempt);
          rebaseTest.saving = painter.storage.save();
          return rebaseTest.encoded;
        }, attempt);
        await other.clock.runFor(30001);
        await other.evaluate(() => globalThis.rebaseTest.saving);
        assert.equal(await rebasePending(other), 0);
        await cdp.send('HeapProfiler.collectGarbage');
        await cdp.send('HeapProfiler.collectGarbage');
        assert.deepEqual(
          await other.evaluate(() => ({
            total: globalThis.rebaseTest.canvases.length,
            retained: globalThis.rebaseTest.canvases.filter((ref) =>
              ref.deref(),
            ).length,
            blocked: globalThis.rebaseTest.blocked,
          })),
          { total: attempt + 1, retained: 0, blocked: true },
        );
      }
      await page.evaluate(() => {
        globalThis.painter.paint('red', 90, 77);
        globalThis.remoteSaving = globalThis.painter.storage.save();
      });
      await other.evaluate(async () => {
        globalThis.rebaseTest.unblock();
        await globalThis.rebaseTest.drained;
      });
      await page.evaluate(() => globalThis.remoteSaving);
      await other.evaluate(() => {
        globalThis.painter.paint('blue', 0, 44);
        return globalThis.painter.storage.save();
      });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1024, 1536])),
        {
          sequence: 8,
          samples: [
            ['red', 11],
            ['blue', 44],
            ['red', 77],
          ],
        },
      );
      assert.equal(
        await other.evaluate(() => globalThis.painter.read(['A'])),
        8,
      );
      await cdp.detach();
    },
  ],
  ...[false, true].map((pending) => [
    `Q911: one reload budget covers a held store ${pending ? 'with pending paint' : 'without a fallback'} and fences a late room result`,
    async (page) => {
      await clockPainter(page);
      await holdSphereStore(page);
      await page.evaluate((pending) => {
        const { painter, rebaseTest } = globalThis;
        if (pending) {
          painter.paint('red', 0, 22);
          rebaseTest.saving = painter.storage.save();
        }
        painter.sphere.clear();
        rebaseTest.loading = painter.storage.use('A').then(() => {
          rebaseTest.ready = true;
        });
      }, pending);
      await page.clock.runFor(2999);
      assert.equal(
        await page.evaluate(() => !!globalThis.rebaseTest.ready),
        false,
      );
      await page.clock.runFor(2);
      assert.equal(
        await page.evaluate(() => !!globalThis.rebaseTest.ready),
        true,
      );
      assert.deepEqual(
        (await liveSamples(page))[1],
        pending ? ['red', 22] : ['empty', 0],
      );
      await page.evaluate(() => {
        const { painter, rebaseTest } = globalThis;
        painter.sphere.clear();
        rebaseTest.switching = painter.storage.use('B').then(() => {
          painter.paint('blue', 0, 33);
        });
      });
      await page.clock.runFor(3001);
      await page.evaluate(() => globalThis.rebaseTest.switching);
      await page.evaluate(async () => {
        const { painter, rebaseTest } = globalThis;
        rebaseTest.unblock();
        await rebaseTest.drained;
        await rebaseTest.saving;
        // A transaction queued after the abandoned reads is a deterministic barrier.
        await painter.read('A');
      });
      assert.deepEqual((await liveSamples(page))[1], ['blue', 33]);
    },
  ]),
  ...[false, true].map((fenced) => [
    `Q1294: a save that commits late in the reload budget ${fenced ? 'cannot overwrite newer paint' : 'still shows its paint'}`,
    async (page) => {
      await clockPainter(page);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        await painter.storage.save();
        painter.paint('blue', 0, 22);
        painter.holdSave();
        painter.sphere.clear();
        // Let the first (pre-commit) read decode; hold the refresh's decode.
        const native = globalThis.createImageBitmap;
        const test = (globalThis.lateRefresh = {});
        const firstDecoded = new Promise((resolve) => (test.decoded = resolve));
        test.held = new Promise((resolve) => (test.hit = resolve));
        test.gate = new Promise((resolve) => (test.open = resolve));
        test.closed = new Promise((resolve) => (test.close = resolve));
        let calls = 0;
        globalThis.createImageBitmap = async (...args) => {
          const call = ++calls;
          if (call === 2) {
            globalThis.createImageBitmap = native;
            test.hit();
            await test.gate;
          }
          const bitmap = await native(...args);
          if (call === 1) test.decoded();
          if (call === 2) {
            const close = bitmap.close.bind(bitmap);
            bitmap.close = () => {
              close();
              test.close();
            };
          }
          return bitmap;
        };
        test.loading = painter.storage.use('A').then(() => (test.ready = true));
        await firstDecoded;
      });
      await page.clock.runFor(2000);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.release();
        await painter.saving;
        await globalThis.lateRefresh.held;
      });
      // The refresh decode misses the shared deadline; use() shows the old read.
      await page.clock.runFor(1001);
      await page.evaluate(() => globalThis.lateRefresh.loading);
      assert.deepEqual((await liveSamples(page))[1], ['red', 11]);
      if (fenced)
        await page.evaluate(() => globalThis.painter.paint('red', 0, 33));
      await page.evaluate(async () => {
        const { painter, lateRefresh } = globalThis;
        lateRefresh.open();
        await lateRefresh.closed;
        // An IndexedDB task runs after the late show's microtasks drain.
        await painter.read('A');
      });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        { sequence: 2, samples: [['blue', 22]] },
      );
      assert.deepEqual(
        (await liveSamples(page))[1],
        fenced ? ['red', 33] : ['blue', 22],
      );
      if (fenced) return;
      // The room now carries the committed revision, so the next save is current.
      await page.evaluate(() => {
        globalThis.painter.paint('red', 90, 44);
        return globalThis.painter.storage.save();
      });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024, 1536])),
        {
          sequence: 3,
          samples: [
            ['blue', 22],
            ['red', 44],
          ],
        },
      );
    },
  ]),
  [
    'Q1295: a restored fallback whose reservation rejects later still saves',
    async (page) => {
      await clockPainter(page);
      await holdSphereStore(page);
      await page.evaluate(() => {
        const { painter, rebaseTest } = globalThis;
        painter.paint('red', 0, 22);
        rebaseTest.saving = painter.storage.save();
        painter.sphere.clear();
        rebaseTest.loading = painter.storage.use('A');
      });
      await page.clock.runFor(3001);
      await page.evaluate(() => globalThis.rebaseTest.loading);
      assert.deepEqual((await liveSamples(page))[1], ['red', 22]);
      const results = await page.evaluate(async () => {
        const { painter, rebaseTest } = globalThis;
        // Abort the queued counter transaction once the held store drains.
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (value, key) {
          if (Array.isArray(key)) throw new Error('counter write refused');
          return put.call(this, value, key);
        };
        rebaseTest.unblock();
        await rebaseTest.drained;
        const first = await rebaseTest.saving;
        IDBObjectStore.prototype.put = put;
        const later = [];
        for (let i = 0; i < 3; i++) later.push(await painter.storage.save());
        return [first, ...later];
      });
      assert.deepEqual(results, [false, true, true, true]);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        { sequence: 3, samples: [['red', 22]] },
      );
      assert.deepEqual((await liveSamples(page))[1], ['red', 22]);
    },
  ],
];

async function deferCenter(page, color = 'red', age = 11) {
  await page.evaluate(
    ([color, age]) => {
      const { painter } = globalThis;
      painter.paint(color, -90, age - 1);
      painter.holdSave();
      painter.paint(color, 0, age);
    },
    [color, age],
  );
  await page.clock.runFor(4000);
}

const journalCases = [
  [
    'Q1076/Q1088: a valid journal backlog yields to the heartbeat and keeps the JPEG visible across the restore deadline',
    async (page) => {
      await openPainter(page);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        const timer = window.setTimeout;
        window.setTimeout = (fn, delay, ...args) =>
          timer(fn, delay === 4000 ? 75 : delay, ...args);
        painter.sphere.calib = { fovH: 45, fovV: 30, tiltDegPerUnit: 1 };
        painter.paint('blue', 90, 1);
        await painter.storage.save();
        painter.sphere.calib = { fovH: 73, fovV: 40, tiltDegPerUnit: 1 };
        painter.paint('red', -90, 10);
        painter.holdSave();
        painter.paint('red', 0, 11);
      });
      await waitForSequence(page, 3, ['A', 3]);
      // Expand a real writer's cumulative patch into independent reservations.
      // Each has a later center capture and the same disjoint left footprint.
      await page.evaluate(async () => {
        const template = await globalThis.painter.read(['A', 3]);
        const db = await new Promise((resolve) => {
          const open = indexedDB.open('ghostjack-sphere');
          open.onsuccess = () => resolve(open.result);
        });
        const tx = db.transaction('spheres', 'readwrite');
        const store = tx.objectStore('spheres');
        const center = template.edit;
        for (let n = 1; n < 20; n++) {
          const ages = template.ages.map((age) => (age === 11 ? age + n : age));
          const sequence = template.sequence + 2 * n;
          const reservations = template.reservations.map((r) => ({
            ...r,
            sequence: r.sequence + 2 * n,
          }));
          const captureTimes = {
            ...template.captureTimes,
            [center]: template.captureTimes[center] + n * 1000,
          };
          store.put(
            { ...template, ages, sequence, captureTimes, reservations },
            ['A', sequence],
          );
          store.put(sequence, ['A']);
        }
        await new Promise((resolve, reject) => {
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
        });
        db.close();
      });
      const reader = await page.context().newPage();
      await reader.goto(page.url());
      await page.close();
      const cdp = await reader.context().newCDPSession(reader);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
      const result = await reader.evaluate(async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const s = createSphere();
        const start = performance.now();
        let last = start,
          longest = 0,
          baseAt,
          finish;
        const recovered = new Promise((resolve) => (finish = resolve));
        const pixel = (x) =>
          Array.from(s.canvas.getContext('2d').getImageData(x, 512, 1, 1).data);
        const center = () => s.ages[128 * 512 + 256];
        s.onChange(() => {
          if (baseAt === undefined && pixel(1536)[2] > 240) {
            last = performance.now();
            baseAt = last - start;
          }
          if (center() === 30) finish();
        });
        const tick = () => {
          const now = performance.now();
          if (baseAt !== undefined) longest = Math.max(longest, now - last);
          last = now;
        };
        const heartbeat = setInterval(tick, 20);
        let receiveCalibration;
        const calibration = new Promise(
          (resolve) => (receiveCalibration = resolve),
        );
        const initial = await keep(s).use('A', () => true, receiveCalibration);
        const elapsed = performance.now() - start;
        const atReturn = [s.painted, pixel(1536), center()];
        await recovered;
        const late = await calibration;
        tick();
        clearInterval(heartbeat);
        return {
          baseAt,
          initial,
          late,
          elapsed,
          atReturn,
          longest,
          final: [pixel(1024), center()],
        };
      });
      assert.equal(result.initial.fovH, 45);
      assert.equal(result.late.fovH, 73);
      assert.ok(result.baseAt < 3000, JSON.stringify(result));
      assert.ok(result.elapsed < 3500, JSON.stringify(result));
      assert.ok(result.longest < 450, JSON.stringify(result));
      assert.ok(result.atReturn[0] > 0);
      assert.ok(result.atReturn[1][2] > 240 && result.atReturn[1][3] === 255);
      assert.ok(result.atReturn[2] < 30);
      assert.deepEqual(result.final, [[255, 0, 0, 255], 30]);
    },
    90000,
  ],
  ...[1, 2].map((failures) => [
    `Q1077: deferred paint gets one quiet checkpoint retry after ${failures} aborted journal puts`,
    async (page) => {
      await seedCheckpoint(page);
      await page.evaluate((failures) => {
        const put = IDBObjectStore.prototype.put;
        globalThis.painter.attempts = 0;
        IDBObjectStore.prototype.put = function (value, key) {
          const req = put.call(this, value, key);
          if (
            Array.isArray(key) &&
            key[0] === 'A' &&
            key[1] === 3 &&
            ++globalThis.painter.attempts <= failures
          )
            this.transaction.abort();
          return req;
        };
      }, failures);
      const attempts = () => page.evaluate(() => globalThis.painter.attempts);
      await deferCenter(page);
      // Read behind the put transaction before advancing the quiet clock.
      await page.waitForFunction(() => globalThis.painter.attempts === 1);
      assert.equal(await storedSequence(page, ['A', 3]), 0);
      await page.clock.runFor(3999);
      assert.equal(await attempts(), 1);
      await page.clock.runFor(1);
      await page.waitForFunction(() => globalThis.painter.attempts === 2);
      assert.equal(
        await storedSequence(page, ['A', 3]),
        failures === 1 ? 3 : 0,
      );
      await page.clock.runFor(8000);
      assert.equal(await attempts(), 2);
      assert.equal(await storedSequence(page), 1);
      await page.reload();
      await openPainter(page);
      assert.deepEqual(
        (await liveSamples(page))[1],
        failures === 1 ? ['red', 11] : ['blue', 1],
      );
    },
  ]),
  [
    'Q1078: a whole-room replacement retires a departed writer and preserves a newer peer checkpoint',
    async (page) => {
      await seedCheckpoint(page);
      const replacement = await secondPainter(page);
      const peer = await secondPainter(page);
      await peer.clock.install();
      await peer.clock.pauseAt(await peer.evaluate(() => Date.now() + 1000));
      await deferCenter(page);
      await waitForSequence(page, 3, ['A', 3]);
      await page.close();
      await replacement.evaluate(async () => {
        const { createSphere } = await import('/sphere.js');
        const { painter } = globalThis;
        const projected = createSphere();
        projected.replaceWith(painter.sphere);
        painter.sphere.replaceWith(projected);
        painter.holdSave();
      });
      await peer.waitForFunction(
        async () => (await globalThis.painter.read(['A'])) === 4,
      );
      await deferCenter(peer, 'blue', 25);
      await waitForSequence(peer, 6, ['A', 6]);
      await replacement.evaluate(async () => {
        const { painter } = globalThis;
        painter.release();
        await painter.saving;
      });
      assert.equal(await storedSequence(peer), 4);
      assert.equal(await storedSequence(peer, ['A', 3]), 0);
      assert.equal(await storedSequence(peer, ['A', 6]), 6);
      await replacement.reload();
      await openPainter(replacement);
      assert.deepEqual(await liveSamples(replacement), [
        ['blue', 24],
        ['blue', 25],
        ['empty', 0],
      ]);
    },
  ],
  [
    'Q1092: repeated paint bounds blocked write transactions across JPEG expiry and preserves peer ordering',
    async (page) => {
      await seedCheckpoint(page);
      const peer = await secondPainter(page);
      await holdSphereStore(peer);
      await page.evaluate(() => {
        const { painter } = globalThis;
        const transaction = IDBDatabase.prototype.transaction;
        painter.pendingWrites = 0;
        IDBDatabase.prototype.transaction = function (...args) {
          const tx = transaction.apply(this, args);
          if (
            this.name === 'ghostjack-sphere' &&
            tx.mode === 'readwrite' &&
            tx.objectStoreNames.contains('spheres')
          ) {
            painter.pendingWrites++;
            const settled = () => painter.pendingWrites--;
            tx.addEventListener('complete', settled);
            tx.addEventListener('abort', settled);
          }
          return tx;
        };
        painter.paint('red', -90, 11);
        painter.holdSave();
      });
      const counts = [];
      for (let i = 0; i < 18; i++) {
        await page.evaluate(() => globalThis.painter.paint('blue', 0, 11));
        await page.clock.runFor(4000);
        counts.push(
          await page.evaluate(async () => {
            // Let IndexedDB deliver abort events before counting live writes.
            await indexedDB.databases();
            return globalThis.painter.pendingWrites;
          }),
        );
        if (i === 7) {
          assert.equal(
            await page.evaluate(() => globalThis.painter.saving),
            false,
          );
          assert.ok((await attemptCount(page)) >= 2);
        }
      }
      assert.ok((await attemptCount(page)) >= 3);
      assert.ok(
        counts.every((n) => n > 0 && n <= 3),
        counts.join(', '),
      );
      // These two local edits land in the same cumulative save, on opposite
      // sides of the peer's reservation. All three tie on capture time.
      await page.evaluate(() => globalThis.painter.paint('red', -90, 11));
      await page.clock.runFor(4000);
      await peer.evaluate(() => {
        const { painter } = globalThis;
        for (const yaw of [-90, 0, 90]) painter.paint('blue', yaw, 11);
        painter.saving = painter.storage.save();
      });
      await page.evaluate(() => globalThis.painter.paint('red', 0, 11));
      await page.clock.runFor(4000);
      await peer.evaluate(() => globalThis.rebaseTest.unblock());
      await peer.evaluate(() => globalThis.painter.saving);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.release();
        const { testPendingSaves } = await import('/sphere.js');
        while (testPendingSaves.has('A'))
          await Promise.all(
            [...testPendingSaves.get('A')].map((entry) => entry.done),
          );
      });
      assert.deepEqual(
        (
          await peer.evaluate(() =>
            globalThis.painter.stored([512, 1024, 1536]),
          )
        ).samples,
        [
          ['blue', 11],
          ['red', 11],
          ['blue', 11],
        ],
      );
      assert.equal(
        await page.evaluate(() => globalThis.painter.pendingWrites),
        0,
      );
    },
    30000,
  ],
  [
    'Q1209: reconnects and room switches do not pile up blocked write transactions',
    async (page) => {
      await seedCheckpoint(page);
      const peer = await secondPainter(page);
      await holdSphereStore(peer);
      await page.evaluate(() => {
        const { painter } = globalThis;
        const transaction = IDBDatabase.prototype.transaction;
        painter.pendingWrites = 0;
        IDBDatabase.prototype.transaction = function (...args) {
          const tx = transaction.apply(this, args);
          if (
            this.name === 'ghostjack-sphere' &&
            tx.mode === 'readwrite' &&
            tx.objectStoreNames.contains('spheres')
          ) {
            painter.pendingWrites++;
            const settled = () => painter.pendingWrites--;
            tx.addEventListener('complete', settled);
            tx.addEventListener('abort', settled);
          }
          return tx;
        };
      });
      // Each cycle gives the keeper a fresh room object for the same storage
      // key (a reconnect, or a switch away and back), then paints and waits
      // for the quiet autosave. The peer holds the store throughout.
      const counts = [];
      for (let i = 0; i < 12; i++) {
        await page.evaluate((i) => {
          const { painter } = globalThis;
          if (i % 3 === 2) painter.storage.use('B').catch(() => {});
          painter.storage.use('A').catch(() => {});
          painter.paint(i % 2 ? 'red' : 'blue', 0, 11 + i);
        }, i);
        await page.clock.runFor(4000);
        counts.push(
          await page.evaluate(async () => {
            // Let IndexedDB deliver abort events before counting live writes.
            await indexedDB.databases();
            return globalThis.painter.pendingWrites;
          }),
        );
      }
      assert.ok(
        counts.every((n) => n > 0 && n <= 3),
        counts.join(', '),
      );
      // Once the peer lets go, every write settles and a fresh save still
      // lands the latest paint.
      await peer.evaluate(() => globalThis.rebaseTest.unblock());
      const settled = () =>
        page.evaluate(async () => {
          const { testPendingSaves } = await import('/sphere.js');
          await indexedDB.databases();
          return (
            !testPendingSaves.has('A') && !globalThis.painter.pendingWrites
          );
        });
      for (let tries = 0; tries < 30 && !(await settled()); tries++)
        await page.clock.runFor(1000);
      assert.ok(await settled());
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', 0, 30);
        painter.saving = painter.storage.save();
      });
      await page.clock.runFor(4000);
      assert.equal(await page.evaluate(() => globalThis.painter.saving), true);
      assert.deepEqual(
        (await page.evaluate(() => globalThis.painter.stored([1024]))).samples,
        [['red', 30]],
      );
      for (let tries = 0; tries < 30 && !(await settled()); tries++)
        await page.clock.runFor(1000);
      assert.ok(await settled());
    },
    40000,
  ],
  [
    'Q1209: an earlier room keeps blocked writes for paint newer rooms did not replace',
    async (page) => {
      await seedCheckpoint(page);
      const peer = await secondPainter(page);
      await holdSphereStore(peer);
      // The first room's paint at -90 degrees is never painted over; the
      // later rooms for the same key paint only the center.
      for (let i = 0; i < 6; i++) {
        await page.evaluate((i) => {
          const { painter } = globalThis;
          if (i) painter.storage.use('A').catch(() => {});
          painter.paint(i ? 'blue' : 'red', i ? 0 : -90, 11 + i);
        }, i);
        await page.clock.runFor(4000);
      }
      await peer.evaluate(() => globalThis.rebaseTest.unblock());
      for (let i = 0; i < 30; i++) await page.clock.runFor(1000);
      await peer.reload();
      await openPainter(peer);
      assert.deepEqual(
        await peer.evaluate(() => globalThis.painter.samples([512, 1024])),
        [
          ['red', 11],
          ['blue', 16],
        ],
      );
    },
    60000,
  ],
  [
    'Q1079: a blocked store keeps one journal writer and commits the latest cumulative edit on unlock',
    async (page) => {
      await seedCheckpoint(page);
      await holdSphereStore(page);
      await page.evaluate(() => {
        const all = Promise.allSettled;
        const stats = (globalThis.groups = {
          pending: 0,
          entries: 0,
          peak: 0,
          peakEntries: 0,
        });
        Promise.allSettled = function (items) {
          stats.peak = Math.max(stats.peak, ++stats.pending);
          stats.entries += items.length;
          stats.peakEntries = Math.max(stats.peakEntries, stats.entries);
          return all.call(this, items).finally(() => {
            stats.pending--;
            stats.entries -= items.length;
          });
        };
        const { painter } = globalThis;
        const pack = painter.sphere.pack;
        stats.snapshotCanvases = 0;
        painter.sphere.pack = (onSnapshot, expires) =>
          pack((data) => {
            stats.snapshotCanvases++;
            onSnapshot(data);
          }, expires);
        painter.paint('red', -90, 5);
        painter.holdSave();
      });
      for (let age = 11; age <= 16; age++) {
        await page.evaluate(
          (age) => globalThis.painter.paint('red', 0, age),
          age,
        );
        await page.clock.runFor(4000);
      }
      const stats = await page.evaluate(() => globalThis.groups);
      assert.equal(stats.snapshotCanvases, 1);
      assert.ok(
        stats.peak <= 2 && stats.peakEntries <= 9,
        JSON.stringify(stats),
      );
      await page.evaluate(() => globalThis.rebaseTest.unblock());
      await waitForSequence(page, 8, ['A', 8]);
      await page.evaluate(() => globalThis.painter.release());
      await waitForSequence(page, 8);
      assert.deepEqual(
        (await page.evaluate(() => globalThis.painter.stored([512, 1024])))
          .samples,
        [
          ['red', 5],
          ['red', 16],
        ],
      );
      assert.equal(await storedSequence(page, ['A', 8]), 0);
    },
  ],
];

const crossTabCases = [
  ...['reload', 'release'].map((outcome) => [
    `Q1023: deferred paint survives a held JPEG until ${outcome}`,
    async (page) => {
      await seedCheckpoint(page);
      const peer = outcome === 'reload' ? await secondPainter(page) : null;
      await holdNextJpeg(page);
      await page.evaluate(() => globalThis.painter.paint('red', -90, 5));
      await page.clock.runFor(4000);
      await page.evaluate(() => globalThis.painter.held);
      await page.evaluate(() => globalThis.painter.paint('red', 0, 11));
      const checkpointKey = ['A', 3];
      await page.clock.runFor(3999);
      assert.equal(await storedSequence(page, checkpointKey), 0);
      await page.clock.runFor(1);
      assert.equal(await attemptCount(page), 1);
      await waitForSequence(page, 3, checkpointKey);
      await assertCheckpoint(page, 1, 'blue', 1);

      if (outcome === 'reload') {
        await page.reload(); // Discard the encoder, watcher, and in-memory fallback.
        await openPainter(page);
        assert.deepEqual(await liveSamples(page), [
          ['red', 5],
          ['red', 11],
          ['empty', 0],
        ]);
        await peer.evaluate(() => {
          globalThis.painter.paint('blue', 0, 22);
          return globalThis.painter.storage.save();
        });
        await page.evaluate(() => {
          globalThis.painter.paint('red', 90, 33);
          return globalThis.painter.storage.save();
        });
      } else {
        // The first JPEG only covers the left. Hold the second JPEG to inspect
        // the interval between their commits.
        await holdNextJpeg(page);
        await page.evaluate(() => globalThis.painter.release());
        await page.evaluate(() => globalThis.painter.held);
        await assertCheckpoint(page, 2, 'blue', 1);
        assert.equal(await storedSequence(page, checkpointKey), 3);
        await page.evaluate(() => globalThis.painter.release());
        await waitForSequence(page, 3);
        await waitForAttempt(page);
      }
      assert.equal(await storedSequence(page, checkpointKey), 0);
      const samples =
        outcome === 'release'
          ? [
              ['red', 5],
              ['red', 11],
              ['empty', 0],
            ]
          : [
              ['red', 5],
              ['blue', 22],
              ['red', 33],
            ];
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1024, 1536])),
        {
          sequence: outcome === 'release' ? 3 : 5,
          samples,
        },
      );
      await page.reload();
      await openPainter(page);
      assert.deepEqual(await liveSamples(page), samples);
    },
  ]),
  [
    'Q1023: two deferred checkpoints restore disjoint paint and the newer overlap before any JPEG exists',
    async (page) => {
      await clockPainter(page);
      const peer = await secondPainter(page);
      await peer.clock.install();
      await peer.clock.pauseAt(await peer.evaluate(() => Date.now() + 1000));
      for (const [tab, color, side, age, sequence] of [
        [page, 'red', -90, 10, 2],
        [peer, 'blue', 90, 20, 4],
      ]) {
        await tab.evaluate(
          ([color, side, age]) => {
            const { painter } = globalThis;
            painter.paint(color, side, age);
            painter.holdSave();
            painter.paint(color, 0, age + 1);
          },
          [color, side, age],
        );
        await tab.clock.runFor(4000);
        await waitForSequence(tab, sequence, ['A', sequence]);
      }
      await page.reload();
      await openPainter(page);
      const samples = [
        ['red', 10],
        ['blue', 21],
        ['blue', 20],
      ];
      assert.deepEqual(await liveSamples(page), samples);
      assert.equal(await storedSequence(page), 0);
      await page.evaluate(() => globalThis.painter.storage.save());
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1024, 1536])),
        { sequence: 5, samples },
      );
      assert.deepEqual(
        await page.evaluate(async () => {
          const { painter } = globalThis;
          return [
            !!(await painter.read(['A', 2])),
            !!(await painter.read(['A', 4])),
          ];
        }),
        [false, false],
      );
    },
  ],
  [
    'Q1024: the save deadline drains queued paint while the old merge decode is still held',
    async (page) => {
      const other = await rebasePair(page);
      await holdRebase(other, 'decode');
      await other.evaluate(() => globalThis.painter.paint('blue', 0, 33));
      await other.clock.runFor(29999);
      assert.equal(await rebasePending(other), 1);
      assert.equal(
        await other.evaluate(() => !!globalThis.rebaseTest.settled),
        false,
      );
      assert.equal(await storedSequence(page), 1);
      await other.clock.runFor(1);
      await waitForSequence(page, 3);
      await waitForAttempt(other);
      const durable = () =>
        page.evaluate(async () => {
          const { painter } = globalThis;
          return [
            (await painter.read('A')).revision,
            await painter.stored([512, 1024, 1536]),
          ];
        });
      const expected = [
        2,
        {
          sequence: 3,
          samples: [
            ['red', 11],
            ['blue', 33],
            ['blue', 22],
          ],
        },
      ];
      assert.deepEqual(await durable(), expected);
      await other.evaluate(() => globalThis.rebaseTest.release());
      assert.equal(
        await other.evaluate(() => globalThis.rebaseTest.closed),
        true,
      );
      assert.deepEqual(await durable(), expected);
    },
  ],
  ...[false, true].map((paintRight) => [
    `Q1021: a center autosave deferred behind a held left JPEG keeps newer peer paint${paintRight ? ' alongside a later right edit' : ''}`,
    async (page) => {
      await seedCheckpoint(page);
      const other = await secondPainter(page);
      await holdNextJpeg(page);
      await page.evaluate(() => globalThis.painter.paint('red', -90, 5));
      await page.clock.runFor(4000);
      await page.evaluate(() => globalThis.painter.held);
      await page.evaluate(() => globalThis.painter.paint('red', 0, 11));
      await page.clock.runFor(3999);
      assert.equal(
        await page.evaluate(() => globalThis.painter.read(['A'])),
        2,
      );
      await page.clock.runFor(1);
      assert.equal(await attemptCount(page), 1);

      await other.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 22);
        return painter.storage.save();
      });
      const durable = () =>
        other.evaluate(() => globalThis.painter.stored([512, 1024, 1536]));
      const before = await durable();
      assert.deepEqual(before.samples, [
        ['empty', 0],
        ['blue', 22],
        ['empty', 0],
      ]);
      if (paintRight)
        await page.evaluate(() => globalThis.painter.paint('red', 90, 33));

      await page.evaluate(async () => {
        const { testPendingSaves } = await import('/sphere.js');
        const [held] = testPendingSaves.get('A');
        globalThis.painter.release();
        await held.done;
      });
      await waitForAttempt(page);
      assert.equal(await attemptCount(page), 2);
      const samples = [
        ['red', 5],
        ['blue', 22],
        paintRight ? ['red', 33] : ['empty', 0],
      ];
      assert.deepEqual(await durable(), {
        sequence: paintRight ? 5 : 4,
        samples,
      });
      assert.equal(before.sequence, 4);
      assert.deepEqual(await liveSamples(page), samples);
    },
  ]),
  [
    'Q1022: a quiet retry keeps the newer center and writes the disjoint part of the failed edit',
    async (page) => {
      await seedCheckpoint(page);
      const other = await secondPainter(page);
      await abortSphereWrites(page, 1);
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', -90, 5);
        painter.paint('red', 0, 11);
      });
      await page.clock.runFor(4000);
      await waitForAttempt(page);
      assert.equal(await attemptCount(page), 1);
      await assertCheckpoint(page, 1, 'blue', 1);

      await other.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 22);
        return painter.storage.save();
      });
      const durable = () =>
        other.evaluate(() => globalThis.painter.stored([512, 1024]));
      assert.deepEqual(await durable(), {
        sequence: 3,
        samples: [
          ['empty', 0],
          ['blue', 22],
        ],
      });

      // No new paint in the first tab. Its quiet retry still owns the left.
      await page.clock.runFor(4000);
      await waitForAttempt(page);
      assert.equal(await attemptCount(page), 2);
      assert.deepEqual(await durable(), {
        sequence: 3,
        samples: [
          ['red', 5],
          ['blue', 22],
        ],
      });
    },
  ],
  ...['manual', 'automatic', 'same-edit', 'fallback'].map((retry) => [
    `Q848: expired rebase ${retry} retry retains dirty pixel reservations`,
    async (page) => {
      const other = await rebasePair(page);
      await holdRebase(other);
      if (retry === 'fallback') {
        await other.evaluate(async () => {
          const { painter, rebaseTest } = globalThis;
          painter.sphere.clear();
          await painter.storage.use('B');
          painter.sphere.clear();
          rebaseTest.loading = painter.storage.use('A');
        });
        await other.clock.runFor(3001);
        await other.evaluate(() => globalThis.rebaseTest.loading);
      }
      await page.evaluate(() => {
        globalThis.painter.paint('red', 90, 33);
        return globalThis.painter.storage.save();
      });
      await other.clock.runFor(retry === 'fallback' ? 27000 : 30001);
      assert.equal(await rebasePending(other), 0);
      await other.evaluate(async () => {
        const test = globalThis.rebaseTest;
        await test.saving;
        test.release();
        test.restore();
      });
      if (retry !== 'same-edit')
        await other.evaluate(() => globalThis.painter.paint('blue', 0, 44));
      if (retry === 'automatic') await other.clock.runFor(4000);
      else await other.evaluate(() => globalThis.painter.storage.save());
      await waitForAttempt(other);
      const expected = {
        sequence: retry === 'same-edit' ? 3 : 4,
        samples: [
          ['red', 11],
          retry === 'same-edit' ? ['empty', 0] : ['blue', 44],
          ['red', 33],
        ],
      };
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1024, 1536])),
        expected,
      );
      await other.reload();
      await openPainter(other);
      assert.deepEqual(
        await other.evaluate(() =>
          globalThis.painter.stored([512, 1024, 1536]),
        ),
        expected,
      );
      assert.equal(
        await other.evaluate(
          () => globalThis.painter.sphere.ages[128 * 512 + 384],
        ),
        33,
      );
    },
  ]),
  ...['split', 'decode'].map((phase) => [
    `Q849: one save deadline bounds ${phase} and rejects late continuations`,
    async (page) => {
      const other = await rebasePair(page);
      await holdRebase(other, phase);
      if (phase === 'split') {
        await other.clock.runFor(20000);
        await other.evaluate(() => globalThis.rebaseTest.release());
        // Poll on Node time while the browser clock stays paused.
        await other.waitForFunction(
          () => globalThis.rebaseTest.secondReady,
          null,
          { polling: 10 },
        );
        await other.clock.runFor(9999);
        assert.equal(await rebasePending(other), 1);
        await other.clock.runFor(2);
      } else await other.clock.runFor(120000);
      assert.equal(await rebasePending(other), 0);
      await other.evaluate(async (phase) => {
        const test = globalThis.rebaseTest;
        await test.saving;
        if (phase === 'split') {
          test.restore();
          test.releaseSecond();
        } else test.release();
      }, phase);
      // A fresh transaction queues behind any incorrectly resumed late write.
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1536])),
        {
          sequence: 1,
          samples: [
            ['red', 11],
            ['empty', 0],
          ],
        },
      );
      if (phase === 'decode')
        assert.equal(
          await other.evaluate(() => globalThis.rebaseTest.closed),
          true,
        );
    },
  ]),
  [
    'Q849: revision retries share the first save deadline',
    async (page) => {
      const other = await rebasePair(page);
      await holdRebase(other, 'retries');
      await other.clock.runFor(15000);
      await page.evaluate(() => {
        globalThis.painter.paint('red', 0, 33);
        return globalThis.painter.storage.save();
      });
      await other.evaluate(() => globalThis.rebaseTest.release());
      await other.waitForFunction(
        () => globalThis.rebaseTest.readyRound === 3,
        null,
        { polling: 10 },
      );
      await other.clock.runFor(14999);
      assert.equal(await rebasePending(other), 1);
      await other.clock.runFor(2);
      assert.equal(await rebasePending(other), 0);
      await other.evaluate(async () => {
        const test = globalThis.rebaseTest;
        await test.saving;
        test.restore();
        test.release();
      });
      await settleSphereWrites(other);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1024, 1536])),
        {
          sequence: 3,
          samples: [
            ['red', 11],
            ['red', 33],
            ['empty', 0],
          ],
        },
      );
    },
  ],
  ...['reservation', 'commit'].map((phase) => [
    `Q849: a queued ${phase} expires without a late write`,
    async (page) => {
      const other = await rebasePair(page);
      if (phase === 'commit') await holdRebase(other);
      await other.evaluate(async (phase) => {
        const { testPendingSaves } = await import('/sphere.js');
        const test = (globalThis.rebaseTest ??= { testPendingSaves });
        const db = await new Promise((resolve) => {
          const r = indexedDB.open('ghostjack-sphere', 1);
          r.onsuccess = () => resolve(r.result);
        });
        const tx = db.transaction('spheres', 'readwrite');
        test.blocked = true;
        test.unblock = () => (test.blocked = false);
        test.drained = new Promise(
          (resolve) =>
            (tx.oncomplete = () => {
              db.close();
              resolve();
            }),
        );
        const store = tx.objectStore('spheres');
        const hold = () => {
          if (test.blocked) store.get('A').onsuccess = hold;
        };
        hold();
        if (phase === 'reservation') {
          globalThis.painter.paint('blue', 90, 22);
          test.saving = globalThis.painter.storage.save();
        } else {
          // Queue the final write behind the held transaction.
          const native = IDBDatabase.prototype.transaction;
          test.queued = new Promise((resolve) => {
            IDBDatabase.prototype.transaction = function (...args) {
              const result = native.apply(this, args);
              if (args[1] === 'readwrite') {
                IDBDatabase.prototype.transaction = native;
                resolve();
              }
              return result;
            };
          });
          test.restore();
          test.release();
          await test.queued;
        }
      }, phase);
      await other.clock.runFor(30001);
      assert.equal(await rebasePending(other), 0);
      await other.evaluate(async () => {
        const test = globalThis.rebaseTest;
        await test.saving;
        test.unblock();
        await test.drained;
      });
      await settleSphereWrites(other);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1536])),
        {
          sequence: 1,
          samples: [
            ['red', 11],
            ['empty', 0],
          ],
        },
      );
    },
  ]),
  [
    'Q851: rebase JPEG released just before the deadline still commits',
    async (page) => {
      const other = await rebasePair(page);
      await holdRebase(other);
      await other.clock.runFor(29999);
      assert.equal(await rebasePending(other), 1);
      await other.evaluate(async () => {
        const test = globalThis.rebaseTest;
        test.restore();
        test.release();
        await test.saving;
      });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1536])),
        {
          sequence: 2,
          samples: [
            ['red', 11],
            ['blue', 22],
          ],
        },
      );
    },
  ],
  ...['null', 'zero-byte'].map((result) => [
    `Q845: retry after a ${result} encode keeps the newer tab's overlapping paint`,
    async (page) => {
      await clockPainter(page);
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', 0, 5);
        return painter.storage.save();
      });
      const other = await secondPainter(page);
      await page.evaluate((result) => {
        const native = HTMLCanvasElement.prototype.toBlob;
        HTMLCanvasElement.prototype.toBlob = function (callback) {
          HTMLCanvasElement.prototype.toBlob = native;
          queueMicrotask(() =>
            callback(
              result === 'null' ? null : new Blob([], { type: 'image/jpeg' }),
            ),
          );
        };
        globalThis.painter.paint('red', -90, 11);
      }, result);
      await page.clock.runFor(4000);
      await waitForAttempt(page);
      await assertCheckpoint(page, 1, 'red', 5);
      await other.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('blue', -90, 22);
        return painter.storage.save();
      });
      const durable = () =>
        other.evaluate(() => globalThis.painter.stored([512, 1024, 1536]));
      assert.deepEqual(await durable(), {
        sequence: 3,
        samples: [
          ['blue', 22],
          ['red', 5],
          ['empty', 0],
        ],
      });
      await page.evaluate(() => globalThis.painter.paint('red', 90, 33));
      await page.clock.runFor(4000);
      await waitForAttempt(page);
      assert.deepEqual(await durable(), {
        sequence: 4,
        samples: [
          ['blue', 22],
          ['red', 5],
          ['red', 33],
        ],
      });
    },
  ]),
  ...[false, true].map((reverse) => [
    `Q816: newer overlapping capture wins when two tabs write ${reverse ? 'in reverse capture order' : 'in capture order'}`,
    async (page) => {
      await openPainter(page);
      const other = await secondPainter(page);
      // Each page has its own sphere module, but shares the IndexedDB record.
      // Hold both snapshots after capture so their writes can finish either way.
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        painter.holdSave();
        const put = IDBObjectStore.prototype.put;
        painter.recordWrites = 0;
        IDBObjectStore.prototype.put = function (record, key) {
          if (key === 'A') painter.recordWrites++;
          return put.call(this, record, key);
        };
      });
      await other.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 22);
        painter.holdSave();
      });
      const finish = (tab) =>
        tab.evaluate(() => {
          globalThis.painter.release();
          return globalThis.painter.saving;
        });
      const newer = { sequence: 2, samples: [['blue', 22]] };
      if (reverse) {
        await finish(other);
        assert.deepEqual(
          await page.evaluate(() => globalThis.painter.stored([1024])),
          newer,
        );
        await finish(page);
      } else {
        await finish(page);
        assert.deepEqual(
          await page.evaluate(() => globalThis.painter.stored([1024])),
          { sequence: 1, samples: [['red', 11]] },
        );
        await finish(other);
      }
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        newer,
      );
      // A stale overlapping save must skip the put, not rewrite a newer JPEG.
      assert.equal(
        await page.evaluate(() => globalThis.painter.recordWrites),
        reverse ? 0 : 1,
      );
    },
  ]),
  ...[false, true].map((reload) => [
    `Q1153: an older capture checkpointed after a newer one keeps the newer overlap${reload ? ' for a fresh reader' : ''}`,
    async (page) => {
      // Two tabs load the same empty room. The older black capture reaches
      // storage only after the later red one: save order is the reverse of
      // capture order, with distinct (untied) capture times.
      await openPainter(page);
      const other = await secondPainter(page);
      // Black also reaches 40 degrees right, where red never painted, so its
      // late save must merge (not skip) and rebase the overlap by capture time.
      await page.evaluate(() =>
        globalThis.painter.paint('black', 15, 11, true),
      );
      await other.evaluate(() => globalThis.painter.paint('red', 0, 22, true));
      await other.evaluate(() => globalThis.painter.storage.save());
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        { sequence: 1, samples: [['red', 22]] },
      );
      assert.equal(
        await page.evaluate(() => globalThis.painter.storage.save()),
        true,
      );
      const merged = {
        sequence: 2,
        samples: [
          ['red', 22],
          [[0, 0, 0, 255], 11],
        ],
      };
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024, 1251])),
        merged,
      );
      // The tab that saved second adopts the newer pixel instead of keeping
      // its own older paint on screen.
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.samples([1024, 1251])),
        merged.samples,
      );
      if (reload) {
        const reader = await page.context().newPage();
        await reader.goto(page.url());
        await openPainter(reader);
        assert.deepEqual(
          await reader.evaluate(() => globalThis.painter.samples([1024, 1251])),
          merged.samples,
        );
      }
    },
  ]),
  [
    'Q789: clearing and repainting a stale sphere removes old paint from both tabs',
    async (page) => {
      await openPainter(page);
      const other = await secondPainter(page);
      await other.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 11);
        return painter.storage.save();
      });
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', 90, 22);
        return painter.storage.save();
      });
      assert.deepEqual(await liveSamples(page), [
        ['empty', 0],
        ['blue', 11],
        ['red', 22],
      ]);
      await other.evaluate(() => {
        const { painter } = globalThis;
        painter.sphere.clear();
        painter.paint('blue', -90, 33);
        return painter.storage.save();
      });
      const samples = [
        ['blue', 33],
        ['empty', 0],
        ['empty', 0],
      ];
      assert.deepEqual(await liveSamples(other), samples);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1024, 1536])),
        { sequence: 3, samples },
      );
      await page.evaluate(() => globalThis.painter.storage.use('A'));
      assert.deepEqual(await liveSamples(page), samples);
    },
  ],
  ...[false, true].map((overlap) => [
    `Q858: delayed clear and repaint survive ${overlap ? 'newer remote and local saves' : 'a newer remote save'}`,
    async (page) => {
      await openPainter(page);
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        return painter.storage.save();
      });
      const other = await secondPainter(page);
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.sphere.clear();
        painter.paint('blue', -90, 22);
        painter.holdSave();
      });
      // The counter commits independently of the held JPEG.
      await page.waitForFunction(
        async () => (await globalThis.painter.read(['A'])) === 2,
      );
      await other.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', 90, 33);
        return painter.storage.save();
      });
      assert.deepEqual(await liveSamples(other), [
        ['empty', 0],
        ['red', 11],
        ['red', 33],
      ]);
      const samples = [
        ['blue', 22],
        overlap ? ['blue', 44] : ['empty', 0],
        ['red', 33],
      ];
      if (overlap) {
        await page.evaluate(() => {
          const { painter } = globalThis;
          painter.paint('blue', 0, 44);
          return painter.storage.save();
        });
        assert.deepEqual(await liveSamples(page), samples);
      }
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.release();
        return painter.saving;
      });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1024, 1536])),
        { sequence: overlap ? 4 : 3, samples },
      );
      assert.deepEqual(await liveSamples(page), samples);
    },
  ]),
  ...[false, true].map((fallback) => [
    `Q995: a delayed clear keeps its disjoint repaint ${fallback ? 'after a reload timeout and autosave' : 'when another tab commits first'}`,
    async (page) => {
      await clockPainter(page);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        await painter.storage.save();
      });
      const other = await secondPainter(page);
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.sphere.clear();
        painter.paint('red', 90, 15);
        painter.holdSave();
      });
      assert.equal(
        await page.evaluate(() => globalThis.painter.read(['A'])),
        2,
      );
      if (fallback) {
        await page.evaluate(() => {
          const { painter } = globalThis;
          painter.sphere.clear();
          painter.restoring = painter.storage.use('A');
        });
        await page.clock.runFor(3000);
        await page.evaluate(() => globalThis.painter.restoring);
        assert.deepEqual(await liveSamples(page), [
          ['empty', 0],
          ['empty', 0],
          ['red', 15],
        ]);
      }
      await other.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 22);
        return painter.storage.save();
      });
      if (fallback) {
        await page.evaluate(() => globalThis.painter.paint('red', -90, 30));
        // Autosave waits for the held encode. Expire it so only the restored
        // fallback can supply the original red pixels to the new save.
        await page.clock.fastForward(27000);
        await waitForSequence(page, 4);
      }
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.release();
        return painter.saving;
      });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1024, 1536])),
        {
          sequence: fallback ? 4 : 3,
          samples: [
            fallback ? ['red', 30] : ['empty', 0],
            ['blue', 22],
            ['red', 15],
          ],
        },
      );
    },
  ]),
  [
    'Q992: a same-second peer merge protects adopted pixels and retains local capture times',
    async (page) => {
      await openPainter(page);
      const peer = await secondPainter(page);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('red', 0, 120.1, true);
        await painter.storage.save();
      });
      await peer.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 120.4, true);
        await painter.storage.save();
      });
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('red', 90, 120.1, true);
        await painter.storage.save();
      });
      const samples = () =>
        page.evaluate(() => globalThis.painter.samples([1024, 1536]));
      assert.deepEqual(await samples(), [
        ['blue', 120],
        ['red', 120],
      ]);
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', 0, 120.2, true);
        painter.paint('blue', 90, 120.2, true);
      });
      assert.deepEqual(await samples(), [
        ['blue', 120],
        ['blue', 120],
      ]);
      await page.evaluate(() =>
        globalThis.painter.paint('red', 0, 120.6, true),
      );
      assert.deepEqual(await samples(), [
        ['red', 121],
        ['blue', 120],
      ]);
    },
  ],
  [
    'Q790: the next save after a merge preserves both tabs without another decode',
    async (page) => {
      await openPainter(page);
      const other = await secondPainter(page);
      // Reserve the first sequence but commit it second, at revision 2.
      await other.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 22);
        painter.holdSave();
      });
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', 90, 11);
        return painter.storage.save();
      });
      const decodes = await other.evaluate(async () => {
        const { painter } = globalThis;
        const decode = globalThis.createImageBitmap;
        let calls = 0;
        globalThis.createImageBitmap = (...args) => {
          calls++;
          return decode(...args);
        };
        try {
          // This paint is newer than the held snapshot and must survive its merge.
          painter.paint('blue', -90, 33);
          painter.release();
          await painter.saving;
          const first = calls;
          await painter.storage.save();
          return [first, calls - first];
        } finally {
          globalThis.createImageBitmap = decode;
        }
      });
      assert.deepEqual(decodes, [1, 0]);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1024, 1536])),
        {
          sequence: 3,
          samples: [
            ['blue', 33],
            ['blue', 22],
            ['red', 11],
          ],
        },
      );
    },
  ],
  [
    'Q749: a stalled rebase expires and its late callback cannot commit',
    async (page) => {
      await openPainter(page);
      const other = await secondPainter(page);
      await other.clock.install();
      await other.clock.pauseAt(await other.evaluate(() => Date.now() + 1000));
      await page.evaluate(() => {
        globalThis.painter.paint('red', -90, 11);
        return globalThis.painter.storage.save();
      });
      await other.evaluate(async () => {
        const { testPendingSaves } = await import('/sphere.js');
        const native = HTMLCanvasElement.prototype.toBlob;
        let calls = 0;
        let started;
        const rebasing = new Promise((resolve) => (started = resolve));
        const test = (globalThis.rebaseTest = { testPendingSaves });
        HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
          if (++calls === 2) {
            native.call(
              this,
              (blob) => {
                test.release = () => callback(blob);
                started();
              },
              ...args,
            );
          } else native.call(this, callback, ...args);
        };
        const painter = globalThis.painter;
        painter.paint('blue', 90, 22);
        test.saving = painter.storage.save();
        try {
          await rebasing;
        } finally {
          HTMLCanvasElement.prototype.toBlob = native;
        }
      });
      assert.equal(
        await other.evaluate(() => globalThis.rebaseTest.testPendingSaves.size),
        1,
      );
      await other.clock.runFor(29999);
      assert.equal(await rebasePending(other), 1);
      await other.clock.runFor(2);
      assert.equal(
        await other.evaluate(async () => {
          const test = globalThis.rebaseTest;
          await test.saving;
          return test.testPendingSaves.size;
        }),
        0,
      );
      await other.evaluate(() => globalThis.rebaseTest.release());
      // Allow any incorrectly resumed commit to finish before inspecting storage.
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1536])),
        {
          sequence: 1,
          samples: [
            ['red', 11],
            ['empty', 0],
          ],
        },
      );
    },
  ],
  [
    'Q747: stalled encoders expire across keys and ignore late callbacks',
    async (page) => {
      await page.clock.install();
      await page.evaluate(async () => {
        const { createSphere, keep, testPendingSaves } =
          await import('/sphere.js');
        const nativeToBlob = HTMLCanvasElement.prototype.toBlob;
        const callbacks = [];
        HTMLCanvasElement.prototype.toBlob = (callback) =>
          callbacks.push(callback);
        const pending = [];
        try {
          for (let i = 0; i < 4; i++) {
            const sphere = createSphere();
            const storage = keep(sphere);
            await storage.use(`stalled-${i}`);
            sphere.painted = 1;
            pending.push(storage.save());
          }
        } finally {
          HTMLCanvasElement.prototype.toBlob = nativeToBlob;
        }
        globalThis.stalledTest = { callbacks, pending, testPendingSaves };
      });
      assert.equal(
        await page.evaluate(() => globalThis.stalledTest.testPendingSaves.size),
        4,
      );
      await page.clock.runFor(30001);
      assert.deepEqual(
        await page.evaluate(async () => {
          const { callbacks, pending, testPendingSaves } =
            globalThis.stalledTest;
          await Promise.all(pending);
          callbacks.forEach((callback) => callback(new Blob(['late'])));
          await Promise.resolve();
          const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('ghostjack-sphere', 1);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          const records = await new Promise((resolve, reject) => {
            const request = db
              .transaction('spheres')
              .objectStore('spheres')
              .getAllKeys();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          db.close();
          return [
            testPendingSaves.size,
            records.filter((key) => typeof key === 'string'),
          ];
        }),
        [0, []],
      );
    },
  ],
  [
    'Q747: an expired real JPEG callback cannot replace a newer same-key save',
    async (page) => {
      await page.clock.install();
      await openPainter(page);
      await page.evaluate(async () => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        const toBlob = HTMLCanvasElement.prototype.toBlob;
        let ready;
        const encoded = new Promise((resolve) => (ready = resolve));
        HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
          toBlob.call(
            this,
            (blob) => {
              painter.releaseExpired = () => callback(blob);
              ready();
            },
            ...args,
          );
        };
        try {
          painter.expiring = painter.storage.save();
          await encoded;
        } finally {
          HTMLCanvasElement.prototype.toBlob = toBlob;
        }
      });
      await page.clock.runFor(30001);
      assert.equal(
        await page.evaluate(async () => {
          await globalThis.painter.expiring;
          const { testPendingSaves } = await import('/sphere.js');
          return testPendingSaves.size;
        }),
        0,
      );
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 22);
        return painter.storage.save();
      });
      const newer = { sequence: 2, samples: [['blue', 22]] };
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        newer,
      );
      // Deliver the old, valid red JPEG only after blue is durable.
      await page.evaluate(() => globalThis.painter.releaseExpired());
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        newer,
      );
      assert.equal(
        await page.evaluate(async () => {
          const { testPendingSaves } = await import('/sphere.js');
          return testPendingSaves.size;
        }),
        0,
      );
    },
  ],
  [
    'restoring an older sphere leaves the newer JPEG and sequence intact after four seconds',
    async (page) => {
      await openPainter(page);
      await page.evaluate(() => {
        globalThis.painter.paint('red', 0, 11);
        return globalThis.painter.storage.save();
      });
      const other = await secondPainter(page);
      assert.equal(
        await other.evaluate(
          () => globalThis.painter.sphere.ages[128 * 512 + 256],
        ),
        11,
      );
      // Close the writer after its newer commit to isolate the restoring tab's timer.
      await page.evaluate(() => {
        globalThis.painter.paint('blue', 0, 22);
        return globalThis.painter.storage.save();
      });
      const newer = { sequence: 2, samples: [['blue', 22]] };
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        newer,
      );
      await page.close();
      await other.evaluate(
        () => new Promise((resolve) => setTimeout(resolve, 4500)),
      );
      assert.deepEqual(
        await other.evaluate(() => globalThis.painter.stored([1024])),
        newer,
      );
    },
  ],
  ...['null', 'zero-byte'].map((result) => [
    `Q746/Q1044: a ${result} JPEG keeps the previous sphere readable until retry`,
    async (page) => {
      await openPainter(page);
      await page.evaluate(() => {
        const { painter } = globalThis;
        painter.paint('red', 0, 11);
        painter.goodAges = new Uint32Array(painter.sphere.ages);
        return painter.storage.save();
      });
      const good = { sequence: 1, samples: [['red', 11]] };
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        good,
      );
      const writer = await secondPainter(page);
      const failed = await writer.evaluate(async (result) => {
        const { painter } = globalThis;
        painter.paint('blue', 0, 22);
        const toBlob = HTMLCanvasElement.prototype.toBlob;
        const warn = console.warn;
        const put = IDBObjectStore.prototype.put;
        let recordWrites = 0;
        IDBObjectStore.prototype.put = function (record, key) {
          if (key === 'A') recordWrites++;
          return put.call(this, record, key);
        };
        const warnings = [];
        console.warn = (...args) => warnings.push(args.join(' '));
        HTMLCanvasElement.prototype.toBlob = function (callback) {
          HTMLCanvasElement.prototype.toBlob = toBlob;
          callback(
            result === 'null' ? null : new Blob([], { type: 'image/jpeg' }),
          );
        };
        try {
          await painter.storage.save();
        } finally {
          HTMLCanvasElement.prototype.toBlob = toBlob;
          console.warn = warn;
          IDBObjectStore.prototype.put = put;
        }
        return { warnings, recordWrites };
      }, result);
      assert.equal(failed.recordWrites, 0);
      assert.equal(failed.warnings.length, 1);
      assert.match(failed.warnings[0], /encode failed/);
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        good,
      );
      // A fresh load restores the previous picture and its age map.
      assert.deepEqual(
        await page.evaluate(async () => {
          const { sphere, storage } = globalThis.painter;
          sphere.clear();
          await storage.use('A');
          return [
            globalThis.painter.center(),
            sphere.ages.every(
              (age, i) => age === globalThis.painter.goodAges[i],
            ),
          ];
        }),
        [{ painted: 1, age: 11, red: true, alpha: 255 }, true],
      );
      await page.reload();
      await openPainter(page);
      assert.deepEqual(await page.evaluate(() => globalThis.painter.center()), {
        painted: 1,
        age: 11,
        red: true,
        alpha: 255,
      });
      // Retry the dirty blue paint without supplying another frame.
      await writer.evaluate(() => globalThis.painter.storage.checkpoint());
      await assertCheckpoint(page, 2, 'blue', 22);
    },
  ]),
  ...['null', 'zero-byte'].map((result) => [
    `Q815: a newer ${result} JPEG encode cannot suppress an older pending save`,
    async (page) => {
      await openPainter(page);
      const warnings = await page.evaluate(async (result) => {
        const { painter } = globalThis;
        const toBlob = HTMLCanvasElement.prototype.toBlob;
        const warn = console.warn;
        const warnings = [];
        console.warn = (...args) => warnings.push(args.join(' '));
        try {
          // Older red save: its real JPEG is encoded but held before the write.
          painter.paint('red', 0, 11);
          let release;
          const held = new Promise((resolve) => (release = resolve));
          HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
            HTMLCanvasElement.prototype.toBlob = toBlob;
            toBlob.call(
              this,
              (blob) => held.then(() => callback(blob)),
              ...args,
            );
          };
          const older = painter.storage.save();
          // Newer blue save: the encoder fails.
          painter.paint('blue', 0, 22);
          HTMLCanvasElement.prototype.toBlob = function (callback) {
            HTMLCanvasElement.prototype.toBlob = toBlob;
            callback(
              result === 'null' ? null : new Blob([], { type: 'image/jpeg' }),
            );
          };
          await painter.storage.save();
          release();
          await older;
        } finally {
          HTMLCanvasElement.prototype.toBlob = toBlob;
          console.warn = warn;
        }
        return warnings;
      }, result);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /encode failed/);
      // The record is the older, readable red picture.
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([1024])),
        { sequence: 1, samples: [['red', 11]] },
      );
      // A fresh load restores the picture and its age map.
      assert.deepEqual(
        await page.evaluate(async () => {
          const { sphere, storage } = globalThis.painter;
          sphere.clear();
          await storage.use('A');
          return globalThis.painter.center();
        }),
        { painted: 1, age: 11, red: true, alpha: 255 },
      );
    },
  ]),
  ...[false, true].map((reverse) => [
    `two tabs preserve distinct painted regions when saves finish ${reverse ? 'in reverse order' : 'in order'}`,
    async (page) => {
      await openPainter(page);
      const other = await secondPainter(page);
      await page.evaluate(async (hold) => {
        const painter = globalThis.painter;
        painter.paint('red', -90, 11);
        if (!hold) return painter.storage.save();
        painter.holdSave();
      }, reverse);
      await other.evaluate(() => {
        globalThis.painter.paint('blue', 90, 22);
        return globalThis.painter.storage.save();
      });
      if (reverse)
        await page.evaluate(() => {
          globalThis.painter.release();
          return globalThis.painter.saving;
        });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1536])),
        {
          sequence: 2,
          samples: [
            ['red', 11],
            ['blue', 22],
          ],
        },
      );
    },
  ]),
  [
    'a second paint while encoding retains the original order of overlapping pixels',
    async (page) => {
      await openPainter(page);
      const other = await secondPainter(page);
      await page.evaluate(() => {
        const painter = globalThis.painter;
        painter.paint('red', -90, 11);
        painter.holdSave();
      });
      await other.evaluate(() => {
        globalThis.painter.paint('blue', -90, 22);
        return globalThis.painter.storage.save();
      });
      await page.evaluate(async () => {
        const painter = globalThis.painter;
        painter.paint('red', 90, 33);
        await painter.storage.save();
        painter.release();
        await painter.saving;
      });
      assert.deepEqual(
        await other.evaluate(() => globalThis.painter.stored([512, 1536])),
        {
          sequence: 3,
          samples: [
            ['blue', 22],
            ['red', 33],
          ],
        },
      );
    },
  ],
  [
    'a save retries if the stored revision changes during its rebase',
    async (page) => {
      await openPainter(page);
      const other = await secondPainter(page);
      await page.evaluate(() => {
        globalThis.painter.paint('red', -90, 11);
        return globalThis.painter.storage.save();
      });
      await other.evaluate(async () => {
        const painter = globalThis.painter;
        const decode = globalThis.createImageBitmap;
        const gate = new Promise((resolve) => (painter.release = resolve));
        const decoding = new Promise((started) => {
          globalThis.createImageBitmap = async (...args) => {
            globalThis.createImageBitmap = decode;
            started();
            await gate;
            return decode(...args);
          };
        });
        painter.paint('blue', 90, 22);
        painter.saving = painter.storage.save();
        await decoding;
      });
      await page.evaluate(() => {
        globalThis.painter.paint('red', 0, 33);
        return globalThis.painter.storage.save();
      });
      await other.evaluate(() => {
        globalThis.painter.release();
        return globalThis.painter.saving;
      });
      assert.deepEqual(
        await page.evaluate(() => globalThis.painter.stored([512, 1024, 1536])),
        {
          sequence: 3,
          samples: [
            ['red', 11],
            ['red', 33],
            ['blue', 22],
          ],
        },
      );
    },
  ],
];
const rightArrow = '.pad [data-dx="10"][data-dy="0"]';
const poseText = (page) => page.locator('#pose').textContent();
const waitForPan = (page, pan) =>
  page.waitForFunction(
    (p) =>
      document.getElementById('pose').textContent.startsWith(`Pan +${p} ·`),
    pan,
  );
// The review's Q1603 paused-replay fixture: a blue 45-degree JPEG and a
// newer red 73-degree journal, written by a separate keeper/document.
const baseCalibration = { fovH: 45, fovV: 30, tiltDegPerUnit: 1 };
const recoveredCalibration = { fovH: 73, fovV: 41, tiltDegPerUnit: 0.7 };
const calibrationRange = {
  pan: 0,
  tilt: 0,
  panMin: -100,
  panMax: 100,
  tiltMin: -20,
  tiltMax: 20,
};
async function holdCalibrationReplay(page) {
  await page.evaluate(() => {
    const now = performance.now.bind(performance);
    let elapsed = 0;
    performance.now = () => now() + (elapsed += 10);
    const postTask = scheduler.postTask.bind(scheduler);
    scheduler.postTask = (...args) => {
      performance.now = now;
      scheduler.postTask = postTask;
      return new Promise((resolve) => {
        globalThis.probe.releaseCalibration = () => resolve(postTask(...args));
      });
    };
  });
}
async function pausedCalibration(
  page,
  newer = recoveredCalibration,
  configure,
) {
  const connect = await openApp(page, false, false, 'calibration-recovery');
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
  const key = `gm-sphere:${new URL(page.url()).origin}/A`;
  const writer = await page.context().newPage();
  try {
    await writer.goto(new URL(page.url()).origin);
    await writer.clock.install();
    await writer.clock.pauseAt(await writer.evaluate(() => Date.now() + 10000));
    await openPainter(writer, key);
    await writer.evaluate(
      async ({ baseCalibration, newer }) => {
        const { painter } = globalThis;
        painter.sphere.calib = baseCalibration;
        painter.paint('blue', 90, 1);
        await painter.storage.save();
        painter.sphere.calib = newer;
        painter.paint('red', -90, 10);
        painter.holdSave();
        painter.paint('red', 0, 11);
      },
      { baseCalibration, newer },
    );
    await writer.clock.runFor(4000);
    await waitForSequence(writer, 3, [key, 3]);
  } finally {
    await writer.close();
  }
  await configure?.(page);
  await holdCalibrationReplay(page);
  await connect('A');
  await page.waitForFunction(() => !!globalThis.probe.releaseCalibration);
  await page.clock.runFor(3001);
  await aimReady(page);
  assert.deepEqual((await cachedAim(page, 'A')).lens, baseCalibration);
  return {
    connect,
    key,
    async release() {
      await page.evaluate(() => globalThis.probe.releaseCalibration());
      // Replay can finish without usable metadata. Wait for its completion
      // and any cache write it queued, regardless of which lens survived.
      await page.waitForFunction(() => !globalThis.testCalibration().replaying);
      await page.evaluate(() =>
        navigator.locks.request(
          `gm-aim-pending:${location.origin}/A#`,
          () => {},
        ),
      );
    },
  };
}
async function independentCalibration(page, key) {
  const reader = await page.context().newPage();
  try {
    await reader.goto(new URL(page.url()).origin);
    return await reader.evaluate(async (key) => {
      const { createSphere, keep } = await import('/sphere.js');
      const sphere = createSphere();
      await keep(sphere).use(key);
      return sphere.calib;
    }, key);
  } finally {
    await reader.close();
  }
}
async function recoveryBridge(page, test, legacy = false) {
  // Exercise actual revision conflicts and independent bridge GETs, rather
  // than manufacturing a 409 in the browser's fetch fixture.
  const serverSource = legacy
    ? execFileSync('git', ['show', 'e944348:src/server.mjs'], {
        encoding: 'utf8',
      })
    : undefined;
  await withBridge(
    async ({ request }) => {
      assert.equal(
        (
          await request('/api/aim', {
            method: 'POST',
            body: JSON.stringify(calibrationRange),
          })
        ).status,
        200,
      );
      const writes = [];
      const configure = async (target = page, dropFirstPost = false) => {
        await target.route('**/A/api/aim', async (route) => {
          const req = route.request();
          const response = await request('/api/aim', {
            method: req.method(),
            body: req.postData() ?? undefined,
          });
          if (req.method() === 'POST')
            writes.push({ body: req.postDataJSON(), status: response.status });
          if (dropFirstPost && req.method() === 'POST') {
            dropFirstPost = false;
            return route.abort('connectionreset');
          }
          await route.fulfill({
            status: response.status,
            json: await response.json(),
          });
        });
        await target.evaluate(() => {
          globalThis.probe.realAimBridge = 'A';
        });
      };
      await test({ request, writes, configure });
    },
    undefined,
    {
      serverSource,
      testPort: Number(process.env.GJ_RECOVERY_BRIDGE_PORT) || 6198,
    },
  );
}
async function waitForAimWrite(writes, status) {
  for (let tries = 0; tries < 200 && writes.at(-1)?.status !== status; tries++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(writes.at(-1)?.status, status, 'bridge publication response');
}
async function waitForRecoverySave(page, key) {
  await page.waitForFunction(async (key) => {
    const db = await new Promise((resolve) => {
      const opening = indexedDB.open('ghostjack-sphere', 1);
      opening.onsuccess = () => resolve(opening.result);
    });
    const stored = await new Promise((resolve) => {
      const read = db.transaction('spheres').objectStore('spheres').get(key);
      read.onsuccess = () => resolve(read.result);
    });
    db.close();
    return stored?.sequence >= 4;
  }, key);
}
async function publishProvisionalNudge(page, request, writes) {
  await page.route('**/A/api/move**', async (route) => {
    const req = route.request();
    const response = await request(
      new URL(req.url()).pathname.replace(/^\/A/, ''),
      {
        method: req.method(),
        body: req.postData() ?? undefined,
      },
    );
    await route.fulfill({
      status: response.status,
      json: await response.json(),
    });
  });
  await nudgeRight(page);
  await waitForPan(page, 10);
  await page.clock.runFor(810);
  await waitForAimWrite(writes, 200);
}
async function openCalibrationTab(context, origin, configure) {
  const page = await context.newPage();
  await page.goto(origin);
  const connect = await openApp(page, false, false, 'calibration-recovery');
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
  await configure(page);
  return { page, connect };
}
const peerPose = {
  ...calibrationRange,
  pan: 60,
  tilt: 10,
  fovH: 90,
  fovV: 55,
  tiltDegPerUnit: 0.9,
};
async function savePeerPose(request) {
  const response = await request('/api/aim', {
    method: 'POST',
    body: JSON.stringify(peerPose),
  });
  assert.equal(response.status, 200);
}
const waitForCachedRecovery = (page) =>
  page.waitForFunction(
    () =>
      JSON.parse(localStorage.getItem(`gm-aim:${location.origin}/A`))
        ?.pendingLens?.lens.fovH === 73,
  );
const clickButton = (page, name) =>
  page.getByRole('button', { name }).evaluate((button) => button.click());
async function startScan(page, scan) {
  await page.evaluate(() => document.getElementById('keySphere').click());
  await page.locator('.sphereview:visible').waitFor();
  if (scan === 'Sweep') return clickButton(page, /^Sweep:/);
  await clickButton(page, 'Strip scan: a panorama from thin slices');
  await page.getByLabel('Paint and save the sphere in this browser').check();
  await clickButton(page, /Start the strip scan/);
}
const scanActivity = (page) =>
  page.evaluate(() => ({
    shots: globalThis.probe.profiledSignals?.length ?? 0,
    trips: globalThis.probe.travelRequests,
  }));
const idleScan = { shots: 0, trips: [] };
const scanRecoveryCases = [
  [
    'Q1621: stopping idle Strip preserves an independent legacy pose',
    async (page) =>
      recoveryBridge(
        page,
        async ({ request, writes, configure }) => {
          await pausedCalibration(page, recoveredCalibration, configure);
          const posts = [];
          page.on('request', (req) => {
            if (req.method() === 'POST')
              posts.push(new URL(req.url()).pathname);
          });
          await startScan(page, 'Strip');
          assert.match(
            await page.locator('.stripnote').textContent(),
            /Waiting/,
          );
          await savePeerPose(request);
          await clickButton(page, 'Stop the strip scan');
          await page.clock.runFor(1050);
          // Order the independent GET after the completion handler and its POST.
          await page
            .getByRole('button', { name: /Start the strip scan/ })
            .waitFor();
          const actual = await (await request('/api/aim')).json();
          for (const [field, value] of Object.entries(peerPose))
            assert.equal(actual[field], value, field);
          assert.deepEqual(posts, []);
          assert.deepEqual(writes, []);
        },
        true,
      ),
    30000,
  ],
  ...[false, true].map((peer) => [
    `Q1622: reload before replay honors ${peer ? 'the independent peer calibration' : 'the journal before startup paint'}`,
    async (page) =>
      recoveryBridge(page, async ({ request, writes, configure }) => {
        await pausedCalibration(page, recoveredCalibration, configure);
        await publishProvisionalNudge(page, request, writes);
        await page.waitForFunction(
          () =>
            !JSON.parse(localStorage.getItem(`gm-aim:${location.origin}/A`))
              .moves?.length,
        );
        const context = page.context(),
          origin = new URL(page.url()).origin;
        await page.close();
        if (peer) await savePeerPose(request);
        const fresh = await openCalibrationTab(context, origin, configure);
        try {
          await fresh.connect('A');
          await aimReady(fresh.page);
          const state = await fresh.page.evaluate(() => ({
            lens: globalThis.testCalibration().lens,
            snapshots: globalThis.probe.snapshots,
          }));
          assert.equal(state.snapshots, 0);
          assert.equal(
            state.lens.fovH,
            peer ? peerPose.fovH : recoveredCalibration.fovH,
          );
          await fresh.page.clock.runFor(1000);
          if (!peer) {
            await waitForAimWriteCount(writes, 2);
            assert.deepEqual(writes[1].body.settle.tickets, []);
          }
          assert.equal(writes.length, peer ? 1 : 2);
          const shared = await (await request('/api/aim')).json();
          assert.equal(shared.fovH, state.lens.fovH);
          assert.equal(shared.pan, peer ? peerPose.pan : 10);
        } finally {
          await fresh.page.close();
        }
      }),
    30000,
  ]),
  [
    'Q1623: a stale tab finishing startup at the same revision retains a closed tab’s recovery',
    async (page) =>
      recoveryBridge(page, async ({ request, writes, configure }) => {
        const fixture = await pausedCalibration(
          page,
          recoveredCalibration,
          configure,
        );
        await publishProvisionalNudge(page, request, writes);
        const other = await openCalibrationTab(
          page.context(),
          new URL(page.url()).origin,
          configure,
        );
        try {
          await holdCalibrationReplay(other.page);
          await other.connect('A');
          await other.page.waitForFunction(
            () => !!globalThis.probe.releaseCalibration,
          );
          await fixture.release();
          await waitForCachedRecovery(page);
          const saved = await cachedAim(page, 'A');
          assert.deepEqual(saved.pendingLens.lens, recoveredCalibration);
          await page.close();
          await other.page.clock.runFor(3001);
          await aimReady(other.page);
          const merged = await cachedAim(other.page, 'A');
          assert.deepEqual(merged.lens, recoveredCalibration);
          assert.deepEqual(merged.pendingLens, saved.pendingLens);
          assert.deepEqual(merged.sphereCalibration, saved.sphereCalibration);
          assert.equal(writes.length, 1);
          await other.page.clock.runFor(810);
          await waitForAimWriteCount(writes, 2);
          assert.equal((await (await request('/api/aim')).json()).fovH, 73);
        } finally {
          await other.page.close();
        }
      }),
    30000,
  ],
  ...[false, true].map((peer) => [
    `Q1624: commit then drop the provisional nudge response ${peer ? 'with an intervening peer write' : 'before lens retry'}`,
    async (page) =>
      recoveryBridge(page, async ({ request, writes, configure }) => {
        const fixture = await pausedCalibration(
          page,
          recoveredCalibration,
          (target) => configure(target, true),
        );
        await publishProvisionalNudge(page, request, writes);
        const committed = await (await request('/api/aim')).json();
        assert.equal(committed.pan, 10);
        assert.equal(committed.fovH, 45);
        await fixture.release();
        await waitForCachedRecovery(page);
        const saved = await cachedAim(page, 'A');
        assert.ok(saved.pendingLens.revision < committed.revision);
        assert.ok(saved.moves.length);
        const context = page.context(),
          origin = new URL(page.url()).origin;
        await page.close();
        if (peer) await savePeerPose(request);
        const fresh = await openCalibrationTab(context, origin, configure);
        try {
          await fresh.connect('A');
          await aimReady(fresh.page);
          const cache = await cachedAim(fresh.page, 'A');
          assert.equal(cache.lens.fovH, peer ? 90 : 73);
          assert.equal(cache.moves, undefined);
          await fresh.page.clock.runFor(810);
          if (!peer) {
            await waitForAimWriteCount(writes, 2);
            assert.deepEqual(writes[1].body.settle.tickets, []);
            assert.equal(writes[1].body.settle.revision, committed.revision);
          }
          const shared = await (await request('/api/aim')).json();
          assert.equal(shared.pan, peer ? 60 : 10);
          assert.equal(shared.fovH, cache.lens.fovH);
          assert.equal(writes.length, peer ? 1 : 2);
        } finally {
          await fresh.page.close();
        }
      }),
    30000,
  ]),
  ...['Sweep', 'Strip'].map((scan) => [
    `Q1625: ${scan} releases camera ownership when the recovery wait expires`,
    async (page) => {
      const fixture = await pausedCalibration(page);
      await startScan(page, scan);
      await page.clock.fastForward(30001);
      const note = page.locator(
        scan === 'Strip' ? '.stripnote' : '.spherenote',
      );
      assert.match(await note.textContent(), /recovery.*pending.*retry/i);
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().scanActive),
        false,
      );
      assert.deepEqual(await scanActivity(page), idleScan);
      await fixture.release();
      assert.deepEqual((await cachedAim(page, 'A')).lens, recoveredCalibration);
    },
    30000,
  ]),
  ...[
    ['zero-span', { panMax: -100, tiltMax: -20 }],
    ['oversized', { tiltMin: -100000, tiltMax: 100000 }],
  ].map(([name, range]) => [
    `Q1626: reject the ${name} Sweep before camera acquisition`,
    async (page) => {
      const connect = await openApp(page, false, false, 'calibration-recovery');
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(
        (range) => {
          globalThis.probe.aimResponses = { A: range };
        },
        {
          ...calibrationRange,
          ...range,
          pan: -100,
          tilt: range.tiltMin ?? -20,
          fovH: 10,
          fovV: 5,
          tiltDegPerUnit: 5,
        },
      );
      await connect('A');
      await aimReady(page);
      const generation = await page.evaluate(
        () => globalThis.testCalibration().scanGeneration,
      );
      await startScan(page, 'Sweep');
      await page.waitForFunction(
        () => document.querySelector('.spherenote').textContent,
      );
      assert.match(
        await page.locator('.spherenote').textContent(),
        /range.*Find limits/i,
      );
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().scanGeneration),
        generation,
      );
      assert.deepEqual(await scanActivity(page), idleScan);
    },
    30000,
  ]),
  ...['Stop', 'switch'].map((action) => [
    `Q1627: Strip announces a terminal state on ${action} while waiting`,
    async (page) => {
      const fixture = await pausedCalibration(page);
      await startScan(page, 'Strip');
      assert.match(
        await page.locator('.stripnote').textContent(),
        /Waiting for lens/,
      );
      if (action === 'Stop') await clickButton(page, 'Stop the strip scan');
      else await fixture.connect('B');
      await page.clock.runFor(101);
      assert.equal(
        await page
          .locator('.stripbar button')
          .filter({ hasText: /^Start$/ })
          .count(),
        1,
      );
      assert.match(
        await page.locator('.stripnote[role=status]').textContent(),
        /stopped/i,
      );
    },
    30000,
  ]),
  ...[
    ['zero-span pan', { panMax: -100 }],
    ['inverted pan', { panMax: -101 }],
    ['zero-span tilt', { tiltMax: -20 }],
    ['inverted tilt', { tiltMax: -21 }],
  ].map(([name, range]) => [
    `Q1630: pending-replay ${name} Sweep preserves live video and camera ownership`,
    async (page) => {
      const fixture = await pausedCalibration(page, recoveredCalibration, () =>
        page.evaluate(
          (range) => {
            globalThis.probe.aimResponses = { A: range };
          },
          { ...calibrationRange, ...range, pan: -100, tilt: -20 },
        ),
      );
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().replaying),
        true,
      );
      // Keep a synthetic live session open without fetching camera media.
      await page.evaluate(() => {
        HTMLMediaElement.prototype.play = () => Promise.resolve();
        HTMLMediaElement.prototype.load = () => {};
        Object.defineProperty(HTMLMediaElement.prototype, 'src', {
          set() {},
          get() {
            return '';
          },
          configurable: true,
        });
        document.getElementById('live').click();
      });
      const state = () =>
        page.evaluate(() => ({
          live: document.getElementById('live').getAttribute('aria-pressed'),
          scanActive: globalThis.testCalibration().scanActive,
          generation: globalThis.testCalibration().scanGeneration,
        }));
      const before = await state();
      assert.equal(before.live, 'true');
      assert.equal(before.scanActive, false);
      await startScan(page, 'Sweep');
      assert.deepEqual(await state(), before);
      assert.match(
        await page.locator('.spherenote').textContent(),
        /range.*Find limits/i,
      );
      assert.deepEqual(await scanActivity(page), idleScan);
      await fixture.release();
      await page.clock.runFor(101);
      assert.deepEqual(await state(), before);
      assert.deepEqual(await scanActivity(page), idleScan);
    },
    30000,
  ]),
  [
    'Q1629: oversized provisional Sweep waits and resumes on the recovered grid',
    async (page) => {
      const range = { ...calibrationRange, tiltMin: -1200, tiltMax: 1200 };
      const fixture = await pausedCalibration(page, recoveredCalibration, () =>
        page.evaluate((range) => {
          globalThis.probe.aimResponses = {
            A: { ...range, pan: -100, tilt: -1200 },
          };
        }, range),
      );
      await startScan(page, 'Sweep');
      assert.match(await page.locator('.spherenote').textContent(), /Waiting/);
      await page.clock.runFor(410);
      assert.deepEqual(await scanActivity(page), idleScan);
      await fixture.release();
      const painted = await page.evaluate(
        () => globalThis.testCalibration().painted,
      );
      await page.clock.runFor(101);
      await page.waitForFunction(
        () =>
          globalThis.probe.travelRequests.length ||
          !globalThis.testCalibration().scanActive,
      );
      const activity = await scanActivity(page);
      assert.equal(activity.trips.length, 1);
      assert.equal(activity.shots, 1);
      assert.equal(activity.trips[0].dx, 33);
      assert.equal(activity.trips[0].dy, 0);
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().painted),
        painted + 1,
      );
      assert.match(
        await page.locator('.spherenote').textContent(),
        /Sweep: 1 of 371/,
      );
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().sphereLens.fovH),
        73,
      );
      await clickButton(page, 'Stop the sweep');
    },
    30000,
  ],
  [
    'Q1629: settled oversized Sweep is rejected immediately',
    async (page) => {
      const connect = await openApp(page, false, false, 'calibration-recovery');
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(
        (range) => {
          globalThis.probe.aimResponses = {
            A: {
              ...range,
              pan: -100,
              tilt: -1200,
              fovH: 45,
              fovV: 30,
              tiltDegPerUnit: 1,
            },
          };
        },
        { ...calibrationRange, tiltMin: -1200, tiltMax: 1200 },
      );
      await connect('A');
      await aimReady(page);
      const generation = await page.evaluate(
        () => globalThis.testCalibration().scanGeneration,
      );
      await startScan(page, 'Sweep');
      assert.match(
        await page.locator('.spherenote').textContent(),
        /range.*Find limits/i,
      );
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().scanGeneration),
        generation,
      );
      assert.deepEqual(await scanActivity(page), idleScan);
    },
    30000,
  ],
  [
    'Q1628: active Sweep resumes on the recovered grid and paints its first stop',
    async (page) => {
      const fixture = await pausedCalibration(page, recoveredCalibration, () =>
        page.evaluate((range) => {
          globalThis.probe.aimResponses = {
            A: { ...range, pan: -100, tilt: -20 },
          };
        }, calibrationRange),
      );
      await startScan(page, 'Sweep');
      assert.match(await page.locator('.spherenote').textContent(), /Waiting/);
      await page.clock.runFor(410);
      assert.deepEqual(await scanActivity(page), idleScan);
      await fixture.release();
      const painted = await page.evaluate(
        () => globalThis.testCalibration().painted,
      );
      await page.clock.runFor(101);
      await page.waitForFunction(
        () =>
          globalThis.probe.travelRequests.length ||
          !globalThis.testCalibration().scanActive,
      );
      const activity = await scanActivity(page);
      assert.equal(
        activity.trips.length,
        1,
        'Sweep resumed and dispatched its next stop',
      );
      assert.equal(activity.shots, 1);
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().painted),
        painted + 1,
      );
      // 350 degrees / (0.8 * 73) needs six intervals across 200 units.
      assert.equal(activity.trips[0].dx, 33);
      assert.equal(activity.trips[0].dy, 0);
      assert.match(
        await page.locator('.spherenote').textContent(),
        /Sweep: 1 of 14/,
      );
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().sphereLens.fovH),
        73,
      );
      await clickButton(page, 'Stop the sweep');
    },
    30000,
  ],
];
async function waitForAimWriteCount(writes, count) {
  for (let tries = 0; tries < 200 && writes.length < count; tries++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(writes.length, count);
  assert.equal(writes.at(-1).status, 200);
}
const recoveryCases = [
  ...scanRecoveryCases,
  [
    'Q1619/Q1632: Sweep start/stop during provisional recovery preserves the active and durable newer lens',
    async (page) => {
      const fixture = await pausedCalibration(page, recoveredCalibration, () =>
        page.evaluate((range) => {
          globalThis.probe.aimResponses = {
            A: { ...range, pan: -100, tilt: -20 },
          };
        }, calibrationRange),
      );
      const painted = await page.evaluate(
        () => globalThis.testCalibration().painted,
      );
      await page.evaluate(() => document.getElementById('keySphere').click());
      await page.locator('.sphereview:visible').waitFor();
      await page
        .getByRole('button', { name: /^Sweep:/ })
        .evaluate((b) => b.click());
      // An unfenced Sweep paints at the first grid corner. A fenced Sweep
      // waits there without moving or editing the recovering sphere.
      await page.waitForFunction(
        (painted) =>
          globalThis.testCalibration().painted > painted ||
          document
            .querySelector('.sphereview')
            .textContent.includes('Waiting for lens recovery'),
        painted,
      );
      assert.deepEqual(await scanActivity(page), idleScan);
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().painted),
        painted,
      );
      await page
        .getByRole('button', { name: 'Stop the sweep', exact: true })
        .evaluate((b) => b.click());
      await page.clock.runFor(101);
      // A stopped scan leaves ordinary snapshots usable for display while
      // their sphere paints remain fenced until the journal selects its lens.
      const snapshots = await page.evaluate(() => globalThis.probe.snapshots);
      await clickButton(page, 'Snapshot');
      await page.waitForFunction(
        (n) =>
          globalThis.probe.snapshots > n &&
          document
            .getElementById('snap')
            .getAttribute('src')
            ?.startsWith('blob:'),
        snapshots,
      );
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().replaying),
        true,
      );
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().painted),
        painted,
      );
      await fixture.release();
      assert.deepEqual(
        await page.evaluate(() => globalThis.testCalibration().lens),
        recoveredCalibration,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.testCalibration().poseLens),
        recoveredCalibration,
      );
      assert.deepEqual((await cachedAim(page, 'A')).lens, recoveredCalibration);
      // Check the active sphere and an independent keeper BEFORE any new
      // paint: repainting with the recovered lens could conceal a stale save.
      const active = await page.evaluate(
        () => globalThis.testCalibration().sphereLens,
      );
      const restored = await independentCalibration(page, fixture.key);
      for (const [field, value] of Object.entries(recoveredCalibration)) {
        assert.equal(active[field], value);
        assert.equal(restored[field], value);
      }
      // A real post-recovery paint and autosave prove the durable calibration
      // remains newer after the attempted Sweep has stopped.
      const after = await page.evaluate(
        () => globalThis.testCalibration().painted,
      );
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(
        (n) => globalThis.testCalibration().painted > n,
        after,
      );
      await page.clock.resume();
      await waitForRecoverySave(page, fixture.key);
      const durable = await independentCalibration(page, fixture.key);
      for (const [field, value] of Object.entries(recoveredCalibration))
        assert.equal(durable[field], value);
    },
    30000,
  ],
  [
    'Q1619/Q1632: opt-in Strip waits for recovery before capturing the sphere lens',
    async (page) => {
      const fixture = await pausedCalibration(page);
      const painted = await page.evaluate(
        () => globalThis.testCalibration().painted,
      );
      // Drive one deterministic strip through the real view callback,
      // paintStrips and keeper. Matching and motor timing have their own
      // scanner tests; here only the captured calibration is under test.
      await page.route('**/strips.js', async (route) => {
        const source = await readFile(
          new URL('../web/strips.js', import.meta.url),
          'utf8',
        );
        const marker = 'export async function stripScan(d, plan) {';
        assert.ok(source.includes(marker));
        await route.fulfill({
          contentType: 'text/javascript',
          body:
            source.replace(marker, 'async function realStripScan(d, plan) {') +
            `
export async function stripScan(d) {
  const c = document.createElement('canvas');
  c.width = 160;
  c.height = 90;
  c.getContext('2d').fillStyle = 'red';
  c.getContext('2d').fillRect(0, 0, 160, 90);
  const rows = [{ c, width: 160, h: 90, ox: 0, oy: 0, pad: 0,
    picW: 160, firstPanUnits: d.pose().pan, tilt: d.pose().tilt,
    finalized: true, strips: [{ x: 0, w: 160, srcX: 0, step: 0 }] }];
  d.update({ rows });
  globalThis.probe.stripUpdated = true;
  await new Promise(resolve => { globalThis.probe.finishStrip = resolve; });
  return { rows, cancelled: d.cancelled(), partial: true };
}
`,
        });
      });
      await page.evaluate(() => document.getElementById('keySphere').click());
      await page.locator('.sphereview:visible').waitFor();
      await page
        .getByRole('button', {
          name: 'Strip scan: a panorama from thin slices',
          exact: true,
        })
        .evaluate((b) => b.click());
      await page
        .getByLabel('Paint and save the sphere in this browser', {
          exact: true,
        })
        .evaluate((c) => c.click());
      await page
        .getByRole('button', { name: /Start the strip scan/ })
        .evaluate((b) => b.click());
      await page.waitForFunction(
        () =>
          globalThis.probe.stripUpdated ||
          document
            .querySelector('.stripnote')
            .textContent.includes('Waiting for lens recovery'),
      );
      const deferred = await page.evaluate(
        () => !globalThis.probe.stripUpdated,
      );
      assert.equal(deferred, true, 'Strip must defer its provisional paint');
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().painted),
        painted,
      );
      assert.deepEqual(await scanActivity(page), idleScan);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
      await fixture.release();
      await page.clock.runFor(101);
      await page.waitForFunction(() => globalThis.probe.stripUpdated);
      await page
        .getByRole('button', { name: 'Stop the strip scan', exact: true })
        .evaluate((b) => b.click());
      await page.evaluate(() => globalThis.probe.finishStrip());
      await page.waitForFunction(
        () =>
          !document.querySelector(
            '.stripbar button[aria-label="Stop the strip scan"]',
          ),
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.testCalibration().lens),
        recoveredCalibration,
      );
      assert.deepEqual((await cachedAim(page, 'A')).lens, recoveredCalibration);
      // Let any strip autosave settle, then restore with another document's
      // keeper. Do not repaint with the current lens first: that could hide a
      // stale calibration captured by the scan before recovery completed.
      await page.clock.resume();
      await waitForRecoverySave(page, fixture.key);
      const durable = await independentCalibration(page, fixture.key);
      const active = await page.evaluate(
        () => globalThis.testCalibration().sphereLens,
      );
      for (const [field, value] of Object.entries(recoveredCalibration)) {
        assert.equal(active[field], value);
        assert.equal(durable[field], value);
      }
    },
    45000,
  ],
  ...['reconnect', 'reload'].flatMap((interruption) =>
    ['unchanged', 'peer-old', 'peer-new'].map((baselineKind) => [
      `Q1620/Q1633: nudge before replay completion through ${interruption} against ${baselineKind} baseline`,
      async (page) =>
        recoveryBridge(page, async ({ request, writes, configure }) => {
          const fixture = await pausedCalibration(
            page,
            recoveredCalibration,
            configure,
          );
          await publishProvisionalNudge(page, request, writes);
          const baseline = await (await request('/api/aim')).json();
          assert.equal(baseline.pan, 10);
          for (const [field, value] of Object.entries(baseCalibration))
            assert.equal(baseline[field], value);
          const provisional = (await cachedAim(page, 'A')).provisionalWrite;
          assert.equal(provisional.writer, baseline.writer);
          assert.equal(provisional.boot, baseline.boot);
          assert.deepEqual(provisional.lens, baseCalibration);
          assert.equal(writes.length, 1);
          await fixture.release();
          await page.waitForFunction(
            () => globalThis.testCalibration().lens?.fovH === 73,
          );
          const pending = await cachedAim(page, 'A');
          assert.deepEqual(pending.pendingLens.lens, recoveredCalibration);
          assert.equal(pending.pendingLens.revision, baseline.revision);
          assert.equal(pending.pendingLens.boot, baseline.boot);
          assert.ok(pending.sphereCalibration);
          assert.deepEqual(pending.provisionalWrite, provisional);
          let peer;
          if (baselineKind !== 'unchanged') {
            // Even a peer choosing the SAME old lens is a newer authority.
            // Lens equality alone must never stand in for write provenance.
            peer = {
              ...peerPose,
              ...(baselineKind === 'peer-old' ? baseCalibration : {}),
            };
            const response = await request('/api/aim', {
              method: 'POST',
              body: JSON.stringify(peer),
            });
            assert.equal(response.status, 200);
            const advanced = await response.json();
            assert.ok(advanced.revision > baseline.revision);
            assert.equal(advanced.boot, baseline.boot);
            assert.notEqual(advanced.writer, baseline.writer);
          }
          let fresh;
          try {
            let target = page;
            let connect = fixture.connect;
            if (interruption === 'reload') {
              const context = page.context();
              const origin = new URL(page.url()).origin;
              await page.close();
              fresh = target = await context.newPage();
              await fresh.goto(origin);
              connect = await openApp(
                fresh,
                false,
                false,
                'calibration-recovery',
              );
              await fresh.clock.pauseAt(
                await fresh.evaluate(() => Date.now() + 10000),
              );
              await configure(fresh);
            }
            // Do not advance the recovery debounce before reconnecting. Pause the
            // new connection before its retry timer too, to inspect durable intent.
            await connect('A');
            await aimReady(target);
            assert.equal(writes.length, 1);
            const retained = await cachedAim(target, 'A');
            if (peer) {
              assert.equal(retained.pendingLens, undefined);
              assert.equal(retained.sphereCalibration, undefined);
              assert.equal(retained.provisionalWrite, undefined);
              const expected = {
                fovH: peer.fovH,
                fovV: peer.fovV,
                tiltDegPerUnit: peer.tiltDegPerUnit,
              };
              assert.deepEqual(retained.lens, expected);
              assert.deepEqual(
                await target.evaluate(() => globalThis.testCalibration().lens),
                expected,
              );
              await target.clock.runFor(810);
              assert.equal(
                writes.length,
                1,
                'no recovery write over a newer peer',
              );
              const accepted = await (await request('/api/aim')).json();
              for (const [field, value] of Object.entries(peer))
                assert.equal(accepted[field], value, field);
              return;
            }
            assert.deepEqual(retained.pendingLens, pending.pendingLens);
            assert.deepEqual(
              retained.sphereCalibration,
              pending.sphereCalibration,
            );
            assert.deepEqual(retained.lens, recoveredCalibration);
            assert.deepEqual(retained.provisionalWrite, provisional);
            assert.deepEqual(
              await target.evaluate(() => globalThis.testCalibration().lens),
              recoveredCalibration,
            );
            assert.deepEqual(
              await target.evaluate(
                () => globalThis.testCalibration().poseLens,
              ),
              recoveredCalibration,
            );
            assert.match(
              await target.locator('#limitsInfo').textContent(),
              /Lens about 73° wide/,
            );
            await target.clock.runFor(810);
            for (let tries = 0; tries < 200 && writes.length < 2; tries++)
              await new Promise((resolve) => setTimeout(resolve, 25));
            assert.equal(writes.length, 2);
            assert.equal(writes[1].status, 200);
            assert.equal(writes[1].body.settle.revision, baseline.revision);
            assert.equal(writes[1].body.settle.boot, baseline.boot);
            const accepted = await (await request('/api/aim')).json();
            assert.equal(accepted.pan, 10);
            for (const [field, value] of Object.entries(recoveredCalibration))
              assert.equal(accepted[field], value);
            await target.waitForFunction(
              () =>
                !JSON.parse(localStorage.getItem(`gm-aim:${location.origin}/A`))
                  ?.pendingLens,
            );
            assert.deepEqual(
              (await cachedAim(target, 'A')).lens,
              recoveredCalibration,
            );
          } finally {
            await fresh?.close();
          }
        }),
      30000,
    ]),
  ),
  [
    'Q1611: the next user aim write includes the locally recovered legacy lens',
    async (page) => {
      const fixture = await pausedCalibration(page);
      await fixture.release();
      await page.clock.runFor(810);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
      await nudgeRight(page);
      await page.clock.runFor(810);
      await page.waitForFunction(() => globalThis.probe.aimPosts.length === 1);
      const [[, body]] = await page.evaluate(() => globalThis.probe.aimPosts);
      for (const [field, value] of Object.entries(recoveredCalibration))
        assert.equal(body[field], value);
    },
    30000,
  ],
  [
    'Q1613: a fresh document restores the recovered aim cache with the sphere store removed',
    async (page) => {
      const fixture = await pausedCalibration(page);
      await fixture.release();
      await page.waitForFunction(
        () => globalThis.testCalibration().lens?.fovH === 73,
      );
      await page.evaluate(async () => {
        const db = await new Promise((resolve) => {
          const opening = indexedDB.open('ghostjack-sphere', 1);
          opening.onsuccess = () => resolve(opening.result);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction('spheres', 'readwrite');
          tx.objectStore('spheres').clear();
          tx.oncomplete = resolve;
          tx.onerror = reject;
        });
        db.close();
      });
      const origin = new URL(page.url()).origin;
      const context = page.context();
      await page.close();
      const fresh = await context.newPage();
      try {
        await fresh.goto(origin);
        const connect = await openApp(
          fresh,
          false,
          false,
          'calibration-recovery',
        );
        await fresh.clock.pauseAt(
          await fresh.evaluate(() => Date.now() + 10000),
        );
        await connect('A');
        await fresh.clock.runFor(3001);
        await aimReady(fresh);
        assert.deepEqual(
          await fresh.evaluate(() => globalThis.testCalibration().lens),
          recoveredCalibration,
        );
        assert.deepEqual(
          (await cachedAim(fresh, 'A')).lens,
          recoveredCalibration,
        );
      } finally {
        await fresh.close();
      }
    },
    30000,
  ],
  [
    'Q1614: a newer bridge revision supersedes pending recovery on reconnect',
    async (page) =>
      recoveryBridge(page, async ({ request, writes, configure }) => {
        const fixture = await pausedCalibration(
          page,
          recoveredCalibration,
          configure,
        );
        await fixture.release();
        const peer = {
          ...calibrationRange,
          pan: 60,
          tilt: 10,
          fovH: 90,
          fovV: 55,
          tiltDegPerUnit: 0.9,
        };
        assert.equal(
          (
            await request('/api/aim', {
              method: 'POST',
              body: JSON.stringify(peer),
            })
          ).status,
          200,
        );
        await fixture.connect('A');
        await page.clock.runFor(4001);
        await aimReady(page);
        assert.equal(writes.length, 0);
        assert.equal((await (await request('/api/aim')).json()).fovH, 90);
        assert.equal((await cachedAim(page, 'A')).pendingLens, undefined);
        assert.match(
          await page.locator('#limitsInfo').textContent(),
          /Lens about 90° wide/,
        );
      }),
    30000,
  ],
  [
    'Q1611: background recovery preserves a peer pose on a real legacy bridge',
    async (page) =>
      recoveryBridge(
        page,
        async ({ request, writes, configure }) => {
          const fixture = await pausedCalibration(
            page,
            recoveredCalibration,
            configure,
          );
          const peer = {
            ...calibrationRange,
            pan: 60,
            tilt: 10,
            fovH: 90,
            fovV: 55,
            tiltDegPerUnit: 0.9,
          };
          assert.equal(
            (
              await request('/api/aim', {
                method: 'POST',
                body: JSON.stringify(peer),
              })
            ).status,
            200,
          );
          assert.equal((await (await request('/api/aim')).json()).pan, 60);
          await fixture.release();
          await page.clock.runFor(810);
          await page.waitForTimeout(100);
          const accepted = await (await request('/api/aim')).json();
          assert.equal(accepted.pan, 60);
          assert.equal(accepted.tilt, 10);
          assert.equal(accepted.fovH, 90);
          assert.equal(writes.length, 0);
          assert.deepEqual(
            (await cachedAim(page, 'A')).lens,
            recoveredCalibration,
          );
        },
        true,
      ),
    30000,
  ],
  [
    'Q1612: startup snapshot displays without replacing journal calibration after autosave',
    async (page) => {
      const fixture = await pausedCalibration(page);
      await page.clock.runFor(350);
      await page.waitForFunction(() => globalThis.probe.snapshotResponses > 0);
      await page.waitForFunction(() =>
        document
          .getElementById('snap')
          .getAttribute('src')
          ?.startsWith('blob:'),
      );
      await fixture.release();
      await page.waitForFunction(
        () => globalThis.testCalibration().lens?.fovH === 73,
      );
      const painted = await page.evaluate(
        () => globalThis.testCalibration().painted,
      );
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(
        (painted) => globalThis.testCalibration().painted > painted,
        painted,
      );
      await page.clock.runFor(4001);
      await page.waitForFunction(async (key) => {
        const db = await new Promise((resolve) => {
          const opening = indexedDB.open('ghostjack-sphere', 1);
          opening.onsuccess = () => resolve(opening.result);
        });
        const stored = await new Promise((resolve) => {
          const read = db
            .transaction('spheres')
            .objectStore('spheres')
            .get(key);
          read.onsuccess = () => resolve(read.result);
        });
        db.close();
        return stored?.sequence >= 4;
      }, fixture.key);
      const durable = await independentCalibration(page, fixture.key);
      for (const [field, value] of Object.entries(recoveredCalibration))
        assert.equal(durable[field], value);
      assert.deepEqual((await cachedAim(page, 'A')).lens, recoveredCalibration);
    },
    30000,
  ],
  ...['reconnect', 'reload'].map((interruption) => [
    `Q1613: ${interruption} during replay accepts a newer sphere lens`,
    async (page) => {
      const fixture = await pausedCalibration(page);
      let fresh;
      try {
        if (interruption === 'reconnect') {
          await fixture.connect('A');
          await page.clock.runFor(3001);
          await aimReady(page);
          await fixture.release();
        } else {
          // New document with the same durable browser stores, and no
          // in-memory bridgePoses entry or old callback to help it.
          const context = page.context();
          const origin = new URL(page.url()).origin;
          await page.close();
          fresh = await context.newPage();
          await fresh.goto(origin);
          const connect = await openApp(
            fresh,
            false,
            false,
            'calibration-recovery',
          );
          await fresh.clock.pauseAt(
            await fresh.evaluate(() => Date.now() + 10000),
          );
          await connect('A');
          await fresh.clock.runFor(3001);
          await aimReady(fresh);
        }
        assert.deepEqual(
          (await cachedAim(fresh ?? page, 'A')).lens,
          recoveredCalibration,
        );
      } finally {
        await fresh?.close();
      }
    },
    30000,
  ]),
  ...['debounce', '503', 'reload'].map((interruption) => [
    `Q1614: pending conditional recovery survives ${interruption}`,
    async (page) =>
      recoveryBridge(page, async ({ request, writes, configure }) => {
        const fixture = await pausedCalibration(
          page,
          recoveredCalibration,
          configure,
        );
        if (interruption === '503')
          await page.route('**/A/api/aim', async (route) => {
            if (route.request().method() !== 'POST') return route.fallback();
            writes.push({ status: 503 });
            await route.fulfill({
              status: 503,
              json: { error: 'temporary outage' },
            });
          });
        await fixture.release();
        await page.waitForFunction(
          () => globalThis.testCalibration().lens?.fovH === 73,
        );
        assert.ok(
          (await cachedAim(page, 'A')).pendingLens,
          'recovery intent is durable before interruption',
        );
        if (interruption === '503') {
          await page.clock.runFor(810);
          await waitForAimWrite(writes, 503);
          assert.equal(writes.length, 1);
          await page.unroute('**/A/api/aim');
          await configure();
        }
        let fresh;
        try {
          if (interruption === 'reload') {
            const context = page.context();
            const origin = new URL(page.url()).origin;
            await page.close();
            fresh = await context.newPage();
            await fresh.goto(origin);
            const connect = await openApp(
              fresh,
              false,
              false,
              'calibration-recovery',
            );
            await fresh.clock.pauseAt(
              await fresh.evaluate(() => Date.now() + 10000),
            );
            await fresh.route('**/A/api/aim', async (route) => {
              const req = route.request();
              const response = await request('/api/aim', {
                method: req.method(),
                body: req.postData() ?? undefined,
              });
              if (req.method() === 'POST')
                writes.push({
                  body: req.postDataJSON(),
                  status: response.status,
                });
              await route.fulfill({
                status: response.status,
                json: await response.json(),
              });
            });
            await fresh.evaluate(() => {
              globalThis.probe.realAimBridge = 'A';
            });
            await connect('A');
            await fresh.clock.runFor(4001);
            await aimReady(fresh);
          } else {
            await fixture.connect('A');
            await page.clock.runFor(4001);
            await aimReady(page);
          }
          await (fresh ?? page).clock.runFor(1000);
          await waitForAimWrite(writes, 200);
          await (fresh ?? page).waitForFunction(
            () =>
              !JSON.parse(localStorage.getItem(`gm-aim:${location.origin}/A`))
                ?.pendingLens,
          );
          const accepted = await (await request('/api/aim')).json();
          assert.equal(accepted.fovH, 73);
          assert.equal(writes.at(-1)?.status, 200);
          assert.ok(writes.at(-1).body.settle.revision >= 0);
          assert.equal(
            (await cachedAim(fresh ?? page, 'A')).pendingLens,
            undefined,
          );
        } finally {
          await fresh?.close();
        }
      }),
    30000,
  ]),
  [
    'Q1615: real 409 refreshes Dials to the accepted peer lens',
    async (page) =>
      recoveryBridge(page, async ({ request, writes, configure }) => {
        const fixture = await pausedCalibration(
          page,
          recoveredCalibration,
          configure,
        );
        const peer = {
          ...calibrationRange,
          pan: 60,
          tilt: 10,
          fovH: 90,
          fovV: 55,
          tiltDegPerUnit: 0.9,
        };
        assert.equal(
          (
            await request('/api/aim', {
              method: 'POST',
              body: JSON.stringify(peer),
            })
          ).status,
          200,
        );
        await fixture.release();
        await page.clock.runFor(810);
        await page.waitForFunction(
          () => globalThis.testCalibration().lens?.fovH === 90,
        );
        assert.equal(writes[0].status, 409);
        assert.equal((await (await request('/api/aim')).json()).fovH, 90);
        assert.match(
          await page.locator('#limitsInfo').textContent(),
          /Lens about 90° wide; tilt about 9.0° a step/,
        );
        await page.evaluate(() =>
          document.querySelector('[data-tab="dials"]').click(),
        );
        await page.clock.resume();
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.addScriptTag({ content: axe.source });
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 900 });
          for (const theme of ['dark', 'light']) {
            await page.evaluate((theme) => {
              document.documentElement.dataset.theme = theme;
            }, theme);
            assert.deepEqual(
              await page.evaluate(async () =>
                (
                  await window.axe.run({
                    runOnly: {
                      type: 'tag',
                      values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
                    },
                  })
                ).violations.map(({ id }) => id),
              ),
              [],
            );
            assert.ok(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= innerWidth,
              ),
            );
          }
        }
      }),
    30000,
  ],
  ...[
    ['absent', null],
    ['partial', { fovH: 73, fovV: 41 }],
    ['out of range', { fovH: 999999, fovV: -30, tiltDegPerUnit: 0.7 }],
    ['non-finite', { fovH: 73, fovV: 41, tiltDegPerUnit: Infinity }],
    ['non-numeric', { fovH: '73', fovV: 41, tiltDegPerUnit: 0.7 }],
  ].map(([name, metadata]) => [
    `Q1616: ${name} recovered metadata preserves the usable lens without writes`,
    async (page) => {
      const fixture = await pausedCalibration(page, metadata, () =>
        page.evaluate((range) => {
          globalThis.probe.aimResponses = { A: { ...range, revision: 1 } };
        }, calibrationRange),
      );
      await fixture.release();
      await page.clock.runFor(810);
      assert.deepEqual((await cachedAim(page, 'A')).lens, baseCalibration);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
      assert.doesNotMatch(
        await page.locator('#limitsInfo').textContent(),
        /NaN|999999/,
      );
    },
    30000,
  ]),
  [
    'Q1617: Find retains its live status until cancellation during recovery',
    async (page) => {
      const fixture = await pausedCalibration(page);
      await page.evaluate(() => {
        globalThis.probe.holdSnapshot = true;
        document.getElementById('limitsGo').click();
      });
      await page.waitForFunction(() =>
        document
          .getElementById('limitsInfo')
          .textContent.includes('Calibrating the noise'),
      );
      const progress = await page.locator('#limitsInfo').textContent();
      await fixture.release();
      assert.equal(await page.locator('#limitsInfo').textContent(), progress);
      assert.equal(
        await page.locator('#limitsStop').evaluate((button) => button.hidden),
        false,
      );
      await page.evaluate(() => document.getElementById('limitsStop').click());
      await page.waitForFunction(
        () => document.getElementById('limitsStop').hidden,
      );
      assert.match(
        await page.locator('#limitsInfo').textContent(),
        /Lens about 73° wide/,
      );
    },
    30000,
  ],
  [
    'Q1618: equal journal calibration causes zero recovery writes',
    async (page) => {
      const fixture = await pausedCalibration(page, baseCalibration, () =>
        page.evaluate((range) => {
          globalThis.probe.aimResponses = { A: { ...range, revision: 1 } };
        }, calibrationRange),
      );
      await fixture.release();
      await page.clock.runFor(810);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
    },
    30000,
  ],
];

const aimCases = [
  ...recoveryCases,
  ...[false, true].map((authoritative) => [
    `Q1603: late calibration ${authoritative ? 'preserves an authoritative estimate' : 'updates local pose, cache and limits across same-address reconnect'}`,
    async (page) => {
      const connect = await openApp(page, false, false, 'calibration-recovery');
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      const key = `gm-sphere:${new URL(page.url()).origin}/A`;
      // Leave a durable base plus a newer journal patch, as an interrupted
      // encoder would. Its writer has a separate pending-save registry.
      const writer = await page.context().newPage();
      await writer.goto(new URL(page.url()).origin);
      await writer.clock.install();
      await writer.clock.pauseAt(
        await writer.evaluate(() => Date.now() + 10000),
      );
      await openPainter(writer, key);
      await writer.evaluate(async () => {
        const { painter } = globalThis;
        painter.sphere.calib = { fovH: 45, fovV: 30, tiltDegPerUnit: 1 };
        painter.paint('blue', 90, 1);
        await painter.storage.save();
        painter.sphere.calib = { fovH: 73, fovV: 41, tiltDegPerUnit: 0.7 };
        painter.paint('red', -90, 10);
        painter.holdSave();
        painter.paint('red', 0, 11);
      });
      await writer.clock.runFor(4000);
      await waitForSequence(writer, 3, [key, 3]);
      await writer.close();

      await page.evaluate((authoritative) => {
        if (authoritative)
          globalThis.probe.aimLens = {
            A: { fovH: 90, fovV: 55, tiltDegPerUnit: 0.9 },
          };
        // Hold replay at its cooperative yield until use() returns its base
        // and the page completes setup, then allow the real late callback.
        // The simulated clock stays fixed within a task. Advance its budget
        // reads until the first yield so this interleaving is deterministic.
        const now = performance.now.bind(performance);
        let elapsed = 0;
        performance.now = () => now() + (elapsed += 10);
        const postTask = scheduler.postTask.bind(scheduler);
        scheduler.postTask = (...args) => {
          performance.now = now;
          scheduler.postTask = postTask;
          return new Promise((resolve) => {
            globalThis.probe.releaseCalibration = () =>
              resolve(postTask(...args));
          });
        };
      }, authoritative);
      await connect('A');
      await page.waitForFunction(() => !!globalThis.probe.releaseCalibration);
      await page.clock.runFor(3001);
      await aimReady(page);
      const initial = authoritative
        ? { fovH: 90, fovV: 55, tiltDegPerUnit: 0.9 }
        : { fovH: 45, fovV: 30, tiltDegPerUnit: 1 };
      assert.deepEqual((await cachedAim(page, 'A')).lens, initial);
      assert.equal(
        await page.evaluate(() => globalThis.testCalibration().ready),
        true,
      );
      await page.evaluate(() => globalThis.probe.releaseCalibration());
      await page.waitForFunction(
        () => globalThis.testCalibration().sphereLens?.fovH === 73,
      );
      const expected = authoritative
        ? initial
        : { fovH: 73, fovV: 41, tiltDegPerUnit: 0.7 };
      const assertCalibration = async () => {
        const { lens, poseLens } = await page.evaluate(() =>
          globalThis.testCalibration(),
        );
        assert.deepEqual(lens, expected);
        assert.deepEqual(poseLens, expected);
        assert.deepEqual((await cachedAim(page, 'A')).lens, expected);
        assert.match(
          await page.locator('#limitsInfo').textContent(),
          new RegExp(
            `Lens about ${expected.fovH}° wide; tilt about ${(expected.tiltDegPerUnit * 10).toFixed(1)}° a step`,
          ),
        );
      };
      await assertCalibration();
      await page.clock.runFor(801);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
      // The legacy synthetic bridge continues to report only limits. The
      // same-address reconnect must recover the adopted cached lens itself.
      await connect('A');
      await page.clock.runFor(3001);
      await aimReady(page);
      await assertCalibration();
    },
    30000,
  ]),
  [
    'Q886: five nudges coalesce and late delivery after timeout cannot undo the committed pose',
    async (page) => {
      await withAimBridge(
        page,
        { pan: 0, tilt: 0 },
        async (a, attach, read) => {
          await a.connect();
          await page.evaluate(() => {
            const send = window.fetch;
            const probe = globalThis.probe;
            probe.sent = [];
            window.fetch = async (url, options) => {
              if (!url.endsWith('/A/api/aim') || options.method !== 'POST')
                return send(url, options);
              probe.sent.push(JSON.parse(options.body).pan);
              if (probe.sent.length === 1) {
                probe.firstSignal = options.signal;
                await new Promise((resolve) => (probe.deliverLate = resolve));
                // Deliver a copy already in transit even after the client aborts.
                const r = await send(url, { ...options, signal: undefined });
                probe.lateStatus = r.status;
                return r;
              }
              return send(url, options);
            };
          });
          for (const pan of [10, 20, 30, 40, 50]) {
            if (pan > 10)
              // The production bridge spaces physical moves on its own real clock.
              await new Promise((resolve) => setTimeout(resolve, 1010));
            await nudgeRight(page);
            await waitForPan(page, pan);
            await page.clock.runFor(1150);
          }
          assert.deepEqual(
            await page.evaluate(() => globalThis.probe.sent),
            [10],
          );
          await page.clock.runFor(2000);
          await page.waitForFunction(
            () => globalThis.probe.firstSignal.aborted,
          );
          await page.waitForFunction(() => {
            const cache = JSON.parse(
              localStorage.getItem('gm-aim:' + location.origin + '/A'),
            );
            return !cache.moves;
          });
          assert.deepEqual(
            await page.evaluate(() => globalThis.probe.sent),
            [10, 50],
          );
          assert.equal((await read()).pan, 50);
          await page.evaluate(() => globalThis.probe.deliverLate());
          await page.waitForFunction(() => globalThis.probe.lateStatus);
          assert.equal(
            await page.evaluate(() => globalThis.probe.lateStatus),
            409,
          );
          const final = await read();
          assert.deepEqual(
            [final.pan, final.tilt, final.openMoves],
            [50, 0, []],
          );
          await a.connect();
          assert.equal(await poseText(page), 'Pan +50 · Tilt 0 (estimated)');
        },
      );
    },
  ],
  [
    'Q886: a committed POST with a stalled response body cannot undo a queued re-center',
    async (page) => {
      await withAimBridge(
        page,
        { pan: 20, tilt: 7 },
        async (a, attach, read) => {
          await a.connect();
          await page.evaluate(() => {
            const send = window.fetch;
            window.fetch = async (url, options) => {
              const r = await send(url, options);
              const probe = globalThis.probe;
              if (
                url.endsWith('/A/api/aim') &&
                options.method === 'POST' &&
                !probe.bodySignal
              ) {
                probe.bodySignal = options.signal;
                const shared = await r.json();
                r.json = async () => {
                  await new Promise((resolve) => (probe.finishBody = resolve));
                  return shared;
                };
              }
              return r;
            };
          });
          await nudgeRight(page);
          await waitForPan(page, 30);
          await page.clock.runFor(1000);
          await page.waitForFunction(() => globalThis.probe.finishBody);
          await page.locator('#recenter').evaluate((b) => b.click());
          await page.clock.runFor(5000);
          assert.deepEqual(
            a.writes.map(([b, status]) => [b.pan, status]),
            [[30, 200]],
          );
          const conflict = page.waitForResponse(
            (r) => r.url().endsWith('/A/api/aim') && r.status() === 409,
          );
          await page.clock.runFor(1000);
          await conflict;
          assert.equal(
            await page.evaluate(() => globalThis.probe.bodySignal.aborted),
            true,
          );
          await a.flush();
          await page.evaluate(() => globalThis.probe.finishBody());
          const final = await read();
          assert.deepEqual(
            [final.pan, final.tilt, final.openMoves],
            [0, 0, []],
          );
          await a.connect();
          assert.equal(await poseText(page), 'Pan 0 · Tilt 0 (estimated)');
        },
      );
    },
  ],
  ...[false, true].map((late) => [
    `Q887: a nudge ${late ? 'acknowledged on B' : 'followed by immediate reconnect'} shifts both range endpoints`,
    async (page) => {
      const start = {
        pan: 37,
        tilt: 0,
        panMin: -45,
        panMax: 45,
        tiltMin: -10,
        tiltMax: 10,
      };
      await withAimBridge(page, start, async (a, attach, read) => {
        await a.connect();
        if (late) {
          a.holdMove = true;
          const pending = new Promise((resolve) => (a.held = resolve));
          await nudgeRight(page);
          await pending;
          await a.connect('B');
          const received = page.waitForEvent('requestfinished', {
            predicate: (req) => req.url().endsWith('/A/api/move'),
          });
          a.release();
          await received;
          // A's response can finish before its receipt reaches A's cache.
          await page.waitForFunction(
            () =>
              JSON.parse(localStorage.getItem(`gm-aim:${location.origin}/A`))
                ?.pan === 47,
          );
        } else {
          await nudgeRight(page);
          await waitForPan(page, 47);
        }
        const cached = await cachedAim(page, 'A');
        assert.deepEqual(
          [cached.pan, cached.limits.panMin, cached.limits.panMax],
          [47, -43, 47],
        );
        await a.connect();
        assert.match(
          await page.locator('#range').getAttribute('aria-label'),
          /Estimated pan 100 percent across\./,
        );
        await a.flush();
        for (const record of [a.writes[0][0], await read()])
          assert.deepEqual(
            [record.pan, record.panMin, record.panMax],
            [47, -43, 47],
          );
      });
    },
  ]),
  ...[1, 2].map((count) => [
    `Q888: B accepts a right nudge after A records ${count === 1 ? 'one strike' : 'a confirmed wall'}`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      await page.evaluate(() => {
        // A stationary half-white, half-black image makes wall detection repeatable.
        const video = document.getElementById('video');
        Object.defineProperties(video, {
          readyState: { value: 2 },
          src: { set() {} },
        });
        video.play = () => new Promise(() => {});
        video.load = () => {};
        const draw = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function (src, ...args) {
          if (src !== video) return draw.call(this, src, ...args);
          this.fillStyle = 'white';
          this.fillRect(0, 0, this.canvas.width / 2, this.canvas.height);
        };
        document.getElementById('live').click();
      });
      const right = page.locator(rightArrow);
      for (let n = 0; n < count; n++) {
        await nudgeRight(page);
        await page.clock.runFor(2300);
      }
      assert.equal(await right.isDisabled(), count === 2);
      if (count === 2)
        assert.match(await right.getAttribute('title'), /At the wall/);
      await connect('B');
      await aimReady(page);
      await page.locator('#live').evaluate((button) => button.click());
      assert.equal(await right.isEnabled(), true);
      await nudgeRight(page);
      await page.clock.runFor(2300);
      assert.equal(
        await right.isEnabled(),
        true,
        'B has only its first strike',
      );
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.moveRequests.map(([bridge]) => bridge),
        ),
        [...Array(count).fill('A'), 'B'],
      );
    },
  ]),
  ...[400, 503].map((status) => [
    `Q889: reconnect ${status === 400 ? 'recovers a permanently rejected maximum-coordinate nudge' : 'preserves a nudge after a transient outage'}`,
    async (page) => {
      await page.setViewportSize({ width: 390, height: 900 });
      await withAimBridge(
        page,
        { pan: 100000, tilt: -3 },
        async (a, attach, read, replace) => {
          await a.connect();
          if (status === 503)
            await page.route(
              '**/A/api/aim',
              (route) =>
                route.fulfill({ status, json: { error: 'unavailable' } }),
              { times: 1 },
            );
          await nudgeRight(page);
          await waitForPan(page, 100010);
          const response = page.waitForResponse(
            (r) =>
              r.url().endsWith('/A/api/aim') && r.request().method() === 'POST',
          );
          await page.clock.runFor(1000);
          assert.equal((await response).status(), status);
          if (status === 400) {
            assert.equal(a.writes[0][1], 400);
            await page.waitForFunction(() =>
              document.getElementById('pose').textContent.includes('not saved'),
            );
            assert.match(await poseText(page), /bridge rejected/i);
            assert.ok(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= window.innerWidth,
              ),
              'the rejection must fit on a narrow screen',
            );
            a.failRead = true;
            await a.connect();
            assert.match(await poseText(page), /Pan \+100010 .*not saved/);
            await page.clock.runFor(1200);
            assert.equal(a.writes.length, 1);
            a.failRead = false;
          } else {
            assert.equal(
              await poseText(page),
              'Pan +100010 · Tilt -3 (estimated)',
            );
          }
          assert.equal((await replace({ pan: 5, tilt: 6 })).status, 200);
          await a.connect();
          const expected = status === 400 ? 5 : 15;
          assert.equal(
            await poseText(page),
            `Pan +${expected} · Tilt +6 (estimated)`,
          );
          await a.flush();
          const final = await read();
          assert.deepEqual(
            [final.pan, final.tilt, final.openMoves],
            [expected, 6, []],
          );
          assert.equal(
            a.writes.filter(([, code]) => code === 400).length,
            status === 400 ? 1 : 0,
          );
        },
      );
    },
  ]),
];

async function runStorageTests() {
  const cases = [
    [
      'Q1157(a): older blue fills every uncovered edge beside newer red',
      async () => {
        const { createSphere, W, H, AW, EPOCH } = await import('/sphere.js');
        const tile = document.createElement('canvas');
        const brush = tile.getContext('2d');
        const newer = (EPOCH + 200) * 1000,
          older = newer - 10000;
        const red = createSphere(),
          blue = createSphere(),
          combined = createSphere();
        brush.fillStyle = 'red';
        brush.fillRect(0, 0, tile.width, tile.height);
        red.paint(tile, 0, 0, 60, 40, newer, true);
        combined.paint(tile, 0, 0, 60, 40, newer, true);
        brush.fillStyle = 'blue';
        brush.fillRect(0, 0, tile.width, tile.height);
        blue.paint(tile, 15, 0, 60, 40, older, true);
        combined.paint(tile, 15, 0, 60, 40, older, true);
        const pixels = (sphere) =>
          sphere.canvas.getContext('2d').getImageData(0, 0, W, H).data;
        const r = pixels(red),
          b = pixels(blue),
          result = pixels(combined);
        let holes = 0,
          replaced = 0,
          lowered = 0;
        for (let i = 0; i < result.length; i += 4) {
          if ((r[i + 3] || b[i + 3]) && !result[i + 3]) holes++;
          if (r[i + 3] && r.slice(i, i + 4).some((v, k) => v !== result[i + k]))
            replaced++;
        }
        for (let i = 0; i < red.ages.length; i++)
          if (combined.ages[i] < red.ages[i]) lowered++;
        const edge = (399 * W + 1075) * 4;
        const cell = (399 >> 2) * AW + (1075 >> 2);
        return [
          holes,
          replaced,
          lowered,
          b[edge + 3],
          result[edge + 2],
          result[edge + 3],
          combined.ages[cell],
        ];
      },
      [0, 0, 0, 255, 255, 255, 200],
    ],
    [
      'Q1028 transparent strip samples preserve sphere colors, ages and edit footprints',
      async () => {
        const { createSphere, W, H, AW, EPOCH } = await import('/sphere.js');
        const sphere = createSphere();
        const tile = document.createElement('canvas');
        const g = tile.getContext('2d');
        const paint = (yaw, age) =>
          sphere.paint(tile, yaw, 0, 5, 38, (EPOCH + age) * 1000);
        // Preexisting blue in the lower half, then a magenta scratch image
        // at an unrelated longitude. The new strip has a translucent edge.
        g.fillStyle = 'blue';
        g.fillRect(0, tile.height / 2, tile.width, tile.height / 2);
        paint(0, 1);
        g.fillStyle = 'magenta';
        g.fillRect(0, 0, tile.width, tile.height);
        paint(-90, 2);
        const before = sphere.edit;
        g.clearRect(0, 0, tile.width, tile.height);
        g.fillStyle = 'red';
        g.fillRect(0, 0, tile.width, tile.height / 3);
        g.fillStyle = 'rgb(255 0 0 / 50%)';
        g.fillRect(0, tile.height / 3, tile.width, tile.height / 12);
        paint(0, 3);
        const footprint = sphere.footprint(before);
        return [-70, -30, -10, 70].map((offset) => {
          const x = W / 2,
            y = H / 2 + offset;
          return [
            ...sphere.canvas.getContext('2d').getImageData(x, y, 1, 1).data,
            sphere.ages[(y >> 2) * AW + (x >> 2)],
            !!footprint[y * W + x],
          ];
        });
      },
      [
        [255, 0, 0, 255, 3, true],
        [255, 0, 0, 128, 3, true],
        [0, 0, 0, 0, 0, false],
        [0, 0, 255, 255, 1, false],
      ],
    ],
    [
      'a waiting reload cannot replace a later bridge selection',
      async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const sphere = createSphere();
        const storage = keep(sphere);
        await storage.use('A');
        sphere.painted = 1;
        sphere.ages.fill(1);
        sphere.calib = { room: 'A' };
        const snapshot = await sphere.pack();
        let release;
        sphere.pack = () => new Promise((resolve) => (release = resolve));
        const saving = storage.save();
        const loading = storage.use('A');
        sphere.clear();
        await storage.use('B');
        sphere.calib = { room: 'B' };
        release(snapshot);
        await Promise.all([saving, loading]);
        return sphere.calib.room;
      },
      'B',
    ],
    [
      'reloading a bridge waits for its in-flight save before autosaving',
      async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const sphere = createSphere();
        const storage = keep(sphere);
        await storage.use('A');
        sphere.painted = 1;
        sphere.ages.fill(1);
        sphere.calib = { room: 'old' };
        await storage.save();
        const pack = sphere.pack;
        let release, ready;
        const encoded = new Promise((resolve) => (ready = resolve));
        sphere.pack = async () => {
          const snapshot = await pack();
          await new Promise((resolve) => {
            release = resolve;
            ready();
          });
          return snapshot;
        };
        sphere.calib = { room: 'new' };
        const saving = storage.save();
        await encoded;
        sphere.clear();
        await storage.use('B');
        sphere.clear();
        // Release the save only after the reload has decoded the older record.
        const native = globalThis.createImageBitmap;
        let decoded;
        const decoding = new Promise((resolve) => (decoded = resolve));
        globalThis.createImageBitmap = async (...args) => {
          globalThis.createImageBitmap = native;
          const bitmap = await native(...args);
          const close = bitmap.close.bind(bitmap);
          bitmap.close = () => {
            close();
            decoded();
          };
          return bitmap;
        };
        const loading = storage.use('A');
        await decoding;
        // A task boundary runs the reload's queued microtasks that keep it.
        await new Promise((resolve) => setTimeout(resolve, 0));
        sphere.pack = pack;
        release();
        await Promise.all([saving, loading]);
        const loaded = [sphere.calib.room, sphere.painted > 0, sphere.ages[0]];
        await new Promise((resolve) => setTimeout(resolve, 4500));
        const db = await new Promise((resolve, reject) => {
          const r = indexedDB.open('ghostjack-sphere', 1);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const room = await new Promise((resolve, reject) => {
          const r = db.transaction('spheres').objectStore('spheres').get('A');
          r.onsuccess = () => resolve(r.result?.calib.room);
          r.onerror = () => reject(r.error);
        });
        db.close();
        return [loaded, room];
      },
      [['new', true, 1], 'new'],
    ],
    [
      'Q855/Q1063: reversed overlapping captures preserve the full coverage union and newer cell ages',
      async () => {
        const { createSphere, W, H } = await import('/sphere.js');
        const tile = document.createElement('canvas');
        const brush = tile.getContext('2d');
        brush.fillStyle = 'red';
        brush.fillRect(0, 0, tile.width, tile.height);
        const older = Math.floor(Date.now() / 1000) * 1000 + 495,
          newer = older + 10;
        const ordered = createSphere(),
          reversed = createSphere();
        ordered.paint(tile, 15, 0, 60, 40, older, true);
        brush.fillStyle = 'blue';
        brush.fillRect(0, 0, tile.width, tile.height);
        ordered.paint(tile, 0, 0, 60, 40, newer, true);
        reversed.paint(tile, 0, 0, 60, 40, newer, true);
        const newestAges = reversed.ages.slice();
        const newestPixels = reversed.canvas
          .getContext('2d')
          .getImageData(0, 0, W, H).data;
        brush.fillStyle = 'red';
        brush.fillRect(0, 0, tile.width, tile.height);
        reversed.paint(tile, 15, 0, 60, 40, older, true);
        const alpha = (sphere) =>
          sphere.canvas.getContext('2d').getImageData(0, 0, W, H).data;
        const forward = alpha(ordered),
          backward = alpha(reversed);
        let differences = 0,
          covered = 0,
          overwritten = 0,
          lowered = 0;
        for (let i = 3; i < forward.length; i += 4) {
          if (newestPixels[i] && backward[i - 1] !== newestPixels[i - 1])
            overwritten++;
          if (forward[i]) covered++;
          if (forward[i] !== backward[i]) differences++;
        }
        for (let i = 0; i < newestAges.length; i++)
          if (reversed.ages[i] < newestAges[i]) lowered++;
        return [covered > 0, differences, lowered, overwritten];
      },
      [true, 0, 0, 0],
    ],
    ...[false, true].map((reused) => [
      reused
        ? 'Q877/Q1052: a newer frame replaces restored pixels on a previously painted sphere'
        : 'Q1052: an older frame from the same rounded second preserves restored pixels',
      async (reused) => {
        const { createSphere, EPOCH, AW } = await import('/sphere.js');
        const tile = document.createElement('canvas');
        const brush = tile.getContext('2d');
        const paint = (sphere, color, takenAt) => {
          brush.fillStyle = color;
          brush.fillRect(0, 0, tile.width, tile.height);
          sphere.paint(tile, 0, 0, 60, 40, takenAt, true);
        };
        // A fixed whole-second base keeps every rounded age deterministic.
        const start = (EPOCH + 120) * 1000;
        const saved = createSphere();
        paint(saved, 'blue', start + 450);
        const record = await saved.pack();
        const sphere = createSphere();
        if (reused) paint(sphere, 'lime', start + 10000);
        await sphere.unpack(record);
        paint(sphere, 'red', start + (reused ? 5000 : 10));
        const [r, g, b] = sphere.canvas
          .getContext('2d')
          .getImageData(1024, 512, 1, 1).data;
        // Q1201: the center cell's age must match its color, not a stale
        // age left from the painted sphere before the restore.
        const age = sphere.ages[128 * AW + 256];
        if (r > 240 && g < 10 && b < 10) return ['red', age];
        if (b > 240 && g < 10 && r < 10) return ['blue', age];
        return [`${r},${g},${b}`, age];
      },
      reused ? ['red', 125] : ['blue', 120],
      reused,
    ]),
    ...['new', 'legacy'].flatMap((record) =>
      [
        [200, 100],
        [100, 200],
      ].map(([red, blue]) => [
        `Q877/Q1199: ${record} record, red at +${red} ms then blue at +${blue} ms in one second, ${
          record === 'new'
            ? 'restored order matches the live canvas'
            : 'restored picture is kept'
        }`,
        async ([record, red, blue]) => {
          const { createSphere, keep, EPOCH, AW } = await import('/sphere.js');
          const tile = document.createElement('canvas');
          const brush = tile.getContext('2d');
          const paint = (sphere, color, takenAt) => {
            brush.fillStyle = color;
            brush.fillRect(0, 0, tile.width, tile.height);
            sphere.paint(tile, 0, 0, 60, 40, takenAt, true);
          };
          const color = (sphere) => {
            const [r, g, b] = sphere.canvas
              .getContext('2d')
              .getImageData(1024, 512, 1, 1).data;
            if (r > 240 && g < 10 && b < 10) return 'red';
            if (b > 240 && g < 10 && r < 10) return 'blue';
            return `${r},${g},${b}`;
          };
          const second = (EPOCH + 120) * 1000;
          // The live control: no restore between the two captures.
          const live = createSphere();
          paint(live, 'red', second + red);
          paint(live, 'blue', second + blue);
          const saved = createSphere();
          paint(saved, 'red', second + red);
          const results = [color(live)];
          const packed = await saved.pack();
          // Records saved before Q1199 carry whole-second ages only.
          if (record === 'legacy') delete packed.ageOffsets;
          const restored = createSphere();
          await restored.unpack(packed);
          paint(restored, 'blue', second + blue);
          results.push(color(restored));
          if (record === 'new') {
            // The same round trip through IndexedDB.
            const storage = keep(saved);
            await storage.use('Q1199');
            await storage.save();
            const reloaded = createSphere();
            await keep(reloaded).use('Q1199');
            paint(reloaded, 'blue', second + blue);
            results.push(color(reloaded));
          }
          results.push(restored.ages[128 * AW + 256]);
          return results;
        },
        record === 'new'
          ? [
              red > blue ? 'red' : 'blue',
              ...Array(2).fill(red > blue ? 'red' : 'blue'),
              120,
            ]
          : [red > blue ? 'red' : 'blue', 'red', 120],
        [record, red, blue],
      ]),
    ),
    [
      'Q994/Q1200: a partial-cell overlap across a cell boundary leaves no restored edge pixel stuck',
      async () => {
        const { createSphere, EPOCH, AW } = await import('/sphere.js');
        const tile = document.createElement('canvas');
        const brush = tile.getContext('2d');
        const paint = (sphere, color, age, fov) => {
          brush.fillStyle = color;
          brush.fillRect(0, 0, tile.width, tile.height);
          sphere.paint(tile, 0, 0, fov, fov, (EPOCH + age) * 1000, true);
        };
        const base = 1000;
        const saved = createSphere(),
          live = createSphere();
        paint(saved, 'red', base + 60, 50);
        paint(live, 'red', base + 60, 50);
        const restored = createSphere();
        await restored.unpack(await saved.pack());
        // A tiny newer capture straddles the boundary between the cells at
        // x 1020..1023 and 1024..1027, raising both cells' ages to 120. The
        // later-arriving T+90 capture must still replace every red pixel.
        for (const sphere of [live, restored]) {
          paint(sphere, 'blue', base + 120, 0.4);
          paint(sphere, 'lime', base + 90, 50);
        }
        const name = ([r, g, b, a]) =>
          a !== 255
            ? `alpha ${a}`
            : r > 240 && g < 10 && b < 10
              ? 'red'
              : g > 240 && r < 10 && b < 10
                ? 'lime'
                : b > 240 && r < 10 && g < 10
                  ? 'blue'
                  : `${r},${g},${b}`;
        const block = (sphere) => {
          const data = sphere.canvas
            .getContext('2d')
            .getImageData(1020, 508, 8, 8).data;
          const out = [];
          for (let i = 0; i < data.length; i += 4)
            out.push(name(data.slice(i, i + 4)));
          return out;
        };
        const expected = block(live);
        const actual = block(restored);
        return [
          expected.includes('blue') && expected.includes('lime'),
          expected.includes('red'),
          actual.map((c, i) => (c === expected[i] ? 'same' : `${i}:${c}`)),
          [127 * AW + 255, 127 * AW + 256].map((c) => restored.ages[c]),
        ];
      },
      [true, false, Array(64).fill('same'), [1120, 1120]],
    ],
    ...[false, true].map((twice) => [
      `Q994: restored cell refreshes all 16 pixels after ${twice ? 'two consecutive newer captures' : 'one newer capture'}`,
      async (twice) => {
        const { createSphere, keep, EPOCH, AW } = await import('/sphere.js');
        const tile = document.createElement('canvas');
        tile.width = 480;
        tile.height = 270;
        const brush = tile.getContext('2d');
        const paint = (sphere, color, age) => {
          brush.fillStyle = color;
          brush.fillRect(0, 0, tile.width, tile.height);
          sphere.paint(tile, 0, 0, 60, 40, (EPOCH + age) * 1000, true);
        };
        const saved = createSphere();
        const storage = keep(saved);
        await storage.use('A');
        paint(saved, 'red', 120);
        await storage.save();
        const sphere = createSphere();
        await keep(sphere).use('A');
        const cx = sphere.canvas.getContext('2d');
        const pixels = () => Array.from(cx.getImageData(1024, 512, 4, 4).data);
        const restored = pixels();
        const wasRed = restored.every((v, i) =>
          i % 4 === 0 ? v > 240 : i % 4 === 3 ? v === 255 : v < 10,
        );
        paint(sphere, 'blue', 122);
        const first = pixels();
        if (twice) paint(sphere, 'lime', 124);
        return [wasRed, first, pixels(), sphere.ages[128 * AW + 256]];
      },
      [
        true,
        Array(16).fill([0, 0, 255, 255]).flat(),
        Array(16)
          .fill(twice ? [0, 255, 0, 255] : [0, 0, 255, 255])
          .flat(),
        twice ? 124 : 122,
      ],
      twice,
    ]),
    [
      'Q994: a partial-cell capture preserves untouched restored pixel ages for a delayed frame',
      async () => {
        const { createSphere, EPOCH, AW } = await import('/sphere.js');
        const tile = document.createElement('canvas');
        const brush = tile.getContext('2d');
        const paint = (sphere, color, age, fovH = 60, fovV = 40) => {
          brush.fillStyle = color;
          brush.fillRect(0, 0, tile.width, tile.height);
          sphere.paint(tile, 0, 0, fovH, fovV, (EPOCH + age) * 1000, true);
        };
        const saved = createSphere();
        paint(saved, 'red', 120);
        const sphere = createSphere();
        await sphere.unpack(await saved.pack());
        paint(sphere, 'blue', 124, 0.4, 0.4);
        const cx = sphere.canvas.getContext('2d');
        const first = Array.from(cx.getImageData(1024, 512, 1, 1).data);
        // This older frame must preserve the blue pixel but refresh its red
        // neighbors, whose actual restored age is still 120, not 124.
        paint(sphere, 'lime', 122);
        const cell = Array.from(cx.getImageData(1024, 512, 4, 4).data);
        return [first, cell, sphere.ages[128 * AW + 256]];
      },
      [
        [0, 0, 255, 255],
        [[0, 0, 255, 255], ...Array(15).fill([0, 255, 0, 255])].flat(),
        124,
      ],
    ],
    [
      'Q806/Q984: late older coverage keeps newer edge pixels and their restored cell age',
      async () => {
        const { createSphere, EPOCH, AW } = await import('/sphere.js');
        const sphere = createSphere();
        const tile = document.createElement('canvas');
        const brush = tile.getContext('2d');
        const paint = (target, color, fovH, fovV, takenAt) => {
          brush.fillStyle = color;
          brush.fillRect(0, 0, tile.width, tile.height);
          target.paint(tile, 0, 0, fovH, fovV, takenAt, true);
        };
        const now = (EPOCH + 120) * 1000;
        paint(sphere, 'blue', 7.3, 5.1, now); // newer and small: edges fall inside cells
        paint(sphere, 'red', 60, 40, now - 60000); // older, arrives late
        const cx = sphere.canvas.getContext('2d');
        const data = cx.getImageData(1024 - 150, 512 - 100, 300, 200).data;
        let clear = 0;
        for (let i = 3; i < data.length; i += 4) if (!data[i]) clear++;
        const mid = Array.from(cx.getImageData(1024, 512, 1, 1).data);
        const cell = (497 >> 2) * AW + (1014 >> 2);
        const restored = createSphere();
        await restored.unpack(await sphere.pack());
        const pixel = (s, y) =>
          Array.from(
            s.canvas.getContext('2d').getImageData(1014, y, 1, 1).data,
          );
        const edge = pixel(restored, 497);
        paint(restored, 'lime', 60, 40, now - 30000);
        // The live sphere still knows that the adjacent red pixel is older.
        paint(sphere, 'lime', 60, 40, now - 30000);
        return [
          clear,
          mid,
          sphere.ages[cell],
          edge[2] > edge[1],
          pixel(sphere, 496),
          pixel(restored, 497).every((v, i) => v === edge[i]),
        ];
      },
      [0, [0, 0, 255, 255], 120, true, [0, 255, 0, 255], true],
    ],
    [
      'a stalled autosave reloads its painted pixels after a bounded wait',
      async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const sphere = createSphere();
        const storage = keep(sphere);
        await storage.use('A');
        const tile = document.createElement('canvas');
        const brush = tile.getContext('2d');
        const paint = (color, takenAt) => {
          brush.fillStyle = color;
          brush.fillRect(0, 0, tile.width, tile.height);
          sphere.paint(tile, 0, 0, 60, 40, takenAt);
        };
        const now = Date.now();
        paint('red', now - 60000);
        await storage.save();

        // Let the four-second autosave start, but withhold its JPEG callback.
        const nativeToBlob = HTMLCanvasElement.prototype.toBlob;
        const encoding = new Promise((resolve) => {
          HTMLCanvasElement.prototype.toBlob = function (_callback, ...args) {
            nativeToBlob.call(this, () => resolve(), ...args);
          };
        });
        paint('blue', now);
        await encoding;
        HTMLCanvasElement.prototype.toBlob = nativeToBlob;
        const cx = sphere.canvas.getContext('2d');
        const center = () => Array.from(cx.getImageData(1024, 512, 1, 1).data);
        const cell = 128 * 512 + 256;
        const age = sphere.ages[cell];
        sphere.clear();
        const cleared = center();
        const start = performance.now();
        await storage.use('A');
        const waited = performance.now() - start >= 2000;
        const restored = center();
        sphere.clear();
        await storage.use('A');
        return [
          cleared,
          waited,
          restored,
          center(),
          sphere.painted > 0 && sphere.ages[cell] === age,
        ];
      },
      [[0, 0, 0, 0], true, [0, 0, 255, 255], [0, 0, 255, 255], true],
    ],
    [
      'a slow older save cannot overwrite a newer save for the same bridge',
      async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const sphere = createSphere();
        sphere.painted = 1;
        let release;
        sphere.pack = () =>
          new Promise((resolve) => {
            release = () => resolve({ room: 'old' });
          });
        const storage = keep(sphere);
        await storage.use('A');
        const older = storage.save();
        sphere.pack = async () => ({ room: 'new' });
        await storage.save();
        release();
        await older;
        const db = await new Promise((resolve, reject) => {
          const r = indexedDB.open('ghostjack-sphere', 1);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const room = await new Promise((resolve, reject) => {
          const r = db.transaction('spheres').objectStore('spheres').get('A');
          r.onsuccess = () => resolve(r.result?.room);
          r.onerror = () => reject(r.error);
        });
        db.close();
        return room;
      },
      'new',
    ],
    [
      'a slow save in one tab cannot overwrite a sphere committed by another tab',
      async () => {
        const tabA = await import('/sphere.js#tab-a');
        const tabB = await import('/sphere.js#tab-b');
        const sphereA = tabA.createSphere();
        const sphereB = tabB.createSphere();
        const storageA = tabA.keep(sphereA);
        const storageB = tabB.keep(sphereB);
        await Promise.all([storageA.use('A'), storageB.use('A')]);

        sphereA.painted = sphereB.painted = 1;
        const packedA = await sphereA.pack();
        const packedB = await sphereB.pack();
        let release;
        sphereA.pack = () =>
          new Promise((resolve) => {
            release = () => resolve({ ...packedA, room: 'old' });
          });
        sphereB.pack = async () => ({ ...packedB, room: 'new' });
        const loaded = [];
        sphereB.unpack = (record) => loaded.push(record.room);

        const older = storageA.save();
        await storageB.save();
        await storageB.use('A');
        release();
        await older;
        await storageB.use('A');
        return loaded;
      },
      ['new', 'new'],
    ],
    [
      'a failed newer encode still lets an older save commit',
      async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const sphere = createSphere();
        const storage = keep(sphere);
        await storage.use('A');
        sphere.painted = 1;
        const packed = await sphere.pack();
        let release;
        sphere.pack = () =>
          new Promise((resolve) => {
            release = () => resolve({ ...packed, room: 'older' });
          });
        const older = storage.save();
        sphere.pack = async () => {
          throw new Error('encode failed');
        };
        await storage.save();
        release();
        await older;
        let loaded;
        sphere.unpack = (record) => (loaded = record.room);
        await storage.use('A');
        return loaded;
      },
      'older',
    ],
    [
      'save keeps the bridge key from before encoding',
      async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const sphere = createSphere();
        sphere.painted = 1;
        sphere.ages.fill(11);
        sphere.calib = { room: 'A' };
        const snapshot = await sphere.pack();
        let release;
        sphere.pack = () =>
          new Promise((resolve) => {
            release = () => resolve(snapshot);
          });
        const storage = keep(sphere);
        await storage.use('A');
        const saving = storage.save();
        sphere.clear();
        await storage.use('B');
        release();
        await saving;
        const db = await new Promise((resolve, reject) => {
          const r = indexedDB.open('ghostjack-sphere', 1);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const read = (key) =>
          new Promise((resolve, reject) => {
            const r = db.transaction('spheres').objectStore('spheres').get(key);
            r.onsuccess = () => resolve(r.result?.calib.room ?? null);
            r.onerror = () => reject(r.error);
          });
        const result = [await read('A'), await read('B')];
        db.close();
        return result;
      },
      ['A', null],
    ],
    [
      'a late decode cannot replace the newly selected bridge',
      async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const sphere = createSphere();
        sphere.painted = 1;
        sphere.ages.fill(11);
        const storage = keep(sphere);
        await storage.use('A');
        const cx = sphere.canvas.getContext('2d');
        cx.fillStyle = 'red';
        cx.fillRect(0, 0, sphere.canvas.width, sphere.canvas.height);
        sphere.calib = { room: 'A' };
        await storage.save();
        await storage.use('B');
        cx.fillStyle = 'blue';
        cx.fillRect(0, 0, sphere.canvas.width, sphere.canvas.height);
        sphere.calib = { room: 'B' };
        await storage.save();
        const decode = globalThis.createImageBitmap;
        let release, started;
        const decoding = new Promise((resolve) => {
          started = resolve;
        });
        let first = true;
        const bitmaps = [];
        globalThis.createImageBitmap = async (...args) => {
          if (first) {
            first = false;
            await new Promise((resolve) => {
              release = resolve;
              started();
            });
          }
          const bitmap = await decode(...args);
          bitmaps.push(bitmap);
          return bitmap;
        };
        const oldLoad = storage.use('A');
        await decoding;
        await storage.use('B');
        release();
        await oldLoad;
        globalThis.createImageBitmap = decode;
        const pixel = cx.getImageData(100, 100, 1, 1).data;
        return [
          sphere.calib.room,
          pixel[2] > 240 && pixel[0] < 10,
          bitmaps.every((bitmap) => bitmap.width === 0),
        ];
      },
      ['B', true, true],
    ],
    [
      'pack snapshots ages and calibration with its JPEG',
      async () => {
        const { createSphere } = await import('/sphere.js');
        const sphere = createSphere();
        const cx = sphere.canvas.getContext('2d');
        cx.fillStyle = 'red';
        cx.fillRect(0, 0, sphere.canvas.width, sphere.canvas.height);
        sphere.ages.fill(11);
        sphere.calib = { room: 'A' };
        const toBlob = HTMLCanvasElement.prototype.toBlob;
        let release, ready;
        const encoded = new Promise((resolve) => {
          ready = resolve;
        });
        HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
          toBlob.call(
            this,
            (blob) => {
              release = () => callback(blob);
              ready();
            },
            ...args,
          );
        };
        const saving = sphere.pack();
        await encoded;
        sphere.ages.fill(22);
        sphere.calib = { room: 'B' };
        release();
        const packed = await saving;
        HTMLCanvasElement.prototype.toBlob = toBlob;
        const restored = createSphere();
        await restored.unpack(packed);
        const pixel = restored.canvas
          .getContext('2d')
          .getImageData(100, 100, 1, 1).data;
        return [
          packed.ages[0],
          packed.calib.room,
          pixel[0] > 240 && pixel[1] < 10,
        ];
      },
      [11, 'A', true],
    ],
    [
      'normal saves restore the selected room',
      async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const sphere = createSphere();
        const storage = keep(sphere);
        await storage.use('A');
        sphere.painted = 1;
        sphere.ages.fill(11);
        sphere.calib = { room: 'A' };
        await storage.save();
        sphere.clear();
        sphere.calib = null;
        await storage.use('A');
        return [sphere.painted > 0, sphere.ages[0], sphere.calib.room];
      },
      [true, 11, 'A'],
    ],
  ];
  const storageCases = cases.map(([name, test, expected, input]) => [
    name,
    async (page) =>
      assert.deepEqual(await page.evaluate(test, input), expected),
  ]);
  await runSphereTests([
    ...journalCases,
    ...queuedCases,
    ...aimCases,
    ...savedShotCases,
    ...reservationReloadCases,
    ...crossTabCases,
    ...storageCases,
    ...reloadCases,
    ...surveyRaceCases,
    ...autosaveCases,
  ]);
}
await runStorageTests();
