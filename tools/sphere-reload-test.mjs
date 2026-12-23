// App-level cases for sphere-storage-test.mjs. Each case gets a fresh browser
// context. Serve the real page and answer its bridge calls with synthetic data.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import axe from 'axe-core';
import { runSphereTests } from './sphere-test-runner.mjs';
import { withBridge } from './shots-test.mjs';

const cameraStatus = { night: 'auto', inNightVision: false };

async function openApp(
  page,
  prepareReload = true,
  seedSpheres = true,
  isolate = '',
  withScene = false,
) {
  const origin = new URL(page.url()).origin;
  let appSource;
  if (isolate) {
    appSource = await readFile(
      new URL('../web/app.js', import.meta.url),
      'utf8',
    );
    if (isolate.startsWith('strip')) {
      appSource += '\nglobalThis.testOpenStrips = openStrips;\n';
      if (isolate === 'strip-guard') {
        // Await the real thumbnail encoder and its subsequent queued writes.
        appSource += `
const saveStripPic = rememberShotPic;
rememberShotPic = (...args) => (globalThis.testStripPicWrite = saveStripPic(...args));
`;
      }
      if (isolate === 'strip-persistence') {
        const pacing =
          'while (current() && Date.now() - lastMove < 1100) await sleep(100);';
        assert.ok(appSource.includes(pacing));
        appSource = appSource.replace(
          pacing,
          'while (current() && Date.now() - lastMove < 1) await sleep(1);',
        );
        appSource +=
          '\nglobalThis.testSphere = sphereNow; globalThis.testSaveSphere = () => sphereKeep.save();\n';
      }
    } else if (isolate === 'refresh-retention') {
      // Boolean-only observer: never expose connection data or credentials.
      appSource += `
globalThis.testRefreshRetention = () => ({
  timer: !!autoSnapTimer,
  armed: !!autoSnapArmed,
  discarded: !!autoSnapArmed && autoSnapArmed.request !== poseRequest,
  disconnected: !connected,
});
`;
    } else if (isolate === 'ir-poll') {
      // Run the page's own infrared status poll on demand (Q1426).
      appSource += '\nglobalThis.testPollIR = () => pollIR();\n';
      // The camera's latest reported state, which a displayed still no
      // longer follows (Q1459).
      appSource +=
        '\nglobalThis.testIR = () => ir; globalThis.testRenderTape = renderTape;\n';
    } else if (isolate === 'say-jobs') {
      // A read-only observer on the speech job records (Q1291).
      appSource +=
        '\nglobalThis.testSayJobs = () => ({ pending: [...pendingSays.values()],' +
        ' outcomes: [...sayOutcomes] });\n';
    } else if (isolate === 'find-bitmaps') {
      const marker = 'function runFrame(run, f, prov) {';
      assert.ok(appSource.includes(marker));
      appSource = appSource.replace(
        marker,
        marker +
          '\n  (globalThis.probe.renderedFindBitmaps ??= []).push(f.bmp);',
      );
    } else if (isolate === 'reject-shot-write') {
      // A rejection outside the post-acknowledgment picture work exercises
      // the queue's own recovery, independently of the picture error handler.
      const start = '  async function write() {';
      assert.ok(appSource.includes(start));
      appSource = appSource.replace(
        start,
        start +
          "\n    if (n === 1) throw new Error('injected shot write failure');",
      );
    } else if (isolate === 'survey') {
      // Hold a validated response after it has won Promise.race, immediately
      // before the caller gets it. All fetch and abort checks run normally.
      const original = "    survey.removeEventListener('abort', stop);";
      assert.ok(appSource.includes(original));
      appSource = appSource.replace(
        original,
        original +
          `
    if (globalThis.probe.holdSurveyResult) {
      globalThis.probe.holdSurveyResult = false;
      await new Promise((resolve) => (globalThis.probe.releaseSurveyResult = resolve));
    }`,
      );
    } else if (isolate === 'frame') {
      // Isolate bridge ownership from the independent frame-order safeguards.
      assert.equal(
        (appSource.match(/order < lastFrameWritten/g) || []).length,
        2,
      );
      appSource = appSource.replaceAll('order < lastFrameWritten', 'false');
      const original =
        'frameOrder !== Number(localStorage.getItem(frameOrderKey))';
      assert.ok(appSource.includes(original));
      appSource = appSource.replace(original, 'false');
    }
  }
  await page.clock.install();
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (
      url.origin !== origin ||
      (!/^\/[\w.-]+\.(?:html|css|js|ico)$/.test(url.pathname) &&
        url.pathname !== '/vendor/three.module.js')
    )
      return route.abort();
    // The optional 3D scene is omitted unless the case needs its rendering.
    if (url.pathname === '/scene.js' && !withScene) return route.abort();
    if (url.pathname === '/scene.js') {
      // Read-only observers on the real scene, including the rendered head.
      const marker = '  mS.add(tether);\n';
      const source = await readFile(
        new URL('../web/scene.js', import.meta.url),
        'utf8',
      );
      assert.ok(source.includes(marker));
      return route.fulfill({
        contentType: 'text/javascript',
        body: source.replace(
          marker,
          marker +
            '  globalThis.gjSceneProbe = () => ({ trip: trip !== null,' +
            ' ring: reticle.visible, tether: tether.visible });\n' +
            '  globalThis.gjModelPose = () => [head.rotation.y, -head.rotation.x].map(r => r / DEG);\n' +
            '  globalThis.gjSceneMoving = () => ball.material.color.getHex() === amber;\n' +
            '  ball.onAfterRender = () => globalThis.gjModelDraws?.push(ball.material.color.getHex());\n',
        ),
      });
    }
    if (url.pathname === '/app.js' && appSource)
      return route.fulfill({ body: appSource, contentType: 'text/javascript' });
    return route.fulfill({
      path: fileURLToPath(new URL('../web' + url.pathname, import.meta.url)),
    });
  });
  await page.goto(origin + '/index.html');
  // Seeding encodes two full-size panorama JPEGs. In the app's page each
  // encode measured 0.3-1.3 s on an idle host and the pair up to 8 s under
  // load, so it runs as a native phase with its own bounded budget (Q1226).
  const seed = () =>
    page.evaluate(async () => {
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
      globalThis.gjSeeded = { sphere, storage };
    });
  if (seedSpheres)
    await (page.nativePhase
      ? page.nativePhase('the panorama seed', seed)
      : seed());
  await page.evaluate(async (cameraStatus) => {
    const { createSphere, keep } = await import('/sphere.js');
    const key = (bridge) => 'gm-sphere:' + location.origin + '/' + bridge;
    // holdSave saves the seeded sphere again through its own storage.
    let { sphere, storage } = globalThis.gjSeeded ?? {};
    if (!sphere) {
      sphere = createSphere();
      storage = keep(sphere);
    }
    const canvas = document.createElement('canvas');
    canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height);
    const frame = await new Promise((resolve) => canvas.toBlob(resolve));
    const state = (globalThis.probe = {
      snapshots: 0,
      snapshotResponses: 0,
      snapshotBridges: [],
      moves: 0,
      travelRequests: [],
      posts: [],
      aimPosts: [],
      shotPosts: [],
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
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (url, options) => {
      if (url.startsWith('blob:')) return nativeFetch(url);
      const [, bridge, , resource] = new URL(url).pathname.split('/');
      // Each Jack in starts with this request; the infrared poll also reads
      // status, so only hello marks a new connection (Q1207).
      if (resource === 'hello') (state.handshakes ??= []).push(bridge);
      if (url.endsWith('/api/ask/pending'))
        return Response.json(state.pendingAsk ?? { id: null });
      if (state.auth && resource !== 'hello') {
        const bearer = options?.headers?.Authorization;
        const initial =
          resource === 'status' &&
          !state.auth.length &&
          bearer === 'Bearer expired-test-token';
        const allowed = initial || bearer === 'Bearer replacement-test-token';
        state.auth.push({ resource, bearer, allowed });
        if (!allowed)
          return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      // Q1277: hold the next status read (one Jack-in's handshake).
      if (resource === 'status' && state.holdStatus) {
        state.holdStatus = false;
        state.statusHeld = true;
        await new Promise((resolve) => (state.resumeStatus = resolve));
      }
      if (resource === 'status' && state.nativeStatus)
        return nativeFetch(url, options);
      if (resource === 'say' && state.nativeSay)
        return nativeFetch(url, options);
      if (resource === 'status')
        return state.statusBody === undefined
          ? Response.json(cameraStatus)
          : new Response(state.statusBody);
      if (
        state.realAimBridge === bridge &&
        ['aim', 'move', 'travel'].includes(resource)
      )
        return nativeFetch(url, options);
      if (
        state.nativeTravel &&
        bridge === 'A' &&
        ['travel', 'aim'].includes(resource)
      ) {
        if (url.endsWith('/api/travel'))
          state.travelRequests.push(JSON.parse(options.body));
        const response = await nativeFetch(url, options);
        if (url.endsWith('/api/travel')) state.travelHeaders = true;
        return response;
      }
      if (state.nativeFindMotion && state.nativeFindMotion === resource) {
        const response = await nativeFetch(url, options);
        const json = response.json.bind(response);
        response.json = () => {
          state.readingMotion = true;
          return json();
        };
        return response;
      }
      if (resource === 'stream' && state.nativeStream) {
        // Q1229: real HTTP to a second (cross-origin) loopback bridge. Count
        // the bytes the page's reader takes from each response body.
        const signals = (state.streamSignals ??= []);
        const reads = (state.streamReads ??= []);
        const i = signals.push(options.signal) - 1;
        reads[i] = 0;
        const response = await nativeFetch(url, options);
        const counted = new TransformStream({
          transform(chunk, controller) {
            reads[i] += chunk.length;
            controller.enqueue(chunk);
          },
        });
        return new Response(response.body.pipeThrough(counted), {
          status: response.status,
          headers: response.headers,
        });
      }
      if (resource === 'snapshot.jpg') {
        state.snapshotCrop = new URL(url).searchParams.get('crop');
        const responseFrame = state.snapshotFrame ?? frame;
        const profiled = new URL(url).searchParams.has('profile');
        if (profiled) (state.profiledSignals ??= []).push(options.signal);
        else {
          (state.fullSignals ??= []).push(options.signal);
          state.fullCrop = state.snapshotCrop;
          // Q1331: when the page asked, to time its frame deadline exactly.
          state.fullAt = Date.now();
          state.recallEvents?.push('full snapshot');
        }
        state.snapshots++;
        state.snapshotBridges.push(bridge);
        (state.snapshotUrls ??= []).push(profiled ? 'profiled' : 'full');
        if (state.nativeZoom && new URL(url).searchParams.has('crop'))
          return nativeFetch(url, options);
        const nativeFrame = profiled ? state.nativeProfiled : state.nativeFull;
        if (nativeFrame) {
          const response = await nativeFetch(nativeFrame, options);
          const read = (state[profiled ? 'profiledRead' : 'fullRead'] = {
            status: response.status,
            bodyStarted: false,
            bodySettled: false,
          });
          const blob = response.blob.bind(response);
          response.blob = async () => {
            read.bodyStarted = true;
            try {
              return await blob();
            } finally {
              read.bodySettled = true;
            }
          };
          return response;
        }
        if (profiled && state.stallProfiled) {
          const stalled = new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => {
              state.profiledAborted = true;
              reject(new DOMException('aborted', 'AbortError'));
            });
          });
          state.profiledPending = true;
          if (state.stallProfiled === 'headers') return stalled;
          return { ok: true, blob: () => stalled };
        }
        if (profiled && state.holdProfiled)
          await new Promise((resolve) => (state.resumeProfiled = resolve));
        if (state.holdSnapshot)
          await new Promise((resolve) => (state.resumeSnapshot = resolve));
        if (state.holdSnapshots?.includes(bridge))
          await new Promise(
            (resolve) => ((state.resumeSnapshots ??= {})[bridge] = resolve),
          );
        state.snapshotResponded = true;
        state.snapshotResponses++;
        if (profiled && state.failProfiledFrom !== undefined) {
          state.profiledSeen = (state.profiledSeen ?? 0) + 1;
          if (state.profiledSeen > state.failProfiledFrom)
            return Response.json({ error: 'failed' }, { status: 500 });
        }
        if (state.failSnapshot)
          return Response.json({ error: 'failed' }, { status: 500 });
        return state.snapshotResponse ?? new Response(responseFrame);
      }
      if (resource === 'aim') {
        if (options.method === 'POST') {
          const body = JSON.parse(options.body);
          state.posts.push([bridge, body.fovH]);
          state.aimPosts.push([bridge, body]);
        } else {
          if (state.nativeAim === bridge) {
            const response = await nativeFetch(url, options);
            const read = (state.aimRead = {
              status: response.status,
              contentType: response.headers.get('content-type'),
              bodyStarted: false,
              bodySettled: false,
            });
            const json = response.json.bind(response);
            response.json = async () => {
              read.bodyStarted = true;
              try {
                return await json();
              } finally {
                read.bodySettled = true;
              }
            };
            return response;
          }
          if (state.holdAim === bridge) {
            await new Promise((resolve) => (state.resumeAim = resolve));
          }
          if (state.rejectAim === bridge)
            throw new TypeError('Failed to fetch');
          if (state.aimStatus?.[bridge])
            return Response.json(
              { error: 'aim unavailable' },
              { status: state.aimStatus[bridge] },
            );
          return Response.json(
            state.aimResponses?.[bridge] ?? {
              panMin: -100,
              panMax: 100,
              tiltMin: -20,
              tiltMax: 20,
              ...state.aimLens?.[bridge],
            },
          );
        }
      }
      if (resource === 'shots' && options?.method === 'POST') {
        const target = new URL(url);
        if (target.pathname.endsWith('/shots/abandon')) {
          const { write } = JSON.parse(options.body);
          (state.abandoned ??= []).push([bridge, write]);
          return Response.json({
            applied: (state.appliedWrites ?? []).includes(write),
          });
        }
        const slot = Number(target.pathname.split('/')[4]);
        const shot = JSON.parse(options.body);
        state.shotPosts.push([bridge, shot, slot]);
        if (state.hangShotPost === bridge) {
          state.hangShotPost = null;
          if (state.applyHungShotPost) {
            // The bridge saves it; only the answer never arrives (Q875).
            (state.shots ??= [])[slot - 1] = shot;
            (state.appliedWrites ??= []).push(target.searchParams.get('write'));
          }
          // Never answers; only the page's own timeout can end it.
          await new Promise((resolve, reject) =>
            options.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            ),
          );
        }
        if (state.holdShotPost === bridge) {
          state.holdShotPost = null;
          const status = await new Promise((r) => (state.finishShotPost = r));
          if (status !== 200)
            return Response.json({ error: 'save failed' }, { status });
        }
        // Q1182: the bridge's own list became unreadable (a same-address
        // restart onto a ten-slot shots.json). Writes and reads both refuse.
        if (state.shotRepair)
          return Response.json(
            { error: state.shotRepair },
            { status: state.shotRepairStatus },
          );
        const lists = (state.shotLists ??= {});
        const list = (lists[bridge] ??= Array.from(
          { length: 9 },
          (_, i) =>
            (Array.isArray(state.shots)
              ? state.shots
              : state.shots?.[bridge])?.[i] ?? null,
        ));
        list[slot - 1] = shot;
        return Response.json(list);
      }
      if (resource === 'shots' && !options?.method) {
        (state.shotReads ??= []).push(bridge);
        if (state.nativeShots?.[bridge]) {
          const response = await nativeFetch(
            state.nativeShots[bridge],
            options,
          );
          const read = (state.shotRead = {
            status: response.status,
            bodyStarted: false,
            bodySettled: false,
          });
          const json = response.json.bind(response);
          response.json = async () => {
            read.bodyStarted = true;
            try {
              return await json();
            } finally {
              read.bodySettled = true;
            }
          };
          return response;
        }
        if (state.holdShots === bridge)
          await new Promise((resolve) => (state.resumeShots = resolve));
        if (state.shotRepair)
          return Response.json(
            { error: state.shotRepair },
            { status: state.shotRepairStatus },
          );
        if (state.shotFailure === 'network')
          throw new TypeError('Failed to fetch');
        if (state.shotFailure === 'http')
          return Response.json({ error: 'unavailable' }, { status: 503 });
        if (state.shotFailure === 'json') return new Response('{');
        return Response.json(
          Array.isArray(state.shots)
            ? state.shots
            : (state.shots?.[bridge] ?? []),
        );
      }
      if (url.endsWith('/travel/done')) {
        const { travelId } = JSON.parse(options.body || '{}');
        if (travelId && travelId === state.travelIds?.[bridge]) {
          (state.done ??= []).push(bridge);
          state.recallEvents?.push('travel/done');
        }
        return Response.json({ ok: true });
      }
      if (url.endsWith('/api/travel/reconcile')) {
        // Q1203: a fenced attempt the bridge never accepted has no receipt.
        (state.reconciles ??= []).push(bridge);
        return Response.json({ receipt: null });
      }
      if (resource === 'travel') {
        state.firstTravelStage ??= {
          focus: document.activeElement.id,
          sphereVisible: !!document
            .querySelector('.sphereview')
            ?.checkVisibility(),
          gridVisible: document.getElementById('grid').checkVisibility(),
          stageInert: document.getElementById('cameraStage').inert,
        };
        const body = JSON.parse(options.body);
        delete body.attempt; // the recorded motion is independent of its random receipt key
        state.recallEvents?.push('travel');
        (state.travels ??= []).push([bridge, body]);
        state.travelRequests.push(body);
        if (state.holdTravel)
          await new Promise((resolve) => (state.resumeTravel = resolve));
        if (state.travelStatus)
          return Response.json(
            { error: state.travelError ?? 'too many moves' },
            { status: state.travelStatus },
          );
        const clamp = (n, max) =>
          Math.max(-max, Math.min(max, Math.round(n ?? 0)));
        const travelId = crypto.randomUUID();
        (state.travelIds ??= {})[bridge] = travelId;
        // Q1183: a bridge that answers with only part of the receipt.
        if (state.travelReply) return Response.json(state.travelReply);
        return Response.json({
          ok: true,
          travelId,
          dx: clamp(body.dx, 480),
          dy: clamp(body.dy, 190),
          ms: state.travelMs ?? 800,
        });
      }
      if (url.endsWith('/api/move/reconcile')) {
        // Q1227: a nudge whose reply was lost and that never reached the camera.
        (state.moveReconciles ??= []).push(bridge);
        // Q1247: who asked, with which token, about which movement ID.
        (state.moveReconcileAsks ??= []).push([
          bridge,
          options?.headers?.Authorization,
          JSON.parse(options.body).attempt,
        ]);
        // Q1277: hold the next ask; it answers with the status set by then.
        if (state.holdMoveReconcile) {
          state.holdMoveReconcile = false;
          await new Promise((resolve) => (state.resumeMoveReconcile = resolve));
        }
        if (state.moveReconcileStatus)
          return Response.json(
            { error: 'movement guard' },
            { status: state.moveReconcileStatus },
          );
        return Response.json({ receipt: state.moveReconcileReceipt ?? null });
      }
      if (resource === 'move') {
        state.moves++;
        const body = JSON.parse(options.body);
        // The recorded motion is independent of its random movement ID (Q1227).
        (state.moveAttempts ??= []).push(body.attempt);
        delete body.attempt;
        (state.moveRequests ??= []).push([bridge, body]);
        if (state.holdMove)
          await new Promise((resolve) => (state.resumeMove = resolve));
        if (state.failMove) throw new TypeError('move response lost');
        if (state.moveStatus)
          return Response.json(
            { error: state.moveError ?? 'rate limited' },
            { status: state.moveStatus },
          );
        return Response.json(
          state.moveReply ?? { ok: true, dx: body.dx, dy: body.dy },
        );
      }
      return Response.json(resource === 'voices' ? [] : { ok: true });
    };
  }, cameraStatus);
  const connect = (bridge) =>
    page.evaluate((name) => {
      document.getElementById('addr').value = location.origin + '/' + name;
      document.getElementById('conn').requestSubmit();
    }, bridge);
  if (!prepareReload) return connect;
  await connect('A');
  await page.waitForFunction(() => globalThis.gjSpherePainted() > 1);
  assert.deepEqual(await page.evaluate(() => globalThis.probe.posts), []);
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

// Hold image decodes until probe.releaseDecodes() runs. Existing persistence
// races allow snapshot validation through so their downstream guards are tested.
// profiledOnly gates by request identity (Q1220): only bodies of quick
// sub-stream snapshots requested after the gate is installed are held, so a
// late startup decode (first frame, its thumbnails or sphere paint) can never
// be miscounted as a survey decode.
async function holdDecodes(
  page,
  afterValidation = false,
  { profiledOnly = false } = {},
) {
  await page.evaluate(
    ([afterValidation, profiledOnly]) => {
      const probe = globalThis.probe;
      const decode = window.createImageBitmap;
      const fetch = window.fetch;
      const profiled = new WeakSet();
      probe.restoreDecodes = () => {
        window.createImageBitmap = decode;
        if (profiledOnly) window.fetch = fetch;
      };
      const gate = new Promise((resolve) => (probe.releaseDecodes = resolve));
      probe.heldDecodes = 0;
      probe.passedDecodes = 0;
      probe.decodes = [];
      probe.decodedBitmaps = [];
      if (profiledOnly)
        window.fetch = async (url, options) => {
          const response = await fetch(url, options);
          if (!/\/api\/snapshot\.jpg\?profile=/.test(url)) return response;
          const blob = response.blob.bind(response);
          response.blob = async () => {
            const body = await blob();
            profiled.add(body);
            return body;
          };
          return response;
        };
      window.createImageBitmap = (...args) => {
        if (profiledOnly && !profiled.has(args[0])) {
          probe.passedDecodes++;
          return decode(...args);
        }
        if (afterValidation) {
          afterValidation = false;
          return decode(...args);
        }
        probe.heldDecodes++;
        const p = gate
          .then(() => decode(...args))
          .then((bmp) => {
            probe.decodedBitmaps.push(bmp);
            return bmp;
          });
        probe.decodes.push(p.catch(() => {}));
        return p;
      };
    },
    [afterValidation, profiledOnly],
  );
}

// A bridge acknowledgment can precede its thumbnail write. Wait behind any
// already queued writer before inspecting durable pictures.
const settleShotPics = (page) =>
  page.evaluate(() => navigator.locks?.request('gm-shotpics', () => {}));

// Each bridge's stored shot-thumbnail record, summarized as slot -> color.
async function shotPicRecords(page) {
  return page.evaluate(async () => {
    const color = async (u) => {
      const img = new Image();
      img.src = u;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const [r, gr, b] = g.getImageData(c.width / 2, c.height / 2, 1, 1).data;
      return r > 200 && gr < 60 && b < 60 ? 'red' : `${r},${gr},${b}`;
    };
    const out = {};
    for (const bridge of ['A', 'B']) {
      const raw = globalThis.testStoredPictures(
        'gm-shotpics:' + location.origin + '/' + bridge,
      );
      const record = raw ? JSON.parse(raw) : null;
      if (!record) {
        out[bridge] = null;
        continue;
      }
      out[bridge] = {};
      for (const [n, pic] of Object.entries(record))
        if (pic?.u) out[bridge][n] = await color(pic.u);
    }
    return out;
  });
}

// The stored last frame's center pixel: 'red', 'none' or 'r,g,b'.
async function lastFrameColor(page) {
  return page.evaluate(async () => {
    const raw = localStorage.getItem('lastFrame');
    if (!raw) return 'none';
    const img = new Image();
    img.src = JSON.parse(raw).data;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const [r, gr, b] = g.getImageData(c.width / 2, c.height / 2, 1, 1).data;
    return r > 200 && gr < 60 && b < 60 ? 'red' : `${r},${gr},${b}`;
  });
}

// Q753: hold the first (dark) snapshot's decode, store a newer red frame,
// then release the old decode. `newer` drives the newer frame.
async function lastFrameRace(page, newer, isolate = '') {
  const connect = await openApp(page, false, false, isolate);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
  await connect('A');
  await page.waitForFunction(() => !document.getElementById('shot').disabled);
  await holdDecodes(page, true);
  await page.clock.fastForward(305);
  // The thumbnail starts decoding before the last-frame Web Lock settles.
  // Hold both consumers so the old frame cannot slip through the restored hook.
  await page.waitForFunction(() => globalThis.probe.heldDecodes >= 2);
  assert.equal(await lastFrameColor(page), 'none');
  await page.evaluate(() => globalThis.probe.restoreDecodes());
  await colorSnapshots(page, 'red');
  await newer(page, connect);
  await page.waitForFunction(() => localStorage.getItem('lastFrame'));
  assert.equal(await lastFrameColor(page), 'red');
  await page.evaluate(async () => {
    globalThis.probe.releaseDecodes();
    await Promise.all(globalThis.probe.decodes);
  });
  await page.clock.runFor(10);
  assert.equal(await lastFrameColor(page), 'red');
}

async function colorSnapshots(page, color, type = 'image/png') {
  await page.evaluate(
    async ([color, type]) => {
      const canvas = document.createElement('canvas');
      const g = canvas.getContext('2d');
      g.fillStyle = color;
      g.fillRect(0, 0, canvas.width, canvas.height);
      globalThis.probe.snapshotFrame = await new Promise((r) =>
        canvas.toBlob(r, type),
      );
    },
    [color, type],
  );
}

async function openRedSnapshot(page) {
  const connect = await openApp(page, false, false);
  await colorSnapshots(page, 'red', 'image/jpeg');
  await connect('A');
  await page.waitForFunction(() => localStorage.getItem('lastFrame'));
  assert.equal(await stageColor(page), 'red');
}

async function mockLive(page) {
  await page.evaluate(() => {
    HTMLMediaElement.prototype.play = () => new Promise(() => {});
    HTMLMediaElement.prototype.load = () => {};
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      set() {},
      get() {
        return '';
      },
      configurable: true,
    });
  });
}

async function disconnectedFrame(page, expectedStage = '#snap') {
  await page.reload();
  await page.waitForFunction(
    () => document.getElementById('hConn').textContent === 'FLATLINE',
  );
  const cached = await lastFrameColor(page);
  // The app decodes its own image before revealing it on the stage.
  await page.locator(expectedStage).waitFor({ state: 'visible' });
  return {
    cached,
    shown: (await page.locator('#snap').isVisible())
      ? await stageColor(page)
      : 'none',
  };
}

// Serve a blue canvas recording through the same video URL the bridge uses.
async function playBlueVideo(page) {
  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const ctx = canvas.getContext('2d');
    const draw = () => {
      ctx.fillStyle = 'blue';
      ctx.fillRect(0, 0, 32, 32);
    };
    const stream = canvas.captureStream(15);
    const recording = new MediaRecorder(stream, { mimeType: 'video/webm' });
    const chunk = new Promise((resolve) => {
      recording.ondataavailable = (event) => resolve(event.data);
    });
    recording.start();
    draw();
    const timer = setInterval(draw, 60);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    recording.stop();
    clearInterval(timer);
    stream.getTracks().forEach((track) => track.stop());
    return Array.from(new Uint8Array(await (await chunk).arrayBuffer()));
  });
  await page.route('**/A/api/stream*', (route) =>
    route.fulfill({ contentType: 'video/webm', body: Buffer.from(bytes) }),
  );
  await page.locator('#live').press('Enter');
  await page.waitForFunction(() => {
    const v = document.getElementById('video');
    return !v.hidden && !v.paused && v.currentTime > 0.05;
  });
  assert.equal(await stageColor(page, '#video'), 'blue');
}

async function stageColor(page, selector = '#snap') {
  const media = page.locator(selector);
  await media.waitFor({ state: 'visible' });
  return media.evaluate(async (el) => {
    if (el instanceof HTMLImageElement) await el.decode();
    const c = document.createElement('canvas');
    const ctx = c.getContext('2d');
    ctx.drawImage(el, 0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    if (r > 240 && g < 10 && b < 10) return 'red';
    if (b > 240 && g < 10 && r < 10) return 'blue';
    return [r, g, b];
  });
}

// Track real bitmap completions, optionally pausing their delivery. A snapshot
// can finish before its independent cache decodes and locked writes finish.
async function trackFrameDecodes(page, hold = false) {
  await page.evaluate((hold) => {
    const probe = globalThis.probe;
    const decode = window.createImageBitmap;
    probe.decodes = [];
    probe.decoded = 0;
    probe.releaseBitmaps = [];
    probe.restoreDecodes = () => (window.createImageBitmap = decode);
    window.createImageBitmap = (...args) => {
      const decoded = decode(...args).then(async (bmp) => {
        probe.decoded++;
        if (hold) await new Promise((r) => probe.releaseBitmaps.push(r));
        return bmp;
      });
      probe.decodes.push(decoded);
      return decoded;
    };
  }, hold);
}

const frameLockIdle = (page) =>
  page.evaluate(() =>
    navigator.locks.request('ghostjack-last-frame', () => {}),
  );

async function settleFrameDecodes(page) {
  await frameLockIdle(page);
  await page.evaluate(async () => {
    const probe = globalThis.probe;
    probe.restoreDecodes();
    probe.releaseBitmaps.forEach((release) => release());
    await Promise.all(probe.decodes);
  });
  await frameLockIdle(page);
}

// Hold downstream decodes after the red/blue frame has reached the stage.
async function holdFrameCache(page) {
  await trackFrameDecodes(page, true);
  await page.evaluate(() => {
    const probe = globalThis.probe;
    probe.captured = document
      .getElementById('shot')
      .onclick()
      .then(() => {
        probe.onStage = true;
      });
  });
  await page.waitForFunction(() => globalThis.probe.releaseBitmaps.length);
  await page.evaluate(async () => {
    const probe = globalThis.probe;
    if (!probe.onStage) probe.releaseBitmaps.shift()(); // snapshot validation
    await probe.captured;
  });
  await frameLockIdle(page); // order reservation precedes lastFrame's decode
  await page.waitForFunction(() => {
    const { decoded, decodes, releaseBitmaps } = globalThis.probe;
    return releaseBitmaps.length > 0 && decoded === decodes.length;
  });
}

async function switchToBBeforeFirstFrame(page, connect) {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
  await colorSnapshots(page, 'red');
  await connect('A');
  await page.waitForFunction(() => !document.getElementById('shot').disabled);
  await page.clock.runFor(305);
  await page.waitForFunction(() => {
    const image = document.getElementById('snap');
    return (
      !image.hidden &&
      image.complete &&
      image.naturalWidth > 0 &&
      globalThis.testStoredPictures('gm-shotpics:' + location.origin + '/A')
    );
  });
  const before = await shotPicRecords(page);
  assert.equal(before.A[1], 'red');
  await connect('B');
  await page.waitForFunction(() => !document.getElementById('keySet').disabled);
  return before;
}

async function keyboardSetOne(page) {
  await page.locator('body').evaluate((body) => {
    body.tabIndex = -1;
    body.focus();
  });
  await page.keyboard.press('s');
  await page.keyboard.press('1');
  await page.keyboard.press('Enter');
}

// Q1327/Q1328: recall slot 1 from pan 0 to +40 with a 700 ms trip over a red
// camera frame. "partial" holds the native destination JPEG open after its
// headers; "held" holds a blue destination frame until releaseHeldFrame().
async function farRecall(page, frame) {
  const connect = await openApp(page, false, false);
  await page.evaluate(() => {
    globalThis.probe.shots = [{ name: 'far', pan: 40, tilt: 0 }];
  });
  await colorSnapshots(page, 'red');
  await connect('A');
  await aimReady(page);
  await page.waitForFunction(
    () => document.getElementById('snap').alt === 'Latest camera snapshot',
  );
  assert.equal(await stageColor(page), 'red');
  const slot = page.locator('#keys [data-slot="1"]');
  await page.waitForFunction(
    () => !document.querySelector('#keys [data-slot="1"]').disabled,
  );
  if (frame === 'partial') {
    await page.route('**/partial-recall.jpg', (route) => route.continue());
    await page.evaluate(
      () => (globalThis.probe.nativeFull = '/partial-recall.jpg'),
    );
  } else {
    const blue = await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      const g = canvas.getContext('2d');
      g.fillStyle = 'blue';
      g.fillRect(0, 0, canvas.width, canvas.height);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    });
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.exposeFunction('releaseHeldFrameNode', () => release());
    await page.route('**/held-recall.jpg', async (route) => {
      await held;
      await route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(blue),
      });
    });
    await page.evaluate(() => {
      globalThis.probe.nativeFull = '/held-recall.jpg';
      globalThis.probe.releaseHeldFrame = () =>
        globalThis.releaseHeldFrameNode();
    });
  }
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1500));
  await page.evaluate(() => {
    globalThis.probe.travelMs = 700;
    globalThis.probe.recallEvents = [];
  });
  await slot.focus();
  await page.keyboard.press('1');
  await page.waitForFunction(
    () =>
      document.getElementById('pose').textContent ===
      'Pan +40 · Tilt 0 (estimated, moving)',
  );
  await page.clock.fastForward(1000);
  await page.clock.resume();
  await page.waitForFunction(() =>
    globalThis.probe.recallEvents.includes('travel/done'),
  );
  return {
    slot,
    image: page.locator('#snap'),
    events: () => page.evaluate(() => globalThis.probe.recallEvents),
  };
}

async function setSlot(page, slot, name) {
  await page.evaluate(
    ([n, label]) => {
      document.getElementById('keySet').click();
      document.querySelector(`#keys [data-slot="${n}"]`).click();
      document.getElementById('shotName').value = label;
      document.getElementById('shotForm').requestSubmit();
    },
    [slot, name],
  );
}

const aimReady = (page) =>
  page.waitForFunction(() => !document.getElementById('shot').disabled);
const assertArrowsDisabled = async (page) => {
  const arrows = page.locator('.pad').getByRole('button', { disabled: true });
  assert.equal(await arrows.count(), 4);
};
const emptySnapshotFailed = () =>
  document.getElementById('status').textContent ===
  'Lost the angle. Snapshot failed: empty snapshot response';
const nudgeRight = (page) =>
  page.locator('.pad [data-dx="10"][data-dy="0"]').evaluate((b) => b.click());
// A readable, still Live picture: white left half, black right half. Frame
// callbacks are held so a test can choose which attempt's picture "arrives".
// probe.liveShift (0 to 127) moves both halves that many gray levels toward
// each other, so a test can change every pixel by a known amount (Q1290).
const stubHalfLitLive = (page) =>
  page.evaluate(() => {
    const video = document.getElementById('video');
    Object.defineProperties(video, {
      readyState: { value: 2 },
      src: { set() {} },
    });
    video.play = () => new Promise(() => {});
    video.load = () => {};
    globalThis.probe.frameCallbacks = [];
    video.requestVideoFrameCallback = (callback) =>
      globalThis.probe.frameCallbacks.push(callback);
    video.cancelVideoFrameCallback = () => {};
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    globalThis.probe.liveReads = 0;
    CanvasRenderingContext2D.prototype.drawImage = function (src, ...args) {
      if (src !== video) return draw.call(this, src, ...args);
      globalThis.probe.liveReads++;
      const { width, height } = this.canvas;
      const shift = globalThis.probe.liveShift ?? 0;
      const gray = (level) => `rgb(${level}, ${level}, ${level})`;
      this.fillStyle = gray(255 - shift);
      this.fillRect(0, 0, width / 2, height);
      this.fillStyle = gray(shift);
      this.fillRect(width / 2, 0, width / 2, height);
    };
  });
const cachedAim = (page, bridge) =>
  page.evaluate(
    (b) =>
      JSON.parse(localStorage.getItem('gm-aim:' + location.origin + '/' + b)),
    bridge,
  );
const measuredAim = {
  pan: -7,
  tilt: -2,
  panMin: -45,
  panMax: 45,
  tiltMin: -10,
  tiltMax: 10,
  fovH: 80,
  fovV: 45,
  tiltDegPerUnit: 0.8,
};

async function stalledAim(page, connect, partialBody) {
  // route.fulfill buffers the entire body, so partial responses must come from
  // the loopback HTTP server via Chromium's real network stack.
  await page.route('**/A/api/aim', (route) => {
    if (partialBody) return route.continue();
    // Preserve Q744's original pending-fetch (pre-header) coverage too.
  });
  const pending = page.waitForRequest('**/A/api/aim');
  await connect('A');
  const request = await pending;
  if (partialBody) {
    await page.waitForFunction(() => globalThis.probe.aimRead?.bodyStarted);
    // Require fetch to have resolved and r.json() to be pending before any
    // timeout clock advance or supersession. A held route cannot satisfy this.
    assert.deepEqual(await page.evaluate(() => globalThis.probe.aimRead), {
      status: 200,
      contentType: 'application/json',
      bodyStarted: true,
      bodySettled: false,
    });
  } else {
    assert.equal(
      await page.evaluate(() => globalThis.probe.aimRead),
      undefined,
    );
  }
  return request;
}

async function withHeldCrop(page, test) {
  const crops = [];
  const server = createServer((req, res) => {
    const crop = new URL(req.url, 'http://localhost').searchParams.get('crop');
    if (!crop) return res.end('<title>Zoom test</title>');
    crops.push(crop);
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    res.write(Buffer.from([0xff, 0xd8])); // hold the response body open
    server.emit('crop', res);
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(origin);
    const connect = await openApp(page, false, false);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
    await connect('A');
    await aimReady(page);
    await settleFirstSnapshot(page);
    await page.route('**/A/api/snapshot.jpg?crop=*', (r) => r.continue());
    await page.evaluate(() => (globalThis.probe.nativeZoom = true));
    const nextCrop = () =>
      once(server, 'crop', { signal: AbortSignal.timeout(2000) });
    await test({ crops, connect, nextCrop });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withStalledShots(
  page,
  partialBody,
  test,
  routeShots = (route) => route.continue(),
) {
  const fixture = { reads: [], recover: false };
  const server = createServer((req, res) => {
    if (req.url !== '/A/api/shots')
      return res.end('<!doctype html><title>Saved-shot tests</title>');
    if (fixture.recover) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(
        JSON.stringify([{ name: 'Recovered shot', pan: 30, tilt: 0 }]),
      );
    }
    // route.fulfill buffers bodies. Use native HTTP for both stalled headers
    // and an unfinished JSON array, and observe closure on the server itself.
    const read = { closed: false };
    read.closing = new Promise((resolve) => {
      res.once('close', () => {
        read.closed = true;
        resolve();
      });
    });
    fixture.reads.push(read);
    if (partialBody) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.flushHeaders();
      res.write('[');
    }
    server.emit('shot-read', read);
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    // Keep native HTTP on the page's origin, including in Chromium builds
    // that require permission for cross-origin loopback requests.
    await page.goto(origin);
    const connect = await openApp(page, false, false);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
    const url = origin + '/A/api/shots';
    await page.route(url, routeShots);
    await page.evaluate((url) => {
      globalThis.probe.nativeShots = { A: url };
      document.getElementById('token').value = 'first-session';
    }, url);
    // Arm the listener before the action, and let a missed request unwind
    // this fixture while the outer test still owns its page.
    const waitForShot = async (action) => {
      const [[read]] = await Promise.all([
        once(server, 'shot-read', { signal: AbortSignal.timeout(2000) }),
        action(),
      ]);
      return read;
    };
    const read = await waitForShot(() => connect('A'));
    await aimReady(page);
    if (partialBody) {
      await page.waitForFunction(() => globalThis.probe.shotRead?.bodyStarted);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.shotRead), {
        status: 200,
        bodyStarted: true,
        bodySettled: false,
      });
    } else {
      assert.equal(
        await page.evaluate(() => globalThis.probe.shotRead),
        undefined,
      );
    }
    assert.equal(await page.locator('#keySet').isDisabled(), true);
    await test({ connect, fixture, waitForShot, read });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

// Q1280: a loopback bridge answers the Jack-in's status in full, then holds
// every later infrared status read and speech job read after the first JSON
// byte. The first `queued` job reads are answered (queued, `ahead` counting
// up) before the holding starts. The server records each held response and
// when it sees it close.
async function withHeldLine(page, test, { queued = 0 } = {}) {
  const held = [];
  let statuses = 0;
  let jobReads = 0;
  const server = createServer((req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/A/api/status' && ++statuses === 1)
      return json(200, cameraStatus);
    if (req.url === '/A/api/say' && req.method === 'POST') {
      req.resume();
      return json(202, { id: 'q1280' });
    }
    if (req.url === '/A/api/say/q1280' && ++jobReads <= queued)
      return json(200, { status: 'queued', ahead: jobReads });
    if (req.url !== '/A/api/status' && req.url !== '/A/api/say/q1280')
      return res.end('<!doctype html><title>Held line tests</title>');
    const read = { path: req.url, closed: false };
    read.closing = new Promise((resolve) => {
      res.once('close', () => {
        read.closed = true;
        resolve();
      });
    });
    held.push(read);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.flushHeaders();
    res.write('{');
    server.emit('held', read);
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(origin);
    const connect = await openApp(page, false, false);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
    await page.route(origin + '/A/api/{status,say,say/q1280}', (route) =>
      route.continue(),
    );
    await page.evaluate(() => {
      globalThis.probe.nativeStatus = globalThis.probe.nativeSay = true;
    });
    await connect('A');
    await page.waitForFunction(
      () => document.getElementById('hConn').textContent === 'JACKED IN',
    );
    // Arm the listener before the action that should start a held read.
    const nextHeld = async (action) => {
      const [[read]] = await Promise.all([
        once(server, 'held', { signal: AbortSignal.timeout(2000) }),
        action(),
      ]);
      return read;
    };
    await test({ held, nextHeld, jobReads: () => jobReads });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
// The server itself must see the held response close within a second.
async function assertHeldClosed(read, what) {
  await Promise.race([
    read.closing,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error(`${what} HTTP response remained open`)),
        1000,
      ).unref(),
    ),
  ]);
  assert.equal(read.closed, true);
}
// Let the browser deliver any request or close a timer just caused.
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
// Two accepted fixture credentials share A. The first speech response stays
// on the wire until the test releases it, even if its Jack-in has ended.
async function openSpeechRace(page) {
  const jackIn = await openApp(page, false, false, 'say-jobs');
  await page.evaluate(() => {
    const probe = globalThis.probe;
    const fetch = window.fetch;
    probe.sayPosts = [];
    window.fetch = async (url, options) => {
      const path = new URL(url).pathname;
      if (path === '/A/api/say') {
        probe.sayPosts.push(options.headers.Authorization);
        if (probe.sayPosts.length === 1) {
          const [error, status] = await new Promise(
            (resolve) => (probe.rejectSay = resolve),
          );
          return Response.json({ error }, { status });
        }
        return Response.json({ id: 'second-line' }, { status: 202 });
      }
      if (path === '/A/api/say/second-line')
        return Response.json({ status: 'done' });
      return fetch(url, options);
    };
  });
  const connect = async (name = './A', token = 'replacement-token') => {
    await page
      .locator('#token')
      .evaluate((input, v) => (input.value = v), token);
    await jackIn(name);
  };
  const submit = (text) =>
    page.locator('#sayText').evaluate((input, text) => {
      input.value = text;
      input.form.requestSubmit();
    }, text);
  await connect('A', 'first-token');
  await statusIs(page, /Night vision:/);
  await submit('Synthetic draft');
  await page.waitForFunction(() => globalThis.probe.rejectSay);
  return {
    connect,
    submit,
    async reject(error = 'unknown voice', status = 400) {
      await page.evaluate(
        (reply) => globalThis.probe.rejectSay(reply),
        [error, status],
      );
      await page.waitForFunction(() =>
        globalThis
          .testSayJobs()
          .pending.every((job) => job.text !== 'Synthetic draft'),
      );
    },
  };
}

// Q1280: hold the infrared poll, then speak one line and wait for its receipt.
async function speakOnHeldLine(page, nextHeld) {
  // Hold the infrared poll first so it cannot be miscounted.
  await nextHeld(() => page.clock.fastForward(3000));
  await page.evaluate(() => {
    document.getElementById('sayText').value = 'Testing.';
    document.getElementById('sayForm').requestSubmit();
  });
  await page.waitForFunction(() =>
    document.getElementById('sayStatus').textContent.startsWith('Line open.'),
  );
  assert.equal(await page.locator('#sayGo').isDisabled(), true);
}

async function assertShotReadClosed(read) {
  let timeout;
  try {
    await Promise.race([
      read.closing,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(new Error('stalled saved-shot HTTP response remained open')),
          1000,
        );
      }),
    ]);
    assert.equal(read.closed, true);
  } finally {
    clearTimeout(timeout);
  }
}

// A loopback bridge holds /A/api/stream open. The case controls when
// headers and MP4 boxes arrive and can observe when the server sees a close.
async function withStartingStream(
  page,
  test,
  { sameOrigin = false, initialSnapshot = true } = {},
) {
  let pageOrigin = new URL(page.url()).origin;
  const server = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', pageOrigin);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    if (req.method === 'OPTIONS') return res.end();
    if (sameOrigin && req.url === '/')
      return res.end('<!doctype html><title>Live startup tests</title>');
    if (!req.url.startsWith('/A/api/stream')) {
      res.statusCode = 404;
      return res.end();
    }
    const stream = { res, closed: false, auth: req.headers.authorization };
    stream.closing = new Promise((resolve) => {
      res.once('close', () => {
        stream.closed = true;
        resolve();
      });
    });
    res.setHeader('Content-Type', 'video/mp4');
    server.emit('stream', stream);
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const bridge = `http://127.0.0.1:${server.address().port}`;
    if (sameOrigin) {
      await page.goto(bridge);
      pageOrigin = bridge;
    } else assert.notEqual(bridge, pageOrigin);
    // As the owner does for the public page: allow this page to reach the
    // loopback bridge under Chromium's Local Network Access rules.
    await page
      .context()
      .grantPermissions(['local-network-access'], { origin: pageOrigin });
    await openApp(page, false, false);
    await page.route(bridge + '/A/api/stream*', (route) => route.continue());
    const nextStream = async (action) => {
      const [[stream]] = await Promise.all([
        once(server, 'stream', { signal: AbortSignal.timeout(3000) }),
        action(),
      ]);
      return stream;
    };
    const connect = async () => {
      await page.evaluate((bridge) => {
        globalThis.probe.nativeStream = true;
        document.getElementById('token').value = 'live-test-token';
        document.getElementById('addr').value = bridge + '/A';
        document.getElementById('conn').requestSubmit();
      }, bridge);
      if (initialSnapshot)
        await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      else await aimReady(page);
    };
    await test({ connect, nextStream });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function mp4Box(type, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(header.length + payload.length);
  header.write(type, 4, 'ascii');
  return Buffer.concat([header, payload]);
}

const liveMedia = new Map();
function liveMediaFixture(audioOnly) {
  if (!liveMedia.has(audioOnly)) {
    // Synthetic silence or blue pixels only; no camera or recorded home media.
    const result = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        audioOnly ? 'anullsrc=r=48000:cl=mono' : 'color=c=blue:s=32x32:r=5',
        '-t',
        '60',
        ...(audioOnly ? ['-c:a', 'aac'] : ['-c:v', 'libx264', '-g', '5']),
        '-movflags',
        'empty_moov+default_base_moof',
        '-frag_duration',
        '500000',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    assert.equal(
      result.status,
      0,
      result.error?.message ?? result.stderr.toString(),
    );
    liveMedia.set(
      audioOnly,
      Buffer.concat([result.stdout, mp4Box('free', Buffer.alloc(256 * 1024))]),
    );
  }
  return liveMedia.get(audioOnly);
}

async function assertBluePlayback(page) {
  const pixel = await stageColor(page, '#video');
  assert.ok(
    pixel === 'blue' ||
      (Array.isArray(pixel) &&
        pixel[2] > 240 &&
        pixel[0] < 20 &&
        pixel[1] < 20),
    `expected a blue video frame, got ${JSON.stringify(pixel)}`,
  );
  const startedAt = await page.locator('#video').evaluate((v) => v.currentTime);
  await page.waitForFunction((startedAt) => {
    const v = document.getElementById('video');
    return !v.paused && v.currentTime > startedAt + 0.05;
  }, startedAt);
}

async function assertStreamClosed(stream, message) {
  let timeout;
  try {
    await Promise.race([
      stream.closing,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), 1000);
      }),
    ]);
    assert.equal(stream.closed, true);
  } finally {
    clearTimeout(timeout);
  }
}

// Q1230: what Forget leaves on the main stage. `url` is the blob URL that was
// displayed before Forget; a revoked URL can no longer be fetched.
async function forgottenStage(page, url) {
  return page.evaluate(async (url) => {
    const snap = document.getElementById('snap');
    let revoked = true;
    try {
      await fetch(url);
      revoked = false;
    } catch {
      /* revoked */
    }
    return {
      snapHidden: snap.hidden,
      src: snap.getAttribute('src'),
      storedUrl: snap.dataset.url ?? null,
      revoked,
      placeholder: !document.getElementById('placeholder').hidden,
      save: document.getElementById('shotSave').disabled,
      download: document.getElementById('shotDl').disabled,
      connection: document.getElementById('hConn').textContent,
      lastFrame: localStorage.getItem('lastFrame'),
    };
  }, url);
}
const forgottenExpected = {
  snapHidden: true,
  src: null,
  storedUrl: null,
  revoked: true,
  placeholder: true,
  save: true,
  download: true,
  connection: 'FLATLINE',
  lastFrame: null,
};

// A textured surface with hard stops gives the real Find algorithm a known
// range and measurable lens. Only the fake camera changes its crop.
async function installFindRoom(page) {
  await page.route('**/sphereView.js', (route) => route.abort());
  await page.evaluate(() => {
    const source = document.createElement('canvas');
    source.width = 640;
    source.height = 138;
    const g = source.getContext('2d');
    const pixels = g.createImageData(source.width, source.height);
    let seed = 19;
    for (let i = 0; i < pixels.data.length; i += 4) {
      seed = (seed * 16807) % 2147483647;
      pixels.data.fill(seed % 256, i, i + 3);
      pixels.data[i + 3] = 255;
    }
    g.putImageData(pixels, 0, 0);
    const frame = document.createElement('canvas');
    frame.width = 160;
    frame.height = 90;
    let x = 240,
      y = 24;
    const fetch = window.fetch;
    window.fetch = async (url, options) => {
      const path = new URL(url).pathname;
      if (path === '/A/api/move' || path === '/A/api/travel') {
        const { dx = 0, dy = 0 } = JSON.parse(options.body);
        x = Math.max(0, Math.min(480, x + dx * 4));
        y = Math.max(0, Math.min(48, y + dy * 1.2));
      }
      if (path === '/A/api/snapshot.jpg' && url.includes('profile=')) {
        frame.getContext('2d').drawImage(source, -x, -y);
        return new Response(
          Uint8Array.fromBase64(frame.toDataURL().split(',')[1]),
        );
      }
      return fetch(url, options);
    };
  });
}

// Decode and HTTP run on real time between the fake motor's timer ticks.
async function advanceFindUntil(page, ready) {
  for (let i = 0; i < 250; i++) {
    if (await ready()) return;
    await page.clock.fastForward(1300);
    await page.waitForTimeout(10);
  }
  assert.fail(
    'Find did not reach the expected stage: ' +
      (await page.locator('#status').textContent()) +
      ' ' +
      (await page.locator('#limitsInfo').textContent()),
  );
}

// Real HTTP is required to hold a response body after fetch has resolved.
async function withStalledFind(page, stage, test, options = {}) {
  const server = createServer((req, res) => {
    if (!req.url.startsWith('/A/api/snapshot.jpg'))
      return res.end('<!doctype html><title>Find limits tests</title>');
    const read = {};
    read.closing = new Promise((resolve) =>
      res.once('close', () => {
        read.closed = true;
        resolve();
      }),
    );
    if (stage === 'body') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.flushHeaders();
      res.write(Buffer.from([0xff, 0xd8]));
    }
    server.emit('picture-read', read);
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(origin);
    const connect = await openApp(page, false, false);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
    await connect('A');
    await aimReady(page);
    const url = origin + '/A/api/snapshot.jpg?profile=p1';
    await page.route(url, (route) => route.continue());
    await page.evaluate((url) => {
      globalThis.probe.nativeProfiled = url;
    }, url);
    await options.prepare?.({ server, url });
    const controller = new AbortController();
    const closed = () => controller.abort();
    const pictureTimer = setTimeout(() => controller.abort(), 2000);
    page.once('close', closed);
    let read;
    try {
      [[read]] = await Promise.all([
        once(server, 'picture-read', { signal: controller.signal }),
        (async () => {
          await page.evaluate(() =>
            document.getElementById('limitsGo').click(),
          );
          await options.started?.({ server, url });
        })(),
      ]);
    } finally {
      clearTimeout(pictureTimer);
      page.off('close', closed);
      controller.abort();
    }
    if (stage === 'body') {
      await page.waitForFunction(
        () => globalThis.probe.profiledRead?.bodyStarted,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.profiledRead),
        {
          status: 200,
          bodyStarted: true,
          bodySettled: false,
        },
      );
    }
    assert.equal(await page.locator('#limitsGo').isDisabled(), true);
    assert.equal(
      await page.locator('#limitsStop').evaluate((el) => el.hidden),
      false,
    );
    assert.equal(
      await page.locator('#limitsBar').evaluate((el) => el.hidden),
      false,
    );
    await test(connect, read);
    // Cancellation must close the real socket, not merely abandon its result.
    await assertFindReadClosed(read);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function assertFindReadClosed(read) {
  let timer;
  try {
    await Promise.race([
      read.closing,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('picture HTTP response remained open')),
          1000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  assert.equal(read.closed, true);
}

// Q876: the camera already sits at the sweep's first corner, with shot 1
// saved there, so the sweep takes a picture before its first trip.
async function openSweepCorner(page) {
  const connect = await openApp(page, false, false);
  await page.evaluate(() => {
    const probe = globalThis.probe;
    probe.aimResponses = {
      A: {
        pan: -90,
        tilt: -20,
        panMin: -90,
        panMax: 90,
        tiltMin: -20,
        tiltMax: 20,
        fovH: 50,
        fovV: 40,
        tiltDegPerUnit: 1,
      },
    };
    probe.shots = [{ name: 's1', pan: -90, tilt: -20, crop: null }];
  });
  await connect('A');
  await page.waitForFunction(
    () =>
      !document.getElementById('shot').disabled &&
      document
        .querySelector('#keys [data-slot="1"]')
        .getAttribute('aria-label')
        .includes('s1'),
  );
  await settleFirstSnapshot(page);
  await page.evaluate(() => document.getElementById('keySphere').click());
  await page.waitForFunction(
    () =>
      document.getElementById('keySphere').getAttribute('aria-pressed') ===
      'true',
  );
}
// The sphere bar's first button: Sweep when idle, Stop while sweeping.
const sweepButtonText = (page) =>
  page.locator('.sphereview .spherebar button').first().textContent();

// Q1198: real HTTP holds the sweep picture's body open after its headers, so
// cancellation must close the socket rather than abandon the read.
async function withStalledSweep(page, test) {
  const server = createServer((req, res) => {
    if (!req.url.startsWith('/A/api/snapshot.jpg'))
      return res.end('<!doctype html><title>Sweep tests</title>');
    const read = { closed: false };
    read.closing = new Promise((resolve) =>
      res.once('close', () => {
        read.closed = true;
        resolve();
      }),
    );
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    res.flushHeaders();
    res.write(Buffer.from([0xff, 0xd8]));
    server.emit('picture-read', read);
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(origin);
    await openSweepCorner(page);
    const url = origin + '/A/api/snapshot.jpg?profile=p1';
    await page.route(url, (route) => route.continue());
    await page.evaluate((url) => (globalThis.probe.nativeProfiled = url), url);
    const pending = once(server, 'picture-read', {
      signal: AbortSignal.timeout(5000),
    });
    await page.getByRole('button', { name: /^Sweep:/ }).evaluate((button) => {
      button.onclick().then(() => (globalThis.probe.sweepEnded = true));
    });
    const [read] = await pending;
    await page.waitForFunction(
      () => globalThis.probe.profiledRead?.bodyStarted,
    );
    assert.deepEqual(await page.evaluate(() => globalThis.probe.profiledRead), {
      status: 200,
      bodyStarted: true,
      bodySettled: false,
    });
    assert.equal(await sweepButtonText(page), 'Stop');
    await test();
    // The sweep is idle again and its picture request is closed.
    await page.waitForFunction(() => globalThis.probe.sweepEnded);
    assert.equal(await sweepButtonText(page), 'Sweep');
    let timer;
    try {
      await Promise.race([
        read.closing,
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error('sweep picture HTTP response remained open')),
            1000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    assert.equal(read.closed, true);
    await page.clock.runFor(2000);
    assert.deepEqual(
      await page.evaluate(() => globalThis.probe.travelRequests),
      [],
      'the sweep went on to its next stop',
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function findIdle(page, disabled = false) {
  await page.waitForFunction(
    () => document.getElementById('limitsStop').hidden,
  );
  assert.equal(await page.locator('#limitsGo').isDisabled(), disabled);
  assert.equal(
    await page.locator('#limitsBar').evaluate((el) => el.hidden),
    true,
  );
}

// Exercise the production aim store on a throwaway bridge. Only move, travel
// and aim are forwarded to it. The camera is the withBridge stand-in.
async function withAimBridge(page, start, test, isolate = '') {
  await withBridge(async ({ request, home }) => {
    const path = '/api/aim';
    assert.equal(
      (await request(path, { method: 'POST', body: JSON.stringify(start) }))
        .status,
      200,
    );
    const read = async () => (await request(path)).json();
    const attach = async (p) => {
      const connect = await openApp(p, false, false, isolate);
      await p.clock.pauseAt(await p.evaluate(() => Date.now() + 10000));
      const client = { writes: [], movements: [], reconciles: [] };
      await p.route('**/A/api/**', async (route) => {
        const req = route.request();
        const apiPath = new URL(req.url()).pathname.slice(2);
        const write = apiPath === path && req.method() === 'POST';
        if (apiPath === path && !write && client.failRead)
          return route.fulfill({ status: 503, json: {} });
        if (apiPath === '/api/move/reconcile' && client.failReconcile) {
          client.reconciles.push([503, null]);
          return route.fulfill({ status: 503, json: { error: 'offline' } });
        }
        let res, json;
        try {
          res = await request(apiPath, {
            method: req.method(),
            body: req.postData() ?? undefined,
          });
          json = await res.json();
        } catch {
          // The case ended (and its bridge stopped) while the page still ran.
          return route.abort().catch(() => {});
        }
        if (write) {
          client.writes.push([req.postDataJSON(), res.status]);
          if (client.dropSave && res.ok) {
            client.dropSave = false;
            return route.abort();
          }
        }
        if (apiPath === '/api/move/reconcile')
          client.reconciles.push([res.status, json.receipt ?? null]);
        if (apiPath === '/api/move' || apiPath === '/api/travel') {
          client.movements.push([apiPath, res.status]);
          if (res.ok) await client.moved?.(json);
          // The bridge accepted the move; the page never hears back.
          if (client.dropMove && res.ok) {
            client.dropMove = false;
            return route.abort();
          }
          if (client.holdMove)
            await new Promise((resolve) => {
              client.release = resolve;
              client.held();
            });
        }
        return route.fulfill({ status: res.status, json });
      });
      await p.evaluate((b) => {
        globalThis.probe.realAimBridge = 'A';
        globalThis.probe.aimResponses = { B: b };
      }, measuredAim);
      client.connect = async (name = 'A') => {
        await connect(name);
        await aimReady(p);
      };
      client.flush = async () => {
        const response = p.waitForEvent('requestfinished', {
          predicate: (req) =>
            req.url().endsWith('/A/api/aim') && req.method() === 'POST',
          timeout: 3000,
        });
        await p.clock.runFor(1000);
        await response;
      };
      return client;
    };
    const replace = (pose) =>
      request(path, { method: 'POST', body: JSON.stringify(pose) });
    await test(await attach(page), attach, read, replace, home);
  });
}
const jackOut = (page) =>
  page.locator('#jackOut').evaluate((button) => button.click());
async function assertAim(page, pan, tilt, moving = false) {
  const sign = (n) => (n > 0 ? '+' : '') + n;
  assert.equal(
    await page.locator('#pose').textContent(),
    `Pan ${sign(pan)} · Tilt ${sign(tilt)} (estimated${moving ? ', moving' : ''})`,
  );
  const cached = await cachedAim(page, 'A');
  assert.deepEqual([cached.pan, cached.tilt], [pan, tilt]);
}

const aimReconciliationCases = [
  ...[
    ['empty', {}, null],
    ['malformed', { dx: 10, dy: '0' }, { dx: 4, dy: 0 }],
  ].map(([kind, reply, receipt]) => [
    `Q1287: ${kind} nudge receipt keeps its movement ID until reconciliation`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(
        ([reply, receipt]) => {
          localStorage.setItem(
            'gm-aim:' + location.origin + '/A',
            JSON.stringify({ trusted: true, pan: 12, tilt: 3 }),
          );
          const probe = globalThis.probe;
          probe.moveReply = reply;
          probe.holdMoveReconcile = true;
          probe.moveReconcileReceipt = receipt;
        },
        [reply, receipt],
      );
      await connect('A');
      await aimReady(page);
      await nudgeRight(page);
      const pending = await cachedAim(page, 'A');
      assert.deepEqual([pending.pan, pending.tilt], [12, 3]);
      const [id] = await page.evaluate(() => globalThis.probe.moveAttempts);
      assert.deepEqual(pending.pendingMoves, [id]);
      assert.equal(await page.locator('#status').textContent(), 'Nudging...');
      await page.evaluate(() => globalThis.probe.resumeMoveReconcile());
      await statusIs(
        page,
        receipt
          ? /^Nudged one small step\.$/
          : /Move failed: the nudge never reached the camera$/,
      );
      await assertAim(page, receipt ? 16 : 12, 3);
      assert.equal((await cachedAim(page, 'A')).pendingMoves, undefined);
      assert.deepEqual(
        await page.evaluate(() => ({
          sent: globalThis.probe.moveAttempts,
          checked: globalThis.probe.moveReconcileAsks.map((ask) => ask[2]),
        })),
        { sent: [id], checked: [id] },
      );
    },
  ]),
  ...['no-preference', 'reduce'].flatMap((reducedMotion) =>
    ['wait', 'Space', 'Tab'].map((duringReply) => [
      `Q1262: keyboard nudge with ${duringReply} during the reply (motion: ${reducedMotion})`,
      async (page) => {
        await page.emulateMedia({ reducedMotion });
        const connect = await openApp(page, false, false);
        await connect('A');
        await aimReady(page);
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
        await page.evaluate(() => (globalThis.probe.holdMove = true));
        const arrow = page.locator('.pad [data-dx="10"][data-dy="0"]');
        const focused = (button) =>
          button.evaluate((b) => b === document.activeElement);
        await arrow.focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => globalThis.probe.resumeMove);
        await page.clock.runFor(1500);
        assert.equal(await focused(arrow), true);
        assert.equal(await arrow.getAttribute('aria-disabled'), 'true');

        if (duringReply !== 'wait') await page.keyboard.press(duringReply);
        const expectedFocus =
          duringReply === 'Tab'
            ? page.locator('.pad [data-dx="0"][data-dy="-10"]')
            : arrow;
        assert.equal(await focused(expectedFocus), true);
        assert.equal(await page.evaluate(() => globalThis.probe.moves), 1);
        await page.evaluate(() => {
          globalThis.probe.holdMove = false;
          globalThis.probe.resumeMove();
        });
        await statusIs(page, /^Nudged one small step\.$/);
        assert.equal(await arrow.isEnabled(), true);
        assert.equal(await focused(expectedFocus), true);

        await page.keyboard.press('Enter');
        assert.equal(await page.evaluate(() => globalThis.probe.moves), 2);
        assert.equal(await focused(expectedFocus), true);
      },
    ]),
  ),
  ...['no-preference', 'reduce'].flatMap((reducedMotion) =>
    ['same arrow', 'next arrow'].map((target) => [
      `Q1269: Space held on a pending ${target} across the reply sends nothing (motion: ${reducedMotion})`,
      async (page) => {
        await page.emulateMedia({ reducedMotion });
        const connect = await openApp(page, false, false);
        await connect('A');
        await aimReady(page);
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
        await page.evaluate(() => (globalThis.probe.holdMove = true));
        const right = page.locator('.pad [data-dx="10"][data-dy="0"]');
        const arrow =
          target === 'same arrow'
            ? right
            : page.locator('.pad [data-dx="0"][data-dy="-10"]');
        const focused = () =>
          arrow.evaluate((b) => b === document.activeElement);
        const moves = () =>
          page.evaluate(() =>
            globalThis.probe.moveRequests.map(([, b]) => [b.dx, b.dy]),
          );
        await right.focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => globalThis.probe.resumeMove);
        await page.clock.runFor(1500);
        if (target === 'next arrow') await page.keyboard.press('Tab');
        assert.equal(await focused(), true);
        assert.equal(await arrow.getAttribute('aria-disabled'), 'true');

        await page.keyboard.down('Space');
        await page.evaluate(() => {
          globalThis.probe.holdMove = false;
          globalThis.probe.resumeMove();
        });
        await statusIs(page, /^Nudged one small step\.$/);
        assert.equal(await arrow.getAttribute('aria-disabled'), null);
        assert.deepEqual(await moves(), [[10, 0]]);
        await page.keyboard.up('Space');
        await page.clock.runFor(1500);
        assert.deepEqual(await moves(), [[10, 0]]);
        assert.equal(await focused(), true);

        // A fresh press on the now-available arrow still nudges once.
        const step = target === 'same arrow' ? [10, 0] : [0, -10];
        await page.keyboard.press('Space');
        assert.deepEqual(await moves(), [[10, 0], step]);
        assert.equal(await focused(), true);
      },
    ]),
  ),
  ...['headers', 'JSON body'].map((stage) => [
    `Q1258: a stalled nudge ${stage} is bounded across same-bridge Jack-in`,
    async (page) => {
      await withAimBridge(
        page,
        { ...measuredAim, pan: 30, tilt: 4 },
        async (a, attach, read) => {
          await a.connect();
          await page.evaluate((stage) => {
            const fetch = window.fetch;
            window.fetch = async (url, options) => {
              if (!url.endsWith('/api/move')) return fetch(url, options);
              globalThis.probe.nudgeSignal = options.signal;
              const response = await fetch(url, options);
              if (stage === 'JSON body') {
                const json = response.json.bind(response);
                response.json = async () => {
                  await new Promise(
                    (resolve) => (globalThis.probe.releaseNudgeBody = resolve),
                  );
                  return json();
                };
              }
              return response;
            };
          }, stage);
          const held = new Promise((resolve) => (a.held = resolve));
          a.holdMove = stage === 'headers';
          await nudgeRight(page);
          if (a.holdMove) await held;
          else
            await page.waitForFunction(() => globalThis.probe.releaseNudgeBody);
          const pending = (await cachedAim(page, 'A')).pendingMoves;
          assert.equal(pending.length, 1);
          assert.deepEqual((await read()).openMoves, [1]);
          const reading = page.waitForResponse('**/A/api/aim');
          const reconnected = a.connect();
          await reading;
          await page.waitForFunction(
            () =>
              document.getElementById('pose').textContent ===
              'Position unknown',
          );
          assert.equal(a.reconciles.length, 0);
          assert.equal(
            await page.evaluate(() => globalThis.probe.nudgeSignal.aborted),
            false,
          );
          assert.equal(await page.locator('#shot').isDisabled(), true);
          await assertArrowsDisabled(page);
          await nudgeRight(page);
          assert.equal(a.movements.length, 1);

          // The real bridge's guard expires in wall time; the page's five
          // second response deadline uses its paused clock.
          await new Promise((resolve) => setTimeout(resolve, 1100));
          const recovered = page.waitForResponse('**/A/api/move/reconcile');
          await page.clock.fastForward(5001);
          assert.equal((await recovered).status(), 200);
          await reconnected;
          await page.waitForFunction(() =>
            document.getElementById('pose').textContent.startsWith('Pan +40 '),
          );
          assert.equal(
            await page.evaluate(() => globalThis.probe.nudgeSignal.aborted),
            true,
          );
          assert.equal((await cachedAim(page, 'A')).pendingMoves, undefined);
          await a.flush();
          await assertAim(page, 40, 4);
          assert.deepEqual((await read()).openMoves, []);
          // A late original response must not apply the displacement twice.
          a.release?.();
          await page.evaluate(() => globalThis.probe.releaseNudgeBody?.());
          await page.clock.runFor(60000);
          await assertAim(page, 40, 4);
          assert.deepEqual(a.movements, [['/api/move', 200]]);
          assert.equal(a.reconciles.length, 1);
        },
      );
    },
    20000,
  ]),
  ...['move', 'travel'].map((kind) => [
    `Q1259: an unknown ${kind} dispatch stays unknown across Jack-in and reload`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate((kind) => {
        globalThis.probe.realAimBridge = 'A';
        localStorage.setItem(
          'gm-aim:' + location.origin + '/A',
          JSON.stringify({
            trusted: true,
            pan: 30,
            tilt: 4,
            ...(kind === 'move'
              ? { pendingMoves: ['lost-ack'] }
              : { travelUnconfirmed: 'lost-ack' }),
          }),
        );
      }, kind);
      // Keep bridge protocol routes working after reload discards openApp's
      // in-page fetch stand-in. Reconciliation itself uses the native fetch.
      await page.route('**/A/api/{hello,status,aim}', (route) =>
        route.fulfill({
          json: { ok: true, ...cameraStatus, issued: 1, openMoves: [1] },
        }),
      );
      await page.route(`**/A/api/${kind}/reconcile`, (route) =>
        route.fulfill({ json: { outcome: 'unknown', receipt: null } }),
      );
      for (let i = 0; i < 2; i++) {
        await connect('A');
        await statusIs(page, /(?:Nudge|Travel) unconfirmed/);
        assert.equal(
          await page.locator('#pose').textContent(),
          'Position unknown',
        );
        assert.equal(await page.locator('#shot').isDisabled(), true);
        assert.equal(await page.locator('.pad button:enabled').count(), 0);
        const cached = await cachedAim(page, 'A');
        assert.deepEqual([cached.pan, cached.tilt], [30, 4]);
        assert.deepEqual(
          kind === 'move' ? cached.pendingMoves : cached.travelUnconfirmed,
          kind === 'move' ? ['lost-ack'] : 'lost-ack',
        );
        await page.clock.runFor(60000);
      }
      await page.reload();
      await connect('A');
      await statusIs(page, /(?:Nudge|Travel) unconfirmed/);
      assert.equal(
        await page.locator('#pose').textContent(),
        'Position unknown',
      );
      assert.equal(await page.locator('#shot').isDisabled(), true);
      assert.equal(await page.locator('.pad button:enabled').count(), 0);
      // A trustworthy later receipt can recover the original displacement.
      await page.unroute(`**/A/api/${kind}/reconcile`);
      await page.route(`**/A/api/${kind}/reconcile`, (route) =>
        route.fulfill({
          json: { outcome: 'accepted', receipt: { dx: 10, dy: 0, ticket: 1 } },
        }),
      );
      await connect('A');
      await aimReady(page);
      await assertAim(page, 40, 4);
    },
  ]),
  [
    'Aim reconciliation Q883: two browsers reconcile separate axes and a lost save response once',
    async (page) => {
      const context = await page.context().browser().newContext();
      try {
        const other = await context.newPage();
        await other.goto(page.url());
        await withAimBridge(
          page,
          { pan: 20, tilt: 7 },
          async (a, attach, read) => {
            const b = await attach(other);
            await a.connect();
            const moved = page.waitForResponse('**/A/api/move');
            await nudgeRight(page);
            await moved;
            await page.waitForFunction(() =>
              document
                .getElementById('pose')
                .textContent.startsWith('Pan +30 '),
            );
            await jackOut(page);
            await b.connect();
            // The stand-in uses the production one-second hardware guard.
            await new Promise((resolve) => setTimeout(resolve, 1050));
            await other
              .locator('.pad [data-dx="0"][data-dy="10"]')
              .evaluate((button) => button.click());
            await other.waitForFunction(() =>
              document.getElementById('pose').textContent.includes('Tilt +17 '),
            );
            await b.flush();
            await assertAim(other, 20, 17);
            const second = await read();
            assert.deepEqual([second.pan, second.tilt], [20, 17]);
            a.dropSave = true;
            await a.connect();
            const lost = page.waitForEvent('requestfailed', {
              predicate: (req) => req.url().endsWith('/A/api/aim'),
            });
            await page.clock.runFor(1000);
            await lost;
            const first = await read();
            assert.deepEqual([first.pan, first.tilt], [30, 17]);
            const writes = a.writes.length;
            await a.connect();
            await page.clock.runFor(1000);
            assert.equal(
              a.writes.length,
              writes,
              'reconciled reconnect is read-only',
            );
            await assertAim(page, 30, 17);
            await b.connect();
            await assertAim(other, 30, 17);
            const final = await read();
            assert.deepEqual([final.pan, final.tilt], [30, 17]);
            assert.deepEqual(final.openMoves, []);
            assert.deepEqual(
              [...a.movements, ...b.movements],
              [
                ['/api/move', 200],
                ['/api/move', 200],
              ],
            );
          },
        );
      } finally {
        await context.close();
      }
    },
  ],
  [
    'Aim reconciliation Q883: a competing write between read and save forces a rebase',
    async (page) => {
      await withAimBridge(
        page,
        { pan: 20, tilt: 7 },
        async (a, attach, read, replace) => {
          await a.connect();
          await nudgeRight(page);
          await page.waitForFunction(() =>
            document.getElementById('pose').textContent.startsWith('Pan +30 '),
          );
          assert.equal((await replace({ pan: 25, tilt: 17 })).status, 200);
          await a.flush();
          assert.equal(a.writes[0][1], 409);
          await page.waitForFunction(() =>
            document.getElementById('pose').textContent.startsWith('Pan +35 '),
          );
          a.dropSave = true;
          const lost = page.waitForEvent('requestfailed', {
            predicate: (req) => req.url().endsWith('/A/api/aim'),
          });
          await page.clock.runFor(1000);
          await lost;
          const first = await read();
          assert.deepEqual([first.pan, first.tilt], [35, 17]);
          // Another writer advances the shared record after the lost response.
          assert.equal((await replace({ pan: 35, tilt: 27 })).status, 200);
          const writes = a.writes.length;
          await a.connect();
          await page.clock.runFor(1000);
          assert.equal(
            a.writes.length,
            writes,
            'reconciled reconnect is read-only',
          );
          await assertAim(page, 35, 27);
          const final = await read();
          assert.deepEqual([final.pan, final.tilt], [35, 27]);
          assert.deepEqual(a.movements, [['/api/move', 200]]);
        },
      );
    },
  ],
  [
    'Aim reconciliation Q884: a nudge during an unavailable aim read uses the recovered baseline',
    async (page) => {
      await withAimBridge(
        page,
        { ...measuredAim, pan: 20, tilt: -8 },
        async (a, attach, read, replace) => {
          await a.connect(); // establish a trusted pose before the read fails
          assert.equal(
            (await replace({ ...measuredAim, pan: 37, tilt: -8 })).status,
            200,
          );
          a.failRead = true;
          await a.connect();
          const moved = page.waitForEvent('requestfinished', {
            predicate: (req) => req.url().endsWith('/A/api/move'),
          });
          await nudgeRight(page);
          await moved;
          await page.clock.runFor(1000);
          assert.deepEqual(a.writes, []);
          const before = await read();
          assert.deepEqual([before.pan, before.tilt], [37, -8]);
          a.failRead = false;
          await a.connect();
          await a.flush();
          await assertAim(page, 47, -8);
          const final = await read();
          assert.deepEqual(
            [final.pan, final.tilt, final.fovH],
            [47, -8, measuredAim.fovH],
          );
        },
      );
    },
  ],
  ...[
    ['jack out', false],
    ['same address', false],
    ['A-B-A', false],
    ['on B', true],
    ['A-B-A', true],
  ].map(([order, travel]) => [
    `Aim reconciliation Q885: held ${travel ? 'travel' : 'nudge'} acknowledgment (${order}) belongs to A`,
    async (page) => {
      const start = {
        ...measuredAim,
        pan: travel ? 37 : 30,
        tilt: travel ? -8 : 4,
      };
      await withAimBridge(page, start, async (a, attach, read) => {
        await a.connect();
        a.holdMove = true;
        const pending = new Promise((resolve) => (a.held = resolve));
        if (travel)
          await page.locator('#recenter').evaluate((button) => button.click());
        else await nudgeRight(page);
        await pending;
        await jackOut(page);
        if (order === 'A-B-A' || order === 'on B') {
          await a.connect('B');
          await page.clock.runFor(1000);
        }
        let reconnect;
        if (order === 'same address' || order === 'A-B-A') {
          if (travel) await a.connect();
          else {
            // Q1258: this Jack-in can load aim, but its pose controls must
            // wait for the outstanding nudge reply rather than permit a move.
            const reading = page.waitForResponse('**/A/api/aim');
            reconnect = a.connect();
            await reading;
            assert.equal(await page.locator('#shot').isDisabled(), true);
            await assertArrowsDisabled(page);
          }
        }
        const received = page.waitForEvent('requestfinished', {
          predicate: (req) => /\/api\/(move|travel)$/.test(req.url()),
        });
        a.release();
        await received;
        await reconnect;
        if (order === 'on B') {
          assert.match(
            await page.locator('#pose').textContent(),
            /^Pan -7 · Tilt -2 /,
          );
        }
        if (order === 'jack out' || order === 'on B') await a.connect();
        // Travel is already committed at acceptance. Only nudges need a settlement.
        if (travel) await page.clock.runFor(1000);
        else await a.flush();
        const expected = travel ? [0, 0] : [40, 4];
        await assertAim(page, ...expected, travel);
        const final = await read();
        assert.deepEqual([final.pan, final.tilt], expected);
        assert.deepEqual(a.movements, [
          [travel ? '/api/travel' : '/api/move', 200],
        ]);
        if (order === 'A-B-A' || order === 'on B') {
          const b = await cachedAim(page, 'B');
          assert.deepEqual([b.pan, b.tilt], [-7, -2]);
          assert.deepEqual(
            await page.evaluate(() =>
              globalThis.probe.aimPosts.filter(([bridge]) => bridge === 'B'),
            ),
            [],
          );
        }
      });
    },
  ]),
  [
    'Q1227: a dropped nudge reply is reconciled once by its movement ID',
    async (page) => {
      await withAimBridge(
        page,
        { ...measuredAim, pan: 30, tilt: 4 },
        async (a, attach, read) => {
          await a.connect();
          a.dropMove = true;
          const first = page
            .waitForResponse('**/A/api/move/reconcile', { timeout: 3000 })
            .then(
              () => true,
              () => false,
            );
          await nudgeRight(page);
          assert.ok(
            await first,
            `the page never asked about the lost nudge (status: ${await page.locator('#status').textContent()})`,
          );
          // The bridge's one-second movement guard runs in real time; the
          // page's retry waits on its paused clock.
          await new Promise((resolve) => setTimeout(resolve, 1100));
          await page.clock.runFor(1100);
          await page.waitForFunction(
            () =>
              document.getElementById('status').textContent !== 'Nudging...',
            null,
            { timeout: 3000 },
          );
          assert.match(
            await page.locator('#status').textContent(),
            /^Nudged one small step\./,
          );
          assert.deepEqual(a.movements, [['/api/move', 200]]);
          const [status, receipt] = a.reconciles.at(-1);
          assert.equal(status, 200);
          assert.deepEqual(
            [receipt?.dx, receipt?.dy, receipt?.ticket],
            [10, 0, 1],
            'the reconcile reported the accepted displacement and ticket',
          );
          const cached = await cachedAim(page, 'A');
          assert.equal(cached.pendingMoves, undefined);
          assert.deepEqual(cached.moves, [{ dx: 10, dy: 0, ticket: 1 }]);
          await a.flush();
          await assertAim(page, 40, 4);
          const final = await read();
          assert.deepEqual([final.pan, final.tilt], [40, 4]);
          assert.deepEqual(final.openMoves, []);
        },
      );
    },
  ],
  [
    'Q1251: Jack in recovers an already-counted open nudge ticket exactly once',
    async (page) => {
      await withAimBridge(
        page,
        { ...measuredAim, pan: 30, tilt: 4 },
        async (a, attach, read) => {
          await a.connect();
          a.dropMove = true;
          const reconcile = '**/A/api/move/reconcile';
          // Let the bridge's real-time motion guard expire. The paused page
          // clock keeps the recovered ticket's debounced aim save on hold.
          await page.route(
            reconcile,
            async (route) => {
              await new Promise((resolve) => setTimeout(resolve, 1100));
              await route.fallback();
            },
            { times: 1 },
          );
          const recovered = page.waitForResponse(reconcile);
          await nudgeRight(page);
          const first = await recovered;
          assert.equal(first.status(), 200);
          const { attempt } = first.request().postDataJSON();
          const { receipt } = await first.json();
          await statusIs(page, /^Nudged one small step\./);
          const move = { dx: 10, dy: 0, ticket: 1 };
          assert.deepEqual((await cachedAim(page, 'A')).moves, [move]);
          assert.deepEqual((await read()).openMoves, [move.ticket]);

          // Replay the lookup on Jack-in by restoring just the pending ID
          // alongside the move the page actually counted before reload.
          await page.evaluate((attempt) => {
            const key = 'gm-aim:' + location.origin + '/A';
            const cached = JSON.parse(localStorage.getItem(key));
            cached.pendingMoves = [attempt];
            localStorage.setItem(key, JSON.stringify(cached));
          }, attempt);
          // Reload discards openApp's in-page camera status stand-in.
          await page.route('**/A/api/status', (route) =>
            route.fulfill({ json: cameraStatus }),
          );
          await page.reload();
          const replayed = page.waitForResponse(reconcile);
          await a.connect();
          const second = await replayed;
          assert.equal(second.request().postDataJSON().attempt, attempt);
          assert.equal(second.status(), 200);
          assert.deepEqual((await second.json()).receipt, receipt);
          assert.deepEqual(
            { dx: receipt.dx, dy: receipt.dy, ticket: receipt.ticket },
            move,
          );
          await assertAim(page, 40, 4);
          await a.flush();
          const final = await read();
          assert.deepEqual(
            [final.pan, final.tilt, final.openMoves],
            [40, 4, []],
          );
          assert.deepEqual(a.movements, [['/api/move', 200]]);
        },
      );
    },
  ],
  [
    'Q1227: a nudge whose reply and reconcile both fail stays unknown until Jack in finds its receipt',
    async (page) => {
      await withAimBridge(
        page,
        { ...measuredAim, pan: 30, tilt: 4 },
        async (a, attach, read) => {
          await a.connect();
          a.dropMove = a.failReconcile = true;
          const failed = page.waitForResponse('**/A/api/move/reconcile');
          await nudgeRight(page);
          await failed;
          await page.waitForFunction(
            () =>
              document.getElementById('pose').textContent ===
              'Position unknown',
            null,
            { timeout: 3000 },
          );
          assert.match(
            await page.locator('#status').textContent(),
            /^Nudge reply lost\. Position unknown\./,
          );
          const pending = await cachedAim(page, 'A');
          assert.equal(pending.pendingMoves.length, 1);
          assert.match(pending.pendingMoves[0], /^[\w-]+$/);
          assert.deepEqual([pending.pan, pending.tilt], [30, 4]);
          a.failReconcile = false;
          await new Promise((resolve) => setTimeout(resolve, 1100));
          await a.connect();
          assert.deepEqual(a.reconciles.at(-1)?.[1]?.ticket, 1);
          await a.flush();
          await assertAim(page, 40, 4);
          assert.equal((await cachedAim(page, 'A')).pendingMoves, undefined);
          const final = await read();
          assert.deepEqual([final.pan, final.tilt], [40, 4]);
          assert.deepEqual(final.openMoves, []);
          assert.deepEqual(a.movements, [['/api/move', 200]]);
        },
      );
    },
  ],
  ...[
    'Jack in',
    'bridge switch',
    'reload',
    'reload with both replies lost',
  ].map((ending) => [
    `Q1235: overlapping nudges recover each displacement once on ${ending}`,
    async (page) => {
      await withAimBridge(
        page,
        { ...measuredAim, pan: 0, tilt: 4 },
        async (a, attach, read) => {
          await page.locator('#token').fill('test');
          await a.connect();
          const reconcile = '**/A/api/move/reconcile';
          const attempts = [];
          page.on('request', (req) => {
            if (req.url().endsWith('/A/api/move'))
              attempts.push(req.postDataJSON().attempt);
          });
          // Keep the lost reply in its retry loop while the next nudge moves.
          await page.route(reconcile, (route) =>
            route.fulfill({ status: 429, json: { error: 'still moving' } }),
          );
          a.dropMove = true;
          const checking = page.waitForResponse(reconcile);
          await nudgeRight(page);
          await checking;
          // The bridge's dispatch guard uses real time, the page's uses its clock.
          await new Promise((resolve) => setTimeout(resolve, 1100));
          await page.clock.runFor(1150);
          const bothLost = ending === 'reload with both replies lost';
          a.dropMove = bothLost;
          const secondCheck = bothLost
            ? page.waitForResponse(
                (r) =>
                  r.url().endsWith('/move/reconcile') &&
                  r.request().postDataJSON().attempt === attempts[1],
              )
            : null;
          await nudgeRight(page);
          if (bothLost) await secondCheck;
          else await statusIs(page, /^Nudged one small step/);
          assert.equal(attempts.length, 2);
          assert.notEqual(attempts[0], attempts[1]);
          assert.deepEqual(
            (await cachedAim(page, 'A')).pendingMoves,
            bothLost ? attempts : [attempts[0]],
          );
          await new Promise((resolve) => setTimeout(resolve, 1100));
          await page.unroute(reconcile);
          if (ending === 'Jack in') {
            // The superseded poll hands its ID to this reconnect, which
            // checks it once its own status succeeds (Q1277).
            const recovered = page.waitForResponse(reconcile);
            await a.connect();
            await recovered;
          } else if (ending === 'bridge switch') {
            await a.connect('B');
            await page.clock.runFor(1150);
            assert.deepEqual(
              await page.evaluate(() => globalThis.probe.moveReconciles ?? []),
              [],
              "B must not answer for A's pending nudge",
            );
            await a.connect();
          } else {
            await page.route('**/A/api/{hello,status}', (route) =>
              route.fulfill({ json: { ok: true, ...cameraStatus } }),
            );
            await page.reload();
            await aimReady(page);
          }
          await page.waitForFunction(() =>
            document.getElementById('pose').textContent.startsWith('Pan +20 '),
          );
          await assertAim(page, 20, 4);
          assert.equal((await cachedAim(page, 'A')).pendingMoves, undefined);
          await a.flush();
          const final = await read();
          assert.deepEqual(
            [final.pan, final.tilt, final.openMoves],
            [20, 4, []],
          );
          assert.deepEqual(a.movements, [
            ['/api/move', 200],
            ['/api/move', 200],
          ]);
        },
      );
    },
    20000, // Two real bridge guard windows plus reconnects or navigation.
  ]),
  [
    'Q1252: a successful second nudge preserves the first ID through exhausted reconcile retries',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        localStorage.setItem(
          'gm-aim:' + location.origin + '/A',
          JSON.stringify({ trusted: true, pan: 12, tilt: 3 }),
        );
        document.getElementById('token').value = 'token-a';
        globalThis.probe.failMove = true;
        globalThis.probe.moveReconcileStatus = 429;
      });
      await connect('A');
      await aimReady(page);
      await nudgeRight(page);
      await page.waitForFunction(
        () => globalThis.probe.moveReconcileAsks?.length === 1,
      );
      await page.evaluate(() => (globalThis.probe.failMove = false));
      await page.clock.runFor(1200);
      await nudgeRight(page);
      await statusIs(page, /^Nudged one small step/);
      await page.clock.runFor(6000);

      const { moveAttempts, moveReconcileAsks } = await page.evaluate(() => ({
        moveAttempts: globalThis.probe.moveAttempts,
        moveReconcileAsks: globalThis.probe.moveReconcileAsks,
      }));
      assert.equal(moveAttempts.length, 2);
      const [first, second] = moveAttempts;
      assert.notEqual(first, second);
      const ask = ['A', 'Bearer token-a', first];
      assert.deepEqual(moveReconcileAsks, [ask, ask, ask, ask]);
      assert.equal(
        await page.locator('#pose').textContent(),
        'Position unknown',
      );
      assert.deepEqual((await cachedAim(page, 'A')).pendingMoves, [first]);

      // A healthy Jack-in checks the lost nudge and leaves the settled one alone.
      await page.evaluate(() => (globalThis.probe.moveReconcileStatus = 0));
      await connect('A');
      await aimReady(page);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.moveReconcileAsks),
        [...moveReconcileAsks, ask],
      );
      assert.equal((await cachedAim(page, 'A')).pendingMoves, undefined);
      await assertAim(page, 22, 3);
    },
  ],
  // Q1277: a nudge's reconcile retries belong to the Jack-in that sent it. A
  // same-address Jack-in whose status is still pending must not inherit them
  // or their failure; it checks the movement ID once its own status succeeds.
  [
    'Q1277: an old nudge retry leaves a pending same-address Jack-in alone',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        localStorage.setItem(
          'gm-aim:' + location.origin + '/A',
          JSON.stringify({ trusted: true, pan: 12, tilt: 3 }),
        );
        document.getElementById('token').value = 'token-a';
      });
      await connect('A');
      await aimReady(page);
      await page.evaluate(() => {
        globalThis.probe.failMove = true;
        globalThis.probe.moveReconcileStatus = 429;
      });
      await nudgeRight(page);
      await page.waitForFunction(
        () => globalThis.probe.moveReconcileAsks?.length === 1,
      );
      // Let the 429 settle into the retry sleep; the paused clock holds it.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await page.evaluate(() => (globalThis.probe.holdStatus = true));
      await connect('A');
      await page.waitForFunction(() => globalThis.probe.statusHeld);
      const header = page.locator('#hConn');
      for (let tick = 0; tick < 4; tick++) {
        await page.clock.runFor(1110);
        assert.equal(await header.textContent(), 'CONNECTING');
      }
      const [first] = await page.evaluate(() => globalThis.probe.moveAttempts);
      const ask = ['A', 'Bearer token-a', first];
      // The old request sent no retry once superseded.
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.moveReconcileAsks),
        [ask],
      );
      assert.deepEqual((await cachedAim(page, 'A')).pendingMoves, [first]);

      // The held, valid status lets the new handshake check the same ID.
      await page.evaluate(() => {
        globalThis.probe.failMove = false;
        globalThis.probe.moveReconcileStatus = 0;
        globalThis.probe.resumeStatus();
      });
      await aimReady(page);
      assert.equal(await header.textContent(), 'JACKED IN');
      assert.match(
        await page.locator('#status').textContent(),
        /^Nudge checked/,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.moveReconcileAsks),
        [ask, ask],
      );
      assert.equal((await cachedAim(page, 'A')).pendingMoves, undefined);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 1);
      await assertAim(page, 12, 3);
    },
  ],
  [
    'Q1277: a same-address Jack-in stays fenced while the old nudge ask is in flight',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        localStorage.setItem(
          'gm-aim:' + location.origin + '/A',
          JSON.stringify({ trusted: true, pan: 12, tilt: 3 }),
        );
        document.getElementById('token').value = 'token-a';
      });
      await connect('A');
      await aimReady(page);
      await page.evaluate(() => {
        globalThis.probe.failMove = true;
        globalThis.probe.moveReconcileStatus = 429;
      });
      await nudgeRight(page);
      await page.waitForFunction(
        () => globalThis.probe.moveReconcileAsks?.length === 1,
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      // The old request's second ask is on the wire when A is Jacked in again.
      await page.evaluate(() => (globalThis.probe.holdMoveReconcile = true));
      await page.clock.runFor(1110);
      await page.waitForFunction(() => globalThis.probe.resumeMoveReconcile);
      const handshakes = await page.evaluate(
        () => globalThis.probe.handshakes.length,
      );
      await connect('A');
      await page.waitForFunction(
        (n) => globalThis.probe.handshakes.length > n,
        handshakes,
      );
      // The new status succeeds, but the page stays fenced until the old ask
      // settles: no Jacked in, no arrows, no second ask from either request.
      await page.clock.runFor(3000);
      const header = page.locator('#hConn');
      assert.equal(await header.textContent(), 'CONNECTING');
      await assertArrowsDisabled(page);
      assert.equal(
        await page.evaluate(() => globalThis.probe.moveReconcileAsks.length),
        2,
      );

      // The bridge answers the held ask: the nudge never reached the camera.
      await page.evaluate(() => {
        globalThis.probe.failMove = false;
        globalThis.probe.moveReconcileStatus = 0;
        globalThis.probe.resumeMoveReconcile();
      });
      await aimReady(page);
      assert.equal(await header.textContent(), 'JACKED IN');
      assert.equal(
        await page.evaluate(() => globalThis.probe.moveReconcileAsks.length),
        2,
      );
      assert.equal((await cachedAim(page, 'A')).pendingMoves, undefined);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 1);
      await assertAim(page, 12, 3);
    },
  ],
  // Q1283: pressing Enter again while a switch from a working connection is
  // still pending is not a first connection: Uplink and focus stay put.
  [
    'Q1283: a second Enter during a pending switch keeps Uplink and focus',
    async (page) => {
      const connect = await openApp(page, false, false);
      await connect('A');
      await aimReady(page);
      const selected = () =>
        page.evaluate(
          () =>
            document.querySelector('[role=tab][aria-selected=true]').dataset
              .tab,
        );
      assert.equal(await selected(), 'rig');
      await page.locator('[role=tab][data-tab=uplink]').click();
      await page.evaluate(() => {
        document.getElementById('addr').value = location.origin + '/B';
        globalThis.probe.holdStatus = true;
      });
      const submit = page.locator('#conn button[type=submit]');
      await submit.focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => globalThis.probe.statusHeld);
      assert.equal(await page.locator('#hConn').textContent(), 'CONNECTING');
      // The second submission's status is not held and answers valid.
      await page.keyboard.press('Enter');
      await aimReady(page);
      assert.equal(await page.locator('#hConn').textContent(), 'JACKED IN');
      assert.equal(await selected(), 'uplink');
      assert.ok(
        await submit.evaluate((b) => b === document.activeElement),
        'Jack in keeps focus',
      );
      await page.evaluate(() => globalThis.probe.resumeStatus());
      assert.equal(await selected(), 'uplink');
    },
  ],
  ...['network error', 'HTTP 503'].map((failure) => [
    `Q1285: Jack-in checks a second nudge whose POST fails during handoff (${failure})`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        localStorage.setItem(
          'gm-aim:' + location.origin + '/A',
          JSON.stringify({ trusted: true, pan: 12, tilt: 3 }),
        );
        document.getElementById('token').value = 'old';
        globalThis.probe.failMove = true;
        globalThis.probe.holdMoveReconcile = true;
      });
      await connect('A');
      await aimReady(page);
      await nudgeRight(page);
      await page.waitForFunction(() => globalThis.probe.resumeMoveReconcile);
      await page.clock.runFor(1150);
      await page.evaluate(() => (globalThis.probe.holdMove = true));
      await nudgeRight(page);
      await page.waitForFunction(() => globalThis.probe.resumeMove);
      const [first, second] = await page.evaluate(
        () => globalThis.probe.moveAttempts,
      );
      assert.notEqual(first, second);
      await page.evaluate(
        () => (document.getElementById('token').value = 'new'),
      );
      await connect('A');
      await page.waitForFunction(
        () => globalThis.probe.handshakes.length === 2,
      );

      // The old ask returns 429. Hold the new owner's lookup of the first ID.
      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.holdMoveReconcile = true;
        probe.moveReconcileStatus = 429;
        probe.resumeMoveReconcile();
      });
      await page.waitForFunction(
        () => globalThis.probe.moveReconcileAsks.length === 2,
      );
      await page.evaluate((failure) => {
        const probe = globalThis.probe;
        probe.holdMove = false;
        probe.failMove = failure === 'network error';
        probe.moveStatus = probe.failMove ? 0 : 503;
        probe.resumeMove();
      }, failure);
      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.moveReconcileStatus = 0;
        probe.holdMoveReconcile = true;
        probe.resumeMoveReconcile(); // First ID has a definitive null receipt.
      });
      await page.waitForFunction(
        () =>
          globalThis.probe.moveReconcileAsks.length === 3 ||
          document.getElementById('hConn').textContent === 'JACKED IN',
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.moveReconcileAsks),
        [
          ['A', 'Bearer old', first],
          ['A', 'Bearer new', first],
          ['A', 'Bearer new', second],
        ],
      );
      assert.deepEqual((await cachedAim(page, 'A')).pendingMoves, [second]);
      assert.equal(await page.locator('#hConn').textContent(), 'CONNECTING');
      assert.equal(await page.locator('#shot').isDisabled(), true);
      await assertArrowsDisabled(page);
      await page.clock.runFor(1150);
      await nudgeRight(page);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 2);

      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.moveReconcileReceipt = { dx: 10, dy: 0, ticket: 1 };
        probe.aimResponses = {
          A: { pan: 12, tilt: 3, issued: 1, openMoves: [1] },
        };
        probe.failMove = false;
        probe.moveStatus = 0;
        probe.resumeMoveReconcile();
      });
      await aimReady(page);
      assert.equal(await page.locator('#hConn').textContent(), 'JACKED IN');
      assert.equal((await cachedAim(page, 'A')).pendingMoves, undefined);
      await assertAim(page, 22, 3);
      await nudgeRight(page);
      await statusIs(page, /^Nudged one small step/);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 3);
    },
  ]),
  [
    'Q1227: a nudge receipt the bridge cannot write still answers, then reaches the disk',
    async (page) => {
      await withAimBridge(
        page,
        { ...measuredAim, pan: 30, tilt: 4 },
        async (a, attach, read, replace, home) => {
          await a.connect();
          const config = join(home, '.config', 'ghostjack');
          const disk = async () =>
            JSON.parse(await readFile(join(config, 'aim.json'), 'utf8'));
          // The bridge's atomic write needs this path for a file.
          await mkdir(join(config, 'aim.json.tmp'));
          const moved = page.waitForResponse('**/A/api/move');
          await nudgeRight(page);
          assert.equal(
            (await moved).status(),
            200,
            'an accepted move is not reported as an error',
          );
          await page.waitForFunction(
            () =>
              document.getElementById('status').textContent !== 'Nudging...',
            null,
            { timeout: 3000 },
          );
          assert.match(
            await page.locator('#status').textContent(),
            /^Nudged one small step\./,
          );
          const memory = await read();
          assert.deepEqual([memory.issued, memory.openMoves], [1, [1]]);
          assert.equal(memory.journal, undefined, 'the journal stays private');
          assert.equal((await disk()).issued, 0);
          await rm(join(config, 'aim.json.tmp'), { recursive: true });
          let saved;
          for (let i = 0; i < 30 && saved?.issued !== 1; i++) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            saved = await disk();
          }
          assert.equal(saved.issued, 1, 'the bridge retried the write');
          assert.deepEqual(
            saved.journal.map(({ dx, dy, ticket }) => [dx, dy, ticket]),
            [[10, 0, 1]],
          );
          assert.match(saved.journal[0].attempt, /^[\w-]+$/);
          await a.flush();
          await assertAim(page, 40, 4);
          const final = await read();
          assert.deepEqual([final.pan, final.tilt], [40, 4]);
          assert.deepEqual(final.openMoves, []);
        },
      );
    },
  ],
  [
    'Q1227: the bridge journal survives restarts and aim writes, fences late attempts and keeps an unwritable travel receipt',
    async () => {
      const seeded = [
        ...Array.from({ length: 63 }, (_, i) => ({
          attempt: `old-${i}`,
          dx: 1,
          dy: 0,
          ticket: 1,
        })),
        { attempt: 'lost-1', dx: 10, dy: 0, ticket: 5 },
      ];
      await withBridge(
        async ({ request, home }) => {
          const config = join(home, '.config', 'ghostjack');
          const disk = async () =>
            JSON.parse(await readFile(join(config, 'aim.json'), 'utf8'));
          const post = async (path, body) => {
            const r = await request(path, {
              method: 'POST',
              body: JSON.stringify(body),
            });
            return [r.status, await r.json()];
          };
          const reconcile = async (attempt) =>
            (await post('/api/move/reconcile', { attempt }))[1].receipt;
          const shared = await (await request('/api/aim')).json();
          assert.equal(shared.journal, undefined, 'the journal stays private');
          assert.deepEqual(shared.openMoves, [5]);
          // A receipt written before a restart closes its ID for good.
          const nudge = (attempt, dx = 10) =>
            post('/api/move', { dx, dy: 0, trackAim: true, attempt });
          assert.equal((await nudge('lost-1'))[0], 409, 'never moved twice');
          assert.deepEqual(await reconcile('lost-1'), seeded.at(-1));
          // A reconcile before the request arrives fences it.
          assert.equal(await reconcile('late-1'), null);
          assert.equal((await nudge('late-1'))[0], 409);
          assert.equal((await (await request('/api/aim')).json()).issued, 5);
          const [status, accepted] = await nudge('new-1', -4);
          assert.deepEqual([status, accepted.ticket], [200, 6]);
          const [saved, record] = await post('/api/aim', {
            pan: 6,
            tilt: 0,
            settle: { revision: shared.revision, tickets: [5, 6] },
          });
          assert.equal(saved, 200);
          assert.equal(record.journal, undefined);
          await new Promise((resolve) => setTimeout(resolve, 1100));
          assert.deepEqual(await reconcile('lost-1'), seeded.at(-1));
          const { dx, dy, ticket } = await reconcile('new-1');
          assert.deepEqual([dx, dy, ticket], [-4, 0, 6]);
          // Travel accepted while the aim file can't be written.
          await mkdir(join(config, 'aim.json.tmp'));
          const [travel, trip] = await post('/api/travel', {
            dx: 30,
            dy: 0,
            trackAim: true,
            attempt: 'trip-1',
          });
          assert.equal(travel, 200, 'an accepted trip is not an error');
          assert.deepEqual([trip.ticket, trip.aim.pan], [7, 36]);
          assert.equal(trip.aim.journal, undefined);
          assert.equal((await (await request('/api/aim')).json()).issued, 7);
          assert.equal((await disk()).issued, 6);
          await rm(join(config, 'aim.json.tmp'), { recursive: true });
          let after;
          for (let i = 0; i < 30 && after?.issued !== 7; i++) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            after = await disk();
          }
          assert.deepEqual([after.issued, after.pan], [7, 36]);
          assert.equal(after.journal.length, 64, 'the journal is bounded');
          assert.deepEqual(
            [after.journal[0].attempt, ...after.journal.slice(-3)],
            [
              'old-2',
              seeded.at(-1),
              { attempt: 'new-1', dx: -4, dy: 0, ticket: 6 },
              { attempt: 'trip-1', dx: 30, dy: 0, ticket: 7 },
            ],
          );
        },
        undefined,
        {
          aimSource: JSON.stringify({
            updated: 1,
            revision: 3,
            issued: 5,
            openMoves: [5],
            pan: 0,
            tilt: 0,
            journal: seeded,
          }),
        },
      );
    },
  ],
  [
    'Q1228: a re-center rebases over an unrelated write that beat its save',
    async (page) => {
      await withAimBridge(
        page,
        { pan: 30, tilt: 4 },
        async (a, attach, read, replace) => {
          await a.connect();
          await page.locator('#recenter').evaluate((button) => button.click());
          await nudgeRight(page);
          await page.waitForFunction(() =>
            document.getElementById('pose').textContent.startsWith('Pan +10 '),
          );
          // Another browser saves its own pose before this page's save.
          assert.equal((await replace({ pan: 40, tilt: 0 })).status, 200);
          await a.flush();
          assert.equal(a.writes[0][1], 409);
          const reset = a.writes[0][0].settle.reset;
          assert.match(reset ?? '', /^[\w-]+$/);
          // The conflict reply arrives in real time; the rebased save waits
          // on the paused clock.
          for (let i = 0; i < 40 && a.writes.length < 2; i++) {
            await page.clock.runFor(100);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          // Not the other browser's pan 40 plus the nudge.
          await assertAim(page, 10, 0);
          assert.deepEqual(
            [a.writes[1][1], a.writes[1][0].settle.reset],
            [200, reset],
          );
          const final = await read();
          assert.deepEqual([final.pan, final.tilt], [10, 0]);
          assert.deepEqual(final.openMoves, []);
          assert.deepEqual(final.resets, [reset]);
        },
      );
    },
  ],
  [
    'Q1228: a re-center whose save reply was lost is recognized after a later unrelated write',
    async (page) => {
      await withAimBridge(
        page,
        { pan: 30, tilt: 4 },
        async (a, attach, read, replace) => {
          await a.connect();
          await page.locator('#recenter').evaluate((button) => button.click());
          a.dropSave = true;
          const lost = page.waitForEvent('requestfailed', {
            predicate: (req) => req.url().endsWith('/A/api/aim'),
          });
          await page.clock.runFor(1000);
          await lost;
          const committed = await read();
          assert.deepEqual([committed.pan, committed.tilt], [0, 0]);
          assert.deepEqual(committed.resets, [a.writes[0][0].settle.reset]);
          // Another browser moves on from the committed re-center.
          assert.equal((await replace({ pan: 15, tilt: 0 })).status, 200);
          const writes = a.writes.length;
          await a.connect();
          await page.clock.runFor(1000);
          assert.equal(
            a.writes.length,
            writes,
            'an acknowledged re-center is not saved again',
          );
          await assertAim(page, 15, 0);
          assert.equal((await cachedAim(page, 'A')).reset, undefined);
          const final = await read();
          assert.deepEqual([final.pan, final.tilt], [15, 0]);
        },
      );
    },
  ],
];

async function checkNoticeAccessibility(page, widths = [1440, 390]) {
  await page.addScriptTag({ content: axe.source });
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['dark', 'light']) {
      await page.evaluate((theme) => {
        if (document.documentElement.dataset.theme !== theme)
          document.getElementById('theme').click();
      }, theme);
      const violations = await page.evaluate(async () =>
        (
          await window.axe.run({
            runOnly: {
              type: 'tag',
              values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
            },
          })
        ).violations.map(({ id }) => id),
      );
      assert.deepEqual(violations, []);
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `no horizontal scroll at ${width} px, ${theme}`,
      );
    }
  }
}

export const reloadCases = [
  [
    'Q1281: switching during Stills startup leaves one periodic snapshot pending on B',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      await page.evaluate(
        () => (document.getElementById('stills').value = '60'),
      );
      await connect('A');
      await aimReady(page);
      await page.clock.runFor(1000);
      await connect('B');
      await aimReady(page);
      await page.clock.runFor(350);
      await page.waitForFunction(
        () => !document.getElementById('shotSave').disabled,
      );
      const captures = () =>
        page.evaluate(() => globalThis.probe.snapshotBridges);
      assert.deepEqual(await captures(), ['A', 'B']);
      await page.evaluate(() => (globalThis.probe.holdSnapshot = true));
      // A's startup deadline passes 500 ms into B's connection.
      await page.clock.runFor(200);
      assert.deepEqual(await captures(), ['A', 'B']);
      await page.clock.runFor(1000);
      assert.deepEqual(await captures(), ['A', 'B', 'B']);
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshotResponses),
        2,
      );
      await page.evaluate(() => globalThis.probe.resumeSnapshot());
    },
  ],
  [
    'Q1282: the Rig sheet, mic level and voice choices follow the current bridge',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        const probe = globalThis.probe;
        const fetch = window.fetch;
        probe.voiceReads = [];
        window.fetch = async (url, options) => {
          const [, bridge, , resource] = new URL(url).pathname.split('/');
          if (resource === 'info') {
            if (bridge === 'B')
              await new Promise((resolve) => (probe.releaseInfo = resolve));
            return Response.json({
              system: { model: 'Model ' + bridge },
              mic: { level: bridge === 'A' ? 77 : 11 },
            });
          }
          if (resource === 'voices') {
            probe.voiceReads.push(bridge);
            if (bridge === 'A')
              await new Promise((resolve) => (probe.releaseVoices = resolve));
            return Response.json({ voices: ['Voice ' + bridge] });
          }
          return fetch(url, options);
        };
      });
      await connect('A');
      await aimReady(page);
      await page.evaluate(() => document.getElementById('infoLoad').onclick());
      const sheet = page.locator('#infoList');
      const mic = page.locator('#s-mic');
      assert.match(await sheet.textContent(), /Model A/);
      assert.equal(await mic.inputValue(), '77');
      await connect('B');
      await page.waitForFunction(() => globalThis.probe.releaseInfo);
      assert.doesNotMatch(
        await page.locator('#device').textContent(),
        /Model A/,
      );
      assert.doesNotMatch(await sheet.textContent(), /Model A|level 77/);
      assert.notEqual(await mic.inputValue(), '77');
      assert.equal(await page.locator('#s-mic + output').textContent(), '--');
      await page.evaluate(() => globalThis.probe.releaseInfo());
      await page.waitForFunction(() =>
        document.getElementById('device').textContent.includes('Model B'),
      );
      assert.match(await sheet.textContent(), /Model B/);
      assert.equal(await mic.inputValue(), '11');
      assert.equal(await page.locator('#s-mic + output').textContent(), '11');
      await page.evaluate(() => globalThis.probe.releaseVoices());
      const voices = page.locator('#sayVoice option');
      assert.deepEqual(await page.evaluate(() => globalThis.probe.voiceReads), [
        'A',
        'B',
      ]);
      assert.deepEqual(await voices.allTextContents(), [
        'Default voice',
        'Voice B',
      ]);
      await page.locator('#sayVoice').selectOption('Voice B', { force: true });
      await jackOut(page);
      assert.deepEqual(await voices.allTextContents(), ['Default voice']);
    },
  ],
  ...[false, true].map((locks) => [
    `Q1072: denied order database ${locks ? 'with' : 'without'} Web Locks`,
    async (page) => {
      await page.addInitScript((locks) => {
        const nativeOpen = indexedDB.open.bind(indexedDB);
        indexedDB.open = (name, ...args) => {
          if (name === 'ghostjack-shot-order')
            throw new DOMException('Denied', 'SecurityError');
          return nativeOpen(name, ...args);
        };
        if (!locks)
          Object.defineProperty(navigator, 'locks', { value: undefined });
      }, locks);
      await surveyApp(page, { shots: nineShots(() => 0) });
      await colorSnapshots(page, 'red');
      await page.evaluate(() => document.getElementById('shot').click());
      const key = 'gm-shotpics:' + new URL(page.url()).origin + '/A';
      if (locks) {
        await page.waitForFunction(
          (key) => JSON.parse(globalThis.testStoredPictures(key) || '{}')[1]?.u,
          key,
        );
        await page.reload();
        assert.ok(
          await page.evaluate(
            (key) =>
              JSON.parse(globalThis.testStoredPictures(key) || '{}')[1]?.u,
            key,
          ),
        );
      } else {
        await page.waitForFunction(
          () => !document.getElementById('pictureNotice').hidden,
        );
        await checkNoticeAccessibility(page);

        assert.equal(
          await page.evaluate((key) => globalThis.testStoredPictures(key), key),
          null,
        );
        await page.reload();
        assert.equal(
          await page.evaluate((key) => globalThis.testStoredPictures(key), key),
          null,
        );
      }
    },
  ]),
  [
    'Q1073: a new same-pose capture replaces an old picture after order database deletion',
    async (page) => {
      const key = 'gm-shotpics:' + new URL(page.url()).origin + '/A';
      await page.evaluate(async (key) => {
        localStorage.setItem(
          key + ':slot:1',
          JSON.stringify({ u: 'old', pose: '0,0,', cap: 1, order: 500 }),
        );
        await new Promise((resolve, reject) => {
          const r = indexedDB.open('ghostjack-shot-order', 1);
          r.onupgradeneeded = () => r.result.createObjectStore('bridges');
          r.onsuccess = () => {
            r.result.close();
            resolve();
          };
          r.onerror = () => reject(r.error);
        });
        await new Promise((resolve, reject) => {
          const r = indexedDB.deleteDatabase('ghostjack-shot-order');
          r.onsuccess = resolve;
          r.onerror = () => reject(r.error);
        });
      }, key);
      await surveyApp(page, { shots: nineShots(() => 0) });
      await colorSnapshots(page, 'red');
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(
        (key) => JSON.parse(localStorage.getItem(key + ':slot:1'))?.order > 500,
        key,
      );
      await page.reload();
      const entry = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key + ':slot:1')),
        key,
      );
      assert.ok(entry.order > 500);
      assert.notEqual(entry.u, 'old');
    },
  ],
  [
    'Q1072: concurrent denied-database writes either persist under Web Locks or fail explicitly',
    async (page) => {
      await page.route('**/shot-pics.js', (route) =>
        route.fulfill({
          path: fileURLToPath(new URL('../web/shot-pics.js', import.meta.url)),
          contentType: 'text/javascript',
        }),
      );
      const result = await page.evaluate(async () => {
        indexedDB.open = () => {
          throw new DOMException('Denied', 'SecurityError');
        };
        const mod = await import('/shot-pics.js');
        const write = (slot) => () =>
          localStorage.setItem('test:slot:' + slot, slot);
        const rejected = await Promise.allSettled(
          [1, 2].map((slot) => mod.serializePictureWrite('test', write(slot))),
        );
        const before = [
          localStorage.getItem('test:slot:1'),
          localStorage.getItem('test:slot:2'),
        ];
        await Promise.all(
          [1, 2].map((slot) =>
            navigator.locks.request('gm-shotpics', () =>
              mod.serializePictureWrite('test', write(slot), true),
            ),
          ),
        );
        return {
          rejected: rejected.map((r) => r.status),
          before,
          after: [
            localStorage.getItem('test:slot:1'),
            localStorage.getItem('test:slot:2'),
          ],
        };
      });
      assert.deepEqual(result.rejected, ['rejected', 'rejected']);
      assert.deepEqual(result.before, [null, null]);
      assert.deepEqual(result.after, ['1', '2']);
      await page.reload();
      assert.deepEqual(
        await page.evaluate(() => [
          localStorage.getItem('test:slot:1'),
          localStorage.getItem('test:slot:2'),
        ]),
        ['1', '2'],
      );
    },
  ],
  [
    'Q1071: stalled transactions release the picture lock',
    async (page) => {
      await page.route('**/shot-pics.js', (route) =>
        route.fulfill({
          path: fileURLToPath(new URL('../web/shot-pics.js', import.meta.url)),
          contentType: 'text/javascript',
        }),
      );
      const result = await page.evaluate(async () => {
        const mod = await import('/shot-pics.js');
        await mod.reservePictureOrder('seed');
        const db = await new Promise((resolve, reject) => {
          const r = indexedDB.open('ghostjack-shot-order', 1);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const tx = db.transaction('bridges', 'readwrite');
        let holding = true;
        const keep = () => {
          if (holding) tx.objectStore('bridges').get('hold').onsuccess = keep;
        };
        keep();
        const controller = new AbortController();
        const reservation = mod.reservePictureOrder('test');
        const write = navigator.locks
          .request('gm-shotpics', { signal: controller.signal }, () =>
            mod.serializePictureWrite('test', () => true, true),
          )
          .catch(() => false);
        setTimeout(() => controller.abort(), 100);
        const values = await Promise.all([reservation, write]);
        const released = await navigator.locks.request(
          'gm-shotpics',
          { ifAvailable: true },
          (lock) => !!lock,
        );
        holding = false;
        tx.abort();
        db.close();
        return { values, released };
      });
      assert.deepEqual(result.values, [null, false]);
      assert.equal(result.released, true);
    },
  ],
  [
    'Q1071: a blocked database open times out and releases the lock',
    async (page) => {
      await page.route('**/shot-pics.js', (route) =>
        route.fulfill({
          path: fileURLToPath(new URL('../web/shot-pics.js', import.meta.url)),
          contentType: 'text/javascript',
        }),
      );
      const result = await page.evaluate(async () => {
        indexedDB.open = () => ({});
        const mod = await import('/shot-pics.js');
        const reservation = mod.reservePictureOrder('test');
        const write = navigator.locks
          .request('gm-shotpics', () =>
            mod.serializePictureWrite('test', () => true, true),
          )
          .catch(() => false);
        const values = await Promise.all([reservation, write]);
        const released = await navigator.locks.request(
          'gm-shotpics',
          { ifAvailable: true },
          (lock) => !!lock,
        );
        return { values, released };
      });
      assert.deepEqual(result.values, [null, false]);
      assert.equal(result.released, true);
    },
  ],
  [
    'Q1073: a recreated counter advances past durable thumbnails',
    async (page) => {
      await page.route('**/shot-pics.js', (route) =>
        route.fulfill({
          path: fileURLToPath(new URL('../web/shot-pics.js', import.meta.url)),
          contentType: 'text/javascript',
        }),
      );
      await page.evaluate(() =>
        localStorage.setItem(
          'test:slot:1',
          JSON.stringify({ u: 'old', order: 500 }),
        ),
      );
      await page.reload();
      const value = await page.evaluate(async () =>
        (await import('/shot-pics.js')).reservePictureOrder('test'),
      );
      assert.equal(value, 501);
    },
  ],

  ...[1440, 390].flatMap((width) =>
    ['dark', 'light'].map((theme) => [
      `Q1044: sphere export names include visible labels at ${width}px in ${theme}`,
      async (page) => {
        await page.setViewportSize({ width, height: 900 });
        const connect = await openApp(page, false, false);
        await connect('A');
        await aimReady(page);
        await page.evaluate((theme) => {
          if (document.documentElement.dataset.theme !== theme)
            document.getElementById('theme').click();
        }, theme);
        await page.locator('#keySphere').press('Enter');
        const view = page.locator('.sphereview:visible');
        await view.waitFor();
        for (const label of ['Save sphere', 'Save 360°']) {
          const button = view.getByRole('button', {
            name: new RegExp(`^${label}:`),
          });
          assert.equal(await button.innerText(), label);
        }
        await page.addScriptTag({ content: axe.source });
        const violations = await page.evaluate(async () =>
          (await window.axe.run('.sphereview')).violations.map((v) => v.id),
        );
        assert.deepEqual(violations, []);
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        );
      },
    ]),
  ),

  ...[false, true].map((paint) => [
    `Q959: strip checkbox ${paint ? 'saves paint to IndexedDB' : 'keeps strips in memory only'}`,
    async (page) => {
      const connect = await openApp(page, false, true, 'strip-persistence');
      // Real scanner and storage, with only fake-motor waits shortened.
      await page.route('**/strips.js', async (route) => {
        const source = await readFile(
          new URL('../web/strips.js', import.meta.url),
          'utf8',
        );
        assert.ok(source.includes('STRIP_WAIT_MS = 1100'));
        assert.ok(source.includes('await sleep(1200)'));
        await route.fulfill({
          contentType: 'text/javascript',
          body: source
            .replace('STRIP_WAIT_MS = 1100', 'STRIP_WAIT_MS = 0')
            .replace('await sleep(1200)', 'await sleep(0)'),
        });
      });
      await connect('A');
      await aimReady(page);
      await page.waitForFunction(() => globalThis.probe.snapshotResponses > 0);
      await page.evaluate(async () => {
        // Finish the initial snapshot before measuring the scan's changes.
        await new Promise((resolve) => setTimeout(resolve, 100));
        await globalThis.testSaveSphere();
        const nativeFetch = window.fetch;
        const source = document.createElement('canvas');
        source.width = 320;
        source.height = 90;
        const g = source.getContext('2d');
        const pixels = g.createImageData(320, 90);
        let seed = 29;
        for (let i = 0; i < pixels.data.length; i += 4) {
          seed = (seed * 16807) % 2147483647;
          pixels.data[i] = seed % 256;
          pixels.data[i + 1] = 60 + (seed % 140);
          pixels.data[i + 2] = 220;
          pixels.data[i + 3] = 255;
        }
        g.putImageData(pixels, 0, 0);
        const frame = document.createElement('canvas');
        frame.width = 160;
        frame.height = 90;
        let x = 24;
        window.fetch = async (url, options) => {
          if (url.includes('/api/move')) {
            const { dx } = JSON.parse(options.body);
            x = Math.max(0, Math.min(64, x + Math.sign(dx) * 8));
          }
          if (url.includes('/api/snapshot.jpg?profile=')) {
            frame
              .getContext('2d')
              .drawImage(source, x, 0, 160, 90, 0, 0, 160, 90);
            const blob = await new Promise((resolve) => frame.toBlob(resolve));
            return new Response(blob);
          }
          return nativeFetch(url, options);
        };
        globalThis.stripRecord = async () => {
          const db = await new Promise((resolve, reject) => {
            const r = indexedDB.open('ghostjack-sphere', 1);
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
          });
          const record = await new Promise((resolve, reject) => {
            const r = db
              .transaction('spheres')
              .objectStore('spheres')
              .get('gm-sphere:' + location.origin + '/A');
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
          });
          db.close();
          const digest = async (bytes) => [
            ...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
          ];
          return {
            ages: await digest(
              new TextEncoder().encode(JSON.stringify(record.ages)),
            ),
            bytes: await digest(await record.blob.arrayBuffer()),
          };
        };
        await globalThis.testOpenStrips();
      });
      const before = await page.evaluate(() => globalThis.stripRecord());
      const paintedBefore = await page.evaluate(() =>
        globalThis.gjSpherePainted(),
      );
      await page
        .getByLabel('Paint and save the sphere in this browser', {
          exact: true,
        })
        .setChecked(paint);
      await page.getByRole('button', { name: /Start the strip scan/ }).click();
      await page.waitForFunction(
        () =>
          document.querySelector('.stripnote').textContent ===
          'Strip scan done.',
      );
      assert.ok(await page.evaluate(() => globalThis.gjStrip()?.width > 0));
      const paintedAfter = await page.evaluate(() =>
        globalThis.gjSpherePainted(),
      );
      assert.equal(paintedAfter > paintedBefore, paint);
      // Cross the real keeper's quiet autosave interval, then read real IndexedDB.
      await page.clock.runFor(4500);
      let after;
      for (let i = 0; i < 100; i++) {
        after = await page.evaluate(() => globalThis.stripRecord());
        if (
          !paint ||
          JSON.stringify(after.bytes) !== JSON.stringify(before.bytes)
        )
          break;
        await page.waitForTimeout(50);
      }
      if (paint) {
        // Fast synthetic captures can share the same second-resolution cell age.
        assert.notDeepEqual(
          after.bytes,
          before.bytes,
          'strip paint changes durable image pixels',
        );
      } else assert.deepEqual(after, before);
      // Load into a separate sphere to verify the durable record is usable.
      assert.equal(
        await page.evaluate(async () => {
          const { createSphere, keep } = await import('/sphere.js');
          const restored = createSphere();
          await keep(restored).use('gm-sphere:' + location.origin + '/A');
          return restored.ages.every(
            (age, i) => age === globalThis.testSphere().ages[i],
          );
        }),
        true,
      );
    },
    30000,
  ]),
  [
    'Q967: O closes sphere and its open strip child, then reopens without the child',
    async (page) => {
      const connect = await openApp(page, false, false, 'strip');
      await connect('A');
      await aimReady(page);
      await page.locator('#keySphere').click();
      await page.locator('.sphereview').waitFor({ state: 'visible' });
      await page
        .locator('.spherebar button')
        .filter({ hasText: 'Strip scan' })
        .click();
      await page.locator('.stripview').waitFor({ state: 'visible' });
      assert.equal(
        await page.evaluate(() => document.activeElement.className),
        'stripview',
      );
      await page.keyboard.press('o');
      assert.equal(await page.locator('.sphereview').isHidden(), true);
      assert.equal(await page.locator('.stripview').isHidden(), true);
      assert.equal(
        await page.locator('#keySphere').getAttribute('aria-pressed'),
        'false',
      );
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        'keySphere',
      );
      await page.keyboard.press('o');
      await page.locator('.sphereview').waitFor({ state: 'visible' });
      assert.equal(await page.locator('.stripview').isHidden(), true);
      assert.equal(
        await page.locator('#keySphere').getAttribute('aria-pressed'),
        'true',
      );
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.sphereview').isHidden(), true);
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        'keySphere',
      );
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
    },
  ],
  [
    'Q968: strip controls pass axe at desktop and phone widths',
    async (page) => {
      const connect = await openApp(page, false, false, 'strip');
      await connect('A');
      await aimReady(page);
      await page.evaluate(() => globalThis.testOpenStrips());
      await page.addScriptTag({ content: axe.source });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const theme of ['dark', 'light']) {
          await page.evaluate((value) => {
            document.documentElement.dataset.theme = value;
          }, theme);
          const violations = await page.evaluate(async () =>
            (await globalThis.axe.run('.stripview')).violations.map(
              (v) => v.id,
            ),
          );
          assert.deepEqual(violations, [], `${width} ${theme}`);
          assert.equal(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            true,
          );
        }
      }
    },
  ],
  [
    'Q960: dragging the strip viewer leaves snapshot zoom unchanged',
    async (page) => {
      const connect = await openApp(page, false, false, 'strip');
      await connect('A');
      await aimReady(page);
      await page.waitForFunction(() => globalThis.probe.snapshotResponses > 0);
      await page.evaluate(() => globalThis.testOpenStrips());
      const before = await page.evaluate(() => globalThis.probe.snapshots);
      const zoom = await page.locator('#zoom').inputValue();
      const box = await page.locator('.stripcanvas').boundingBox();
      await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.4);
      await page.mouse.down();
      await page.mouse.move(
        box.x + box.width * 0.55,
        box.y + box.height * 0.52,
        { steps: 4 },
      );
      await page.mouse.up();
      await page.waitForTimeout(500);
      assert.equal(await page.locator('#zoom').inputValue(), zoom);
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshots),
        before,
      );
    },
  ],
  [
    'Q954: strip viewer navigation sends no motor moves',
    async (page) => {
      const connect = await openApp(page, false, false, 'strip');
      await connect('A');
      await aimReady(page);
      await page.evaluate(() => globalThis.testOpenStrips());
      await page.locator('.stripview').focus();
      for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'])
        await page.keyboard.press(key);
      await page.waitForTimeout(1200);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
    },
  ],
  ...['Stop', 'disconnect'].map((ending) => [
    `Q953: ${ending} cancels a strip move after a 429`,
    async (page) => {
      const connect = await openApp(page, false, false, 'strip');
      await connect('A');
      await aimReady(page);
      await page.evaluate(async () => {
        globalThis.probe.moveStatus = 429;
        await globalThis.testOpenStrips();
        document.querySelector('.stripbar button').click();
      });
      await page.waitForFunction(() => globalThis.probe.moves === 1);
      if (ending === 'Stop')
        await page.evaluate(() =>
          document.querySelector('.stripbar button').click(),
        );
      else
        await page.evaluate(() => document.getElementById('jackOut').click());
      await page.waitForTimeout(1800);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 1);
    },
  ]),
  ...['strip first', 'Find first'].map((order) => [
    `Q955: ${order} owns the camera`,
    async (page) => {
      const connect = await openApp(page, false, false, 'strip');
      await connect('A');
      await aimReady(page);
      await page.evaluate(async (order) => {
        globalThis.probe.stallProfiled = 'headers';
        await globalThis.testOpenStrips();
        if (order === 'strip first')
          document.querySelector('.stripbar button').click();
        else document.getElementById('limitsGo').click();
      }, order);
      await page.waitForFunction(() => globalThis.probe.profiledPending);
      if (order === 'strip first') {
        assert.equal(await page.locator('#limitsGo').isDisabled(), true);
        await page.evaluate(() => document.getElementById('limitsGo').click());
      } else {
        await page.evaluate(() =>
          document.querySelector('.stripbar button').click(),
        );
        assert.equal(
          await page.locator('.stripbar button').first().textContent(),
          'Start',
        );
      }
      assert.equal(
        await page.evaluate(
          () =>
            globalThis.probe.snapshotUrls.filter((s) => s === 'profiled')
              .length,
        ),
        1,
      );
      await page.evaluate(() => document.getElementById('jackOut').click());
    },
  ]),
  [
    'Q958: Stop aborts a stalled strip snapshot',
    async (page) => {
      const connect = await openApp(page, false, false, 'strip');
      await connect('A');
      await aimReady(page);
      await page.evaluate(async () => {
        globalThis.probe.stallProfiled = 'headers';
        await globalThis.testOpenStrips();
        document.querySelector('.stripbar button').click();
      });
      await page.waitForFunction(() => globalThis.probe.profiledPending);
      await page.evaluate(() =>
        document.querySelector('.stripbar button').click(),
      );
      await page.waitForFunction(() => globalThis.probe.profiledAborted);
      await page.waitForFunction(
        () => document.querySelector('.stripbar button').textContent !== 'Stop',
      );
      assert.equal(
        await page.evaluate(
          () =>
            globalThis.probe.snapshotUrls.filter((s) => s === 'profiled')
              .length,
        ),
        1,
      );
    },
  ],
  ...aimReconciliationCases,
  ...['Save sphere', 'Save 360°'].flatMap((label) =>
    ['missing', 'null', 'zero-byte', 'throw', 'wrong-type'].map((result) => [
      `Q850: ${label} recovers from a ${result} JPEG callback`,
      async (page) => {
        // Export a real painted frame from one calibrated bridge.
        await surveyApp(page, { calibrated: true, paused: true });
        await settleFirstSnapshot(page);
        await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
        await page.locator('#keySphere').press('Enter');
        // show() imports the view and then focuses its canvas. Wait until that
        // completes before sending Enter to an export button.
        await page.waitForFunction(
          () =>
            document
              .getElementById('keySphere')
              .getAttribute('aria-pressed') === 'true',
        );
        const errors = [],
          downloads = [];
        page.on('pageerror', (error) => errors.push(error.message));
        page.on('download', (download) =>
          downloads.push(download.suggestedFilename()),
        );
        await page.evaluate((result) => {
          const native = HTMLCanvasElement.prototype.toBlob;
          HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
            HTMLCanvasElement.prototype.toBlob = native;
            globalThis.probe.exportStarted = true;
            if (result === 'throw')
              throw new Error('synthetic encoder failure');
            if (result === 'missing') {
              native.call(
                this,
                (blob) =>
                  (globalThis.probe.releaseExport = () => callback(blob)),
                ...args,
              );
              return;
            }
            queueMicrotask(() =>
              callback(
                result === 'null'
                  ? null
                  : new Blob(result === 'zero-byte' ? [] : ['wrong format'], {
                      type:
                        result === 'wrong-type' ? 'image/png' : 'image/jpeg',
                    }),
              ),
            );
          };
        }, result);
        const button = page
          .locator('.spherebar button')
          .filter({ hasText: label });
        await button.press('Enter');
        await page.waitForFunction(() => globalThis.probe.exportStarted, null, {
          polling: 10,
        });
        if (result === 'missing') {
          await page.clock.fastForward(29999);
          assert.equal(
            await page
              .locator('.spherenote')
              .filter({ hasText: /could not save/i })
              .count(),
            0,
          );
          await page.clock.fastForward(2);
        }
        await page
          .locator('.spherenote')
          .filter({ hasText: /could not save.*try again/i })
          .waitFor();
        if (result === 'missing') {
          await page.waitForFunction(
            () => !!globalThis.probe.releaseExport,
            null,
            {
              polling: 10,
            },
          );
          await page.evaluate(() => globalThis.probe.releaseExport());
        }
        assert.deepEqual(downloads, []);
        assert.deepEqual(errors, []);
        const downloading = page.waitForEvent('download');
        await button.press('Enter');
        const download = await downloading;
        const jpeg = await readFile(await download.path());
        assert.deepEqual([...jpeg.subarray(0, 3)], [255, 216, 255]);
        assert.match(
          download.suggestedFilename(),
          label === 'Save sphere'
            ? /panorama-.*\.jpg$/
            : /panorama-.*-360\.jpg$/,
        );
        assert.equal(downloads.length, 1);
        assert.deepEqual(errors, []);
      },
    ]),
  ),
  ...[
    ['Save sphere', 'null'],
    ['Save 360°', 'zero-byte'],
  ].map(([label, result]) => [
    `Q846: ${label} reports a ${result} JPEG without starting a download`,
    async (page) => {
      await page.setViewportSize({ width: 320, height: 800 });
      const connect = await openApp(page, false);
      await connect('A');
      await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
      await page.locator('#keySphere').click();
      await page.waitForFunction(
        () =>
          document.getElementById('keySphere').getAttribute('aria-pressed') ===
          'true',
      );
      await page.context().setOffline(true);
      const errors = [],
        downloads = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('download', (download) =>
        downloads.push(download.suggestedFilename()),
      );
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
      }, result);
      const button = page
        .locator('.spherebar button')
        .filter({ hasText: label });
      if (label === 'Save sphere') await button.press('Enter');
      else await button.click();
      await page
        .locator('.spherenote')
        .filter({ hasText: /could not save/i })
        .waitFor();
      assert.deepEqual(downloads, []);
      assert.deepEqual(errors, []);
    },
  ]),
  [
    'Q1157(c)/Q1111: the SPH sphere button passes axe with the survey grid open',
    async (page) => {
      await surveyApp(page, { shots: nineShots(0) });
      await settleFirstSnapshot(page);
      await page.locator('#keyAll').click();
      await statusIs(page, /^All shots taken/);
      assert.equal(await page.locator('#grid').isVisible(), true);
      await page.evaluate(() =>
        document.querySelector('input[name="keylabel"][value="names"]').click(),
      );
      await page.addScriptTag({ content: axe.source });
      for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        for (const theme of ['dark', 'light']) {
          const result = await page.evaluate(async (theme) => {
            if (document.documentElement.dataset.theme !== theme)
              document.getElementById('theme').click();
            const { violations, passes } = await window.axe.run('#keySphere', {
              runOnly: {
                type: 'tag',
                values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
              },
            });
            return {
              violations: violations.map(({ id }) => id),
              labelPassed: passes.some(
                ({ id }) => id === 'label-content-name-mismatch',
              ),
              fits: document.documentElement.scrollWidth <= innerWidth,
            };
          }, theme);
          assert.deepEqual(
            result,
            { violations: [], labelPassed: true, fits: true },
            `${width}px ${theme}`,
          );
        }
      }
    },
  ],
  ...[1440, 390, 320].flatMap((width) =>
    ['dark', 'light'].map((theme) => [
      `Q832/Q839/Q878: keypad accessible names include their visible labels at ${width}px in ${theme}`,
      async (page) => {
        await page.setViewportSize({ width, height: 900 });
        const connect = await openApp(page, false, false);
        await page.evaluate(() => {
          globalThis.probe.shots = [{ name: 'Kitchen', pan: 30, tilt: 0 }];
        });
        await connect('A');
        await page.waitForFunction(
          () => !document.getElementById('keySet').disabled,
        );
        await page.evaluate((theme) => {
          if (document.documentElement.dataset.theme !== theme)
            document.getElementById('theme').click();
        }, theme);
        const button = page.locator('#keySphere');
        assert.equal(await button.isVisible(), true);
        await page.addScriptTag({ content: axe.source });
        const keys = page.locator('#keys');
        for (const mode of ['numbers', 'names', 'pics']) {
          await page.evaluate((mode) => {
            document
              .querySelector(`input[name="keylabel"][value="${mode}"]`)
              .click();
          }, mode);
          const visibleLabel = (await button.innerText())
            .replace(/\s+/g, ' ')
            .trim();
          assert.equal(visibleLabel, mode === 'names' ? 'SPH sphere' : 'SPH');
          // A role locator computes the accessible name, including any ARIA
          // references; checking aria-label alone would miss a broken override.
          // SET and ALL take their names from their contents, so axe skips them
          // unless an ARIA override is present. Check their computed names too.
          // Each read returns the ids of every match, so one round trip proves
          // both the match count and the element, and the independent reads
          // run together instead of one after another (Q1242).
          const named = [
            [
              'keySphere',
              page.getByRole('button', {
                name: new RegExp(
                  `^${visibleLabel}\\b.*the room as a photo sphere, painted from every picture\\. Key O$`,
                ),
              }),
            ],
            [
              'keySet',
              keys.getByRole('button', {
                name: mode === 'names' ? 'SET save' : 'SET',
                exact: true,
              }),
            ],
            [
              'keyAll',
              keys.getByRole('button', {
                name: mode === 'names' ? 'ALL grid' : 'ALL',
                exact: true,
              }),
            ],
          ];
          const namedIds = await Promise.all(
            named.map(([, control]) =>
              control.evaluateAll((els) => els.map((el) => el.id)),
            ),
          );
          named.forEach(([id], i) =>
            assert.deepEqual(namedIds[i], [id], `${id} by its computed name`),
          );
          for (const setting of [false, true]) {
            // Text content survives aria-hidden or role changes, so find each
            // slot through the accessibility tree by its computed role and
            // name, and check that the match is the right slot (Q1224).
            const __t0 = performance.now();
            const slotNames = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => {
              const what = n === 1 ? 'Kitchen' : 'center (empty)';
              const caption = setting
                ? 'save here'
                : n === 1
                  ? 'Kitchen'
                  : 'center';
              const action = setting
                ? `save this view as shot ${n} (${what})`
                : `go to shot ${n}${n === 1 ? '' : ' (empty)'}`;
              return `${n} ${caption}: ${action}`;
            });
            const [caption, ...slotMatches] = await Promise.all([
              keys.locator('[data-slot="1"] span').textContent(),
              ...slotNames.map((name) =>
                keys
                  .getByRole('button', { name, exact: true })
                  .evaluateAll((els) => els.map((el) => el.dataset.slot)),
              ),
            ]);
            assert.equal(caption, setting ? 'save here' : 'Kitchen');
            slotNames.forEach((name, i) =>
              assert.deepEqual(
                slotMatches[i],
                [String(i + 1)],
                `slot ${i + 1} must be one button named "${name}" in the accessibility tree (SET ${setting ? 'on' : 'off'})`,
              ),
            );
            console.log(
              `PHASE slots ${mode} ${setting} ${(performance.now() - __t0).toFixed(0)}ms`,
            );
            const result = await page.evaluate(async () => {
              const { violations, passes, incomplete } = await window.axe.run(
                '#keys',
                { runOnly: ['label-content-name-mismatch'] },
              );
              return {
                violations: violations.flatMap((rule) =>
                  rule.nodes.map((node) => node.target),
                ),
                incomplete: incomplete.length,
                passedSphere: passes.some((rule) =>
                  rule.nodes.some((node) => node.target.includes('#keySphere')),
                ),
              };
            });
            assert.deepEqual(
              result,
              { violations: [], incomplete: 0, passedSphere: true },
              `Key labels in ${mode} mode with SET ${setting ? 'on' : 'off'}`,
            );
            // Toggle back to recall after the save-mode check.
            await page.locator('#keySet').click();
          }
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= window.innerWidth,
            ),
            'the page must not scroll horizontally',
          );
        }
        // Negative control: the batched role read must lose a slot that is
        // hidden from the accessibility tree, though its text is unchanged.
        await page.evaluate(() =>
          document
            .querySelector('#keys [data-slot="2"]')
            .setAttribute('aria-hidden', 'true'),
        );
        assert.deepEqual(
          await keys
            .getByRole('button', {
              name: '2 center: go to shot 2 (empty)',
              exact: true,
            })
            .evaluateAll((els) => els.map((el) => el.dataset.slot)),
          [],
          'an aria-hidden slot must not be found by role',
        );
      },
    ]),
  ),
  ...['page reload', 'form reconnect', 'stale shared pose'].map((scenario) => [
    `Q826: ${scenario} before the remote write restores the acknowledged nudge`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        document.getElementById('token').value = 'test';
        globalThis.probe.aimResponses = { A: { updated: 0 } };
      });
      await connect('A');
      await aimReady(page);
      await nudgeRight(page);
      assert.match(
        await page.locator('#pose').textContent(),
        /^Pan \+10 · Tilt 0 /,
      );
      assert.equal((await cachedAim(page, 'A'))?.pan, 10);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
      const posts = [];
      if (scenario === 'page reload') {
        // Navigation drops the in-page fetch double along with the old timer.
        await page.route('**/A/api/**', async (route) => {
          const req = route.request();
          if (req.url().endsWith('/aim') && req.method() === 'POST')
            posts.push(['A', req.postDataJSON()]);
          const resource = new URL(req.url()).pathname.split('/').pop();
          const json = {
            status: cameraStatus,
            aim: { updated: 0 },
            shots: [],
            voices: [],
          }[resource] ?? { ok: true };
          await route.fulfill({ json });
        });
        await page.reload();
      } else {
        if (scenario === 'stale shared pose')
          await page.evaluate(
            () => (globalThis.probe.aimResponses.A = { pan: 0, tilt: 0 }),
          );
        await connect('A');
      }
      await aimReady(page);
      assert.match(
        await page.locator('#pose').textContent(),
        /^Pan \+10 · Tilt 0 /,
      );
      const posted =
        scenario === 'page reload'
          ? page.waitForResponse(
              (r) =>
                r.url().endsWith('/A/api/aim') &&
                r.request().method() === 'POST',
            )
          : null;
      await page.clock.runFor(1200);
      if (posted) await posted;
      assert.deepEqual(
        posted ? posts : await page.evaluate(() => globalThis.probe.aimPosts),
        [['A', { pan: 10, tilt: 0 }]],
      );
      assert.equal((await cachedAim(page, 'A')).pan, 10);
      if (scenario === 'stale shared pose') {
        // Once the write succeeds, another browser can supply a newer pose.
        await page.evaluate(() => {
          globalThis.probe.aimResponses.A = { pan: 23, tilt: 4 };
        });
        await connect('A');
        await aimReady(page);
        assert.match(
          await page.locator('#pose').textContent(),
          /^Pan \+23 · Tilt \+4 /,
        );
      }
    },
  ]),
  [
    'Q828: a late nudge belongs to A while B displays and saves its own pose',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate((b) => {
        globalThis.probe.aimResponses = { A: { updated: 0 }, B: b };
        globalThis.probe.holdMove = true;
      }, measuredAim);
      await connect('A');
      await aimReady(page);
      await nudgeRight(page);
      await page.waitForFunction(() => globalThis.probe.resumeMove);
      await connect('B');
      await aimReady(page);
      // Consume B's initial snapshot so an extra refresh from A is observable.
      await page.clock.runFor(300);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['B'],
      );
      await page.evaluate(() => globalThis.probe.resumeMove());
      await page.clock.runFor(2400);
      assert.match(
        await page.locator('#pose').textContent(),
        /^Pan -7 · Tilt -2 /,
      );
      assert.deepEqual(
        await page.evaluate(() => ({
          moves: globalThis.probe.moveRequests,
          posts: globalThis.probe.aimPosts,
          snapshots: globalThis.probe.snapshotBridges,
        })),
        {
          moves: [['A', { dx: 10, dy: 0, speed: 100, trackAim: true }]],
          posts: [],
          snapshots: ['B'],
        },
      );
      assert.equal((await cachedAim(page, 'A')).pan, 10);
      await connect('A');
      await aimReady(page);
      assert.match(
        await page.locator('#pose').textContent(),
        /^Pan \+10 · Tilt 0 /,
      );
    },
  ],
  [
    "Q828: A's delayed wall check never samples B's live frame",
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      await page.evaluate(() => {
        const video = document.getElementById('video');
        Object.defineProperties(video, {
          readyState: { value: 2 },
          src: { set() {} },
        });
        video.play = () => new Promise(() => {});
        video.load = () => {};
        const draw = CanvasRenderingContext2D.prototype.drawImage;
        globalThis.probe.liveReads = 0;
        CanvasRenderingContext2D.prototype.drawImage = function (src, ...args) {
          if (src !== video) return draw.call(this, src, ...args);
          globalThis.probe.liveReads++;
          this.fillStyle = 'white';
          this.fillRect(0, 0, this.canvas.width / 2, this.canvas.height);
        };
        document.getElementById('live').click();
      });
      await nudgeRight(page);
      assert.equal(await page.evaluate(() => globalThis.probe.liveReads), 1);
      await connect('B');
      await aimReady(page);
      await page.locator('#live').evaluate((b) => b.click());
      await page.clock.runFor(2300);
      assert.equal(await page.evaluate(() => globalThis.probe.liveReads), 1);
    },
  ],
  [
    'Q829/Q1164: an empty browser reads and caches a pose-only bridge record',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        globalThis.probe.aimResponses = {
          B: { pan: 31, tilt: -8, updated: 123 },
        };
      });
      await connect('B');
      await aimReady(page);
      assert.match(
        await page.locator('#pose').textContent(),
        /^Pan \+31 · Tilt -8 /,
      );
      assert.equal(await page.locator('#range').isHidden(), true);
      await page.clock.runFor(1000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
      assert.equal((await cachedAim(page, 'B')).pan, 31);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
    },
  ],
  ...[false, true].flatMap((partialBody) => [
    [
      `Q863/Q1139: saved-shot ${partialBody ? 'body' : 'headers'} deadline closes HTTP and retries`,
      async (page) => {
        await withStalledShots(
          page,
          partialBody,
          async ({ fixture, waitForShot, read }) => {
            // Recovery must reuse this connection: no new handshake (Q1207).
            const handshakes = () =>
              page.evaluate(() => globalThis.probe.handshakes);
            const initial = await handshakes();
            assert.deepEqual(initial, ['A']);
            await page.clock.runFor(4999);
            assert.equal(read.closed, false);
            assert.equal(fixture.reads.length, 1);
            await page.clock.runFor(1);
            await assertShotReadClosed(read);
            await page.waitForFunction(
              () => !document.getElementById('shotsLoadStatus').hidden,
            );
            assert.match(
              await page.locator('#shotsLoadStatus').textContent(),
              /Retrying in 1 second/,
            );
            assert.equal(await page.locator('#keySet').isDisabled(), true);
            await page.clock.runFor(999);
            assert.equal(fixture.reads.length, 1);
            const second = await waitForShot(() => page.clock.runFor(1));
            await page.clock.runFor(5000);
            await assertShotReadClosed(second);
            await page.waitForFunction(() =>
              document
                .getElementById('shotsLoadStatus')
                .textContent.includes('Retrying in 2 seconds'),
            );
            await page.clock.runFor(1999);
            assert.equal(fixture.reads.length, 2);
            fixture.recover = true;
            await page.clock.runFor(1);
            await page.waitForFunction(
              () => !document.getElementById('keySet').disabled,
            );
            assert.deepEqual(
              await page.evaluate(() => globalThis.probe.shotReads),
              ['A', 'A', 'A'],
            );
            assert.equal(
              await page.locator('#shotsLoadStatus').isHidden(),
              true,
            );
            assert.match(
              await page
                .locator('#keys [data-slot="1"]')
                .getAttribute('aria-label'),
              /Recovered shot/,
            );
            assert.equal(
              await page.locator('#uplinkState').textContent(),
              'Jacked in',
              'the same connection recovers without reloading or reconnecting',
            );
            assert.deepEqual(
              await handshakes(),
              initial,
              'recovery opened no new connection',
            );
          },
        );
      },
    ],
    ...['jackOut', 'forgetIce', 'reconnect', 'switch'].map((action) => [
      `Q863: ${action} closes stalled saved-shot HTTP ${partialBody ? 'body' : 'headers'}`,
      async (page) => {
        await withStalledShots(
          page,
          partialBody,
          async ({ connect, fixture, waitForShot, read }) => {
            // No clock advance: connection teardown must abort immediately.
            let second;
            if (action === 'reconnect' || action === 'switch') {
              if (action === 'reconnect')
                second = await waitForShot(() => connect('A'));
              else await connect('B');
              await aimReady(page);
            } else {
              await page.evaluate(
                (id) => document.getElementById(id).click(),
                action,
              );
            }
            await assertShotReadClosed(read);
            if (second) {
              assert.equal(second.closed, false);
              await page.evaluate(() =>
                document.getElementById('jackOut').click(),
              );
              await assertShotReadClosed(second);
            }
            await page.clock.runFor(121000);
            assert.equal(fixture.reads.length, action === 'reconnect' ? 2 : 1);
            assert.equal(
              await page.locator('#shotsLoadStatus').isHidden(),
              true,
            );
            if (action === 'switch')
              assert.equal(await page.locator('#keySet').isEnabled(), true);
          },
        );
      },
    ]),
  ]),
  [
    'Q863/Q1082: a missing initial saved-shot request fails and releases its listener',
    async (page) => {
      await assert.rejects(
        withStalledShots(
          page,
          false,
          () => assert.fail('unexpected saved-shot read'),
          (route) => route.abort(),
        ),
        { name: 'AbortError' },
      );
      const port = Number(new URL(page.url()).port);
      const probe = createServer();
      try {
        probe.listen(port, '127.0.0.1');
        await once(probe, 'listening');
      } finally {
        await new Promise((resolve) => probe.close(resolve));
      }
    },
  ],
  ...[503, 200].map((status) => [
    `Q863/Q1080: Jack out cancels reads while recording stop returns ${status} after reconnect`,
    async (page) => {
      await withStalledShots(page, true, async ({ read, connect, fixture }) => {
        await page.evaluate(() => {
          const fetch = window.fetch;
          const calls = (globalThis.probe.recordCalls = []);
          window.fetch = async (url, opts) => {
            const { pathname } = new URL(url);
            if (!pathname.includes('/api/record')) return fetch(url, opts);
            calls.push([
              pathname,
              opts.method ?? 'GET',
              opts.headers.Authorization,
            ]);
            if (pathname.endsWith('/start'))
              return Response.json({ id: 'aa0000000001', max: 600 });
            if (pathname.endsWith('/stop')) {
              const status = await new Promise(
                (resolve) => (globalThis.probe.finishStop = resolve),
              );
              const response = Response.json(
                status === 200
                  ? { capped: false }
                  : { error: 'old stop failed' },
                { status },
              );
              const json = response.json.bind(response);
              response.json = async () => {
                const result = await json();
                globalThis.probe.stopRead = true;
                return result;
              };
              return response;
            }
            return new Response('synthetic clip');
          };
          document.getElementById('rec').click();
        });
        await page.waitForFunction(
          () => document.getElementById('rec').textContent === 'Stop REC',
        );
        await page.evaluate(() => document.getElementById('jackOut').click());
        await assertShotReadClosed(read);
        assert.equal(
          await page.locator('#uplinkState').textContent(),
          'Flatline',
        );
        await page.clock.runFor(6000);
        assert.equal(fixture.reads.length, 1);
        await page.evaluate(() => {
          globalThis.probe.nativeShots = {};
          document.getElementById('token').value = 'second-session';
        });
        await connect(status === 503 ? 'A' : 'B');
        await page.waitForFunction(
          () => !document.getElementById('keySet').disabled,
        );
        const message = await page.locator('#status').textContent();
        await page.evaluate(
          (status) => globalThis.probe.finishStop(status),
          status,
        );
        await page.waitForFunction(() => globalThis.probe.stopRead);
        if (status === 200) {
          await page.waitForFunction(
            () =>
              globalThis.probe.recordCalls.length === 4 &&
              document.querySelector('#tapeList video'),
          );
          assert.deepEqual(
            await page.evaluate(() => globalThis.probe.recordCalls.slice(2)),
            [
              ['/A/api/record/aa0000000001', 'GET', 'Bearer first-session'],
              ['/A/api/record/aa0000000001', 'DELETE', 'Bearer first-session'],
            ],
          );
        }
        assert.equal(await page.locator('#status').textContent(), message);
        assert.equal(
          await page.locator('#uplinkState').textContent(),
          'Jacked in',
        );
        assert.ok(await page.locator('#keySet').isEnabled());
      });
    },
  ]),
  ...[1440, 390].flatMap((width) =>
    ['dark', 'light'].map((theme) => [
      `Q866: 401 stops saved-shot retries and requests Uplink authentication at ${width}px in ${theme}`,
      async (page) => {
        await page.setViewportSize({ width, height: 900 });
        const connect = await openApp(page, false, false);
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
        await page.evaluate((theme) => {
          globalThis.probe.auth = [];
          document.getElementById('token').value = 'expired-test-token';
          if (document.documentElement.dataset.theme !== theme)
            document.getElementById('theme').click();
        }, theme);
        await connect('A');
        await page.waitForFunction(() =>
          document
            .getElementById('status')
            .textContent.includes('Reauthenticate'),
        );
        const status = page.locator('#status');
        assert.match(await status.textContent(), /reauthenticate.*Uplink/i);
        assert.equal(
          await page.locator('#uplinkState').textContent(),
          'Flatline',
        );
        assert.ok(await page.locator('#keySet').isDisabled());
        assert.ok(await page.locator('#shot').isDisabled());
        const requests = await page.evaluate(() => globalThis.probe.auth);
        assert.deepEqual(
          requests.filter((r) => r.resource === 'shots'),
          [
            {
              resource: 'shots',
              bearer: 'Bearer expired-test-token',
              allowed: false,
            },
          ],
        );
        await page.clock.runFor(121000);
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.auth),
          requests,
        );
        assert.ok(await status.isVisible());
        await page.clock.resume();
        await page.addScriptTag({ content: axe.source });
        const violations = await page.evaluate(async () =>
          (
            await window.axe.run({
              runOnly: {
                type: 'tag',
                values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
              },
            })
          ).violations.map(({ id }) => id),
        );
        assert.deepEqual(violations, []);
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        );
        // The stale credential still fails after an explicit form submission.
        await connect('A');
        await page.waitForFunction(() =>
          document.getElementById('status').textContent.includes('Wrong token'),
        );
        assert.ok(await page.locator('#keySet').isDisabled());
        assert.equal(
          await page.locator('#uplinkState').textContent(),
          'Flatline',
        );
        await page.evaluate(() => {
          document.getElementById('token').value = 'replacement-test-token';
        });
        await connect('A');
        await page.waitForFunction(
          () => !document.getElementById('keySet').disabled,
        );
        assert.equal(
          await page.locator('#uplinkState').textContent(),
          'Jacked in',
        );
        const auth = await page.evaluate(() => globalThis.probe.auth);
        assert.deepEqual(
          auth.filter((r) => r.resource === 'status').map((r) => r.allowed),
          [true, false, true],
        );
        assert.deepEqual(auth.filter((r) => r.resource === 'shots').slice(1), [
          {
            resource: 'shots',
            bearer: 'Bearer replacement-test-token',
            allowed: true,
          },
        ]);
      },
    ]),
  ),
  [
    'Q866: 503 saved-shot retries retain exponential backoff and the 30-second cap',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        globalThis.probe.shotFailure = 'http';
      });
      await connect('A');
      await aimReady(page);
      await page.waitForFunction(
        () => !document.getElementById('shotsLoadStatus').hidden,
      );
      let count = 1;
      for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
        assert.match(
          await page.locator('#shotsLoadStatus').textContent(),
          new RegExp(`Retrying in ${delay / 1000} second`),
        );
        await page.clock.runFor(delay - 1);
        assert.equal(
          await page.evaluate(() => globalThis.probe.shotReads.length),
          count,
        );
        await page.clock.runFor(1);
        count++;
        assert.equal(
          await page.evaluate(() => globalThis.probe.shotReads.length),
          count,
        );
      }
      assert.equal(await page.locator('#keySet').isDisabled(), true);
    },
  ],
  [
    'Q865: a ten-slot response keeps edits disabled until a valid list loads',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        globalThis.probe.shots = Array.from({ length: 10 }, (_, i) => ({
          name: `Shot ${i + 1}`,
          pan: i,
          tilt: 0,
        }));
      });
      await connect('A');
      await aimReady(page);
      assert.ok(await page.locator('#keySet').isDisabled());
      assert.equal(await page.locator('#keys [data-slot]:disabled').count(), 9);
      const status = page.locator('#shotsLoadStatus');
      assert.ok(await status.isVisible());
      assert.match(await status.textContent(), /shots\.json/);
      await page.evaluate(() => {
        globalThis.probe.shots = [];
      });
      await page.clock.runFor(1000);
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      assert.ok(await status.isHidden());
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.shotPosts),
        [],
      );
    },
  ],
  [
    'Q1083: damaged responses from an older bridge keep all shot edits gated',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        const list = Array(10000).fill(null);
        list[0] = { name: 'x'.repeat(64000), pan: 0, tilt: 0 };
        list[1] = {};
        globalThis.probe.shots = list;
      });
      await connect('A');
      await aimReady(page);
      for (const next of [
        [{}],
        [{ name: 'Invalid pose', pan: 10001, tilt: 0 }],
        [],
      ]) {
        await page.waitForFunction(
          () => !document.getElementById('shotsLoadStatus').hidden,
        );
        assert.ok(await page.locator('#keySet').isDisabled());
        assert.equal(
          await page.locator('#keys [data-slot]:disabled').count(),
          9,
        );
        assert.ok((await page.locator('#keys').textContent()).length < 1000);
        await page.evaluate((next) => (globalThis.probe.shots = next), next);
        const reads = await page.evaluate(
          () => globalThis.probe.shotReads.length,
        );
        await page.clock.runFor(1000 * 2 ** (reads - 1));
        await page.waitForFunction(
          (before) => globalThis.probe.shotReads.length > before,
          reads,
        );
      }
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      assert.ok(await page.locator('#shotsLoadStatus').isHidden());
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.shotPosts),
        [],
      );
    },
  ],
  [
    'Q1081: a late unauthorized saved-shot response belongs only to its original session',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        const fetch = window.fetch;
        let first = true;
        window.fetch = async (url, opts) => {
          if (url.endsWith('/api/shots') && first) {
            first = false;
            await new Promise(
              (resolve) => (globalThis.probe.release401 = resolve),
            );
            return Response.json({}, { status: 401 });
          }
          return fetch(url, opts);
        };
      });
      await connect('A');
      await page.waitForFunction(() => !!globalThis.probe.release401);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await page.evaluate(() => globalThis.probe.release401());
      assert.equal(
        await page.locator('#uplinkState').textContent(),
        'Jacked in',
      );
      assert.ok(await page.locator('#keySet').isEnabled());
    },
  ],
  ...['network', 'http', 'json'].map((failure) => [
    `Q797: saved shots recover after a ${failure} load failure`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate((failure) => {
        globalThis.probe.shotFailure = failure;
        globalThis.probe.shots = [{ name: 'Existing shot', pan: 30, tilt: 0 }];
      }, failure);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.waitForFunction(
        () => !document.getElementById('shotsLoadStatus')?.hidden,
      );
      assert.equal(await page.locator('#shotsLoadStatus').isVisible(), true);
      assert.match(
        await page.locator('#shotsLoadStatus').textContent(),
        /Retrying in 1 second/,
      );
      await page.clock.runFor(900);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.shotReads), [
        'A',
      ]);
      await page.evaluate(() => {
        globalThis.probe.shotFailure = null;
      });
      await page.clock.runFor(200);
      await page.waitForFunction(
        () => !document.getElementById('keyAll').disabled,
      );
      assert.equal(await page.locator('#shotsLoadStatus').isHidden(), true);
      assert.equal(await page.locator('#keySet').isEnabled(), true);
      assert.equal(await page.locator('#keys [data-slot]:disabled').count(), 0);
      assert.match(
        await page.locator('#keys [data-slot="1"]').getAttribute('aria-label'),
        /Existing shot/,
      );
      // Saving another slot sends only that slot, preserving the recovered list.
      await setSlot(page, 2, 'New shot');
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 1);
      assert.equal(
        await page.evaluate(() => globalThis.probe.shotLists.A[0].name),
        'Existing shot',
      );
      assert.equal(
        await page.evaluate(() => globalThis.probe.shotPosts[0][2]),
        2,
      );
      await page.evaluate(() => document.getElementById('keyAll').click());
      assert.equal(await page.locator('#grid').isVisible(), true);
    },
  ]),
  ...['jackOut', 'forgetIce', 'reconnect'].map((action) => [
    `Q797: retries back off and stop on ${action}`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        globalThis.probe.shotFailure = 'http';
      });
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.runFor(1100);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.shotReads), [
        'A',
        'A',
      ]);
      assert.match(
        await page.locator('#shotsLoadStatus').textContent(),
        /Retrying in 2 seconds/,
      );
      await page.clock.runFor(1800);
      assert.equal(
        await page.evaluate(() => globalThis.probe.shotReads.length),
        2,
      );
      if (action === 'reconnect') {
        await page.evaluate(() => {
          globalThis.probe.shotFailure = null;
        });
        await connect('B');
        await page.waitForFunction(
          () => !document.getElementById('keyAll').disabled,
        );
      } else
        await page.evaluate(
          (id) => document.getElementById(id).click(),
          action,
        );
      await page.clock.runFor(31000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.shotReads),
        action === 'reconnect' ? ['A', 'A', 'B'] : ['A', 'A'],
      );
      assert.equal(await page.locator('#shotsLoadStatus').isHidden(), true);
    },
  ]),
  ...['jackOut', 'forgetIce'].flatMap((action) =>
    ['pending', 'accepted', 'refused'].map((phase) => [
      `Q798: ${action} settles the saved-shot trip (${phase})`,
      async (page) => {
        await surveyApp(page, {
          shots: nineShots(30).map((shot) => ({ ...shot, tilt: -10 })),
          paused: true,
        });
        await settleFirstSnapshot(page);
        await page.evaluate((phase) => {
          globalThis.probe.holdTravel = phase !== 'accepted';
          if (phase === 'refused') globalThis.probe.travelStatus = 429;
          document.querySelector('#keys [data-slot="1"]').click();
        }, phase);
        await page.waitForFunction(
          () => globalThis.probe.travelRequests.length === 1,
        );
        if (phase === 'accepted')
          await page.waitForFunction(() =>
            /^Pan \+30 /.test(document.getElementById('pose').textContent),
          );
        assert.match(await page.locator('#pose').textContent(), /moving/);
        await page.evaluate(
          (id) => document.getElementById(id).click(),
          action,
        );
        await page.waitForFunction(
          () => document.getElementById('jackOut').disabled,
        );
        assert.doesNotMatch(
          await page.locator('#pose').textContent(),
          /moving/,
        );
        if (phase !== 'accepted')
          await page.evaluate(() => globalThis.probe.resumeTravel());
        await page.clock.runFor(2000);
        const state = await page.evaluate(() => ({
          pose: document.getElementById('pose').textContent,
          pan: localStorage.getItem('gm-pan'),
          tilt: localStorage.getItem('gm-tilt'),
          aim: JSON.parse(
            localStorage.getItem('gm-aim:' + location.origin + '/A'),
          ),
          done: globalThis.probe.done ?? [],
          aimPosts: globalThis.probe.aimPosts,
          snapshots: globalThis.probe.snapshots,
          status: document.getElementById('status').textContent,
        }));
        const pan = phase === 'refused' ? 0 : 30;
        assert.match(state.pose, new RegExp(`^Pan ${pan ? '\\+30' : '0'} `));
        assert.doesNotMatch(state.pose, /moving/);
        assert.equal(Number(state.pan), pan);
        assert.equal(state.aim.pan, pan);
        const tilt = phase === 'refused' ? 0 : -10;
        assert.equal(Number(state.tilt), tilt);
        assert.equal(state.aim.tilt, tilt);
        assert.deepEqual(state.done, []);
        assert.deepEqual(state.aimPosts, []);
        assert.equal(state.snapshots, 1);
        assert.match(
          state.status,
          action === 'jackOut' ? /^Jacked out/ : /^ICE forgotten/,
        );
      },
    ]),
  ),
  [
    "Q785: A's late save rejection leaves B's keys and single-slot POST intact",
    async (page) => {
      const connect = await openApp(page, false, false);
      const original = (name, pan) => ({ name, pan, tilt: 0, crop: null });
      const b = original('B original', 80);
      await page.evaluate(
        (shots) => {
          globalThis.probe.shots = shots;
          globalThis.probe.holdShotPost = 'A';
        },
        { A: [original('A original', 40)], B: [b] },
      );
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await setSlot(page, 1, 'A edited');
      await page.waitForFunction(() => globalThis.probe.finishShotPost);
      await connect('B');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      const key = page.locator('#keys [data-slot="1"]');
      assert.equal(await key.getAttribute('title'), '1: B original');
      await page.evaluate(() => globalThis.probe.finishShotPost(500));
      const title = await key.getAttribute('title');
      await setSlot(page, 2, 'B second');
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 2);
      assert.deepEqual(
        {
          title,
          post: await page.evaluate(() => globalThis.probe.shotPosts[1]),
        },
        {
          title: '1: B original',
          post: ['B', original('B second', 0), 2],
        },
      );
    },
  ],
  [
    'Q791: a shot save the bridge never answers times out and frees later saves',
    async (page) => {
      const connect = await openApp(page, false, false);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await page.evaluate(() => (globalThis.probe.hangShotPost = 'A'));
      await setSlot(page, 1, 'stalled');
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 1);
      await setSlot(page, 2, 'after');
      await page.clock.runFor(4000);
      assert.equal(
        await page.evaluate(() => globalThis.probe.shotPosts.length),
        1,
      );
      await page.clock.runFor(1500);
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 2);
      const state = await page.evaluate(() => ({
        post: globalThis.probe.shotPosts[1],
        title: document.querySelector('#keys [data-slot="1"]').title,
      }));
      // The stalled edit rolled back; the next save carries only its own edit.
      assert.deepEqual(state.post, [
        'A',
        { name: 'after', pan: 0, tilt: 0, crop: null },
        2,
      ]);
      assert.notEqual(state.title, '1: stalled');
      await page.waitForFunction(() =>
        /^Shot 2 saved/.test(document.getElementById('status').textContent),
      );
    },
  ],
  [
    'Q1090 malformed timeout readback holds queued edits until a valid refresh',
    async (page) => {
      const connect = await openApp(page, false, false);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await page.evaluate(() => {
        globalThis.probe.shots = [null, {}];
        globalThis.probe.hangShotPost = 'A';
      });
      await setSlot(page, 1, 'stalled');
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 1);
      await setSlot(page, 3, 'queued');
      await page.clock.runFor(5500);
      await page.waitForFunction(() =>
        /save unconfirmed/.test(document.getElementById('status').textContent),
      );
      assert.equal(
        await page.evaluate(() => globalThis.probe.shotPosts.length),
        1,
      );
      assert.equal(
        await page.locator('#keys [data-slot="2"]').getAttribute('title'),
        '2: center (empty)',
      );
      await page.evaluate(() => {
        globalThis.probe.shots = [null, { name: 'verified', pan: 0, tilt: 0 }];
      });
      await page.clock.runFor(2000);
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 2);
      assert.equal(
        await page.locator('#keys [data-slot="2"]').getAttribute('title'),
        '2: verified',
      );
    },
  ],
  [
    'Q875: a timed-out save the bridge applied ends up shown as saved',
    async (page) => {
      const connect = await openApp(page, false, false);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await page.evaluate(() => {
        globalThis.probe.shots = [];
        globalThis.probe.hangShotPost = 'A';
        globalThis.probe.applyHungShotPost = true;
      });
      await setSlot(page, 1, 'stalled');
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 1);
      await setSlot(page, 2, 'after');
      await page.clock.runFor(5500);
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 2);
      await page.waitForFunction(() =>
        /^Shot 2 saved/.test(document.getElementById('status').textContent),
      );
      const stalled = { name: 'stalled', pan: 0, tilt: 0, crop: null };
      const state = await page.evaluate(() => ({
        abandoned: globalThis.probe.abandoned.length,
        title: document.querySelector('#keys [data-slot="1"]').title,
        bridge: globalThis.probe.shots[0],
      }));
      // The page asked, learned the save happened, and agrees with the bridge.
      assert.deepEqual(state, {
        abandoned: 1,
        title: '1: stalled',
        bridge: stalled,
      });
      // A later edit is built from the reconciled list and keeps slot 1.
      await setSlot(page, 3, 'later');
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 3);
      assert.equal(
        await page.locator('#keys [data-slot="1"]').getAttribute('title'),
        '1: stalled',
      );
    },
  ],
  [
    'Q875: a timed-out save the bridge did not apply is reported from the bridge',
    async (page) => {
      const connect = await openApp(page, false, false);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await page.evaluate(() => {
        // Another screen saved slot 2 meanwhile; the reload shows it too.
        globalThis.probe.shots = [
          null,
          { name: 'elsewhere', pan: 3, tilt: 0, crop: null },
        ];
        globalThis.probe.hangShotPost = 'A';
      });
      await setSlot(page, 1, 'lost');
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 1);
      await page.clock.runFor(5500);
      await page.waitForFunction(() =>
        /^Shot 1 not saved/.test(document.getElementById('status').textContent),
      );
      assert.deepEqual(
        await page.evaluate(() => [
          globalThis.probe.abandoned.length,
          document.querySelector('#keys [data-slot="1"]').title,
          document.querySelector('#keys [data-slot="2"]').title,
        ]),
        [1, '1: center (empty)', '2: elsewhere'],
      );
    },
  ],
  [
    'Q792/Q985: saving a new crop replaces its thumbnail, then a newer matching capture wins',
    async (page) => {
      const shots = nineShots(0);
      shots[0].crop = [0.25, 0.25, 0.5, 0.5];
      await surveyApp(page, { shots, paused: true });
      await settleFirstSnapshot(page);
      await page.waitForFunction(
        () => !document.getElementById('shotSave').disabled,
      );
      await colorSnapshots(page, 'red');
      await page.evaluate(() => document.getElementById('keyAll').click());
      await statusIs(page, /^All shots taken/);
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )?.[1],
      );
      assert.equal((await shotPicRecords(page)).A[1], 'red');
      await page.evaluate(() => document.getElementById('gridClose').click());
      await colorSnapshots(page, 'blue');
      await page.evaluate(() => {
        globalThis.probe.holdSnapshot = true;
        document.getElementById('shot').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
      await setSlot(page, 1, 'mid');
      await page.waitForFunction(() => {
        const raw = globalThis.testStoredPictures(
          'gm-shotpics:' + location.origin + '/A',
        );
        return raw && JSON.parse(raw)[1]?.pose === '0,0,';
      });
      assert.match((await shotPicRecords(page)).A[1], /^[0-3],[0-3],[0-3]$/);
      await page.evaluate(() => globalThis.probe.resumeSnapshot());
      await page.clock.runFor(100);
      // Real time: the thumbnail decode is outside the paused page clock.
      let color;
      for (let i = 0; i < 30 && color !== '0,0,254'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        color = (await shotPicRecords(page)).A[1];
      }
      assert.equal(color, '0,0,254');
    },
  ],
  [
    'Q785: rejecting the older edit preserves the newer edit to the same slot',
    async (page) => {
      const connect = await openApp(page, false, false);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await page.evaluate(() => (globalThis.probe.holdShotPost = 'A'));
      await setSlot(page, 1, 'first');
      await page.waitForFunction(() => globalThis.probe.finishShotPost);
      await setSlot(page, 1, 'second');
      await page.evaluate(() => globalThis.probe.finishShotPost(500));
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 2);
      assert.equal(
        await page.locator('#keys [data-slot="1"]').getAttribute('title'),
        '1: second',
      );
      await setSlot(page, 2, 'third');
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 3);
      assert.equal(
        await page.evaluate(() => globalThis.probe.shotLists.A[0].name),
        'second',
      );
    },
  ],
  [
    "Q786/Q1056: saving before B's first frame cannot use A's displayed photograph",
    async (page) => {
      const connect = await openApp(page, false, false);
      await colorSnapshots(page, 'red');
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shotSave').disabled,
      );
      const snap = page.locator('#snap');
      const a = await snap.getAttribute('src');
      assert.match(a, /^blob:/);
      assert.equal(await stageColor(page), 'red');
      await page.locator('#shotSave').evaluate((button) => button.onclick());
      await colorSnapshots(page, 'blue');
      await page.evaluate(() => (globalThis.probe.holdSnapshot = true));
      await connect('B');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      assert.equal(await snap.getAttribute('src'), null);
      assert.equal(await snap.isHidden(), true);
      assert.equal(await page.locator('#shotSave').isDisabled(), true);
      assert.equal(await page.locator('#shotDl').isDisabled(), true);
      await page.clock.fastForward(4000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A', 'B'],
      );
      await setSlot(page, 1, 'B position');
      await page.waitForFunction(
        () =>
          document.getElementById('status').textContent ===
          'Shot 1 saved: B position.',
      );
      await settleShotPics(page);
      assert.deepEqual((await shotPicRecords(page)).B, {});
      // Reopening A's image from Tape while B is selected does not make it
      // a camera frame from B. No thumbnail decode should even start.
      await page
        .locator('#tapeList button', { hasText: 'View' })
        .evaluate((button) => button.click());
      assert.equal(await snap.isVisible(), true);
      await holdDecodes(page);
      await setSlot(page, 2, 'B second');
      await page.waitForFunction(
        () =>
          document.getElementById('status').textContent ===
          'Shot 2 saved: B second.',
      );
      assert.equal(await page.evaluate(() => globalThis.probe.heldDecodes), 0);
      await page.evaluate(() => {
        globalThis.probe.restoreDecodes();
        globalThis.probe.releaseDecodes();
        globalThis.probe.resumeSnapshot();
      });
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/B',
            ),
          )?.[1],
      );
      assert.equal((await shotPicRecords(page)).B[1], '0,0,254');
      assert.notEqual(await snap.getAttribute('src'), a);
      assert.equal(await page.locator('#shotSave').isEnabled(), true);
      assert.equal(await page.locator('#shotDl').isEnabled(), true);
    },
  ],
  ...[false, true].map((holdAck) => [
    `Q754: saved-shot travel stays on its connection (${holdAck ? 'held acknowledgement' : 'cooldown'})`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        globalThis.probe.shots = { A: [{ name: 'A', pan: 40, tilt: 0 }] };
        globalThis.probe.holdTravel = false;
      });
      await connect('A');
      await page.waitForFunction(
        () =>
          !document.getElementById('keyAll').disabled &&
          document
            .querySelector('[data-slot="1"]')
            .getAttribute('aria-label')
            .includes('A'),
      );
      await page.evaluate(() =>
        document.querySelector('.pad [data-dx="10"]').click(),
      );
      await page.waitForFunction(() => globalThis.probe.moves === 1);
      if (holdAck)
        await page.evaluate(() => (globalThis.probe.holdTravel = true));
      await page.evaluate(() =>
        document.querySelector('[data-slot="1"]').click(),
      );
      if (holdAck) {
        await page.clock.fastForward(1200);
        await page.waitForFunction(() => globalThis.probe.resumeTravel);
      }
      await connect('B');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      if (holdAck) await page.evaluate(() => globalThis.probe.resumeTravel());
      await page.clock.fastForward(3000);
      assert.deepEqual(
        await page.evaluate(() =>
          (globalThis.probe.travels ?? []).map(([bridge]) => bridge),
        ),
        holdAck ? ['A'] : [],
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.done ?? []),
        [],
      );
      assert.equal(
        await page.evaluate(() =>
          globalThis.probe.aimPosts.some(
            ([bridge, aim]) => bridge === 'B' && aim.pan !== 0,
          ),
        ),
        false,
      );
    },
  ]),
  [
    'Q755: a delayed shot list cannot replace the selected bridge survey',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        globalThis.probe.holdShots = 'A';
        globalThis.probe.shots = {
          A: Array.from({ length: 9 }, () => ({
            name: 'A-only',
            pan: 10,
            tilt: 0,
          })),
          B: Array.from({ length: 9 }, () => ({
            name: 'B-only',
            pan: 0,
            tilt: 0,
          })),
        };
      });
      await connect('A');
      await page.waitForFunction(() => globalThis.probe.resumeShots);
      await connect('B');
      await page.waitForFunction(
        () =>
          !document.getElementById('keyAll').disabled &&
          document
            .querySelector('[data-slot="1"]')
            .getAttribute('aria-label')
            .includes('B-only'),
      );
      await page.evaluate(() => globalThis.probe.resumeShots());
      await page.clock.runFor(10);
      assert.match(
        await page
          .locator('[data-slot="1"]')
          .first()
          .getAttribute('aria-label'),
        /B-only/,
      );
      await page.evaluate(() => document.getElementById('keyAll').click());
      await page.clock.fastForward(1200);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.travels ?? []),
        [],
      );
    },
  ],
  [
    'Q755: switching clears the old grid and gates presets while shots load',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        globalThis.probe.shots = {
          A: Array.from({ length: 9 }, () => ({
            name: 'A-only',
            pan: 0,
            tilt: 0,
          })),
        };
      });
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keyAll').disabled,
      );
      await page.evaluate(() => document.getElementById('keyAll').click());
      await page.waitForFunction(
        () => document.querySelectorAll('#grid .fresh').length === 9,
      );
      await page.evaluate(() => (globalThis.probe.holdShots = 'B'));
      await connect('B');
      await page.waitForFunction(() => globalThis.probe.resumeShots);
      assert.deepEqual(
        await page.evaluate(() => ({
          hidden: document.getElementById('grid').hidden,
          fresh: document.querySelectorAll('#grid .fresh').length,
          images: document.querySelectorAll('#grid img:not([hidden])').length,
          disabled: document.getElementById('keyAll').disabled,
          label: document
            .querySelector('[data-slot="1"]')
            .getAttribute('aria-label'),
        })),
        {
          hidden: true,
          fresh: 0,
          images: 0,
          disabled: true,
          label: '1 center: go to shot 1 (empty)',
        },
      );
      await page.evaluate(() => globalThis.probe.resumeShots());
      await page.waitForFunction(
        () => !document.getElementById('keyAll').disabled,
      );
    },
  ],
  ...[false, true].map((forget) => [
    `Q756: older tab cannot ${forget ? 'restore a forgotten frame' : 'replace a newer frame'}`,
    async (page) => {
      const connectA = await openApp(page, false, false);
      await connectA('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await holdDecodes(page, true);
      await page.clock.fastForward(305);
      await page.waitForFunction(() => globalThis.probe.heldDecodes > 0);
      const other = await page.context().newPage();
      await other.goto(page.url());
      const connectB = await openApp(other, false, false);
      await colorSnapshots(other, 'red');
      await connectB('B');
      await other.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await other.clock.fastForward(305);
      await other.waitForFunction(() => localStorage.getItem('lastFrame'));
      assert.equal(await lastFrameColor(other), 'red');
      if (forget)
        await other.evaluate(() =>
          document.getElementById('forgetIce').click(),
        );
      await page.evaluate(async () => {
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
      });
      await page.clock.runFor(10);
      assert.equal(await lastFrameColor(other), forget ? 'none' : 'red');
      if (forget) {
        await other.reload();
        await other.waitForFunction(
          () => document.getElementById('hConn').textContent === 'FLATLINE',
        );
        assert.equal(await other.locator('#snap').isVisible(), false);
      }
    },
  ]),
  // The later survey finishes first; the held earlier response arrives last.
  // The earlier response has already won its race with cancellation.
  ...[false, true].map((switchBridge) => [
    `Q752: a held survey response cannot overwrite ${switchBridge ? 'a new bridge' : 'a newer survey'}`,
    async (page) => {
      const connect = await openApp(page, false, false, 'survey');
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.fastForward(305);
      await page.waitForFunction(() => globalThis.probe.snapshotResponses >= 1);
      await page.evaluate(() => {
        globalThis.probe.holdSurveyResult = true;
        globalThis.probe.surveyDone = document
          .getElementById('keyAll')
          .onclick();
      });
      await page.waitForFunction(() => globalThis.probe.releaseSurveyResult);
      await trackFrameDecodes(page);
      await colorSnapshots(page, 'red');
      if (switchBridge) {
        await connect('B');
        await page.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
      }
      await page.evaluate(() => document.getElementById('keyAll').click());
      await page.waitForFunction(() =>
        document
          .getElementById('status')
          .textContent.startsWith('All shots taken.'),
      );
      // The status can precede the thumbnails' decode and storage writes.
      await settleFrameDecodes(page);
      await settleShotPics(page);
      const bridge = switchBridge ? 'B' : 'A';
      await page.waitForFunction((name) => {
        const raw = globalThis.testStoredPictures(
          'gm-shotpics:' + location.origin + '/' + name,
        );
        return raw && Object.keys(JSON.parse(raw)).length === 9;
      }, bridge);
      const newer = await shotPicRecords(page);
      assert.deepEqual(
        newer[bridge],
        Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [n, 'red'])),
      );
      const before = await page.evaluate(() => ({
        status: document.getElementById('status').textContent,
        grid: [...document.querySelectorAll('#grid img')].map((img) => img.src),
      }));
      await page.evaluate(() => {
        globalThis.probe.releaseSurveyResult();
        return globalThis.probe.surveyDone;
      });
      assert.deepEqual(await shotPicRecords(page), newer);
      assert.deepEqual(
        await page.evaluate(() => ({
          status: document.getElementById('status').textContent,
          grid: [...document.querySelectorAll('#grid img')].map(
            (img) => img.src,
          ),
        })),
        { status: before.status, grid: before.grid },
      );
    },
  ]),
  ...[true, false].map((auto) => [
    `Q743: a zero-byte 200 JPEG fails the ${auto ? 'initial' : 'manual'} snapshot`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(async () => {
        const { foley } = await import('/foley.js');
        globalThis.probe.staticBursts = 0;
        foley.staticBurst = () => globalThis.probe.staticBursts++;
        globalThis.probe.snapshotFrame = new Blob([], {
          type: 'image/jpeg',
        });
      });
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      if (auto) await page.clock.runFor(300);
      else await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(() => globalThis.probe.snapshotResponded);
      await page.waitForFunction(emptySnapshotFailed);
      // A failed attempt consumes the initial capture without retrying, and
      // cannot expose Save/Download or persist a frame that never existed.
      await page.clock.runFor(1000);
      assert.deepEqual(
        await page.evaluate(() => ({
          bridges: globalThis.probe.snapshotBridges,
          responses: globalThis.probe.snapshotResponses,
          staticBursts: globalThis.probe.staticBursts,
          snapHidden: document.getElementById('snap').hidden,
          saveDisabled: document.getElementById('shotSave').disabled,
          downloadDisabled: document.getElementById('shotDl').disabled,
          lastFrame: localStorage.getItem('lastFrame'),
          painted: globalThis.gjSpherePainted(),
        })),
        {
          bridges: ['A'],
          responses: 1,
          staticBursts: 1,
          snapHidden: true,
          saveDisabled: true,
          downloadDisabled: true,
          lastFrame: null,
          painted: 0,
        },
      );
    },
  ]),
  ...[false, true].map((heldBody) => [
    `Q743/Q838: an empty snapshot preserves the last valid frame and Save state (${heldBody ? 'held Stills body' : 'immediate manual capture'})`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      await page.clock.runFor(300);
      await page.waitForFunction(() => {
        const img = document.getElementById('snap');
        return !img.hidden && img.complete && img.naturalWidth > 0;
      });
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      const frameState = () =>
        page.evaluate(() => ({
          src: document.getElementById('snap').src,
          width: document.getElementById('snap').naturalWidth,
          height: document.getElementById('snap').naturalHeight,
          saveDisabled: document.getElementById('shotSave').disabled,
          downloadDisabled: document.getElementById('shotDl').disabled,
          lastFrame: localStorage.getItem('lastFrame'),
        }));
      const before = await frameState();
      if (heldBody) {
        // A quiet Stills capture leaves the previous success on screen while
        // blob() is pending. Exercise the completion check in that window.
        await page.evaluate(() => {
          const probe = globalThis.probe;
          const body = new ReadableStream({
            start(controller) {
              probe.finishEmptyBody = () => controller.close();
            },
          });
          probe.snapshotResponse = new Response(body, {
            headers: { 'Content-Type': 'image/jpeg' },
          });
          const stills = document.getElementById('stills');
          stills.value = '1';
          stills.onchange();
        });
        await page.waitForFunction(
          () => globalThis.probe.snapshotResponse.bodyUsed,
        );
        assert.equal(
          await page.locator('#status').textContent(),
          'Fresh frame.',
        );
        assert.equal(await page.evaluate(emptySnapshotFailed), false);
        await page.evaluate(() => globalThis.probe.finishEmptyBody());
      } else {
        const result = await page.evaluate(() => {
          globalThis.probe.snapshotFrame = new Blob([], { type: 'image/jpeg' });
          return document.getElementById('shot').onclick();
        });
        assert.deepEqual(result, { current: true, captured: false });
      }
      await page.waitForFunction(emptySnapshotFailed);
      assert.deepEqual(await frameState(), before);
    },
  ]),
  ...[
    [
      'Q836: an undecodable 1100-byte snapshot cannot become an initial usable frame',
      false,
    ],
    [
      'Q836: an undecodable 1100-byte snapshot preserves the valid frame and Save/Download targets',
      true,
    ],
    [
      'Q895: a truncated JPEG preserves the previous pixels and Save/Download targets',
      true,
      true,
    ],
  ].map(([name, replacement, truncated = false]) => [
    name,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      const frameState = () =>
        page.evaluate(() => ({
          src: document.getElementById('snap').getAttribute('src'),
          hidden: document.getElementById('snap').hidden,
          width: document.getElementById('snap').naturalWidth,
          saveDisabled: document.getElementById('shotSave').disabled,
          downloadDisabled: document.getElementById('shotDl').disabled,
          lastFrame: localStorage.getItem('lastFrame'),
          shotPics: globalThis.testStoredPictures(
            'gm-shotpics:' + location.origin + '/A',
          ),
          painted: globalThis.gjSpherePainted(),
        }));
      await connect('A');
      await aimReady(page);
      let expected;
      if (replacement) {
        await colorSnapshots(page, 'red', 'image/jpeg');
        await page.locator('#shot').evaluate((button) => button.onclick());
        await page.waitForFunction(() => {
          const img = document.getElementById('snap');
          return (
            img.complete &&
            img.naturalWidth > 0 &&
            localStorage.getItem('lastFrame') &&
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            )
          );
        });
        expected = await page.evaluate(async () =>
          Array.from(
            new Uint8Array(await globalThis.probe.snapshotFrame.arrayBuffer()),
          ),
        );
      }
      const before = await frameState();
      await page.evaluate(async (truncated) => {
        const blob = truncated
          ? globalThis.probe.snapshotFrame.slice(0, -32, 'image/jpeg')
          : new Blob([new Uint8Array(1100)], { type: 'image/jpeg' });
        globalThis.probe.snapshotFrame = blob;
        // Verify the fixture itself fails the browser's decoder.
        try {
          const bitmap = await createImageBitmap(blob);
          bitmap.close();
          throw new Error('corrupt fixture unexpectedly decoded');
        } catch (error) {
          if (error.name !== 'InvalidStateError') throw error;
        }
      }, truncated);
      if (replacement)
        await page.locator('#shot').evaluate((button) => button.onclick());
      else {
        await page.clock.runFor(300);
        await page.waitForFunction(() =>
          /Snapshot failed:|Fresh frame\./.test(
            document.getElementById('status').textContent,
          ),
        );
      }
      assert.match(
        await page.locator('#status').textContent(),
        /^Lost the angle\. Snapshot failed:/,
      );
      assert.deepEqual(await frameState(), before);
      if (replacement) assert.equal(await stageColor(page), 'red');
      // Exercise the actual Save target, including a forced handler call when disabled.
      await page.locator('#shotSave').evaluate((button) => button.onclick());
      const saved = await page.evaluate(async () => {
        const items = await (await import('/tape.js')).list();
        return Promise.all(
          items.map(async ({ blob }) =>
            Array.from(new Uint8Array(await blob.arrayBuffer())),
          ),
        );
      });
      assert.deepEqual(saved, replacement ? [expected] : []);
      if (replacement) {
        const downloading = page.waitForEvent('download');
        await page.locator('#shotDl').evaluate((button) => button.click());
        const downloaded = await readFile(await (await downloading).path());
        assert.deepEqual(downloaded, Buffer.from(expected));
      }
    },
  ]),
  ...['bridge switch', 'reconnect', 'newer snapshot', 'Live', 'disconnect'].map(
    (change) => [
      `Q836: validation finishing after ${change} cannot publish the superseded frame and closes its bitmap`,
      async (page) => {
        const connect = await openApp(page, false, false);
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
        await connect('A');
        await aimReady(page);
        await holdDecodes(page);
        await page.evaluate(() => {
          globalThis.probe.pendingSnapshot = document
            .getElementById('shot')
            .onclick();
        });
        await page.waitForFunction(() => globalThis.probe.heldDecodes === 1);
        assert.deepEqual(
          await page.evaluate(() => ({
            hidden: document.getElementById('snap').hidden,
            saveDisabled: document.getElementById('shotSave').disabled,
            downloadDisabled: document.getElementById('shotDl').disabled,
            lastFrame: localStorage.getItem('lastFrame'),
          })),
          {
            hidden: true,
            saveDisabled: true,
            downloadDisabled: true,
            lastFrame: null,
          },
        );
        await page.evaluate(() => globalThis.probe.restoreDecodes());
        if (change === 'disconnect')
          await page.locator('#jackOut').evaluate((button) => button.click());
        else if (change === 'Live') {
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
          await page.waitForFunction(
            () =>
              document.getElementById('live').getAttribute('aria-pressed') ===
              'true',
          );
        } else {
          if (change !== 'newer snapshot') {
            await connect(change === 'bridge switch' ? 'B' : 'A');
            await aimReady(page);
          }
          await colorSnapshots(page, 'red');
          await page.locator('#shot').evaluate((button) => button.onclick());
          await page.waitForFunction(() => {
            const bridge = new URL(document.getElementById('addr').value)
              .pathname;
            return (
              localStorage.getItem('lastFrame') &&
              globalThis.testStoredPictures(
                'gm-shotpics:' + location.origin + bridge,
              )
            );
          });
          assert.equal(await lastFrameColor(page), 'red');
        }
        const state = () =>
          page.evaluate(
            (change) => ({
              src: document.getElementById('snap').getAttribute('src'),
              hidden: document.getElementById('snap').hidden,
              saveDisabled: document.getElementById('shotSave').disabled,
              downloadDisabled: document.getElementById('shotDl').disabled,
              status: document.getElementById('status').textContent,
              // Valid background caching remains intentional during Live.
              ...(change === 'Live'
                ? {}
                : {
                    lastFrame: localStorage.getItem('lastFrame'),
                    shotPics: ['A', 'B'].map((bridge) =>
                      globalThis.testStoredPictures(
                        'gm-shotpics:' + location.origin + '/' + bridge,
                      ),
                    ),
                  }),
            }),
            change,
          );
        const before = await state();
        await page.evaluate(async () => {
          globalThis.probe.releaseDecodes();
          await globalThis.probe.pendingSnapshot;
        });
        if (change === 'Live')
          await page.waitForFunction(() => localStorage.getItem('lastFrame'));
        assert.deepEqual(await state(), before);
        assert.equal(
          await page.evaluate(
            async () => (await globalThis.probe.decodes[0]).width,
          ),
          0,
        );
      },
    ],
  ),
  [
    'Q996: a nudge during snapshot validation keeps the source frame out of the destination slot',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n - 1) * 10),
        paused: true,
      });
      await colorSnapshots(page, 'red');
      await holdDecodes(page);
      await page.evaluate(() => {
        globalThis.probe.pendingSnapshot = document
          .getElementById('shot')
          .onclick();
      });
      await page.waitForFunction(() => globalThis.probe.heldDecodes === 1);
      await nudgeRight(page);
      await page.waitForFunction(() =>
        document
          .getElementById('pose')
          .textContent.startsWith('Pan +10 · Tilt 0 '),
      );

      // Keep the post-move refresh paused. Drain any thumbnail decode and
      // write from the center snapshot before inspecting the +10 slot.
      await page.evaluate(async () => {
        const probe = globalThis.probe;
        probe.releaseDecodes();
        await probe.pendingSnapshot;
        await Promise.all(probe.decodes);
        probe.restoreDecodes();
      });
      await settleShotPics(page);
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshotResponses),
        1,
      );
      assert.equal((await shotPicRecords(page)).A?.[2], undefined);
    },
  ],
  ...['response', 'validation', 'cache decode'].flatMap((phase) =>
    [false, true].map((failedRefresh) => [
      `Q1048: an origin ${phase} arriving after a ${failedRefresh ? 'failed' : 'successful'} destination refresh is discarded`,
      async (page) => {
        await surveyApp(page, {
          shots: nineShots((n) => (n === 1 ? 0 : 10)),
          calibrated: true,
          paused: true,
        });
        await colorSnapshots(page, 'red');
        if (phase === 'response')
          await page.evaluate(() => (globalThis.probe.holdSnapshot = true));
        else await holdDecodes(page, phase === 'cache decode');
        await page.evaluate(() => {
          globalThis.probe.originSnapshot = document
            .getElementById('shot')
            .onclick();
        });
        if (phase === 'response') {
          await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
          await page.evaluate(() => (globalThis.probe.holdSnapshot = false));
        } else {
          await page.waitForFunction(
            (count) => globalThis.probe.heldDecodes >= count,
            phase === 'cache decode' ? 3 : 1,
          );
          await page.evaluate(() => globalThis.probe.restoreDecodes());
        }
        await nudgeRight(page);
        await assertAim(page, 10, 0);
        await colorSnapshots(page, 'blue', 'image/jpeg');
        await page.evaluate((fail) => {
          globalThis.probe.failSnapshot = fail;
        }, failedRefresh);
        // Drive the real settled-refresh timer, including its failure path.
        await page.clock.runFor(1000);
        await statusIs(
          page,
          failedRefresh ? /Snapshot failed: failed/ : /^Fresh frame/,
        );
        if (!failedRefresh) {
          await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
          await page.waitForFunction(() => {
            const pics = JSON.parse(
              globalThis.testStoredPictures(
                'gm-shotpics:' + location.origin + '/A',
              ),
            );
            return pics?.[9];
          });
          const destination = Object.fromEntries(
            Array.from({ length: 8 }, (_, i) => [i + 2, '0,0,254']),
          );
          assert.deepEqual((await shotPicRecords(page)).A, destination);
        }
        const state = () =>
          page.evaluate(() => ({
            pics: globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
            painted: globalThis.gjSpherePainted(),
            status: document.getElementById('status').textContent,
            stage: document.getElementById('snap').getAttribute('src'),
          }));
        const before = await state();
        assert.equal(before.painted, failedRefresh ? 0 : 1);
        await page.evaluate(async (phase) => {
          const probe = globalThis.probe;
          probe.failSnapshot = false;
          if (phase === 'response') probe.resumeSnapshot();
          else probe.releaseDecodes();
          await probe.originSnapshot;
          await Promise.all(probe.decodes ?? []);
        }, phase);
        await settleShotPics(page);
        assert.deepEqual(await state(), before);
        // A failed refresh must not let SET fall back to the old origin frame.
        if (failedRefresh) {
          await keyboardSetOne(page);
          await statusIs(page, /^Shot 1 saved/);
          await settleShotPics(page);
          assert.equal((await shotPicRecords(page)).A?.[1], undefined);
          // The next destination capture can still populate every matching slot.
          await page.locator('#shot').evaluate((b) => b.onclick());
          await page.waitForFunction(() => {
            const pics = JSON.parse(
              globalThis.testStoredPictures(
                'gm-shotpics:' + location.origin + '/A',
              ),
            );
            return pics?.[1];
          });
          assert.deepEqual(
            Object.values((await shotPicRecords(page)).A),
            Array(9).fill('0,0,254'),
          );
        }
      },
    ]),
  ),
  [
    'Q837: consecutive empty, HTTP 500 and undecodable Stills failures retain errors until recovery',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(async () => {
        const probe = globalThis.probe;
        const { foley } = await import('/foley.js');
        probe.staticBursts = 0;
        foley.staticBurst = () => probe.staticBursts++;
        probe.snapshotFrame = new Blob([], { type: 'image/jpeg' });
        probe.statuses = [];
        new MutationObserver((records) => {
          for (const record of records)
            for (const node of record.addedNodes)
              probe.statuses.push(node.textContent);
        }).observe(document.getElementById('status'), { childList: true });
      });
      await connect('A');
      await aimReady(page);
      await page.clock.runFor(300);
      await page.waitForFunction(() => globalThis.probe.staticBursts === 1);
      await page.selectOption('#stills', '1');
      const failures = [
        /empty snapshot response/,
        /failed/,
        /Snapshot failed:/,
      ];
      for (let i = 0; i < failures.length; i++) {
        await page.waitForFunction(
          (n) => globalThis.probe.staticBursts === n,
          i + 2,
        );
        assert.match(await page.locator('#status').textContent(), failures[i]);
        assert.deepEqual(
          await page.evaluate(() => ({
            hidden: document.getElementById('snap').hidden,
            saveDisabled: document.getElementById('shotSave').disabled,
            downloadDisabled: document.getElementById('shotDl').disabled,
            lastFrame: localStorage.getItem('lastFrame'),
            counts: globalThis.probe.statuses.filter((s) =>
              /^Stills every/.test(s),
            ),
          })),
          {
            hidden: true,
            saveDisabled: true,
            downloadDisabled: true,
            lastFrame: null,
            counts: [],
          },
        );
        if (i === 0)
          await page.evaluate(() => (globalThis.probe.failSnapshot = true));
        if (i === 1)
          await page.evaluate(() => {
            globalThis.probe.failSnapshot = false;
            globalThis.probe.snapshotFrame = new Blob([new Uint8Array(1100)], {
              type: 'image/jpeg',
            });
          });
        if (i < failures.length - 1) await page.clock.runFor(1000);
      }
      await colorSnapshots(page, 'red');
      await page.clock.runFor(1000);
      await page.waitForFunction(
        () =>
          document.getElementById('status').textContent ===
          'Stills every 1 s. Frame 1.',
      );
      await page.waitForFunction(
        () =>
          document.getElementById('snap').naturalWidth > 0 &&
          localStorage.getItem('lastFrame'),
      );
      assert.equal(await lastFrameColor(page), 'red');
      assert.equal(await page.locator('#shotSave').isEnabled(), true);
      assert.equal(await page.locator('#shotDl').isEnabled(), true);
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshotResponses),
        5,
      );
      await page.clock.runFor(1000);
      await page.waitForFunction(
        () =>
          document.getElementById('status').textContent ===
          'Stills every 1 s. Frame 2.',
      );
      await page.selectOption('#stills', '0');
    },
  ],
  ...[false, true].flatMap((partialBody) =>
    [false, true].map((cached) => [
      `Q744${partialBody ? '/Q840' : ''}: a stalled aim GET times out and Snapshot recovers ${cached ? 'with' : 'without'} cached aim${partialBody ? ' after headers' : ''}`,
      async (page) => {
        const connect = await openApp(page, false, false);
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
        await page.evaluate((cached) => {
          globalThis.probe.nativeAim = 'A';
          if (cached)
            localStorage.setItem(
              'gm-aim:' + location.origin + '/A',
              JSON.stringify({
                trusted: true,
                pan: 12,
                tilt: 3,
                limits: {
                  panMin: -100,
                  panMax: 100,
                  tiltMin: -20,
                  tiltMax: 20,
                },
                lens: { fovH: 65, fovV: 40, tiltDegPerUnit: 1 },
              }),
            );
        }, cached);
        const request = await stalledAim(page, connect, partialBody);
        const aborted = page.waitForEvent('requestfailed', {
          predicate: (r) => r === request,
        });
        await page.clock.fastForward(4999);
        assert.equal(await page.locator('#shot').isDisabled(), true);
        if (partialBody)
          assert.equal(
            await page.evaluate(() => globalThis.probe.aimRead.bodySettled),
            false,
          );
        await page.clock.fastForward(1);
        await aborted;
        await page.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
        if (partialBody)
          assert.equal(
            await page.evaluate(() => globalThis.probe.aimRead.bodySettled),
            true,
          );
        assert.match(request.failure().errorText, /ERR_ABORTED/);
        assert.match(
          await page.locator('#pose').textContent(),
          cached ? /Pan \+12.*Tilt \+3/ : /Aim unavailable/,
        );
        await page.clock.runFor(1000);
        await page.waitForFunction(() => globalThis.probe.snapshots === 1);
        await page.locator('#shot').evaluate((b) => b.click());
        await page.waitForFunction(() => globalThis.probe.snapshots === 2);
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.aimPosts),
          [],
        );
      },
    ]),
  ),
  ...[false, true].flatMap((partialBody) =>
    (partialBody ? ['A', 'B', 'jack-out'] : ['A', 'B']).map((successor) => [
      `Q744${partialBody ? '/Q840' : ''}: ${successor === 'jack-out' ? 'jack-out' : `connecting to ${successor}`} aborts A's stalled aim GET immediately${partialBody ? ' after headers' : ''}`,
      async (page) => {
        const connect = await openApp(page, false, false);
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
        await page.evaluate(() => {
          globalThis.probe.nativeAim = 'A';
          globalThis.probe.aimLens = {
            A: { fovH: 50, fovV: 40, tiltDegPerUnit: 1 },
            B: { fovH: 80, fovV: 40, tiltDegPerUnit: 1 },
          };
        });
        const request = await stalledAim(page, connect, partialBody);
        assert.equal(await page.locator('#shot').isDisabled(), true);
        const aborted = page.waitForEvent('requestfailed', {
          predicate: (r) => r === request,
        });
        await page.evaluate(() => (globalThis.probe.nativeAim = null));
        const before = await page.evaluate(() => Date.now());
        if (successor === 'jack-out')
          await page.locator('#jackOut').evaluate((b) => b.click());
        else await connect(successor);
        await aborted;
        assert.equal(await page.evaluate(() => Date.now()), before);
        if (partialBody) {
          await page.waitForFunction(
            () => globalThis.probe.aimRead.bodySettled,
          );
        }
        assert.match(request.failure().errorText, /ERR_ABORTED/);
        if (successor === 'jack-out') {
          await page.clock.runFor(6000);
          assert.equal(await page.locator('#shot').isDisabled(), true);
          assert.match(
            await page.locator('#status').textContent(),
            /^Jacked out/,
          );
          assert.deepEqual(
            await page.evaluate(() => [
              globalThis.probe.snapshotBridges,
              globalThis.probe.aimPosts,
            ]),
            [[], []],
          );
          return;
        }
        await page.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
        assert.match(
          await page.locator('#limitsInfo').textContent(),
          successor === 'A' ? /50°/ : /80°/,
        );
        await page.clock.runFor(1000);
        await page.waitForFunction(() => globalThis.probe.snapshots === 1);
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.snapshotBridges),
          [successor],
        );
        assert.deepEqual(await page.evaluate(() => globalThis.probe.posts), []);
        assert.equal(
          (await cachedAim(page, successor)).lens.fovH,
          successor === 'A' ? 50 : 80,
        );
      },
    ]),
  ),
  [
    'Q824: reconnect holds preset and keyboard movement until aim is restored',
    async (page) => {
      const connect = await surveyApp(page, {
        shots: nineShots(12),
        aimPan: 25,
        paused: true,
      });
      const slot = page.locator('#keys [data-slot="1"]');
      await page.evaluate(() => (globalThis.probe.holdAim = 'A'));
      await connect('A');
      await page.waitForFunction(() => globalThis.probe.resumeAim);
      await slot.focus();
      await page.keyboard.press('Enter');
      await page.evaluate(() => document.activeElement.blur());
      await page.keyboard.press('Digit1');
      await page.keyboard.press('ArrowRight');
      assert.deepEqual(
        await page.evaluate(() => [
          globalThis.probe.travelRequests,
          globalThis.probe.moves,
        ]),
        [[], 0],
      );
      assert.equal(await slot.isDisabled(), true);
      assert.equal(await page.locator('.pad button:enabled').count(), 0);
      assert.match(await page.locator('#pose').textContent(), /loading/i);
      await page.evaluate(() => globalThis.probe.resumeAim());
      await page.waitForFunction(
        () => !document.querySelector('#keys [data-slot="1"]').disabled,
      );
      assert.match(await page.locator('#pose').textContent(), /Pan \+25 /);
      await slot.press('Enter');
      assert.deepEqual(await page.evaluate(() => globalThis.probe.travels), [
        ['A', { dx: -13, dy: 0, trackAim: true }],
      ]);
    },
  ],
  [
    'Q999: failed aim reload blocks movement until Jack in recovers the shared pose',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate((shots) => {
        globalThis.probe.shots = shots;
        globalThis.probe.aimResponses = { A: { pan: 25, tilt: 0 } };
        globalThis.probe.aimStatus = { A: 503 };
      }, nineShots(12));
      const slot = page.locator('#keys [data-slot="1"]');
      // Repeat the failure: the first attempt must not seed a trusted zero.
      for (let attempt = 0; attempt < 2; attempt++) {
        await connect('A');
        await aimReady(page); // Snapshot is available after the failed read.
        await page.waitForFunction(() =>
          document.querySelector('#keys [data-slot="1"]').title.includes('s1'),
        );
        await slot.evaluate((b) => b.click());
        await page.keyboard.press('Digit1');
        await page.keyboard.press('ArrowRight');
        await nudgeRight(page);
        const model = await page.locator('#model').boundingBox();
        assert.ok(model);
        await page.mouse.move(model.x + 5, model.y + 5);
        await page.mouse.down();
        await page.mouse.move(model.x + 50, model.y + 5);
        await page.mouse.up();
        await page.clock.runFor(1500);
        assert.deepEqual(
          await page.evaluate(() => [
            globalThis.probe.travelRequests,
            globalThis.probe.moves,
            globalThis.probe.aimPosts,
          ]),
          [[], 0, []],
        );
        assert.equal(await slot.isDisabled(), true);
        assert.equal(await page.locator('.pad button:enabled').count(), 0);
        assert.match(
          await page.locator('#pose').textContent(),
          /Aim unavailable.*Jack in/,
        );
        await page.locator('#shot').evaluate((b) => b.onclick());
        assert.equal(await page.locator('#snap').isVisible(), true);
        assert.equal(await cachedAim(page, 'A'), null);
      }
      await page.evaluate(() => (globalThis.probe.aimStatus = {}));
      await page.getByRole('tab', { name: /uplink/i }).click();
      await page.getByRole('button', { name: /^Jack in:/ }).click();
      await page.waitForFunction(
        () => !document.querySelector('#keys [data-slot="1"]').disabled,
      );
      await slot.press('Enter');
      assert.deepEqual(await page.evaluate(() => globalThis.probe.travels), [
        ['A', { dx: -13, dy: 0, trackAim: true }],
      ]);
    },
  ],
  ...['response', 'decode'].map((phase) => [
    `Q825: switching bridges during a sweep frame ${phase} preserves B's sphere and sends no travel`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        const corner = {
          pan: -90,
          tilt: -20,
          panMin: -90,
          tiltMin: -20,
          tiltMax: 20,
          fovV: 40,
          tiltDegPerUnit: 1,
        };
        globalThis.probe.aimResponses = {
          A: { ...corner, panMax: 90, fovH: 50 },
          B: { ...corner, panMax: 45, fovH: 80 },
        };
      });
      await colorSnapshots(page, 'red');
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.evaluate(() => document.getElementById('keySphere').click());
      const sweep = page.getByRole('button', { name: /^Sweep:/ });
      await page.waitForFunction(
        () =>
          document.getElementById('keySphere').getAttribute('aria-pressed') ===
          'true',
      );
      if (phase === 'response')
        await page.evaluate(() => (globalThis.probe.holdProfiled = true));
      else await holdDecodes(page);
      await sweep.evaluate((button) => {
        button.onclick().then(() => (globalThis.probe.sweepEnded = true));
      });
      await page.waitForFunction(
        () => globalThis.probe.resumeProfiled || globalThis.probe.heldDecodes,
      );
      if (phase === 'decode')
        await page.evaluate(() => globalThis.probe.restoreDecodes());
      await colorSnapshots(page, 'blue');
      await connect('B');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      // Give B its own blue frame at the same corner before releasing A's red one.
      await page.clock.fastForward(300);
      await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
      await page.evaluate((phase) => {
        const probe = globalThis.probe;
        probe.holdTravel = true;
        if (phase === 'response') probe.resumeProfiled();
        else probe.releaseDecodes();
      }, phase);
      await page.waitForFunction(
        () => globalThis.probe.sweepEnded || globalThis.probe.travels?.length,
      );
      await page.evaluate(() => document.getElementById('keySphere').click());
      await page.clock.fastForward(4100);
      const pixels = await page.evaluate(async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const sphere = createSphere();
        await keep(sphere).use('gm-sphere:' + location.origin + '/B');
        const c = sphere.canvas;
        const { data } = c
          .getContext('2d')
          .getImageData(0, 0, c.width, c.height);
        let red = 0,
          blue = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] > 200 && data[i + 2] < 60) red++;
          if (data[i + 2] > 200 && data[i] < 60) blue++;
        }
        return { red, blue, fovH: sphere.calib?.fovH };
      });
      assert.equal(pixels.red, 0);
      assert.ok(pixels.blue > 0);
      assert.equal(pixels.fovH, 80);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.travels ?? []),
        [],
      );
      if (phase === 'decode')
        assert.equal(
          await page.evaluate(
            async () => (await globalThis.probe.decodes[0]).width,
          ),
          0,
        );
    },
  ]),
  ...[false, true].map((loading) => [
    `Q742: ${loading ? 'retrying a blocked nudge after reload' : 'nudging just after reload'} shares the initial capture debounce`,
    async (page) => {
      const connect = await openApp(page, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      if (loading) await page.evaluate(() => (globalThis.probe.holdAim = 'A'));
      await connect('A');
      await page.waitForFunction(
        (held) =>
          held
            ? globalThis.probe.resumeAim
            : !document.getElementById('shot').disabled,
        loading,
      );
      await page.clock.runFor(100);
      await page.focus('.pad button[data-dx="10"][data-dy="0"]');
      await page.keyboard.press('Enter');
      if (loading) {
        assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
        await page.evaluate(() => globalThis.probe.resumeAim());
        await page.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
        await page.focus('.pad button[data-dx="10"][data-dy="0"]');
        await page.keyboard.press('Enter');
      }
      await page.waitForFunction(
        () =>
          document.getElementById('status').textContent ===
          'Nudged one small step.',
      );
      // Cross the original 300 ms initial timer, but stop just before the
      // post-move deadline: the camera must settle before either can capture.
      await page.clock.runFor(999);
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 0);
      await page.clock.runFor(1);
      await page.waitForFunction(() => {
        const image = document.getElementById('snap');
        return !image.hidden && image.complete && image.naturalWidth > 0;
      });
      // A completed response consumes the initial obligation too.
      await page.clock.runFor(1000);
      assert.deepEqual(
        await page.evaluate(() => ({
          moves: globalThis.probe.moves,
          requests: globalThis.probe.snapshots,
          responses: globalThis.probe.snapshotResponses,
          bridges: globalThis.probe.snapshotBridges,
        })),
        { moves: 1, requests: 1, responses: 1, bridges: ['A'] },
      );
    },
  ]),
  [
    "a thumbnail decoded after a bridge switch stays out of the new bridge's shots",
    async (page) => {
      // No seeded panoramas: restoring one would wait on the held decodes.
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await colorSnapshots(page, 'red');
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await holdDecodes(page, true);
      await page.clock.fastForward(305);
      // A's frame arrived and its shot thumbnail is waiting on its decode.
      await page.waitForFunction(() => globalThis.probe.heldDecodes >= 2);
      await connect('B');
      await page.waitForFunction(
        () =>
          !document.getElementById('shot').disabled &&
          document.getElementById('addr').value.endsWith('/B'),
      );
      await page.evaluate(async () => {
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
      });
      await page.clock.runFor(10);
      const result = {
        snapshots: await page.evaluate(() => globalThis.probe.snapshotBridges),
        records: await shotPicRecords(page),
      };
      assert.deepEqual(result.snapshots, ['A']);
      // B never took a picture, so it has no thumbnails; A's late one is
      // dropped rather than written under either bridge.
      assert.deepEqual(result.records, { A: null, B: null });
    },
  ],
  ...[false, true].map((responseWon) => [
    `Q830/Q882: A's ALL response stays out of B when ${responseWon ? 'the response' : 'cancellation'} wins`,
    async (page) => {
      const connect = await openApp(
        page,
        false,
        false,
        responseWon ? 'survey' : '',
      );
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await colorSnapshots(page, 'red');
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.runFor(305);
      await page.waitForFunction(() => {
        const raw = globalThis.testStoredPictures(
          'gm-shotpics:' + location.origin + '/A',
        );
        return raw && Object.keys(JSON.parse(raw)).length === 9;
      });
      const before = await shotPicRecords(page);
      assert.deepEqual(
        before.A,
        Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [n, 'red'])),
      );
      await page.evaluate((responseWon) => {
        const probe = globalThis.probe;
        probe.holdProfiled = true;
        probe.holdSurveyResult = responseWon;
        probe.surveyDone = document.getElementById('keyAll').onclick();
      }, responseWon);
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      if (responseWon) {
        await page.evaluate(() => globalThis.probe.resumeProfiled());
        await page.waitForFunction(() => globalThis.probe.releaseSurveyResult);
      }
      await connect('B');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      if (responseWon) {
        await page.evaluate(() => globalThis.probe.releaseSurveyResult());
      } else {
        await page.evaluate(() => globalThis.probe.surveyDone);
        assert.equal(
          await page.evaluate(() => globalThis.probe.snapshotResponses),
          1,
        );
        await holdDecodes(page);
        await page.evaluate(() => globalThis.probe.resumeProfiled());
      }
      await page.waitForFunction(
        () => globalThis.probe.snapshotResponses === 2,
      );
      await page.evaluate(() => globalThis.probe.surveyDone);
      if (!responseWon) {
        assert.equal(
          await page.evaluate(() => globalThis.probe.heldDecodes),
          0,
        );
      }
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A', 'A'],
      );
      assert.deepEqual(await shotPicRecords(page), before);
      assert.equal(
        await page.locator('#grid .fresh, #grid img[src]').count(),
        0,
      );
    },
  ]),
  [
    "Q831: keyboard SET 1 Enter on B cannot save A's displayed pixels",
    async (page) => {
      const connect = await openApp(page, false, false);
      const before = await switchToBBeforeFirstFrame(page, connect);
      await holdDecodes(page);
      await keyboardSetOne(page);
      await page.waitForFunction(() =>
        document
          .getElementById('status')
          .textContent.startsWith('Shot 1 saved:'),
      );
      await page.evaluate(async () => {
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
      });
      await page.clock.runFor(10);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A'],
      );
      const records = await shotPicRecords(page);
      assert.deepEqual(records.A, before.A);
      assert.deepEqual(records.B ?? {}, {});
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.shotPosts.map(([bridge, shot]) => [
            bridge,
            shot.name,
          ]),
        ),
        [['B', 'Shot 1']],
      );
    },
  ],
  [
    "Q1143: saving slot 2 before B's first frame keeps A's pixels and late save on A",
    async (page) => {
      const connect = await openApp(page, false, false);
      const before = await switchToBBeforeFirstFrame(page, async (bridge) => {
        if (bridge === 'B') {
          await page.evaluate(() => (globalThis.probe.holdShotPost = 'A'));
          await setSlot(page, 3, 'A only');
          await page.waitForFunction(() => globalThis.probe.finishShotPost);
        }
        await connect(bridge);
      });
      await setSlot(page, 2, 'B only');
      await statusIs(page, /^Shot 2 saved: B only/);
      await page.evaluate(() => globalThis.probe.finishShotPost(200));
      await page.waitForFunction(
        () => globalThis.probe.shotLists.A?.[2]?.name === 'A only',
      );
      await settleShotPics(page);
      const records = await shotPicRecords(page);
      assert.equal(records.A[2], 'red');
      assert.deepEqual(records.A, before.A);
      assert.deepEqual(records.B ?? {}, {});
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A'],
      );
      assert.equal(
        await page.locator('#keys [aria-current]').getAttribute('data-slot'),
        '2',
      );
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.shotPosts.map(([bridge, , n]) => [bridge, n]),
        ),
        [
          ['A', 3],
          ['B', 2],
        ],
      );
    },
  ],
  ...['rejected', 'frame first', 'reply first'].map((order) => [
    order === 'rejected'
      ? 'Q880: a rejected SET preserves the saved pose and its picture'
      : `Q881: SET retains the first matching picture after reload (${order})`,
    async (page) => {
      const connect = await openApp(page, false, false);
      const rejected = order === 'rejected';
      await page.evaluate((rejected) => {
        document.getElementById('token').value = 'test';
        globalThis.probe.holdShotPost = 'B';
        if (rejected) {
          globalThis.probe.shots = {
            B: [{ name: 'Side view', pan: 30, tilt: 0 }],
          };
          const canvas = document.createElement('canvas');
          const g = canvas.getContext('2d');
          g.fillStyle = 'lime';
          g.fillRect(0, 0, canvas.width, canvas.height);
          localStorage.setItem(
            'gm-shotpics:' + location.origin + '/B',
            JSON.stringify({
              1: { u: canvas.toDataURL(), pose: '30,0,', cap: 1, at: 2 },
            }),
          );
        }
      }, rejected);
      const before = await switchToBBeforeFirstFrame(page, connect);
      const original = JSON.parse(await rawPics(page, 'B'))?.[1];
      await colorSnapshots(page, 'blue');
      await keyboardSetOne(page);
      await page.waitForFunction(() => globalThis.probe.finishShotPost);
      const reply = async () => {
        await page.evaluate(
          (status) => globalThis.probe.finishShotPost(status),
          rejected ? 503 : 200,
        );
        await statusIs(page, rejected ? /^Shot not saved/ : /^Shot 1 saved/);
      };
      if (order === 'reply first') await reply();
      await page.clock.runFor(305);
      // Slot 2 shares the center. Its durable picture proves the matching
      // frame finished decoding, regardless of what SET does with slot 1.
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/B',
            ),
          )?.[2],
      );
      if (order !== 'reply first') {
        const pending = JSON.parse(await rawPics(page, 'B'));
        assert.deepEqual(
          pending[1],
          original,
          'unconfirmed SET published a picture',
        );
        await reply();
      }
      await settleShotPics(page);
      const records = await shotPicRecords(page);
      assert.deepEqual(records.A, before.A);
      assert.equal(records.B[2], '0,0,254');
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A', 'B'],
      );
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.shotPosts.map(([bridge, , n]) => [bridge, n]),
        ),
        [['B', 1]],
      );
      if (rejected) {
        await page.locator('#keys [data-slot="1"]').evaluate((b) => b.click());
        await page.waitForFunction(
          () => globalThis.probe.travelRequests.length,
        );
        const { dx, dy } = await page.evaluate(
          () => globalThis.probe.travelRequests[0],
        );
        assert.deepEqual([dx, dy], [30, 0]);
        assert.equal(records.B[1], '0,255,0');
        assert.deepEqual(JSON.parse(await rawPics(page, 'B'))[1], original);
        return;
      }
      const blue = Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => [i + 1, '0,0,254']),
      );
      assert.deepEqual(records.B, blue);
      const shots = await page.evaluate(() => globalThis.probe.shotLists.B);
      // Reconnect to the saved list with no replacement snapshot on reload.
      await page.route('**/B/api/**', (route) => {
        const resource = new URL(route.request().url()).pathname
          .split('/')
          .pop();
        if (resource === 'snapshot.jpg') return route.abort();
        return route.fulfill({
          json: { status: cameraStatus, shots, voices: [] }[resource] ?? {
            ok: true,
          },
        });
      });
      await page.reload();
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await settleShotPics(page);
      assert.deepEqual((await shotPicRecords(page)).B, blue);
    },
  ]),
  [
    'Q880: an acknowledged but superseded SET cannot publish its candidate',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await page.evaluate(() => (globalThis.probe.holdShotPost = 'A'));
      await setSlot(page, 1, 'first');
      await page.waitForFunction(() => globalThis.probe.finishShotPost);
      await colorSnapshots(page, 'blue');
      await page.clock.runFor(305);
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )?.[2],
      );
      await setSlot(page, 1, 'second');
      await page.evaluate(() => {
        globalThis.probe.holdShotPost = 'A';
        globalThis.probe.finishShotPost(200);
      });
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 2);
      await page.evaluate(() => globalThis.probe.finishShotPost(503));
      await statusIs(page, /^Shot not saved/);
      await settleShotPics(page);
      const { A } = await shotPicRecords(page);
      assert.equal(A[2], '0,0,254');
      assert.equal(A[1], undefined);
      assert.equal(
        await page.locator('#keys [data-slot="1"]').getAttribute('title'),
        '1: first',
      );
    },
  ],
  [
    'Q880: a survey of a pending pose cannot relabel its picture after rejection',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        globalThis.probe.shots = [{ name: 'Side view', pan: 30, tilt: 0 }];
        globalThis.probe.holdShotPost = 'A';
        globalThis.probe.holdProfiled = true;
      });
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await setSlot(page, 1, 'center');
      await page.waitForFunction(() => globalThis.probe.finishShotPost);
      await colorSnapshots(page, 'blue');
      await page.evaluate(() => document.getElementById('keyAll').click());
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      await page.evaluate(() => globalThis.probe.finishShotPost(503));
      await statusIs(page, /^Shot not saved/);
      await page.evaluate(() => globalThis.probe.resumeProfiled());
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )?.[2],
      );
      const { A } = await shotPicRecords(page);
      assert.equal(A[2], '0,0,254');
      assert.equal(A[1], undefined);
    },
  ],
  [
    'Q881: a SET without a frame preserves a matching capture from another tab',
    async (page) => {
      const other = await page.context().newPage();
      await other.goto(page.url());
      const connect = await openApp(page, false, false);
      const connectOther = await openApp(other, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      for (const [tab, jackIn] of [
        [page, connect],
        [other, connectOther],
      ]) {
        await jackIn('A');
        await tab.waitForFunction(
          () => !document.getElementById('keySet').disabled,
        );
      }
      await page.evaluate(() => (globalThis.probe.holdShotPost = 'A'));
      await setSlot(page, 1, 'center');
      await page.waitForFunction(() => globalThis.probe.finishShotPost);
      await page.clock.runFor(40);
      await colorSnapshots(other, 'blue');
      await other.locator('#shot').evaluate((b) => b.click());
      await other.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )?.[1],
      );
      const before = await rawPics(other);
      assert.equal((await shotPicRecords(other)).A[1], '0,0,254');
      await page.clock.runFor(40);
      await page.evaluate(() => globalThis.probe.finishShotPost(200));
      await statusIs(page, /^Shot 1 saved/);
      await settleShotPics(page);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        [],
      );
      assert.ok(
        (await rawPics(page)) === before,
        'SET changed the other tab’s stored pictures',
      );
    },
  ],
  [
    'a thumbnail decoded on the same bridge still fills its shots',
    async (page) => {
      // No seeded panoramas: restoring one would wait on the held decodes.
      const connect = await openApp(page, false, false);
      await colorSnapshots(page, 'red');
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await holdDecodes(page, true);
      await page.clock.fastForward(305);
      await page.waitForFunction(() => globalThis.probe.heldDecodes >= 2);
      await page.evaluate(async () => {
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
      });
      await page.waitForFunction(() =>
        globalThis.testStoredPictures('gm-shotpics:' + location.origin + '/A'),
      );
      const records = await shotPicRecords(page);
      assert.equal(records.B, null);
      assert.deepEqual(
        records.A,
        Object.fromEntries(
          Array.from({ length: 9 }, (_, i) => [String(i + 1), 'red']),
        ),
      );
    },
  ],
  ...['measured', 'defaults', 'range only'].map((response) => [
    `Q740: a fresh bridge with ${response} never inherits the preceding bridge's aim`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      const a = {
        pan: 12,
        tilt: 3,
        panMin: -90,
        panMax: 90,
        tiltMin: -20,
        tiltMax: 20,
        fovH: 50,
        fovV: 30,
        tiltDegPerUnit: 0.5,
      };
      const b = {
        pan: -7,
        tilt: -2,
        panMin: -45,
        panMax: 45,
        tiltMin: -10,
        tiltMax: 10,
        fovH: 80,
        fovV: 45,
        tiltDegPerUnit: 0.8,
      };
      const { fovH, fovV, tiltDegPerUnit, ...range } = b;
      // Keep all of B's aim/lens/cache absent while A's debounce is pending.
      await page.evaluate(
        ({ a, b }) => {
          globalThis.probe.aimResponses = { A: a, B: b };
          globalThis.probe.holdAim = 'B';
        },
        {
          a,
          b:
            response === 'measured'
              ? b
              : response === 'defaults'
                ? { updated: 0 }
                : range,
        },
      );
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      // Paint A once so its sphere also holds calibration, while its 800 ms
      // aim-save debounce is still pending.
      await page.clock.runFor(300);
      await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
      await connect('B');
      await page.waitForFunction(() => globalThis.probe.resumeAim);
      await page.clock.runFor(1000);
      assert.deepEqual(
        await page.evaluate(() => ({
          posts: globalThis.probe.aimPosts,
          cache: localStorage.getItem('gm-aim:' + location.origin + '/B'),
        })),
        { posts: [], cache: null },
      );
      await page.evaluate(() => globalThis.probe.resumeAim());
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.runFor(1000);
      const expected =
        response === 'measured'
          ? b
          : response === 'defaults'
            ? { pan: 0, tilt: 0 }
            : range;
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
      const { pan, tilt, panMin, panMax, tiltMin, tiltMax } = expected;
      assert.deepEqual(
        await page.evaluate(() =>
          JSON.parse(localStorage.getItem('gm-aim:' + location.origin + '/B')),
        ),
        {
          trusted: true,
          pan,
          tilt,
          limits:
            response === 'defaults'
              ? null
              : { panMin, panMax, tiltMin, tiltMax },
          lens: response === 'measured' ? { fovH, fovV, tiltDegPerUnit } : null,
        },
      );
      // A later reload can still learn and persist B's measured calibration.
      await page.evaluate((b) => {
        globalThis.probe.holdAim = null;
        globalThis.probe.aimResponses.B = b;
      }, b);
      await connect('B');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.runFor(1000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
      assert.deepEqual((await cachedAim(page, 'B')).lens, {
        fovH,
        fovV,
        tiltDegPerUnit,
      });
    },
  ]),
  [
    'Q740: aim debounce saves a user nudge when the bridge stays selected',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      const aim = {
        pan: 12,
        tilt: 3,
        panMin: -90,
        panMax: 90,
        tiltMin: -20,
        tiltMax: 20,
        fovH: 50,
        fovV: 30,
        tiltDegPerUnit: 0.5,
      };
      await page.evaluate((a) => {
        globalThis.probe.aimResponses = { A: a };
      }, aim);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
      await nudgeRight(page);
      await page.clock.runFor(1000);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.aimPosts), [
        ['A', { ...aim, pan: aim.pan + 10 }],
      ]);
    },
  ],
  [
    'Q1237: Forget keeps a pending Jack-in flatlined after its status body arrives',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.auth = [];
        document.getElementById('token').value = 'expired-test-token';
        const fetch = window.fetch;
        window.fetch = async (url, options) => {
          const response = await fetch(url, options);
          if (url.endsWith('/api/status') && response.ok) {
            const json = response.json.bind(response);
            response.json = async () => {
              const body = await json();
              await new Promise((resolve) => (probe.releaseStatus = resolve));
              return body;
            };
          }
          return response;
        };
      });
      await connect('A');
      await page.waitForFunction(() => globalThis.probe.releaseStatus);
      await page.locator('#forgetIce').evaluate((button) => button.click());
      await statusIs(page, /^ICE forgotten/);
      await page.evaluate(() => globalThis.probe.releaseStatus());
      await page.clock.runFor(3500);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.auth), [
        {
          resource: 'status',
          bearer: 'Bearer expired-test-token',
          allowed: true,
        },
      ]);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.handshakes), [
        'A',
      ]);
      assert.equal(await page.locator('#hConn').textContent(), 'FLATLINE');
      for (const id of ['live', 'shot', 'sayGo', 'keySet', 'jackOut'])
        assert.ok(await page.locator('#' + id).isDisabled(), id);
      assert.equal(
        await page.evaluate(() => localStorage.getItem('token')),
        null,
      );
      assert.equal(await page.locator('#token').inputValue(), '');
      assert.equal(
        await page.locator('#status').textContent(),
        'ICE forgotten. This browser no longer holds the token.',
      );
    },
  ],
  ...[
    ['an empty body', ''],
    ['an empty object', '{}'],
    ['null', 'null'],
    ['a missing night mode', '{"inNightVision":false}'],
    ['a missing infrared flag', '{"night":"auto"}'],
    ['a non-string night mode', '{"night":false,"inNightVision":false}'],
    ['a non-boolean infrared flag', '{"night":"auto","inNightVision":"false"}'],
  ].map(([label, body]) => [
    `Q1268: HTTP 200 with ${label} fails the Jack-in`,
    async (page) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate((body) => (globalThis.probe.statusBody = body), body);
      await connect('A');
      await page.waitForFunction(
        () =>
          document.querySelector('#radar .netlabel').textContent !==
          'TRACING ROUTE',
      );
      assert.deepEqual(await radar(page), {
        hidden: false,
        label: 'NO CARRIER',
      });
      assert.equal(await page.locator('#hConn').textContent(), 'FLATLINE');
      assert.match(
        await page.locator('#status').textContent(),
        /Lost the angle/,
      );
      for (const id of ['live', 'shot', 'sayGo', 'jackOut'])
        assert.ok(await page.locator('#' + id).isDisabled(), id);
      await page.clock.runFor(500);
      assert.equal((await radar(page)).hidden, true);
    },
  ]),
  ...['first Jack-in', 'switch from A'].map((scenario) => [
    `Q1264: a stalled ${scenario} has its own HUD and camera controls`,
    async (page) => {
      const connect = await openApp(page, false, false);
      const switching = scenario === 'switch from A';
      if (switching) {
        await connect('A');
        await statusIs(page, /Night vision:/);
      }
      // Hold an accepted Clock response from A. Its follow-up Rig read
      // must not borrow B's credentials while B is still connecting.
      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.cameraCalls = [];
        const fetch = window.fetch;
        window.fetch = async (url, options) => {
          const path = new URL(url).pathname;
          if (/\/api\/(info|clock|night)$/.test(path)) {
            probe.cameraCalls.push([path, options.headers.Authorization]);
            if (path === '/A/api/clock')
              await new Promise((resolve) => (probe.finishClock = resolve));
          }
          return fetch(url, options);
        };
        document.getElementById('token').value = 'test-b';
      });
      if (switching)
        await page.evaluate(() => {
          globalThis.probe.clockDone = document
            .getElementById('clock')
            .onclick();
        });
      await holdHandshake(page, 'status', 'body', 'B');
      await connect('B');
      await page.waitForFunction(() => globalThis.probe.releaseHandshake);
      assert.equal(await page.locator('#hConn').textContent(), 'CONNECTING');
      assert.equal(
        await page.locator('#uplinkState').textContent(),
        'Connecting',
      );
      assert.ok(await page.locator('#jackOut').isEnabled());
      const controls = ['infoLoad', 'night', 'clock'];
      for (const id of controls)
        assert.ok(await page.locator('#' + id).isDisabled(), id);
      await page.evaluate(async () => {
        const probe = globalThis.probe;
        probe.finishClock?.();
        await probe.clockDone;
        for (const id of ['infoLoad', 'night', 'clock'])
          document.getElementById(id).click();
      });
      const calls = () => page.evaluate(() => globalThis.probe.cameraCalls);
      const previous = switching ? [['/A/api/clock', 'Bearer ']] : [];
      assert.deepEqual(await calls(), previous);
      assert.equal(
        await page.locator('#status').textContent(),
        'Jacking in...',
      );
      if (!switching) {
        await page.locator('#jackOut').click();
        await page.evaluate(() => globalThis.probe.releaseHandshake());
        await page.clock.runFor(5100);
        assert.equal(await page.locator('#hConn').textContent(), 'FLATLINE');
        assert.ok(await page.locator('#jackOut').isDisabled());
        assert.equal(
          await page.locator('#status').textContent(),
          'Jacked out. Line closed.',
        );
        assert.equal(
          await page.evaluate(() => localStorage.getItem('token')),
          'test-b',
        );
        assert.deepEqual(await calls(), []);
        return;
      }
      await page.evaluate(() => globalThis.probe.releaseHandshake());
      await statusIs(page, /Night vision:/);
      assert.equal(await page.locator('#hConn').textContent(), 'JACKED IN');
      for (const id of controls)
        assert.ok(await page.locator('#' + id).isEnabled(), id);
      await page.evaluate(async () => {
        await document.getElementById('infoLoad').onclick();
        await document.getElementById('night').onchange();
        await document.getElementById('clock').onclick();
      });
      assert.deepEqual(await calls(), [
        ...previous,
        ...['info', 'info', 'night', 'clock', 'info'].map((resource) => [
          '/B/api/' + resource,
          'Bearer test-b',
        ]),
      ]);
    },
  ]),
  [
    'Q1274: keyboard Jack out aborts the first status request and keeps the saved token',
    async (page) => {
      await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => (globalThis.probe.nativeStatus = true));
      await page.route('**/A/api/status', () => {
        // Leave the browser fetch pending until Jack out aborts it.
      });
      const jackOut = page.locator('#jackOut');
      assert.ok(await jackOut.isDisabled());
      await page.locator('#addr').fill(new URL('/A', page.url()).href);
      await page.keyboard.press('Tab');
      await page.keyboard.type('q1274-test-token');
      await page.keyboard.press('Tab');
      assert.ok(await page.locator('#conn button[type=submit]:focus').count());
      const pending = page.waitForRequest('**/A/api/status');
      await page.keyboard.press('Enter');
      const request = await pending;
      await page.clock.fastForward(6000);
      assert.ok(await jackOut.isEnabled());
      await page.keyboard.press('Tab');
      assert.ok(await page.locator('#jackOut:focus').count());
      const aborted = page.waitForEvent('requestfailed', {
        predicate: (r) => r === request,
      });
      await page.keyboard.press('Enter');
      await aborted;
      assert.match(request.failure().errorText, /ERR_ABORTED/);
      assert.equal(await page.locator('#hConn').textContent(), 'FLATLINE');
      assert.equal(
        await page.evaluate(() => localStorage.getItem('token')),
        'q1274-test-token',
      );
    },
  ],
  ...[
    'same Jack-in identity',
    'equivalent address',
    'different address',
    'different token',
    'late receipt',
  ].map((scenario) => [
    scenario === 'equivalent address'
      ? 'Q1288: speech job survives an equivalent bridge URL'
      : `Q1278: speech job survives reconnect (${scenario})`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await connect('A');
      await statusIs(page, /Night vision:/);
      await page.evaluate((hold) => {
        const probe = globalThis.probe;
        const fetch = window.fetch;
        probe.sayPosts = [];
        probe.sayPolls = [];
        probe.sayReply = { status: 'speaking' };
        window.fetch = async (url, options) => {
          const path = new URL(url).pathname;
          const call = [path, options?.headers?.Authorization];
          if (path.endsWith('/api/say')) {
            probe.sayPosts.push(call);
            if (hold)
              await new Promise((resolve) => (probe.acceptSay = resolve));
            return Response.json({ id: '0123456789ab' }, { status: 202 });
          }
          if (path.includes('/api/say/')) {
            probe.sayPolls.push(call);
            return Response.json(probe.sayReply, {
              status: probe.sayReply.error ? 404 : 200,
            });
          }
          return fetch(url, options);
        };
        document.getElementById('sayText').value = 'Test line';
        document.getElementById('sayForm').requestSubmit();
      }, scenario === 'late receipt');
      const speak = page.locator('#sayGo');
      const status = page.locator('#sayStatus');
      const text = page.locator('#sayText');
      if (scenario !== 'late receipt') {
        await page.clock.runFor(1000);
        assert.equal(await status.textContent(), 'On air.');
      }
      if (scenario === 'different address' || scenario === 'different token') {
        if (scenario === 'different token')
          await page.evaluate(
            () => (document.getElementById('token').value = 'other-token'),
          );
        await connect(scenario === 'different address' ? 'B' : 'A');
        await statusIs(page, /Night vision:/);
        await page.clock.runFor(1100);
        assert.equal(await status.textContent(), 'Quiet on the line.');
        assert.ok(await speak.isEnabled());
        await page.evaluate(
          () => (document.getElementById('token').value = ''),
        );
      }
      await connect(scenario === 'equivalent address' ? './A' : 'A');
      await statusIs(page, /Night vision:/);
      assert.ok(await speak.isDisabled());
      assert.equal(await text.inputValue(), 'Test line');
      // Both an ordinary press and an independent form submission stay fenced.
      await speak.evaluate((button) => {
        button.click();
        button.form.requestSubmit();
      });
      const polls = () => page.evaluate(() => globalThis.probe.sayPolls);
      const before = (await polls()).length;
      await page.evaluate((late) => {
        globalThis.probe.sayReply = late
          ? { error: 'no such say' }
          : { status: 'done' };
        globalThis.probe.acceptSay?.();
      }, scenario === 'late receipt');
      await page.clock.runFor(1100);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.sayPosts), [
        ['/A/api/say', 'Bearer '],
      ]);
      assert.deepEqual(
        await polls(),
        Array(before + 1).fill(['/A/api/say/0123456789ab', 'Bearer ']),
      );
      if (scenario === 'late receipt') {
        assert.match(await status.textContent(), /outcome unknown/i);
        assert.equal(await text.inputValue(), 'Test line');
      } else {
        assert.equal(await status.textContent(), 'Done. Said it.');
        assert.equal(await text.inputValue(), '');
      }
      assert.ok(await speak.isEnabled());
    },
  ]),
  [
    'Q1289: automatic Jack-in resumes the accepted speech job after reload',
    async (page) => {
      const connect = await openApp(page, false, false);
      const token = 'reload-fixture-token';
      const line = 'Synthetic reload line';
      const id = '123456789abc';
      let posts = 0;
      let polls = 0;
      let speaking = true;
      await page.route('**/A/api/**', (route) => {
        const request = route.request();
        const resource = new URL(request.url()).pathname.slice(
          '/A/api/'.length,
        );
        if (resource === 'say' || resource.startsWith('say/')) {
          assert.equal(request.headers().authorization, 'Bearer ' + token);
          if (resource === 'say') {
            assert.equal(request.method(), 'POST');
            posts++;
            return route.fulfill({ status: 202, json: { id } });
          }
          assert.equal(request.method(), 'GET');
          assert.equal(resource, 'say/' + id);
          polls++;
          return route.fulfill({
            json: { status: speaking ? 'speaking' : 'done' },
          });
        }
        return route.fulfill({
          json: { status: cameraStatus, shots: [], voices: [] }[resource] ?? {
            ok: true,
          },
        });
      });
      await page.evaluate((token) => {
        globalThis.probe.nativeSay = true;
        document.getElementById('token').value = token;
      }, token);
      await connect('A');
      await statusIs(page, /Night vision:/);
      const submit = () =>
        page.evaluate((line) => {
          document.getElementById('sayText').value = line;
          document.getElementById('sayForm').requestSubmit();
        }, line);
      const sayStatusIs = (line) =>
        page.waitForFunction(
          (line) => document.getElementById('sayStatus').textContent === line,
          line,
        );
      const reload = async () => {
        await page.reload();
        await statusIs(page, /Night vision:/);
      };
      await submit();
      await sayStatusIs('On air.');
      const before = polls;
      await reload();
      const speak = page.locator('#sayGo');
      assert.ok(
        await speak.isDisabled(),
        'reload must fence a second submission',
      );
      await submit();
      await sayStatusIs('On air.');
      assert.ok(polls > before);
      assert.equal(posts, 1);
      const stored = await page.evaluate(() => JSON.stringify(sessionStorage));
      assert.ok(stored.includes(id));
      assert.ok(!stored.includes(token) && !stored.includes(line));
      speaking = false;
      await page.clock.runFor(1100);
      await sayStatusIs('Done. Said it.');
      assert.ok(await speak.isEnabled());
      await reload();
      await sayStatusIs('Quiet on the line.');
      assert.ok(await speak.isEnabled());
      speaking = true;
      await submit();
      await sayStatusIs('On air.');
      await page.locator('#forgetIce').evaluate((button) => button.click());
      assert.ok(
        !(await page.evaluate(() => JSON.stringify(sessionStorage))).includes(
          id,
        ),
      );
      assert.equal(posts, 2);
    },
  ],
  [
    'Q1291: speech jobs that fail after Jack out do not accumulate',
    async (page) => {
      const connect = await openApp(page, false, false, 'say-jobs');
      await page.evaluate(() => {
        const probe = globalThis.probe;
        const fetch = window.fetch;
        probe.sayPosts = [];
        window.fetch = async (url, options) => {
          const path = new URL(url).pathname;
          if (path.endsWith('/api/say')) {
            probe.sayPosts.push(path);
            await new Promise((resolve) => (probe.rejectSay = resolve));
            return Response.json({ error: 'text too long' }, { status: 400 });
          }
          return fetch(url, options);
        };
      });
      // Pending jobs by their endpoint; kept verdicts exactly as stored, key
      // and record, so a token or typed alias in either one shows (Q1306).
      const jobs = () =>
        page.evaluate(() => {
          const { pending, outcomes } = globalThis.testSayJobs();
          const shape = (job) => ({
            place: new URL(job.place).pathname,
            text: 'text' in job,
            // The identity and its receipt key derive from the token.
            credential: ['credential', 'identity', 'receiptKey'].some(
              (key) => key in job,
            ),
          });
          return {
            pending: pending.map(shape),
            outcomes: JSON.parse(JSON.stringify(outcomes)),
          };
        });
      const origin = new URL(page.url()).origin;
      // Each submission is numbered, so a slower older POST cannot replace
      // a newer verdict (Q1303); C1 is the first, C6 the sixth.
      const kept = (name) => {
        const place = `${origin}/${name}/api/say`;
        const order = Number(name.slice(1));
        return [place, { order, line: busy }];
      };
      const status = page.locator('#sayStatus');
      const busy = "Line's busy.";
      const names = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6'];
      const label = 'discarded-fixture-label';
      for (const [i, name] of names.entries()) {
        await page.evaluate(
          (i) => (document.getElementById('token').value = 'token-' + i),
          i,
        );
        // Each Jack-in types an alias whose label the endpoint drops (Q1307).
        await connect(`${label}/../${name}`);
        await statusIs(page, /Night vision:/);
        await page.evaluate(() => {
          document.getElementById('sayText').value = 'Test line';
          document.getElementById('sayForm').requestSubmit();
        });
        await page.waitForFunction(
          (n) => globalThis.probe.sayPosts.length === n,
          i + 1,
        );
        await page.locator('#jackOut').evaluate((b) => b.click());
        await page.evaluate(() => globalThis.probe.rejectSay());
        await page.waitForFunction(
          () => !globalThis.testSayJobs().pending.length,
        );
        // Jack out left the Speak panel quiet; the failure is not shown there.
        assert.notEqual(await status.textContent(), busy);
      }
      // No pending record remains, and only the newest four verdicts stay:
      // each a fresh record under its canonical endpoint, without its text,
      // credential or typed alias.
      const stored = await jobs();
      assert.deepEqual(stored, {
        pending: [],
        outcomes: names.slice(2).map(kept),
      });
      for (const secret of ['token-', label, 'Test line', '..'])
        assert.ok(!JSON.stringify(stored).includes(secret), secret);
      // A returning Jack-in on an evicted address sees a quiet line.
      await connect('C1');
      await statusIs(page, /Night vision:/);
      assert.equal(await status.textContent(), 'Quiet on the line.');
      assert.ok(await page.locator('#sayGo').isEnabled());
      // One on a kept address sees its verdict once it connects, which
      // consumes it, through another equivalent URL and a replacement
      // accepted token: the verdict is kept by endpoint alone (Q1306).
      await page.evaluate(
        () => (document.getElementById('token').value = 'replacement-token'),
      );
      await connect('./C6');
      await statusIs(page, /Night vision:/);
      assert.equal(await status.textContent(), busy);
      assert.ok(await page.locator('#sayGo').isEnabled());
      assert.deepEqual((await jobs()).outcomes, ['C3', 'C4', 'C5'].map(kept));
      // Forget clears the rest.
      await page.locator('#forgetIce').evaluate((b) => b.click());
      assert.deepEqual(await jobs(), { pending: [], outcomes: [] });
      assert.equal(await status.textContent(), 'Quiet on the line.');
    },
  ],
  ...['before', 'after'].map((when) => [
    `Q1303: an older POST rejected ${when} a newer success stays consumed`,
    async (page) => {
      const { connect, submit, reject } = await openSpeechRace(page);
      const status = page.locator('#sayStatus');
      await connect();
      await statusIs(page, /Night vision:/);
      if (when === 'before') await reject();
      await submit('Second line');
      await page.clock.runFor(1100);
      assert.equal(await status.textContent(), 'Done. Said it.');
      if (when === 'after') await reject();
      await connect();
      await statusIs(page, /Night vision:/);
      assert.equal(await status.textContent(), 'Quiet on the line.');
      assert.deepEqual(await page.evaluate(() => globalThis.probe.sayPosts), [
        'Bearer first-token',
        'Bearer replacement-token',
      ]);
    },
  ]),
  ...[false, true].map((pending) => [
    `Q1304: Jack-in selects the ${pending ? 'pending job' : 'new verdict'} after nudge reconciliation`,
    async (page) => {
      const { connect, submit, reject } = await openSpeechRace(page);
      if (pending) {
        await connect('A');
        await statusIs(page, /Night vision:/);
        await submit('Second line');
        await page.waitForFunction(() =>
          globalThis.testSayJobs().pending.some((j) => j.id === 'second-line'),
        );
      }
      await page.locator('#jackOut').evaluate((b) => b.click());
      await page.evaluate(() => {
        localStorage.setItem(
          'gm-aim:' + location.origin + '/./A',
          JSON.stringify({
            trusted: true,
            pan: 0,
            tilt: 0,
            pendingMoves: ['held-nudge'],
          }),
        );
        globalThis.probe.holdMoveReconcile = true;
      });
      await connect();
      await page.waitForFunction(() => globalThis.probe.resumeMoveReconcile);
      await reject();
      assert.equal(await page.locator('#hConn').textContent(), 'CONNECTING');
      await page.evaluate(() => globalThis.probe.resumeMoveReconcile());
      await statusIs(page, /Nudge checked/);
      const status = page.locator('#sayStatus');
      if (pending) {
        // No status read has answered this Jack-in yet (Q1310).
        assert.equal(
          await status.textContent(),
          'Back on the line. Checking on the job.',
        );
        assert.ok(await page.locator('#sayGo').isDisabled());
        await page.clock.runFor(1100);
        assert.equal(await status.textContent(), 'Done. Said it.');
      } else {
        assert.equal(await status.textContent(), "Line's busy.");
        assert.ok(await page.locator('#sayGo').isEnabled());
      }
      await connect();
      await statusIs(page, /Night vision:/);
      assert.equal(await status.textContent(), 'Quiet on the line.');
    },
  ]),
  // Q1311: with the same token the reconnect owns the very job whose POST is
  // rejected during reconciliation, so a pending job chosen before
  // reconciliation ends would hide the verdict and keep Speak fenced.
  [
    'Q1304: a same-token Jack-in shows the verdict that lands during nudge reconciliation (Q1311)',
    async (page) => {
      const { connect, reject } = await openSpeechRace(page);
      await page.locator('#jackOut').evaluate((b) => b.click());
      await page.evaluate(() => {
        localStorage.setItem(
          'gm-aim:' + location.origin + '/./A',
          JSON.stringify({
            trusted: true,
            pan: 0,
            tilt: 0,
            pendingMoves: ['held-nudge'],
          }),
        );
        globalThis.probe.holdMoveReconcile = true;
      });
      // The equivalent address and the original token: the same identity.
      await connect('./A', 'first-token');
      await page.waitForFunction(() => globalThis.probe.resumeMoveReconcile);
      assert.equal(
        (await page.evaluate(() => globalThis.testSayJobs().pending)).length,
        1,
      );
      await reject();
      assert.equal(await page.locator('#hConn').textContent(), 'CONNECTING');
      await page.evaluate(() => globalThis.probe.resumeMoveReconcile());
      await statusIs(page, /Nudge checked/);
      assert.equal(await page.locator('#hConn').textContent(), 'JACKED IN');
      assert.equal(
        await page.locator('#sayStatus').textContent(),
        "Line's busy.",
      );
      assert.ok(await page.locator('#sayGo').isEnabled());
      assert.deepEqual(await page.evaluate(() => globalThis.testSayJobs()), {
        pending: [],
        outcomes: [],
      });
      assert.deepEqual(await page.evaluate(() => globalThis.probe.sayPosts), [
        'Bearer first-token',
      ]);
    },
  ],
  // Q1310: after Jack out a pending job's last reading is not shown as news,
  // and a resumed Jack-in shows a checking line until its own first read.
  // Queue positions the bridge cannot vouch for never reach the page.
  [
    'Q1310: a resumed speech job hides stale and invalid status until a fresh read',
    async (page) => {
      const connect = await openApp(page, false, false, 'say-jobs');
      await connect('A');
      await statusIs(page, /Night vision:/);
      const marker = 'q1310-marker-' + 'm'.repeat(1037);
      await page.evaluate(() => {
        const probe = globalThis.probe;
        const fetch = window.fetch;
        probe.sayReplies = [{ status: 'speaking' }];
        probe.sayPolls = 0;
        window.fetch = async (url, options) => {
          const path = new URL(url).pathname;
          if (path === '/A/api/say')
            return Response.json({ id: 'q1310-job' }, { status: 202 });
          if (path === '/A/api/say/q1310-job') {
            probe.sayPolls++;
            if (probe.holdSayPoll) {
              probe.holdSayPoll = false;
              await new Promise((resolve) => (probe.releaseSayPoll = resolve));
            }
            return Response.json(probe.sayReplies.shift());
          }
          return fetch(url, options);
        };
        document.getElementById('sayText').value = 'Test line';
        document.getElementById('sayForm').requestSubmit();
      });
      const status = page.locator('#sayStatus');
      const speak = page.locator('#sayGo');
      await page.clock.runFor(1000);
      await page.waitForFunction(
        () => document.getElementById('sayStatus').textContent === 'On air.',
      );
      // Every text the status shows from here on, transient ones included.
      await page.evaluate(() => {
        const shown = (globalThis.probe.sayShown = []);
        new MutationObserver((records) => {
          for (const record of records)
            for (const node of record.addedNodes) shown.push(node.textContent);
        }).observe(document.getElementById('sayStatus'), { childList: true });
      });
      const shown = () => page.evaluate(() => globalThis.probe.sayShown);
      const paused = 'Line dropped. The job may still be running.';
      const checking = 'Back on the line. Checking on the job.';
      await page.locator('#jackOut').evaluate((b) => b.click());
      assert.equal(await page.locator('#hConn').textContent(), 'FLATLINE');
      assert.equal(await status.textContent(), paused);
      // Five minutes later the bridge has moved on; the page has not read it.
      await page.clock.runFor(300_000);
      assert.equal(await status.textContent(), paused);
      assert.equal(
        (await page.evaluate(() => globalThis.testSayJobs().pending)).length,
        1,
      );
      // Reconnect and hold the first status read of the new Jack-in.
      await page.evaluate((marker) => {
        const probe = globalThis.probe;
        probe.holdSayPoll = true;
        probe.sayReplies = [
          { status: 'queued', ahead: -1 },
          { status: 'queued' },
          { status: 'queued', ahead: marker },
          { status: 'queued', ahead: 1.5 },
          { status: 'queued', ahead: 2 },
          { status: 'done' },
        ];
      }, marker);
      const polls = await page.evaluate(() => globalThis.probe.sayPolls);
      await connect('A');
      await statusIs(page, /Night vision:/);
      assert.equal(await status.textContent(), checking);
      assert.ok(await speak.isDisabled());
      await page.clock.runFor(1000);
      await page.waitForFunction(() => globalThis.probe.releaseSayPoll);
      assert.equal(
        await page.evaluate(() => globalThis.probe.sayPolls),
        polls + 1,
      );
      assert.equal(await status.textContent(), checking);
      assert.ok(await speak.isDisabled());
      let count = (await shown()).length;
      await page.evaluate(() => globalThis.probe.releaseSayPoll());
      for (let i = 0; i < 6; i++) {
        await page.waitForFunction((n) => {
          return globalThis.probe.sayShown.length > n;
        }, count);
        count = (await shown()).length;
        if (i < 5) await page.clock.runFor(1000);
      }
      const texts = await shown();
      assert.deepEqual(texts, [
        paused,
        'Quiet on the line.',
        checking,
        'Waiting for the floor.',
        'Waiting for the floor.',
        'Waiting for the floor.',
        'Waiting for the floor.',
        'Waiting for the floor. 2 ahead.',
        'Done. Said it.',
      ]);
      for (const bad of ['On air.', '-1', 'undefined', 'q1310-marker', '1.5'])
        assert.ok(!texts.some((text) => text.includes(bad)), bad);
      assert.ok(await speak.isEnabled());
    },
  ],
  [
    'Q1305: a replayed speech verdict retains only page-owned text',
    async (page) => {
      const { connect, reject } = await openSpeechRace(page);
      await page.locator('#jackOut').evaluate((b) => b.click());
      await reject('Synthetic draft ' + 'x'.repeat(4096));
      assert.deepEqual(await page.evaluate(() => globalThis.testSayJobs()), {
        pending: [],
        outcomes: [
          [
            new URL('/A/api/say', page.url()).href,
            { order: 1, line: "Line's busy." },
          ],
        ],
      });
      await connect();
      await statusIs(page, /Night vision:/);
      assert.equal(
        await page.locator('#sayStatus').textContent(),
        "Line's busy.",
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.testSayJobs().outcomes),
        [],
      );
    },
  ],
  [
    'Q1305: a long live speech diagnostic wraps inside the Speak form',
    async (page) => {
      const { reject } = await openSpeechRace(page);
      const suffix = 'x'.repeat(4096);
      await reject('Synthetic draft ' + suffix);
      // Only a short excerpt of the diagnostic is shown live (Q1308).
      const shown = await page.locator('#sayStatus').textContent();
      assert.ok(shown.startsWith("Line's busy. Synthetic draft xxx"), shown);
      assert.ok(shown.endsWith('…') && shown.length < 200, shown);
      await page.addScriptTag({ content: axe.source });
      for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        for (const theme of ['dark', 'light']) {
          const fits = await page.evaluate((theme) => {
            if (document.documentElement.dataset.theme !== theme)
              document.getElementById('theme').click();
            const form = document.getElementById('sayForm');
            const status = document.getElementById('sayStatus');
            return (
              status.scrollWidth <= status.clientWidth &&
              form.scrollWidth <= form.clientWidth &&
              document.documentElement.scrollWidth <= innerWidth
            );
          }, theme);
          assert.ok(fits, `Speak overflows at ${width}px in ${theme}`);
          const violations = await page.evaluate(async () =>
            (await window.axe.run('#sayForm')).violations.map(({ id }) => id),
          );
          assert.deepEqual(violations, [], `${width}px ${theme}`);
        }
      }
    },
  ],
  [
    'Q1308: a long live speech error leaves the camera preview usable',
    async (page) => {
      const sizes = (theme) =>
        page.evaluate((theme) => {
          if (document.documentElement.dataset.theme !== theme)
            document.getElementById('theme').click();
          const box = (el) => el.getBoundingClientRect();
          const stage = box(document.getElementById('stage'));
          return {
            width: stage.width,
            height: stage.height,
            status: box(document.getElementById('sayStatus')).height,
            voiceTop: box(document.querySelector('.sayopts summary')).top,
            scroll: document.documentElement.scrollWidth,
          };
        }, theme);
      const { reject } = await openSpeechRace(page);
      const before = {};
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        before[width] = await sizes('dark');
      }
      // 4,096 unbroken characters, no spaces, from the bridge.
      await reject('x'.repeat(4096));
      assert.match(
        await page.locator('#sayStatus').textContent(),
        /^Line's busy\. x+…$/,
      );
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const theme of ['dark', 'light']) {
          const after = await sizes(theme);
          const at = `${width}px ${theme}`;
          assert.ok(after.scroll <= width, `${at}: scrolls sideways`);
          // The preview keeps a usable 16:9 size: at most a few status
          // lines shorter than before the error, never collapsed.
          assert.ok(
            after.width >= before[width].width - 160 &&
              after.height >= before[width].height - 90,
            `${at}: preview ${after.width}x${after.height}, was ` +
              `${before[width].width}x${before[width].height}`,
          );
          assert.ok(
            after.width >= (width === 1440 ? 600 : 300) &&
              after.height >= (width === 1440 ? 330 : 165),
            `${at}: preview ${after.width}x${after.height}`,
          );
          assert.ok(after.status <= 160, `${at}: status ${after.status}px`);
          if (width === 1440)
            assert.ok(after.voiceTop < 900, `${at}: Voice and chime hidden`);
        }
      }
    },
  ],
  ...[
    [400, 'unknown voice', "Line's busy."],
    [504, 'gateway timeout', 'Speech outcome unknown. It may still go out.'],
    [502, 'bad gateway', 'Speech outcome unknown. It may still go out.'],
  ].map(([code, error, verdict]) => [
    `Q1309: a speech POST answered ${code} reads "${verdict}" live`,
    async (page) => {
      const { reject } = await openSpeechRace(page);
      const status = page.locator('#sayStatus');
      // Live: the verdict plus the bridge's own words.
      await reject(error, code);
      assert.equal(await status.textContent(), `${verdict} ${error}`);
      assert.ok(await page.locator('#sayGo').isEnabled());
      // Nothing is left pending or kept: the verdict was shown live.
      assert.deepEqual(await page.evaluate(() => globalThis.testSayJobs()), {
        pending: [],
        outcomes: [],
      });
    },
  ]),
  ...[
    [400, 'unknown voice', "Line's busy."],
    [504, 'gateway timeout', 'Speech outcome unknown. It may still go out.'],
  ].map(([code, error, verdict]) => [
    `Q1309: a speech POST answered ${code} after Jack out replays "${verdict}"`,
    async (page) => {
      const { connect, reject } = await openSpeechRace(page);
      await page.locator('#jackOut').evaluate((b) => b.click());
      await reject(error, code);
      const stored = await page.evaluate(() => globalThis.testSayJobs());
      assert.deepEqual(
        stored.outcomes.map(([, record]) => record.line),
        [verdict],
      );
      assert.ok(!JSON.stringify(stored).includes(error));
      await connect();
      await statusIs(page, /Night vision:/);
      assert.equal(await page.locator('#sayStatus').textContent(), verdict);
    },
  ]),
  [
    'Q1309: an accepted job whose status read gets a 504 is not "Line\'s busy."',
    async (page) => {
      const { connect, submit, reject } = await openSpeechRace(page);
      await reject();
      await page.evaluate(() => {
        const fetch = window.fetch;
        window.fetch = (url, options) =>
          new URL(url).pathname === '/A/api/say/second-line'
            ? Promise.resolve(
                Response.json({ error: 'gateway timeout' }, { status: 504 }),
              )
            : fetch(url, options);
      });
      await connect();
      await statusIs(page, /Night vision:/);
      await submit('Second line');
      await page.waitForFunction(() =>
        globalThis.testSayJobs().pending.some((j) => j.id === 'second-line'),
      );
      await page.clock.runFor(1100);
      const status = page.locator('#sayStatus');
      await page.waitForFunction(
        () => !globalThis.testSayJobs().pending.length,
      );
      assert.equal(
        await status.textContent(),
        'Speech outcome unknown. gateway timeout.',
      );
      assert.ok(!(await status.textContent()).startsWith("Line's busy"));
    },
  ],
  ...['Forget', 'finish Jack-in'].map((action) => [
    `Q1272: switch from A with B's status held, then ${action}`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await connect('A');
      await statusIs(page, /Night vision:/);
      const night = page.locator('#night');
      assert.ok(await night.isEnabled());
      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.bCalls = [];
        const fetch = window.fetch;
        window.fetch = (url, options) => {
          const path = new URL(url).pathname;
          if (path === '/A/api/say')
            return Promise.resolve(
              Response.json({ id: '0123456789ab' }, { status: 202 }),
            );
          if (path.startsWith('/B/api/')) probe.bCalls.push(path);
          if (path === '/B/api/night') {
            probe.nightPost = [
              options.method,
              options.headers.Authorization,
              JSON.parse(options.body),
            ];
            return Promise.resolve(Response.json(probe.nightPost[2]));
          }
          return fetch(url, options);
        };
        // A speech job on A is waiting for its next status poll.
        document.getElementById('sayText').value = 'Test line';
        document.getElementById('sayForm').requestSubmit();
        document.getElementById('token').value = 'token-b';
      });
      await holdHandshake(page, 'status', 'body', 'B');
      await connect('B');
      await page.waitForFunction(() => globalThis.probe.releaseHandshake);
      await page.clock.fastForward(21000);
      assert.equal(
        await page.locator('#uplinkState').textContent(),
        'Connecting',
      );
      assert.ok(await night.isDisabled());
      assert.ok(await page.locator('#jackOut').isEnabled());
      assert.ok(await page.locator('#forgetIce').isEnabled());
      await night.evaluate((input) => input.click());
      const calls = () => page.evaluate(() => globalThis.probe.bCalls);
      assert.deepEqual(await calls(), ['/B/api/hello', '/B/api/status']);
      assert.equal(
        await page.locator('#status').textContent(),
        'Jacking in...',
      );
      assert.deepEqual(await radar(page), {
        hidden: false,
        label: 'TRACING ROUTE',
      });

      if (action === 'Forget') {
        await page.locator('#forgetIce').evaluate((button) => button.click());
        await page.evaluate(() => globalThis.probe.releaseHandshake());
        await page.clock.fastForward(21000);
        await statusIs(page, /^ICE forgotten/);
        assert.ok(await night.isDisabled());
        assert.ok((await radar(page)).hidden);
        assert.deepEqual(await calls(), ['/B/api/hello', '/B/api/status']);
        return;
      }
      await page.evaluate(() => globalThis.probe.releaseHandshake());
      await statusIs(page, /Night vision:/);
      assert.equal(
        await page.locator('#uplinkState').textContent(),
        'Jacked in',
      );
      assert.ok(await night.isEnabled());
      await night.evaluate((input) => input.click());
      await statusIs(page, /Night vision: night/);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.nightPost), [
        'POST',
        'Bearer token-b',
        { mode: 'night' },
      ]);
      await page.clock.fastForward(21000);
      assert.ok(
        (await calls()).filter((path) => path === '/B/api/status').length > 1,
      );
    },
  ]),
  // Q1248: each Jack-in owns its handshake reads and its connection overlay.
  // A held status body, then Forget: the overlay goes with the request, and
  // when A's body finally arrives it cannot end B's overlay as NO CARRIER.
  ...['reduce', 'no-preference'].map((reducedMotion) => [
    `Q1248: a forgotten Jack-in's late status cannot contradict a reconnect (reduced motion ${reducedMotion === 'reduce' ? 'on' : 'off'})`,
    async (page) => {
      await page.emulateMedia({ reducedMotion });
      const connect = await openApp(page, false, false);
      await holdHandshake(page, 'status');
      await page.evaluate(() => {
        document.getElementById('token').value = 'token-a';
      });
      await connect('A');
      await page.waitForFunction(() => globalThis.probe.releaseHandshake);
      assert.deepEqual(await radar(page), {
        hidden: false,
        label: 'TRACING ROUTE',
      });
      // Q1266: Forget itself hides the overlay, in the click's own turn, and
      // no verdict follows. Waiting first would let A's own failure hide it.
      assert.deepEqual(
        await page.locator('#forgetIce').evaluate((button) => {
          const label = document.querySelector('#radar .netlabel');
          const seen = (globalThis.probe.forgetLabels = []);
          new MutationObserver(() => seen.push(label.textContent)).observe(
            label,
            { childList: true, characterData: true, subtree: true },
          );
          button.click();
          return {
            hidden: document.getElementById('radar').hidden,
            label: label.textContent,
          };
        }),
        { hidden: true, label: 'TRACING ROUTE' },
      );
      await statusIs(page, /^ICE forgotten/);
      await page.clock.runFor(60000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.forgetLabels),
        [],
      );
      assert.equal(await page.locator('#hConn').textContent(), 'FLATLINE');
      assert.equal((await radar(page)).hidden, true);
      await page.evaluate(() => {
        document.getElementById('token').value = 'token-b';
      });
      await connect('B');
      await page.waitForFunction(
        () =>
          document.getElementById('hConn').textContent === 'JACKED IN' &&
          document.querySelector('#radar .netlabel').textContent ===
            'JACKED IN',
      );
      // Record every label the radar shows from here on.
      await page.evaluate(() => {
        const label = document.querySelector('#radar .netlabel');
        const seen = (globalThis.probe.radarLabels = []);
        new MutationObserver(() => seen.push(label.textContent)).observe(
          label,
          { childList: true, characterData: true, subtree: true },
        );
        globalThis.probe.releaseHandshake();
      });
      await page.clock.runFor(5000);
      assert.ok(
        !(await page.evaluate(() => globalThis.probe.radarLabels)).includes(
          'NO CARRIER',
        ),
      );
      assert.deepEqual(await radar(page), { hidden: true, label: 'JACKED IN' });
      assert.equal(await page.locator('#hConn').textContent(), 'JACKED IN');
      assert.doesNotMatch(
        await page.locator('#status').textContent(),
        /Lost the angle|Nothing answered|forgotten/,
      );
      assert.equal(
        await page.evaluate(() => localStorage.getItem('token')),
        'token-b',
      );
    },
  ]),
  // Q1266: Jack in to B straight over A's pending Jack-in. B's start() takes
  // the overlay before A's aborted status read runs A's finalizer, so A's
  // net.end(false) is stale and must leave B tracing until B answers.
  ...['reduce', 'no-preference'].map((reducedMotion) => [
    `Q1266: a superseded Jack-in's finalizer cannot end the next one's overlay (reduced motion ${reducedMotion === 'reduce' ? 'on' : 'off'})`,
    async (page) => {
      await page.emulateMedia({ reducedMotion });
      const connect = await openApp(page, false, false);
      await holdHandshake(page, 'status');
      await page.evaluate(() => {
        document.getElementById('token').value = 'token-a';
      });
      await connect('A');
      await page.waitForFunction(() => globalThis.probe.releaseHandshake);
      assert.deepEqual(await radar(page), {
        hidden: false,
        label: 'TRACING ROUTE',
      });
      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.releaseHandshake = null;
        const radar = document.getElementById('radar');
        const label = radar.querySelector('.netlabel');
        const seen = (probe.radarChanges = []);
        new MutationObserver(() =>
          seen.push(
            `${radar.hidden ? 'hidden' : 'shown'} ${label.textContent}`,
          ),
        ).observe(radar, {
          attributes: true,
          attributeFilter: ['hidden'],
          childList: true,
          characterData: true,
          subtree: true,
        });
        document.getElementById('token').value = 'token-b';
      });
      await holdHandshake(page, 'status', 'headers', 'B');
      await connect('B');
      // B's status request has started, so B's hello came back: A's abort
      // (microtasks after the click) ran A's finalizer well before that.
      await page.waitForFunction(() => globalThis.probe.releaseHandshake);
      // Longer than the trace, its flash and the reduced-motion verdict.
      await page.clock.runFor(5000);
      assert.deepEqual(await radar(page), {
        hidden: false,
        label: 'TRACING ROUTE',
      });
      assert.equal(
        await page.locator('#uplinkState').textContent(),
        'Connecting',
      );
      await page.evaluate(() => globalThis.probe.releaseHandshake());
      await page.waitForFunction(
        () => document.getElementById('hConn').textContent === 'JACKED IN',
      );
      await page.clock.runFor(5000);
      assert.deepEqual(await radar(page), { hidden: true, label: 'JACKED IN' });
      const changes = await page.evaluate(() => globalThis.probe.radarChanges);
      assert.ok(
        !changes.some((change) => /NO CARRIER/.test(change)),
        changes.join(', '),
      );
      assert.equal(changes.at(-1), 'hidden JACKED IN');
      assert.equal(
        await page.evaluate(() => localStorage.getItem('token')),
        'token-b',
      );
    },
  ]),
  // Q1248: a hello or status read that never finishes is bounded: the Jack-in
  // fails with NO CARRIER and the overlay closes.
  ...['hello', 'status'].flatMap((resource) =>
    ['reduce', 'no-preference'].map((reducedMotion) => [
      `Q1248: a stalled ${resource} read ends the Jack-in (reduced motion ${reducedMotion === 'reduce' ? 'on' : 'off'})`,
      async (page) => {
        await page.emulateMedia({ reducedMotion });
        const connect = await openApp(page, false, false);
        await holdHandshake(page, resource);
        await connect('A');
        await page.waitForFunction(() => globalThis.probe.releaseHandshake);
        if (resource === 'status') {
          // Q1263: status waits for real camera work (a cold sign-in and a
          // retry), so it is still tracing well past the hello deadline.
          // Jump (the radar's frames would make a 99 s run too slow).
          await page.clock.fastForward(99000);
          await page.clock.runFor(10);
          assert.equal(
            await page.locator('#status').textContent(),
            'Jacking in...',
          );
          assert.deepEqual(await radar(page), {
            hidden: false,
            label: 'TRACING ROUTE',
          });
          await page.clock.fastForward(26000);
          await page.clock.runFor(100);
        } else await page.clock.runFor(5100);
        await statusIs(
          page,
          resource === 'hello' ? /Nothing answered/ : /did not answer in time/,
        );
        assert.equal(await page.locator('#hConn').textContent(), 'FLATLINE');
        await page.waitForFunction(
          () =>
            document.querySelector('#radar .netlabel').textContent ===
            'NO CARRIER',
        );
        await page.clock.runFor(4000);
        assert.deepEqual(await radar(page), {
          hidden: true,
          label: 'NO CARRIER',
        });
      },
    ]),
  ),
  // Q1265: Jack out and Forget end the overlay even after the Jack-in has
  // released bridgeRequest: early Jack out while a success verdict plays, and
  // Forget while a 401's NO CARRIER plays. The overlay hides on the click's
  // own turn and stays hidden through the old verdict's window.
  ...['Jack out during a success verdict', 'Forget after a 401'].flatMap(
    (path) =>
      ['reduce', 'no-preference'].map((reducedMotion) => [
        `Q1265: ${path} hides the overlay at once (reduced motion ${reducedMotion === 'reduce' ? 'on' : 'off'})`,
        async (page) => {
          await page.emulateMedia({ reducedMotion });
          const connect = await openApp(page, false, false);
          const forget = path.startsWith('Forget');
          if (forget)
            await page.evaluate(() => {
              const fetch = window.fetch;
              window.fetch = (url, options) =>
                url.endsWith('/A/api/status')
                  ? Promise.resolve(
                      Response.json({ error: 'unauthorized' }, { status: 401 }),
                    )
                  : fetch(url, options);
            });
          // Hold the verdict: no animation frame or timer runs until the
          // clock is advanced.
          await page.clock.pauseAt(
            await page.evaluate(() => Date.now() + 10000),
          );
          await connect('A');
          if (forget) await statusIs(page, /^Wrong token/);
          else
            await page.waitForFunction(
              () =>
                document.getElementById('hConn').textContent === 'JACKED IN',
            );
          // The verdict window is open: the overlay is still on screen.
          assert.equal((await radar(page)).hidden, false);
          const after = await page.evaluate((forget) => {
            const label = document.querySelector('#radar .netlabel');
            const seen = (globalThis.probe.radarLabels = []);
            new MutationObserver(() => seen.push(label.textContent)).observe(
              label,
              { childList: true, characterData: true, subtree: true },
            );
            document.getElementById(forget ? 'forgetIce' : 'jackOut').click();
            return document.getElementById('radar').hidden;
          }, forget);
          assert.equal(after, true);
          await statusIs(page, forget ? /^ICE forgotten/ : /^Jacked out/);
          await page.clock.runFor(5000);
          assert.equal((await radar(page)).hidden, true);
          assert.deepEqual(
            await page.evaluate(() => globalThis.probe.radarLabels),
            [],
          );
          assert.equal(await page.locator('#hConn').textContent(), 'FLATLINE');
          assert.match(
            await page.locator('#status').textContent(),
            forget ? /^ICE forgotten/ : /^Jacked out/,
          );
        },
      ]),
  ),
  // Q1263: a slow but valid status (hello at once, status after 6.2 s, held
  // before the headers or inside the body) still reaches JACKED IN.
  ...['headers', 'body'].flatMap((stage) =>
    ['reduce', 'no-preference'].map((reducedMotion) => [
      `Q1263: a status that answers after 6.2 s still Jacks in (${stage}, reduced motion ${reducedMotion === 'reduce' ? 'on' : 'off'})`,
      async (page) => {
        await page.emulateMedia({ reducedMotion });
        const connect = await openApp(page, false, false);
        await holdHandshake(page, 'status', stage);
        await connect('A');
        await page.waitForFunction(() => globalThis.probe.releaseHandshake);
        await page.clock.runFor(6200);
        assert.equal(
          await page.locator('#status').textContent(),
          'Jacking in...',
        );
        assert.equal((await radar(page)).label, 'TRACING ROUTE');
        await page.evaluate(() => globalThis.probe.releaseHandshake());
        await page.waitForFunction(
          () =>
            document.getElementById('hConn').textContent === 'JACKED IN' &&
            document.querySelector('#radar .netlabel').textContent ===
              'JACKED IN',
        );
        assert.doesNotMatch(
          await page.locator('#status').textContent(),
          /did not answer in time|Nothing answered/,
        );
        await page.clock.runFor(5000);
        assert.deepEqual(await radar(page), {
          hidden: true,
          label: 'JACKED IN',
        });
        assert.equal(await page.locator('#hConn').textContent(), 'JACKED IN');
      },
    ]),
  ),
  [
    'Q1276: a stalled Keychain lookup on a cold info read releases the next read',
    async (page) => {
      await page.clock.install();
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      await routeTimedCamera(page);
      // Q1292: stall each of the two lookups in turn (the item, then the
      // password read with -w), each on a fresh adapter module.
      for (const [stalled, before, after] of [
        ['item', [1, 0], [3, 1]],
        ['password', [2, 0], [4, 1]],
      ]) {
        await page.evaluate(async (stalled) => {
          const probe = (globalThis.probe = { lookups: 0, launches: 0 });
          probe.execFile = (_cmd, args, options, done) => {
            probe.lookups++;
            const password = args.includes('-w');
            if (!probe.stalled && password === (stalled === 'password')) {
              probe.stalled = true;
              probe.timeout = options.timeout;
              // Like execFile, a missing or zero timeout leaves the child running.
              if (options.timeout > 0)
                setTimeout(() => done(new Error('killed')), options.timeout);
              return;
            }
            done(null, password ? 'fixture' : '"acct"<blob>="fixture"');
          };
          probe.chromium = {
            async launch() {
              probe.launches++;
              return {
                newPage: () => ({
                  goto() {},
                  waitForTimeout() {},
                  isEnabled() {},
                  fill() {},
                  click() {},
                  waitForFunction() {},
                  evaluate: (_fn, args) => ({ name: args[1] }),
                }),
              };
            },
          };
          const camera = await import(`/timed-camera.js?stall=${stalled}`);
          probe.first = camera
            .raw('ccm_info_get')
            .catch((error) => error.message);
          probe.next = camera.raw('ccm_info_get');
        }, stalled);
        const counts = () =>
          page.evaluate(() => [
            globalThis.probe.lookups,
            globalThis.probe.launches,
          ]);
        await page.waitForFunction(() => globalThis.probe.stalled);
        assert.deepEqual(await counts(), before, stalled);
        // The 10 s ceiling, checked before the clock moves.
        assert.equal(
          await page.evaluate(() => globalThis.probe.timeout),
          10_000,
          `${stalled} lookup timeout`,
        );
        await page.clock.fastForward(10_000);
        assert.equal(
          await page.evaluate(() => globalThis.probe.first),
          'could not read the camera Keychain item',
          stalled,
        );
        assert.deepEqual(await page.evaluate(() => globalThis.probe.next), {
          name: 'ccm_info_get',
        });
        assert.deepEqual(await counts(), after, stalled);
      }
    },
  ],
  // Q1280: an infrared status read whose body stalls holds at most one poll,
  // ends at its deadline (the server sees the close), and Jack out closes
  // the next one at once; no poll starts after Jack out.
  [
    'Q1280: a stalled infrared poll body is single, bounded and closed by Jack out',
    async (page) => {
      await withHeldLine(page, async ({ held, nextHeld }) => {
        const first = await nextHeld(() => page.clock.fastForward(3000));
        assert.equal(first.path, '/A/api/status');
        // Two night vision changes each ask for a poll 3 s later.
        await page.evaluate(() => {
          const night = document.getElementById('night');
          night.checked = false;
          night.dispatchEvent(new Event('change'));
          night.dispatchEvent(new Event('change'));
        });
        await settle();
        await page.clock.fastForward(3500);
        await settle();
        assert.equal(held.length, 1);
        assert.equal(first.closed, false);
        // The deadline covers the body: 15 s after the read began.
        await page.clock.fastForward(11600);
        await assertHeldClosed(first, 'deadline-expired infrared status');
        for (let i = 0; i < 25 && held.length === 1; i++) {
          await page.clock.fastForward(1000);
          await settle();
        }
        assert.equal(held.length, 2);
        const next = held[1];
        assert.equal(next.closed, false);
        await page.locator('#jackOut').evaluate((b) => b.click());
        await assertHeldClosed(next, 'abandoned infrared status');
        await page.clock.fastForward(60000);
        await settle();
        assert.equal(held.length, 2);
      });
    },
  ],
  // Q1280 on Q1278's resumable job: a speech job read whose body stalls
  // ends at its 10 s read bound with Q1278's unknown-outcome verdict and
  // restores Speak; Jack out closes it at once and leaves the job pending.
  ...['deadline', 'Jack out'].map((ending) => [
    `Q1280: a stalled speech job body ends at ${ending === 'deadline' ? 'its deadline' : 'Jack out'}`,
    async (page) => {
      await withHeldLine(page, async ({ held, nextHeld }) => {
        await speakOnHeldLine(page, nextHeld);
        const job = await nextHeld(() => page.clock.fastForward(1000));
        assert.equal(job.path, '/A/api/say/q1280');
        if (ending === 'deadline') {
          await page.clock.fastForward(9500);
          await settle();
          assert.equal(job.closed, false);
          await page.clock.fastForward(600);
          await assertHeldClosed(job, 'deadline-expired speech job');
          await page.waitForFunction(
            () => !document.getElementById('sayGo').disabled,
          );
          assert.equal(
            await page.locator('#sayStatus').textContent(),
            'Speech outcome unknown. the bridge did not answer in time.',
          );
          await page.clock.fastForward(120000);
          await settle();
          assert.equal(held.filter((read) => read.path === job.path).length, 1);
          assert.equal(await page.locator('#sayGo').isDisabled(), false);
        } else {
          await page.clock.fastForward(100);
          await page.locator('#jackOut').evaluate((b) => b.click());
          await assertHeldClosed(job, 'abandoned speech job');
          await page.clock.fastForward(130000);
          await settle();
          assert.equal(held.filter((read) => read.path === job.path).length, 1);
          // Q1278: Jack out does not decide the job; it is still pending.
          assert.doesNotMatch(
            await page.locator('#sayStatus').textContent(),
            /outcome unknown|Done|busy/,
          );
        }
      });
    },
  ]),
  // Q1280: the whole job shares one 95 s deadline. A queue that never moves
  // ends there, and a read that starts near the end is cut at the deadline,
  // not 10 s later. Speak comes back and no job read follows.
  ...['held body', 'endless queue'].map((ending) => [
    `Q1280: a speech job ends at its overall deadline (${ending})`,
    async (page) => {
      const queued = ending === 'held body' ? 89 : Infinity;
      await withHeldLine(
        page,
        async ({ held, nextHeld, jobReads }) => {
          await speakOnHeldLine(page, nextHeld);
          const status = page.locator('#sayStatus');
          // One read a second; each answer schedules the next sleep.
          for (let i = 1; i <= Math.min(queued, 94); i++) {
            await page.clock.fastForward(1000);
            await page.waitForFunction(
              (i) =>
                document.getElementById('sayStatus').textContent ===
                `Waiting for the floor. ${i} ahead.`,
              i,
            );
          }
          if (ending === 'held body') {
            // The 90th read starts 90 s in: 5 s are left, not 10.
            const job = await nextHeld(() => page.clock.fastForward(1000));
            assert.equal(job.path, '/A/api/say/q1280');
            await page.clock.fastForward(4900);
            await settle();
            assert.equal(job.closed, false);
            assert.ok(await page.locator('#sayGo').isDisabled());
            await page.clock.fastForward(200);
            await assertHeldClosed(job, 'overall-deadline speech job');
            await page.waitForFunction(
              () => !document.getElementById('sayGo').disabled,
            );
            assert.equal(
              await status.textContent(),
              'Speech outcome unknown. the bridge did not answer in time.',
            );
          } else {
            // 94 reads answered by 94 s; the 95 s wake finds the deadline.
            await page.clock.fastForward(1000);
            await page.waitForFunction(
              () => !document.getElementById('sayGo').disabled,
            );
            assert.equal(
              await status.textContent(),
              'Speech outcome unknown. no word back from the rig.',
            );
          }
          const reads = jobReads();
          await page.clock.fastForward(120000);
          await settle();
          assert.equal(jobReads(), reads);
          assert.equal(
            held.filter((read) => read.path === '/A/api/say/q1280').length,
            ending === 'held body' ? 1 : 0,
          );
          assert.ok(await page.locator('#sayGo').isEnabled());
        },
        { queued },
      );
    },
    // About 95 steps of the page clock, each waiting for its answer.
    120000,
  ]),
  [
    'Q1273: a replacement status client gets the next camera read after a disconnect',
    async () => {
      const fixture = new URL('./fixtures/status-camera.mjs', import.meta.url);
      await withBridge(
        async ({ request }) => {
          const deadline = AbortSignal.timeout(5000);
          const info = async () =>
            (await request('/api/info', { signal: deadline })).json();
          const first = new AbortController();
          const abandoned = request('/api/status', { signal: first.signal });
          try {
            assert.deepEqual(await info(), { reads: 1, launches: 1 });
          } finally {
            first.abort();
            await assert.rejects(abandoned, { name: 'AbortError' });
          }
          const live = await request('/api/status', { signal: deadline });
          assert.equal(live.status, 200);
          assert.equal((await live.json()).night, 'read-2');
          assert.deepEqual(await info(), { reads: 2, launches: 1 });
        },
        undefined,
        { cameraSource: `export * from ${JSON.stringify(fixture.href)};` },
      );
    },
  ],
  ...['slow retry', 'permanent stall'].map((scenario) => [
    `Q1271: camera status ${scenario} gets a bounded Jack-in verdict`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5000));
      await installTimedCamera(page, scenario);
      await connect('A');
      const header = page.locator('#hConn');
      // Both cold sign-ins use the camera's two settles and session wait.
      const signIn = [4000, 19700, 1500, 14700, 1500];
      for (const ms of [...signIn, 10000, 800, ...signIn, 6400])
        await page.clock.fastForward(ms);
      // At the former 100 s deadline the retry still has 3.5 s to go.
      assert.equal(
        await page.locator('#status').textContent(),
        'Jacking in...',
      );
      assert.equal((await radar(page)).label, 'TRACING ROUTE');
      if (scenario === 'slow retry') {
        await page.clock.fastForward(3500);
        assert.equal(await header.textContent(), 'JACKED IN');
      } else {
        // The camera never answers. The bridge's own error must reach the UI
        // before the browser falls back to its transport timeout.
        await page.clock.fastForward(20000);
        await statusIs(page, /the camera did not answer in time/);
        assert.equal(await header.textContent(), 'FLATLINE');
        // The verdict arrives at the deadline. Allow the logout to settle
        // before checking that even a stalled read releases its browser.
        await page.clock.fastForward(800);
        assert.equal(await page.evaluate(() => globalThis.probe.closed), 2);
        await connect('A');
        for (const ms of signIn) await page.clock.fastForward(ms);
        assert.equal(await header.textContent(), 'JACKED IN');
      }
    },
  ]),
  // Q1247: a Jack-in reconciling a saved nudge waits 1.1 s after a 429.
  // Forget, or Forget and a Jack-in to another bridge, during that wait must
  // end its retries: no POST with an empty token, none to the replacement
  // bridge, and the nudge stays unresolved for A's next explicit Jack in.
  ...['Forget', 'Forget then Jack in to B'].map((action) => [
    `Q1247: ${action} during a nudge reconcile retry delay sends no retry`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        localStorage.setItem(
          'gm-aim:' + location.origin + '/A',
          JSON.stringify({
            trusted: true,
            pan: 12,
            tilt: 3,
            moves: [],
            moveUnconfirmed: 'lost-a',
          }),
        );
        globalThis.probe.moveReconcileStatus = 429;
        document.getElementById('token').value = 'token-a';
      });
      await connect('A');
      await page.waitForFunction(
        () => globalThis.probe.moveReconcileAsks?.length === 1,
      );
      // Let the 429 settle into the retry sleep; the paused clock holds it.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await page.locator('#forgetIce').evaluate((button) => button.click());
      await statusIs(page, /^ICE forgotten/);
      if (action !== 'Forget') {
        await page.evaluate(() => {
          globalThis.probe.moveReconcileStatus = 0;
          document.getElementById('token').value = 'token-b';
        });
        await connect('B');
        await aimReady(page);
      }
      await page.clock.runFor(5000);
      const asks = () =>
        page.evaluate(() => globalThis.probe.moveReconcileAsks);
      assert.deepEqual(await asks(), [['A', 'Bearer token-a', 'lost-a']]);
      assert.equal((await cachedAim(page, 'A')).moveUnconfirmed, 'lost-a');
      if (action !== 'Forget') {
        assert.equal(await page.locator('#hConn').textContent(), 'JACKED IN');
        assert.equal((await cachedAim(page, 'B'))?.moveUnconfirmed, undefined);
      } else {
        assert.equal(await page.locator('#hConn').textContent(), 'FLATLINE');
        assert.equal(
          await page.locator('#status').textContent(),
          'ICE forgotten. This browser no longer holds the token.',
        );
      }
      // A's next explicit Jack in checks the same movement ID on A.
      await page.evaluate(() => {
        globalThis.probe.moveReconcileStatus = 0;
        document.getElementById('token').value = 'token-a';
      });
      await connect('A');
      await aimReady(page);
      assert.deepEqual(await asks(), [
        ['A', 'Bearer token-a', 'lost-a'],
        ['A', 'Bearer token-a', 'lost-a'],
      ]);
      assert.equal((await cachedAim(page, 'A')).moveUnconfirmed, undefined);
      assert.match(
        await page.locator('#status').textContent(),
        /Nudge checked/,
      );
    },
  ]),
  ...['same tab', 'second tab'].map((where) => [
    `Q1238: a held frame lock cannot delay Forget into a later Jack-in in the ${where}`,
    async (page) => {
      const connectA = await openApp(page, false, false);
      const next = where === 'same tab' ? page : await page.context().newPage();
      let connectB = connectA;
      if (next !== page) {
        await next.goto(new URL(page.url()).origin);
        connectB = await openApp(next, false, false);
      }
      await page.evaluate(() => {
        document.getElementById('token').value = 'first-session';
      });
      await connectA('A');
      await aimReady(page);
      await page.clock.fastForward(305);
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      await page.evaluate(() => {
        navigator.locks.request(
          'ghostjack-last-frame',
          () =>
            new Promise(
              (resolve) => (globalThis.probe.releaseFrameLock = resolve),
            ),
        );
      });
      await page.waitForFunction(() => globalThis.probe.releaseFrameLock);
      await page.locator('#forgetIce').evaluate((button) => button.click());
      await next.clock.pauseAt(await next.evaluate(() => Date.now() + 10000));
      await next.evaluate(() => {
        document.getElementById('token').value = 'second-session';
      });
      await connectB('B');
      await aimReady(next);
      const status = await next.locator('#status').textContent();
      assert.match(status, /Night vision:/);
      const previous = await page.locator('#status').textContent();
      await page.evaluate(() => globalThis.probe.releaseFrameLock());
      await frameLockIdle(page);
      assert.equal(await next.locator('#status').textContent(), status);
      assert.equal(await page.locator('#status').textContent(), previous);
      assert.equal(await next.locator('#hConn').textContent(), 'JACKED IN');
      assert.ok(await next.locator('#shot').isEnabled());
      assert.equal(
        await next.evaluate(() => localStorage.getItem('token')),
        'second-session',
      );
    },
  ]),
  // Q1246: another tab holds a pre-Forget frame commit behind the frame lock.
  // Forget's locked cleanup is cancelled by a reload in `reload`, runs after
  // the commit in `no reload`, and a plain Jack out is the control that shows
  // such a commit still reaches the FLATLINE screen when nothing was forgotten.
  ...[
    ['forgetIce', 'reload'],
    ['forgetIce', 'no reload'],
    ['jackOut', 'reload'],
  ].map(([action, variant]) => [
    `Q1246: ${action} with a held frame commit in another tab (${variant})`,
    async (page) => {
      const connectA = await openApp(page, false, false);
      await connectA('A');
      await aimReady(page);
      await page.clock.fastForward(305);
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      const preForget = await page.evaluate(() =>
        localStorage.getItem('lastFrame'),
      );
      const other = await page.context().newPage();
      await other.goto(new URL(page.url()).origin);
      const connectB = await openApp(other, false, false);
      await colorSnapshots(other, 'blue');
      // Hold the lock once B has reserved its frame order (the reservation
      // precedes the snapshot's validation decode), so its commit queues.
      await other.evaluate(() => {
        const decode = window.createImageBitmap;
        window.createImageBitmap = (...args) => {
          window.createImageBitmap = decode;
          navigator.locks.request(
            'ghostjack-last-frame',
            () =>
              new Promise(
                (resolve) => (globalThis.probe.releaseFrameLock = resolve),
              ),
          );
          return decode(...args);
        };
      });
      await connectB('A');
      await aimReady(other);
      await other.clock.fastForward(305);
      await other.waitForFunction(() => globalThis.probe.releaseFrameLock);
      await other.evaluate(async () => {
        for (let i = 0; i < 10000; i++) {
          const { pending } = await navigator.locks.query();
          if (pending.some((lock) => lock.name === 'ghostjack-last-frame'))
            return;
        }
        throw new Error('the pre-Forget frame commit never queued');
      });
      assert.equal(
        await other.evaluate(() => localStorage.lastFrame),
        preForget,
      );
      await page.locator('#' + action).evaluate((button) => button.click());
      await statusIs(
        page,
        action === 'forgetIce' ? /^ICE forgotten/ : /^Jacked out/,
      );
      if (variant === 'reload') {
        await page.reload();
        await page.waitForFunction(
          () => document.getElementById('hConn').textContent === 'FLATLINE',
        );
      }
      await other.evaluate(() => globalThis.probe.releaseFrameLock());
      await frameLockIdle(other);
      if (action === 'jackOut') {
        const frame = await disconnectedFrame(page);
        assert.notEqual(frame.cached, 'none');
        assert.equal(frame.shown, 'blue');
        assert.ok(await page.locator('#lastBar').isVisible());
        return;
      }
      assert.deepEqual(await disconnectedFrame(page, '#placeholder'), {
        cached: 'none',
        shown: 'none',
      });
      assert.ok(await page.locator('#lastBar').isHidden());
      assert.equal(
        await page.evaluate(() => localStorage.getItem('token')),
        null,
      );
      // Display-time check: a pre-Forget record that still reached storage
      // (a commit that read a stale generation) is never shown after reload.
      await page.evaluate(
        (raw) => localStorage.setItem('lastFrame', raw),
        preForget,
      );
      assert.deepEqual(
        {
          shown: (await disconnectedFrame(page, '#placeholder')).shown,
          bar: await page.locator('#lastBar').isVisible(),
        },
        { shown: 'none', bar: false },
      );
      // A genuinely new capture after Forget is still remembered and shown.
      const generation = await page.evaluate(() =>
        localStorage.getItem('ghostjack-forget-generation'),
      );
      assert.ok(generation);
      await other.waitForFunction(
        (value) =>
          localStorage.getItem('ghostjack-forget-generation') === value,
        generation,
      );
      await colorSnapshots(other, 'red');
      await other.evaluate(() => document.getElementById('shot').onclick());
      await other.waitForFunction(
        (raw) => localStorage.getItem('lastFrame') !== raw,
        preForget,
      );
      await frameLockIdle(other);
      assert.deepEqual(await disconnectedFrame(page), {
        cached: 'red',
        shown: 'red',
      });
      assert.ok(await page.locator('#lastBar').isVisible());
    },
  ]),
  [
    'Forget the ICE prevents a pending frame decode from restoring lastFrame after reload',
    async (page) => {
      const connect = await openApp(page, false);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.evaluate(() => {
        // Seed an older synthetic frame to check synchronous removal too.
        const canvas = document.createElement('canvas');
        localStorage.setItem(
          'lastFrame',
          JSON.stringify({ at: Date.now(), data: canvas.toDataURL() }),
        );
        const decode = window.createImageBitmap;
        window.createImageBitmap = (...args) => {
          window.createImageBitmap = decode;
          const probe = globalThis.probe;
          probe.decoding = new Promise(
            (resolve) => (probe.resumeDecode = resolve),
          ).then(() => decode(...args));
          return probe.decoding;
        };
      });
      await page.clock.fastForward(300);
      await page.waitForFunction(() => globalThis.probe.resumeDecode);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A'],
      );
      assert.equal(
        await page.evaluate(() => {
          document.getElementById('forgetIce').click();
          return localStorage.getItem('lastFrame');
        }),
        null,
      );
      await page.evaluate(async () => {
        globalThis.probe.resumeDecode();
        // rememberFrame's earlier await resumes before this one, so its
        // synchronous storage write (if any) has finished when we return.
        await globalThis.probe.decoding;
      });
      const absentAfterDecode = await page.evaluate(
        () => localStorage.getItem('lastFrame') === null,
      );
      await page.reload();
      await page.waitForFunction(
        () => document.getElementById('hConn').textContent === 'FLATLINE',
      );
      assert.deepEqual(
        {
          absentAfterDecode,
          absentAfterReload: await page.evaluate(
            () => localStorage.getItem('lastFrame') === null,
          ),
          frameVisible: await page.locator('#snap').isVisible(),
          signalLostVisible: await page.locator('#lastBar').isVisible(),
        },
        {
          absentAfterDecode: true,
          absentAfterReload: true,
          frameVisible: false,
          signalLostVisible: false,
        },
      );
    },
  ],
  [
    'frames captured after Forget the ICE can still be remembered',
    async (page) => {
      const connect = await openApp(page, false);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.fastForward(300);
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      await page.evaluate(() => document.getElementById('forgetIce').click());
      assert.equal(
        await page.evaluate(() => localStorage.getItem('lastFrame')),
        null,
      );
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.fastForward(300);
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      assert.match(
        await page.evaluate(
          () => JSON.parse(localStorage.getItem('lastFrame')).data,
        ),
        /^data:image\/jpeg;base64,/,
      );
    },
  ],
  [
    'Q916: Tape keeps the stage while the first zoom supplies the offline frame',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await colorSnapshots(page, 'blue');
      await connect('A');
      await aimReady(page);
      await settleFirstSnapshot(page);
      await page.locator('#shotSave').press('Enter');
      await page.locator('#tapeList li').waitFor({ state: 'attached' });
      await page.locator('#forgetIce').evaluate((button) => button.onclick());
      assert.equal(await lastFrameColor(page), 'none');
      await page.locator('#tab-tape').press('Enter');
      await colorSnapshots(page, 'red');
      await connect('A');
      await aimReady(page);
      await page.locator('#zoom').press('End');
      await page.clock.fastForward(85);
      await page
        .locator('#tapeList')
        .getByRole('button', { name: 'View' })
        .press('Enter');
      await page.clock.fastForward(5000);
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 2);
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      assert.equal(await stageColor(page), 'blue');
      await page.locator('#jackOut').evaluate((b) => b.click());
      assert.deepEqual(await disconnectedFrame(page), {
        cached: 'red',
        shown: 'red',
      });
    },
  ],
  ...[
    [
      'Stills',
      async (page) => {
        await page.locator('#stills').selectOption('1');
        await statusIs(page, /Frame 1\./);
        await page.clock.fastForward(950);
        await page.locator('#zoom').press('End');
        await page.clock.fastForward(50);
      },
    ],
    [
      'keyboard Snapshot',
      async (page) => {
        await page.locator('#zoom').press('End');
        await page.locator('#shot').press('Enter');
      },
    ],
    [
      'the settled nudge refresh',
      async (page) => {
        await page.evaluate(() => (globalThis.probe.holdMove = true));
        await nudgeRight(page);
        await page.waitForFunction(() => globalThis.probe.resumeMove);
        await page.locator('#zoom').press('End');
        await page.clock.fastForward(50);
        await page.evaluate(() => globalThis.probe.resumeMove());
        await statusIs(page, /^Nudged one small step/);
        await page.clock.fastForward(150);
        assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 1);
        await page.clock.fastForward(850);
      },
    ],
  ].map(([source, capture]) => [
    `Q917: Jack out closes a cropped response started by ${source} during zoom debounce`,
    async (page) => {
      await withHeldCrop(page, async ({ crops, nextCrop }) => {
        const [[response]] = await Promise.all([nextCrop(), capture(page)]);
        assert.deepEqual(crops, ['0.3750,0.3750,0.2500,0.2500']);
        await Promise.all([
          once(response, 'close', { signal: AbortSignal.timeout(2000) }),
          page.locator('#jackOut').evaluate((b) => b.click()),
        ]);
        await page.clock.fastForward(1000);
        assert.equal(crops.length, 1);
      });
    },
  ]),
  [
    'Q918: Jack out keeps an older Tape image and its name without the camera caption',
    async (page) => {
      await openRedSnapshot(page);
      await page.locator('#shotSave').press('Enter');
      await page.locator('#tapeList li').waitFor({ state: 'attached' });
      const name = await page.evaluate(
        async () => (await (await import('/tape.js')).list())[0].name,
      );
      await page.clock.fastForward(2 * 60 * 60 * 1000);
      await colorSnapshots(page, 'blue', 'image/jpeg');
      const before = await page.evaluate(() =>
        localStorage.getItem('lastFrame'),
      );
      await page.locator('#shot').press('Enter');
      await page.waitForFunction(
        (old) => localStorage.getItem('lastFrame') !== old,
        before,
      );
      await page.locator('#tab-tape').press('Enter');
      await page
        .locator('#tapeList')
        .getByRole('button', { name: 'View' })
        .press('Enter');
      await page.locator('#jackOut').evaluate((b) => b.click());
      assert.equal(await stageColor(page), 'red');
      assert.equal(await lastFrameColor(page), '0,0,254');
      assert.equal(
        await page
          .getByRole('img', {
            name: 'Saved Tape snapshot ' + name,
            exact: true,
          })
          .count(),
        1,
      );
      assert.equal(await page.locator('#lastBar').isHidden(), true);
    },
  ],
  [
    'Q919: box zoom maps the visible image through its crop and the slider limits',
    async (page) => {
      await openRedSnapshot(page);
      // The 2:1 fixture is letterboxed in this 400x300 image element.
      await page.locator('#stage').evaluate((el) => {
        Object.assign(el.style, {
          width: '402px',
          height: '302px',
          boxSizing: 'border-box',
        });
      });
      const snap = page.locator('#snap');
      const drag = async (x, y, w, h) => {
        await snap.scrollIntoViewIfNeeded();
        const rect = await snap.boundingBox();
        const src = await snap.getAttribute('src');
        const left = rect.x,
          top = rect.y + 50;
        await page.mouse.move(left + x * 400, top + y * 200);
        await page.mouse.down();
        await page.mouse.move(left + (x + w) * 400, top + (y + h) * 200);
        await page.mouse.up();
        await page.waitForFunction(
          (old) => document.getElementById('snap').src !== old,
          src,
        );
      };
      const check = async (expected, zoom) => {
        const actual = await page.evaluate(() =>
          globalThis.probe.snapshotCrop.split(',').map(Number),
        );
        actual.forEach((v, i) =>
          assert.ok(Math.abs(v - expected[i]) < 0.003, actual.join(',')),
        );
        assert.equal(await page.locator('#zoom').inputValue(), String(zoom));
        assert.equal(
          parseFloat(await page.locator('#zoomOut').textContent()),
          zoom,
        );
      };
      await drag(0.25, 0.25, 0.5, 0.5);
      await check([0.25, 0.25, 0.5, 0.5], 2);
      await page.locator('#shotSave').evaluate((button) => button.onclick());
      await drag(0, 0, 0.5, 0.5);
      await check([0.25, 0.25, 0.25, 0.25], 4);
      await drag(0.25, 0.25, 0.5, 0.5);
      await check([0.25, 0.25, 0.25, 0.25], 4);
      // The slider still says 4x. The restored Tape image covers the earlier 2x crop.
      await page
        .locator('#tapeList button')
        .filter({ hasText: 'View' })
        .evaluate((button) => button.click());
      await page.locator('#snap').evaluate((image) => image.decode());
      await drag(0.5, 0.5, 0.5, 0.5);
      await check([0.5, 0.5, 0.25, 0.25], 4);
      await page.locator('#zoomReset').press('Enter');
      await statusIs(page, /^Hold that frame\. Snapshot taken\./);
      // A 70% box falls between range steps. Its source width must match the readout.
      await drag(0.15, 0.2, 0.7, 0.6);
      await check([1 / 6, 1 / 6, 2 / 3, 2 / 3], 1.5);
    },
  ],
  [
    'Q920: a client closing during camera capture skips the crop processor',
    async () => {
      await withBridge(
        async ({ request }) => {
          const url = '/api/snapshot.jpg?crop=0.375,0.375,0.25,0.25';
          const deadline = AbortSignal.timeout(4000);
          const status = async () =>
            (await request('/api/status', { signal: deadline })).json();
          // A completed request establishes that the processor spy is connected.
          assert.equal(await (await request(url)).text(), 'processed');
          const controller = new AbortController();
          const capture = request(url, { signal: controller.signal });
          try {
            while ((await status()).captures < 2)
              await new Promise((r) => setTimeout(r, 10));
          } finally {
            controller.abort();
            await assert.rejects(capture, { name: 'AbortError' });
          }
          while (!(await status()).released)
            await new Promise((r) => setTimeout(r, 10));
          assert.equal((await status()).processed, 1);
        },
        [],
        {
          cameraSource: `
          import { channel } from 'node:diagnostics_channel';
          import { once } from 'node:events';
          let response, captures = 0, released = false;
          channel('http.server.request.start').subscribe((event) => {
            if (event.request.url.startsWith('/api/snapshot.jpg')) response = event.response;
          });
          export async function snapshot() {
            if (++captures === 2) {
              await once(response, 'close');
              released = true;
            }
            return Buffer.from('captured');
          }
          export function status() { return { captures, released, processed: globalThis.processed }; }
          export async function shutdown() {}
        `,
          mediaSource: `
          export const children = new Set();
          export async function cleanup() {}
          export const parseCrop = (values) => values;
          globalThis.processed = 0;
          export function reshapeJpeg() { globalThis.processed++; return Buffer.from('processed'); }
        `,
        },
      );
    },
  ],
  [
    'Q921: canceling a touch selection discards it and the next gesture zooms',
    async (page) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await openRedSnapshot(page);
      await page.locator('#stage').scrollIntoViewIfNeeded();
      const rect = await page.locator('#snap').boundingBox();
      const session = await page.context().newCDPSession(page);
      const touch = (type, x, y) =>
        session.send('Input.dispatchTouchEvent', {
          type,
          touchPoints:
            x === undefined
              ? []
              : [{ x: rect.x + x * rect.width, y: rect.y + y * rect.height }],
        });
      const box = page.locator('#box');
      await touch('touchStart', 0.25, 0.25);
      await touch('touchMove', 0.75, 0.75);
      await box.waitFor({ state: 'visible', timeout: 2000 });
      await touch('touchCancel');
      await box.waitFor({ state: 'hidden', timeout: 2000 });
      await page.clock.fastForward(250);
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 1);
      assert.equal(await page.locator('#zoom').inputValue(), '1');
      // Releasing capture without a pointercancel must discard a second box too.
      await page.locator('#stage').evaluate((stage) => {
        stage.addEventListener(
          'pointerdown',
          (e) => {
            globalThis.probe.releasePointer = () =>
              stage.releasePointerCapture(e.pointerId);
          },
          { once: true },
        );
      });
      await touch('touchStart', 0.25, 0.25);
      await touch('touchMove', 0.6, 0.6);
      await box.waitFor({ state: 'visible', timeout: 2000 });
      await page.evaluate(() => globalThis.probe.releasePointer());
      await touch('touchMove', 0.65, 0.65);
      await box.waitFor({ state: 'hidden', timeout: 2000 });
      await touch('touchEnd');
      await box.waitFor({ state: 'hidden', timeout: 2000 });
      await page.clock.fastForward(250);
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 1);
      await touch('touchStart', 0.3, 0.3);
      await touch('touchMove', 0.7, 0.7);
      await box.waitFor({ state: 'visible', timeout: 2000 });
      await touch('touchEnd');
      await statusIs(page, /Zoomed snapshot taken/);
      await box.waitFor({ state: 'hidden', timeout: 2000 });
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 2);
    },
  ],
  [
    'Q922: Enter on Snapshot confirms manual capture after a quiet initial refresh',
    async (page) => {
      await openRedSnapshot(page);
      assert.equal(await page.locator('#status').textContent(), 'Fresh frame.');
      await colorSnapshots(page, 'blue');
      const old = await page.locator('#snap').getAttribute('src');
      await page.locator('#shot').press('Enter');
      await page.waitForFunction(
        (src) => document.getElementById('snap').src !== src,
        old,
      );
      assert.equal(await stageColor(page), 'blue');
      assert.equal(
        await page.locator('#status').textContent(),
        'Hold that frame. Snapshot taken.',
      );
    },
  ],
  [
    'Q896: keyboard zoom coalesces crops and Jack out closes the last request',
    async (page) => {
      await withHeldCrop(page, async ({ crops, connect, nextCrop }) => {
        const count = () => page.evaluate(() => globalThis.probe.snapshots);
        const zoom = page.locator('#zoom');
        for (let i = 0; i < 12; i++) {
          await zoom.press('End');
          await page.clock.fastForward(10);
          await zoom.press('ArrowLeft');
          await page.clock.fastForward(10);
        }
        assert.equal(await count(), 1, 'only the initial snapshot has started');
        const startCrop = async () => {
          const [[response]] = await Promise.all([
            nextCrop(),
            page.clock.fastForward(150),
          ]);
          return response;
        };
        const first = await startCrop();
        await Promise.all([
          once(first, 'close', { signal: AbortSignal.timeout(2000) }),
          zoom.press('End'),
        ]);
        assert.equal(await count(), 2, 'the next crop still waits for quiet');
        const last = await startCrop();
        const jackOut = page.locator('#jackOut');
        await Promise.all([
          once(last, 'close', { signal: AbortSignal.timeout(2000) }),
          jackOut.evaluate((b) => b.click()),
        ]);
        await page.clock.fastForward(1000);
        assert.equal(await count(), 3);
        assert.deepEqual(crops, [
          '0.3667,0.3667,0.2667,0.2667',
          '0.3750,0.3750,0.2500,0.2500',
        ]);
        assert.equal(
          await page.locator('#status').textContent(),
          'Jacked out. Line closed.',
        );

        // Jack out during the quiet period must also discard the queued fetch.
        await connect('A');
        await aimReady(page);
        await zoom.press('ArrowLeft');
        await jackOut.evaluate((b) => b.click());
        await page.clock.fastForward(1000);
        assert.equal(await count(), 3);
      });
    },
  ],
  [
    'Q897: the stage names its offline frame, current snapshot and selected Tape item',
    async (page) => {
      await page.evaluate(() => {
        const c = document.createElement('canvas');
        const brush = c.getContext('2d');
        brush.fillStyle = 'red';
        brush.fillRect(0, 0, c.width, c.height);
        localStorage.setItem(
          'lastFrame',
          JSON.stringify({ at: Date.now(), data: c.toDataURL('image/jpeg') }),
        );
      });
      const connect = await openApp(page, false, false);
      const assertStage = async (color, name) => {
        assert.equal(await stageColor(page), color);
        assert.equal(
          await page
            .locator('#snap')
            .and(page.getByRole('img', { name, exact: true }))
            .count(),
          1,
          name,
        );
      };
      const offline = 'Last known camera frame, shown while not connected';
      await assertStage('red', offline);
      await colorSnapshots(page, 'blue', 'image/jpeg');
      await connect('A');
      await statusIs(page, /^Fresh frame/);
      await assertStage('blue', 'Latest camera snapshot');
      await page.locator('#shotSave').press('Enter');
      await page.locator('#tapeList li').waitFor({ state: 'attached' });
      const name = await page.evaluate(
        async () => (await (await import('/tape.js')).list())[0].name,
      );
      await colorSnapshots(page, 'red', 'image/jpeg');
      await page.locator('#shot').evaluate((button) => button.onclick());
      await assertStage('red', 'Latest camera snapshot');
      await page.locator('#tab-tape').click();
      await page
        .locator('#tapeList')
        .getByRole('button', { name: 'View' })
        .press('Enter');
      await assertStage('blue', `Saved Tape snapshot ${name}`);
      await page.locator('#shot').evaluate((button) => button.onclick());
      await assertStage('red', 'Latest camera snapshot');
      await page.locator('#jackOut').evaluate((button) => button.click());
      await assertStage('red', offline);
    },
  ],
  ...[
    ['a missing', undefined],
    ['a nonnumeric', 'unknown'],
    ['an out-of-range', 1e300],
  ].map(([kind, at]) => [
    `Q1337: a cached frame with ${kind} time is labeled offline with an unknown age`,
    async (page) => {
      await page.evaluate((at) => {
        const c = document.createElement('canvas');
        c.width = c.height = 8;
        const brush = c.getContext('2d');
        brush.fillStyle = 'red';
        brush.fillRect(0, 0, 8, 8);
        // JSON drops an undefined time, leaving the record without one.
        localStorage.setItem(
          'lastFrame',
          JSON.stringify({ at, data: c.toDataURL() }),
        );
      }, at);
      await openApp(page, false, false);
      assert.equal(await stageColor(page), 'red');
      const offline = 'Last known camera frame, shown while not connected';
      assert.equal(
        await page
          .locator('#snap')
          .and(page.getByRole('img', { name: offline, exact: true }))
          .count(),
        1,
      );
      const bar = page.locator('#lastBar');
      const age = page.locator('#lastAge');
      assert.ok(await bar.isVisible());
      assert.equal(
        await page.locator('#frameState').textContent(),
        'SIGNAL LOST',
      );
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.fastForward(61_000);
      assert.equal(await age.textContent(), '(age unknown)');
      assert.doesNotMatch(await bar.innerText(), /NaN|just now|ago/);
    },
  ]),
  [
    'Q890: SET binds the matching crop before its bridge acknowledgment',
    async (page) => {
      // Keep slot 1 off center so automatic center snapshots cannot give it
      // the expected red thumbnail; only SET's bound capture may (Q1233).
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        globalThis.probe.shots = [{ name: 'Side view', pan: 30, tilt: 0 }];
      });
      await colorSnapshots(page, 'red', 'image/jpeg');
      await connect('A');
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      assert.equal(await stageColor(page), 'red');
      await settleShotPics(page);
      assert.equal(
        (await shotPicRecords(page)).A?.[1],
        undefined,
        'slot 1 has no thumbnail before SET',
      );
      await page.evaluate(() => (globalThis.probe.holdShotPost = 'A'));
      await keyboardSetOne(page);
      await page.waitForFunction(() => globalThis.probe.finishShotPost);
      await colorSnapshots(page, 'blue', 'image/jpeg');
      await page.locator('#zoom').press('End');
      await statusIs(page, /Zoomed snapshot taken/);
      assert.equal(await stageColor(page), 'blue');
      await trackFrameDecodes(page);
      await page.evaluate(() => globalThis.probe.finishShotPost(200));
      await statusIs(page, /^Shot 1 saved/);
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.equal(
        (await shotPicRecords(page)).A?.[1],
        'red',
        'SET writes its bound red capture to slot 1',
      );

      // The cropped blue image stays on stage until the uncropped request answers.
      await page.evaluate(() => (globalThis.probe.holdSnapshot = true));
      await page.locator('#zoom').press('Home');
      await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
      await trackFrameDecodes(page);
      await setSlot(page, 2, 'Uncropped');
      await statusIs(page, /^Shot 2 saved/);
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.notEqual(
        (await shotPicRecords(page)).A[2],
        '0,0,254',
        'an uncropped preset must not acquire a cropped picture',
      );
    },
  ],
  [
    'Q891: still exports follow the stage through live start, stop and a fresh snapshot',
    async (page) => {
      await openRedSnapshot(page);
      const save = page.locator('#shotSave');
      const download = page.locator('#shotDl');
      const disabled = async () => [
        await save.isDisabled(),
        await download.isDisabled(),
      ];
      assert.deepEqual(await disabled(), [false, false]);
      await playBlueVideo(page);
      assert.equal(await page.locator('#snap').isHidden(), true);
      const liveState = await disabled();
      const downloads = [];
      page.on('download', (file) => downloads.push(file));
      // Pressing Enter on an enabled control invokes its native handler.
      // With disabled controls, Enter must not fall through to the live toggle.
      await page.locator('#tab-tape').focus();
      await save.press('Enter');
      await download.press('Enter');
      const { saved: hiddenSaves, red } = await page.evaluate(async () => {
        const items = await (await import('/tape.js')).list();
        const bytes = async (blob) =>
          Array.from(new Uint8Array(await blob.arrayBuffer()));
        return {
          saved: await Promise.all(items.map(({ blob }) => bytes(blob))),
          red: await bytes(globalThis.probe.snapshotFrame),
        };
      });
      const hiddenDownloads = await Promise.all(
        downloads.map(async (file) =>
          (await readFile(await file.path())).equals(Buffer.from(red)),
        ),
      );
      assert.deepEqual(
        {
          liveState,
          savedRed: hiddenSaves.map((bytes) =>
            Buffer.from(bytes).equals(Buffer.from(red)),
          ),
          downloadedRed: hiddenDownloads,
        },
        { liveState: [true, true], savedRed: [], downloadedRed: [] },
      );
      await page.locator('#live').press('Enter');
      assert.deepEqual(await disabled(), [true, true]);
      await colorSnapshots(page, 'blue', 'image/jpeg');
      await page.locator('#shot').evaluate((button) => button.onclick());
      assert.equal(await stageColor(page), 'blue');
      assert.deepEqual(await disabled(), [false, false]);
      await save.press('Enter');
      await page.waitForFunction(() => document.querySelector('#tapeList li'));
      const downloading = page.waitForEvent('download');
      await download.press('Enter');
      const file = await readFile(await (await downloading).path());
      const [expected, saved] = await page.evaluate(async () => {
        const [item] = await (await import('/tape.js')).list();
        return Promise.all(
          [globalThis.probe.snapshotFrame, item.blob].map(async (b) =>
            Array.from(new Uint8Array(await b.arrayBuffer())),
          ),
        );
      });
      assert.deepEqual(saved, expected);
      assert.deepEqual(file, Buffer.from(expected));
    },
  ],
  ...['connected', 'jacked out'].map((state) => [
    `Q892/Q1230: Forget while ${state} during thumbnail decode clears the stage and leaves no frame on reload`,
    async (page) => {
      await openRedSnapshot(page);
      await colorSnapshots(page, 'blue', 'image/jpeg');
      await holdFrameCache(page);
      assert.equal(await stageColor(page), 'blue');
      assert.equal(await lastFrameColor(page), 'red');
      const shown = await page.locator('#snap').getAttribute('data-url');
      assert.match(shown, /^blob:/);
      if (state === 'jacked out') {
        // Jack out keeps the last picture on screen, unchanged.
        await page.locator('#jackOut').evaluate((button) => button.click());
        assert.equal(await page.locator('#hConn').textContent(), 'FLATLINE');
        assert.equal(await stageColor(page), 'blue');
        assert.equal(
          await page.locator('#snap').getAttribute('data-url'),
          shown,
        );
      }
      await page.locator('#forgetIce').evaluate((button) => button.click());
      assert.equal(await lastFrameColor(page), 'none');
      // Inspect before any reload: Forget itself must clear the stage (Q1230).
      assert.deepEqual(
        await forgottenStage(page, shown),
        forgottenExpected,
        'Forget left the last camera image on the stage',
      );
      await settleFrameDecodes(page);
      await page.clock.runFor(1000);
      assert.deepEqual(
        await forgottenStage(page, shown),
        forgottenExpected,
        'a pending decode put a camera image back after Forget',
      );
      assert.deepEqual(await disconnectedFrame(page, '#placeholder'), {
        cached: 'none',
        shown: 'none',
      });
      assert.deepEqual(
        await forgottenStage(page, shown),
        forgottenExpected,
        'a camera image was on the stage after reload',
      );
    },
  ]),
  ...['response', 'decode'].map((race) => [
    `Q893: a late ${race} leaves the newer frame on disconnected reload`,
    async (page) => {
      await openRedSnapshot(page);
      const shot = page.locator('#shot');
      if (race === 'response') {
        await page.evaluate(() => {
          const probe = globalThis.probe;
          probe.holdSnapshot = true;
          probe.olderSnapshot = document.getElementById('shot').onclick();
        });
        await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
        await page.evaluate(() => (globalThis.probe.holdSnapshot = false));
      } else {
        await holdFrameCache(page);
        await page.evaluate(() => globalThis.probe.restoreDecodes());
      }
      const previous = await page.evaluate(() =>
        localStorage.getItem('lastFrame'),
      );
      await colorSnapshots(page, 'blue', 'image/jpeg');
      await shot.evaluate((button) => button.onclick());
      await page.waitForFunction(
        (old) => localStorage.getItem('lastFrame') !== old,
        previous,
      );
      assert.equal(await lastFrameColor(page), '0,0,254');
      if (race === 'response') {
        await trackFrameDecodes(page);
        await page.evaluate(() => {
          globalThis.probe.resumeSnapshot();
          return globalThis.probe.olderSnapshot;
        });
      }
      await settleFrameDecodes(page);
      assert.equal(await stageColor(page), 'blue');
      assert.deepEqual(await disconnectedFrame(page), {
        cached: '0,0,254',
        shown: 'blue',
      });
    },
  ]),
  [
    'Q894: Tape View stops playing video and resets Go live',
    async (page) => {
      await openRedSnapshot(page);
      await page.locator('#shotSave').press('Enter');
      await playBlueVideo(page);
      await page.locator('#tab-tape').click();
      await page
        .locator('#tapeList')
        .getByRole('button', { name: 'View' })
        .press('Enter');
      assert.equal(await stageColor(page), 'red');
      assert.deepEqual(
        await page.locator('#video').evaluate((v) => ({
          paused: v.paused,
          hidden: v.hidden,
          source: v.getAttribute('src'),
          pressed: document.getElementById('live').getAttribute('aria-pressed'),
        })),
        { paused: true, hidden: true, source: null, pressed: 'false' },
      );
      assert.equal(await page.locator('#live').textContent(), 'Go live');
      assert.equal(
        await page.locator('#video').evaluate(async (v) => {
          const stoppedAt = v.currentTime;
          await new Promise((resolve) => setTimeout(resolve, 150));
          return v.currentTime === stoppedAt;
        }),
        true,
      );
      assert.equal(await page.locator('#shotSave').isEnabled(), true);
      assert.equal(await page.locator('#shotDl').isEnabled(), true);
    },
  ],
  ...['Tape View', 'Stop live'].map((stopper) => [
    `Q1229: ${stopper} closes a cross-origin live stream that is still starting, and Go live works after it`,
    (page) =>
      withStartingStream(page, async ({ connect, nextStream }) => {
        await colorSnapshots(page, 'red', 'image/jpeg');
        await connect();
        assert.equal(await stageColor(page), 'red');
        await page.locator('#shotSave').press('Enter');
        const liveState = () =>
          page.locator('#live').evaluate((b) => ({
            text: b.textContent,
            pressed: b.getAttribute('aria-pressed'),
          }));
        const goLive = async (n) => {
          const stream = await nextStream(() =>
            page.locator('#live').press('Enter'),
          );
          stream.res.write(mp4Box('ftyp'));
          assert.equal(stream.auth, 'Bearer live-test-token');
          // The page's own reader has taken the ftyp box and awaits moov.
          await page.waitForFunction(
            (n) => globalThis.probe.streamReads?.[n] === 8,
            n,
          );
          assert.deepEqual(await liveState(), {
            text: 'Stop live',
            pressed: 'true',
          });
          return stream;
        };
        const first = await goLive(0);
        if (stopper === 'Tape View') {
          await page.locator('#tab-tape').click();
          await page
            .locator('#tapeList')
            .getByRole('button', { name: 'View' })
            .press('Enter');
          assert.equal(await stageColor(page), 'red');
        } else await page.locator('#live').press('Enter');
        assert.deepEqual(await liveState(), {
          text: 'Go live',
          pressed: 'false',
        });
        await assertStreamClosed(
          first,
          `${stopper} left the starting live stream open (the bridge saw no close)`,
        );
        assert.equal(
          await page.evaluate(() => globalThis.probe.streamSignals[0].aborted),
          true,
          `${stopper} did not abort the starting stream's fetch`,
        );
        assert.equal(
          await page.evaluate(() => globalThis.probe.streamReads[0]),
          8,
        );
        // A later Go live opens its own stream; the cancelled start's
        // rejection must not stop it or report a failure.
        const second = await goLive(1);
        await page.waitForTimeout(300);
        assert.deepEqual(await liveState(), {
          text: 'Stop live',
          pressed: 'true',
        });
        assert.doesNotMatch(
          await page.locator('#status').textContent(),
          /Lost the angle/,
        );
        assert.equal(second.closed, false);
        second.res.write(mp4Box('free'));
        await page.waitForFunction(
          () => globalThis.probe.streamReads[1] === 16,
        );
        // Stop also cancels this start while it still awaits moov.
        await page.locator('#live').press('Enter');
        await assertStreamClosed(
          second,
          'Stop live left the second starting stream open',
        );
        assert.equal(
          await page.evaluate(() => globalThis.probe.streamSignals.length),
          2,
        );
      }),
  ]),
  ...['headers', 'init segment', 'sourceopen'].map((phase) => [
    phase === 'headers'
      ? 'Q1241/Q1256: cross-origin held headers time out and the retry plays'
      : `Q1241: a Live startup stalled at ${phase} closes its fetch and can retry`,
    (page) =>
      withStartingStream(page, async ({ connect, nextStream }) => {
        await connect();
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
        if (phase === 'sourceopen') {
          await page.evaluate(() => {
            window.MediaSource = class extends MediaSource {
              constructor() {
                super();
                this.addEventListener('sourceopen', (event) => {
                  event.stopImmediatePropagation();
                  globalThis.probe.heldOpen = true;
                });
              }
            };
          });
        }

        const live = page.locator('#live');
        const start = () => nextStream(() => live.press('Enter'));
        const first = await start();
        if (phase !== 'headers') {
          first.res.write(mp4Box('ftyp'));
          await page.waitForFunction(
            () => globalThis.probe.streamReads[0] === 8,
          );
        }
        if (phase === 'sourceopen') {
          // Just enough codec metadata for live.js to attach the MediaSource.
          first.res.write(
            mp4Box('moov', mp4Box('avcC', Buffer.from([1, 0x42, 0, 0x1e]))),
          );
          await page.waitForFunction(() => globalThis.probe.heldOpen);
        }
        await page.clock.fastForward(19999);
        assert.match(await page.locator('#status').textContent(), /Starting/);
        assert.equal(first.closed, false);
        await page.clock.fastForward(1);
        await assertStreamClosed(
          first,
          'the startup deadline left the request open',
        );
        assert.equal(
          await page.evaluate(() => globalThis.probe.streamSignals[0].aborted),
          true,
        );
        assert.equal(await live.getAttribute('aria-pressed'), 'false');
        assert.equal(await page.locator('#video').getAttribute('src'), null);
        assert.match(
          await page.locator('#status').textContent(),
          /timed out.*Go live to retry/i,
        );

        const retry = await start();
        if (phase === 'headers') {
          assert.equal(retry.auth, 'Bearer live-test-token');
          retry.res.write(liveMediaFixture(false));
          await statusIs(page, /Sound is/);
          await assertBluePlayback(page);
          await page.clock.fastForward(20001);
          assert.equal(retry.closed, false);
          assert.equal(await live.getAttribute('aria-pressed'), 'true');
          assert.match(await page.locator('#status').textContent(), /Sound is/);
          await live.press('Enter');
          await assertStreamClosed(retry, 'Stop left retry playback open');
          return;
        }
        await page.clock.fastForward(10000);
        await live.press('Enter');
        await assertStreamClosed(retry, 'Stop left the retry open');
        const replacement = await start();
        await page.clock.fastForward(10001);
        assert.equal(replacement.closed, false);
        assert.equal(await live.getAttribute('aria-pressed'), 'true');
        assert.match(await page.locator('#status').textContent(), /Starting/);
        await live.press('Enter');
        await assertStreamClosed(replacement, 'Stop left the replacement open');
      }),
  ]),
  [
    'Q1241/Q1256: same-origin held headers close at the direct playback deadline',
    (page) =>
      withStartingStream(
        page,
        async ({ connect, nextStream }) => {
          await connect();
          await page.clock.pauseAt(
            await page.evaluate(() => Date.now() + 1000),
          );
          const live = page.locator('#live');
          const first = await nextStream(() => live.press('Enter'));
          assert.equal(first.auth, undefined);
          await page.clock.fastForward(19999);
          assert.equal(first.closed, false);
          assert.match(await page.locator('#status').textContent(), /Starting/);
          await page.clock.fastForward(1);
          await assertStreamClosed(
            first,
            'direct playback left held headers open',
          );
          assert.equal(await page.locator('#video').getAttribute('src'), null);
          assert.equal(await live.getAttribute('aria-pressed'), 'false');
          assert.match(
            await page.locator('#liveNotice').textContent(),
            /timed out.*Go live to retry/i,
          );
        },
        { sameOrigin: true },
      ),
  ],
  [
    'Q1241: a playing Live view stays open past its startup deadline',
    async (page) => {
      await openRedSnapshot(page);
      await playBlueVideo(page);
      const playing = await page.locator('#status').textContent();
      assert.match(playing, /Sound is/);
      await page.clock.fastForward(60000);
      assert.equal(
        await page.locator('#live').getAttribute('aria-pressed'),
        'true',
      );
      assert.equal(await page.locator('#status').textContent(), playing);
      assert.equal(await stageColor(page, '#video'), 'blue');
    },
  ],
  ...[true, false].flatMap((sameOrigin) =>
    [false, true].flatMap((fallback) =>
      [true, false].map((audioOnly) => [
        `Q1254: ${sameOrigin ? 'direct' : 'MSE reader'} ${audioOnly ? 'audio-only times out' : 'delayed video cancels deadline'} (${fallback ? 'timeupdate' : 'frame callback'})`,
        (page) =>
          withStartingStream(
            page,
            async ({ connect, nextStream }) => {
              const bytes = liveMediaFixture(audioOnly);
              await connect();
              await page.clock.pauseAt(
                await page.evaluate(() => Date.now() + 1000),
              );
              await page.locator('#video').evaluate((v, fallback) => {
                if (fallback) v.requestVideoFrameCallback = undefined;
                v.addEventListener('playing', () => {
                  globalThis.probe.playing = true;
                });
              }, fallback);
              const first = await nextStream(() =>
                page.locator('#live').press('Enter'),
              );
              assert.equal(Boolean(first.auth), !sameOrigin);
              if (!audioOnly) {
                // Real media arrives late, within the original 20 s budget.
                await page.clock.fastForward(18500);
                assert.match(
                  await page.locator('#status').textContent(),
                  /Starting/,
                );
              }
              let playback = first;
              if (audioOnly && !sameOrigin) {
                // The real MSE reader rejects an audio-only init, then the
                // app tries the same bytes through the direct-playback path.
                playback = await nextStream(() => first.res.write(bytes));
                await assertStreamClosed(
                  first,
                  'unsupported MSE reader stayed open',
                );
                assert.equal(playback.auth, undefined);
                playback.res.write(bytes);
              } else first.res.write(bytes);
              await page.waitForFunction(() => {
                const v = document.getElementById('video');
                return globalThis.probe.playing && v.currentTime > 0.05;
              });
              const picture = await page.locator('#video').evaluate((v) => ({
                width: v.videoWidth,
                frames: v.getVideoPlaybackQuality().totalVideoFrames,
              }));
              if (audioOnly) {
                assert.deepEqual(picture, { width: 0, frames: 0 });
                assert.match(
                  await page.locator('#status').textContent(),
                  /Starting/,
                );
                await page.clock.fastForward(19999);
                assert.equal(playback.closed, false);
                await page.clock.fastForward(1);
                await assertStreamClosed(
                  playback,
                  'audio-only playback escaped deadline',
                );
                assert.equal(
                  await page.locator('#live').textContent(),
                  'Go live',
                );
                assert.equal(
                  await page.locator('#liveNotice').isVisible(),
                  true,
                );
                assert.match(
                  await page.locator('#liveNotice').textContent(),
                  /Go live to retry/,
                );
              } else {
                assert.ok(picture.width > 0 && picture.frames > 0);
                await page.waitForFunction(() =>
                  /Sound is/.test(
                    document.getElementById('status').textContent,
                  ),
                );
                await assertBluePlayback(page);
                await page.clock.fastForward(2000);
                assert.equal(playback.closed, false);
                assert.equal(
                  await page.locator('#live').getAttribute('aria-pressed'),
                  'true',
                );
                assert.equal(
                  await page.locator('#liveNotice').isHidden(),
                  true,
                );
                await page.locator('#live').press('Enter');
                await assertStreamClosed(
                  playback,
                  'Stop left valid playback open',
                );
              }
            },
            { sameOrigin },
          ),
      ]),
    ),
  ),
  ...[true, false].map((quality) => [
    `Q1261: a picture before the first timeupdate keeps Live on (${quality ? 'playback quality' : 'legacy fallback'})`,
    (page) =>
      withStartingStream(
        page,
        async ({ connect, nextStream }) => {
          const bytes = liveMediaFixture(false);
          await connect();
          await page.clock.pauseAt(
            await page.evaluate(() => Date.now() + 1000),
          );
          const video = page.locator('#video');
          const deadline = await video.evaluate((v, quality) => {
            const probe = globalThis.probe;
            // The test can observe a presented frame even though the app cannot.
            probe.picture = new Promise((resolve) =>
              v.requestVideoFrameCallback(() => resolve(Date.now())),
            );
            v.requestVideoFrameCallback = undefined;
            if (!quality) {
              v.getVideoPlaybackQuality = undefined;
              // Exercise the deadline recheck independently of early media events.
              for (const name of ['loadeddata', 'playing'])
                v.addEventListener(name, (e) => e.stopImmediatePropagation());
            }
            probe.firstTimeupdate = new Promise((resolve) =>
              v.addEventListener('timeupdate', () => resolve(Date.now()), {
                once: true,
              }),
            );
            return Date.now() + 20000;
          }, quality);
          const live = page.locator('#live');
          const stream = await nextStream(() => live.press('Enter'));
          await page.clock.fastForward(19999);
          stream.res.write(bytes);
          assert.ok(
            (await page.evaluate(() => globalThis.probe.picture)) < deadline,
          );
          const status = page.locator('#status');
          assert.match(
            await status.textContent(),
            quality ? /Sound is/ : /Starting/,
          );
          await page.clock.fastForward(2);
          assert.ok(
            (await page.evaluate(() => globalThis.probe.firstTimeupdate)) >
              deadline,
          );
          assert.equal(await live.getAttribute('aria-pressed'), 'true');
          assert.equal(await page.locator('#liveNotice').isHidden(), true);
          assert.match(await status.textContent(), /Sound is/);
          assert.equal(stream.closed, false);
          await live.press('Enter');
          await assertStreamClosed(stream, 'Stop left fallback playback open');
        },
        { sameOrigin: true },
      ),
  ]),
  [
    'Q1254: Stop cancels its frame callback and a late callback cannot settle a retry',
    (page) =>
      withStartingStream(page, async ({ connect, nextStream }) => {
        await connect();
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
        await page.locator('#video').evaluate((v) => {
          const callbacks = (globalThis.probe.frameCallbacks = []);
          globalThis.probe.cancelledFrames = [];
          v.requestVideoFrameCallback = (callback) => callbacks.push(callback);
          v.cancelVideoFrameCallback = (id) =>
            globalThis.probe.cancelledFrames.push(id);
        });
        const first = await nextStream(() =>
          page.locator('#live').press('Enter'),
        );
        await page.locator('#live').press('Enter');
        await assertStreamClosed(first, 'Stop left the first attempt open');
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.cancelledFrames),
          [1],
        );
        const retry = await nextStream(() =>
          page.locator('#live').press('Enter'),
        );
        await page.evaluate(() => globalThis.probe.frameCallbacks[0]());
        assert.match(await page.locator('#status').textContent(), /Starting/);
        await page.clock.fastForward(20000);
        await assertStreamClosed(
          retry,
          'old frame callback cancelled the retry deadline',
        );
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.cancelledFrames),
          [1, 2],
        );
      }),
  ],
  [
    'Q1257: fast Stop/retry fades each Live audio loop only for its own attempt',
    (page) =>
      withStartingStream(page, async ({ connect, nextStream }) => {
        await connect();
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
        await page.evaluate(async () => {
          const { foley } = await import('/foley.js');
          const loops = (globalThis.probe.liveLoops = {});
          for (const name of ['projector', 'crt']) {
            foley[name] = () => {
              const stops = (loops[name] = []);
              return { stop: (seconds) => stops.push(seconds) };
            };
          }
        });
        const loops = () => page.evaluate(() => globalThis.probe.liveLoops);
        const live = page.locator('#live');
        const start = () => nextStream(() => live.press('Enter'));
        const showPicture = async (stream) => {
          stream.res.write(liveMediaFixture(false));
          await statusIs(page, /Sound is/);
        };

        const first = await start();
        await page.clock.fastForward(700);
        await showPicture(first);
        await page.clock.fastForward(100);
        await live.press('Enter');
        await assertStreamClosed(first, 'Stop left the first attempt open');
        const retry = await start();
        await page.clock.fastForward(700);
        assert.deepEqual(await loops(), { projector: [0.3], crt: [] });
        // Reach the first picture's fade while the retry still awaits headers.
        await page.clock.fastForward(400);
        assert.deepEqual(await loops(), { projector: [0.3], crt: [] });
        await showPicture(retry);
        await page.clock.fastForward(1200);
        assert.deepEqual(await loops(), { projector: [0.3], crt: [1.5] });
        await live.press('Enter');
        await assertStreamClosed(retry, 'Stop left the retry open');
      }),
  ],
  [
    "Q1279: the old Live attempt's two delayed noise samples never read the retry",
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      await stubHalfLitLive(page);
      const reads = () => page.evaluate(() => globalThis.probe.liveReads);
      const live = page.locator('#live');
      await live.evaluate((b) => b.click());
      // The first attempt's picture arrives: its sampler waits 2.5 s.
      await page.evaluate(() => globalThis.probe.frameCallbacks[0]());
      await page.clock.runFor(100);
      await live.evaluate((b) => b.click());
      await live.evaluate((b) => b.click());
      assert.equal(await live.getAttribute('aria-pressed'), 'true');
      assert.equal(
        await page.evaluate(() => globalThis.probe.frameCallbacks.length),
        2,
      );
      // Both old callbacks (2.5 s and 3.0 s) fire while the retry is playing.
      await page.clock.runFor(3500);
      assert.equal(await reads(), 0);
      // The retry's own picture takes its first sample at 2.5 s...
      await page.evaluate(() => globalThis.probe.frameCallbacks[1]());
      await page.clock.runFor(2600);
      assert.equal(await reads(), 1);
      // ...then stops and retries before its 3.0 s sample, so the inner
      // callback is already scheduled. That attempt takes exactly one sample.
      await live.evaluate((b) => b.click());
      await live.evaluate((b) => b.click());
      assert.equal(await live.getAttribute('aria-pressed'), 'true');
      assert.equal(
        await page.evaluate(() => globalThis.probe.frameCallbacks.length),
        3,
      );
      await page.clock.runFor(3500);
      assert.equal(await reads(), 1);
      // The newest retry's own picture still takes its two samples.
      await page.evaluate(() => globalThis.probe.frameCallbacks[2]());
      await page.clock.runFor(3100);
      assert.equal(await reads(), 3);
    },
  ],
  [
    'Q1279: a Live retry never confirms a wall from the stopped attempt',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      await stubHalfLitLive(page);
      const live = page.locator('#live');
      const right = page.locator('.pad [data-dx="10"][data-dy="0"]');
      const twoNudges = async () => {
        await nudgeRight(page);
        await page.clock.runFor(1150);
        await nudgeRight(page);
      };
      await live.evaluate((b) => b.click());
      await twoNudges();
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 2);
      // Stop and retry before either 2.2 s wall check fires.
      await live.evaluate((b) => b.click());
      await live.evaluate((b) => b.click());
      assert.equal(await live.getAttribute('aria-pressed'), 'true');
      await page.clock.runFor(2250);
      assert.equal(await right.isDisabled(), false);
      assert.doesNotMatch(
        await page.locator('#status').textContent(),
        /didn't change/,
      );
      // Two unchanged moves within the retry itself still find the wall.
      await page.clock.runFor(1100);
      await twoNudges();
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 4);
      await page.clock.runFor(2250);
      assert.equal(await right.isDisabled(), true);
      assert.match(
        await page.locator('#status').textContent(),
        /didn't change/,
      );
    },
  ],
  [
    "Q1290: a Live retry doesn't finish the stopped attempt's wall strike",
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      await stubHalfLitLive(page);
      const live = page.locator('#live');
      const right = page.locator('.pad [data-dx="10"][data-dy="0"]');
      const left = page.locator('.pad [data-dx="-10"][data-dy="0"]');
      const moves = () => page.evaluate(() => globalThis.probe.moves);
      await live.evaluate((b) => b.click());
      // One unchanged Right comparison in the first attempt: one strike.
      await nudgeRight(page);
      await page.clock.runFor(2250);
      assert.equal(await right.isDisabled(), false);
      await live.evaluate((b) => b.click());
      assert.equal(await live.getAttribute('aria-pressed'), 'false');
      await left.evaluate((b) => b.click());
      await page.clock.runFor(1150);
      await live.evaluate((b) => b.click());
      assert.equal(await live.getAttribute('aria-pressed'), 'true');
      // The retry's first unchanged Right is its first strike, not a second.
      await nudgeRight(page);
      assert.equal(await moves(), 3);
      await page.clock.runFor(2250);
      assert.equal(await right.isDisabled(), false);
      assert.doesNotMatch(
        await page.locator('#status').textContent(),
        /didn't change/,
      );
      // A second unchanged Right in the same retry still finds the wall.
      await nudgeRight(page);
      assert.equal(await moves(), 4);
      await page.clock.runFor(2250);
      assert.equal(await right.isDisabled(), true);
      assert.match(
        await page.locator('#status').textContent(),
        /didn't change/,
      );
    },
  ],
  ...[false, true].map((calibrated) => [
    `Q1290: a Live retry ${calibrated ? "doesn't inherit the stopped attempt's" : 'in a fresh session has no'} noise estimate`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      await stubHalfLitLive(page);
      const live = page.locator('#live');
      const right = page.locator('.pad [data-dx="10"][data-dy="0"]');
      const shift = (level) =>
        page.evaluate((level) => (globalThis.probe.liveShift = level), level);
      const reads = () => page.evaluate(() => globalThis.probe.liveReads);
      await shift(0);
      if (calibrated) {
        // The first attempt measures noise from two frames 40 levels apart.
        await live.evaluate((b) => b.click());
        await page.evaluate(() => globalThis.probe.frameCallbacks[0]());
        await page.clock.runFor(2500);
        assert.equal(await reads(), 1);
        await shift(40);
        await page.clock.runFor(500);
        assert.equal(await reads(), 2);
        await live.evaluate((b) => b.click());
        assert.equal(await live.getAttribute('aria-pressed'), 'false');
        await page.clock.runFor(1100);
      } else {
        await shift(40);
      }
      // The same retry frames either way: Right moves the picture 25 levels,
      // then a second Right leaves it unchanged. That is one strike only.
      await live.evaluate((b) => b.click());
      assert.equal(await live.getAttribute('aria-pressed'), 'true');
      await nudgeRight(page);
      await shift(15);
      await page.clock.runFor(1100);
      await nudgeRight(page);
      await page.clock.runFor(2250);
      assert.equal(await right.isDisabled(), false);
      assert.doesNotMatch(
        await page.locator('#status').textContent(),
        /didn't change/,
      );
    },
  ]),
  ...[false, true].map((stills) => [
    `Q1255: Live timeout notice survives ${stills ? 'periodic Stills' : 'the owed first snapshot'}`,
    (page) =>
      withStartingStream(
        page,
        async ({ connect, nextStream }) => {
          await page.clock.pauseAt(
            await page.evaluate(() => Date.now() + 1000),
          );
          await connect();
          assert.equal(
            await page.evaluate(() => globalThis.probe.snapshots),
            0,
          );
          if (stills) {
            await page.selectOption('#stills', '1');
            await page.waitForFunction(() =>
              /Stills every.*Frame 1/.test(
                document.getElementById('status').textContent,
              ),
            );
          }
          const before = await page.evaluate(() => globalThis.probe.snapshots);
          const first = await nextStream(() =>
            page.locator('#live').press('Enter'),
          );
          await page.clock.fastForward(20000);
          await assertStreamClosed(first, 'timeout left held headers open');
          const notice = page.locator('#liveNotice');
          const message = 'Live startup timed out. Press Go live to retry.';
          assert.equal(await notice.textContent(), message);
          assert.equal(await notice.isVisible(), true);
          await page.clock.runFor(stills ? 1500 : 500);
          await page.waitForFunction(
            (before) => globalThis.probe.snapshots > before,
            before,
          );
          await page.waitForFunction((stills) => {
            const status = document.getElementById('status').textContent;
            return stills
              ? /Stills every.*Frame 2/.test(status)
              : status === 'Fresh frame.';
          }, stills);
          assert.equal(await notice.textContent(), message);
          assert.equal(await notice.isVisible(), true);
          assert.equal(await page.locator('#snap').isVisible(), true);
          if (stills) {
            // UI checks run on a resumed clock so axe's own timers can finish.
            await page.clock.resume();
            await checkNoticeAccessibility(page);
            await page.evaluate(() =>
              document.getElementById('conn').requestSubmit(),
            );
          } else {
            const retry = await nextStream(() =>
              page.locator('#live').press('Enter'),
            );
            assert.equal(await notice.isHidden(), true);
            assert.equal(await notice.textContent(), '');
            await page.locator('#live').press('Enter');
            await assertStreamClosed(retry, 'Stop left the retry open');
          }
          assert.equal(await notice.isHidden(), true);
          assert.equal(await notice.textContent(), '');
        },
        { initialSnapshot: false },
      ),
  ]),
  ...['before the refresh timer fires', 'while the refresh is in flight'].map(
    (timing) => [
      `Q1231: an owed first refresh updates caches but leaves the selected Tape image (${timing})`,
      async (page) => {
        const connect = await openApp(page, false, false);
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
        await colorSnapshots(page, 'red', 'image/jpeg');
        await connect('A');
        await aimReady(page);
        await page.clock.runFor(305);
        await page.waitForFunction(() => localStorage.getItem('lastFrame'));
        assert.equal(await stageColor(page), 'red');
        await page.locator('#shotSave').evaluate((button) => button.click());
        await page.waitForFunction(
          () => document.querySelectorAll('#tapeList li').length === 1,
        );
        const red = await page.evaluate(async () => {
          const [item] = await (await import('/tape.js')).list();
          return Array.from(new Uint8Array(await item.blob.arrayBuffer()));
        });
        const bridgeSnapshots = (bridge) =>
          page.evaluate(
            (b) =>
              globalThis.probe.snapshotBridges.filter((x) => x === b).length,
            bridge,
          );
        assert.equal(await bridgeSnapshots('A'), 1);

        // B serves blue. Go live before its first automatic snapshot, and let
        // that deadline pass while Live owns the stage, so B still owes it.
        await colorSnapshots(page, 'blue', 'image/jpeg');
        await mockLive(page);
        await connect('B');
        await page.waitForFunction(
          () => !document.getElementById('keySet').disabled,
        );
        await page.evaluate(() => document.getElementById('live').click());
        await page.clock.runFor(400);
        assert.equal(await bridgeSnapshots('B'), 0, 'Live defers B snapshot');

        const view = () =>
          page
            .locator('#tapeList button', { hasText: 'View' })
            .evaluate((button) => button.click());
        await trackFrameDecodes(page);
        if (timing === 'before the refresh timer fires') {
          // View stops Live, which re-arms the owed 300 ms refresh.
          await view();
          assert.equal(await stageColor(page), 'red', 'View shows red');
          await page.clock.runFor(400);
        } else {
          // Stopping Live re-arms the refresh; View lands while it is pending.
          await page.evaluate(() => {
            globalThis.probe.holdSnapshot = true;
            document.getElementById('live').click();
          });
          await page.clock.runFor(400);
          await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
          await view();
          assert.equal(await stageColor(page), 'red', 'View shows red');
          await page.evaluate(() => {
            globalThis.probe.holdSnapshot = false;
            globalThis.probe.resumeSnapshot();
          });
        }
        // A dropped refresh never answers: report it by name, not by timeout.
        await page
          .waitForFunction(
            () => globalThis.probe.snapshotResponses === 2,
            null,
            {
              timeout: 3000,
            },
          )
          .catch(() => {});
        await settleFrameDecodes(page);
        await settleShotPics(page);
        assert.equal(await bridgeSnapshots('B'), 1, 'B owed one refresh');
        // The refresh still updated B's caches: last frame and center slot.
        assert.equal(await lastFrameColor(page), '0,0,254', 'last frame');
        assert.equal(
          (await shotPicRecords(page)).B?.[1],
          '0,0,254',
          'B center thumbnail',
        );
        await page.clock.runFor(400);
        assert.equal(await stageColor(page), 'red', 'Tape image stays');
        assert.equal(
          await page.locator('#snap').getAttribute('alt'),
          await page.evaluate(
            async () =>
              `Saved Tape snapshot ${(await (await import('/tape.js')).list())[0].name}`,
          ),
        );
        assert.doesNotMatch(
          await page.locator('#status').textContent(),
          /Fresh frame/,
        );
        assert.equal(
          await page.evaluate(() => globalThis.probe.snapshots),
          2,
          'no further snapshots',
        );

        // Save and Download still target the selected Tape item.
        await page.locator('#shotSave').evaluate((button) => button.click());
        await page.waitForFunction(
          () => document.querySelectorAll('#tapeList li').length === 2,
        );
        const saved = await page.evaluate(async () => {
          const [newest] = await (await import('/tape.js')).list();
          return Array.from(new Uint8Array(await newest.blob.arrayBuffer()));
        });
        const downloading = page.waitForEvent('download');
        await page.locator('#shotDl').evaluate((button) => button.click());
        const downloaded = await readFile(await (await downloading).path());
        assert.deepEqual(
          {
            saved: Buffer.from(red).equals(Buffer.from(saved)),
            downloaded: Buffer.from(red).equals(downloaded),
          },
          { saved: true, downloaded: true },
        );
      },
    ],
  ),
  [
    'Q1232: a manual snapshot during a nudge cannot become the destination preset thumbnail',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await colorSnapshots(page, 'red', 'image/jpeg');
      await connect('A');
      await aimReady(page);
      await trackFrameDecodes(page);
      await page.clock.runFor(305);
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.equal(await stageColor(page), 'red');
      await assertAim(page, 0, 0);

      // Acknowledged nudge; no simulated travel time has passed yet.
      await nudgeRight(page);
      await statusIs(page, /^Nudged one small step/);
      await assertAim(page, 10, 0);
      // The camera is still in transit: a manual Snapshot shows blue.
      await colorSnapshots(page, 'blue', 'image/jpeg');
      await trackFrameDecodes(page);
      await page.locator('#shot').evaluate((button) => button.onclick());
      await statusIs(page, /Snapshot taken/);
      assert.equal(await stageColor(page), 'blue');
      await keyboardSetOne(page);
      await statusIs(page, /^Shot 1 saved/);
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.shotPosts.at(-1)[1]),
        { name: 'Shot 1', pan: 10, tilt: 0, crop: null },
      );
      assert.notEqual(
        (await shotPicRecords(page)).A?.[1],
        '0,0,254',
        'a transit frame must not become the slot 1 thumbnail',
      );

      // The camera arrives: the settled refresh must still be owed.
      await colorSnapshots(page, 'lime', 'image/jpeg');
      await trackFrameDecodes(page);
      await page.clock.runFor(1100);
      await page
        .waitForFunction(() => globalThis.probe.snapshotResponses === 3, null, {
          timeout: 3000,
        })
        .catch(() => {});
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshots),
        3,
        'initial, manual and settled snapshots',
      );
      const lime = (rgb) => {
        const [r, g, b] = String(rgb).split(',').map(Number);
        return r < 60 && g > 200 && b < 60;
      };
      const pic = (await shotPicRecords(page)).A?.[1];
      assert.ok(lime(pic), `slot 1 thumbnail is the arrival frame (${pic})`);
      assert.ok(
        lime((await stageColor(page)).join?.(',')),
        'the settled frame takes the stage',
      );
      await statusIs(page, /^Fresh frame/);
    },
  ],
  // The settling window is timed on the monotonic clock. A wall-clock step
  // right after a nudge (an NTP correction) must neither stretch the window
  // (backward) nor end it early (forward) (Q1234).
  ...[-60000, 60000].map((step) => [
    `Q1234: a ${step < 0 ? 'backward' : 'forward'} wall-clock step during a nudge leaves the settled refresh on schedule`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      // A calibrated lens lets settled frames paint the panorama.
      await page.evaluate(() => {
        globalThis.probe.aimLens = {
          A: { fovH: 60, fovV: 40, tiltDegPerUnit: 1 },
        };
      });
      await colorSnapshots(page, 'red', 'image/jpeg');
      await connect('A');
      await aimReady(page);
      await trackFrameDecodes(page);
      await page.clock.runFor(305);
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.equal(await stageColor(page), 'red');
      await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);

      await nudgeRight(page);
      await statusIs(page, /^Nudged one small step/);
      await assertAim(page, 10, 0);
      // The reviewer's probe: the system clock steps right after the nudge.
      // Playwright moves Date only; timers and performance.now() keep going.
      const wall = await page.evaluate(() => Date.now());
      await page.clock.setSystemTime(wall + step);
      assert.ok(
        Math.abs((await page.evaluate(() => Date.now())) - (wall + step)) < 50,
        'the page sees the wall-clock step',
      );
      // Still in transit: a manual frame is shown but cannot claim a preset.
      await colorSnapshots(page, 'blue', 'image/jpeg');
      await trackFrameDecodes(page);
      await page.locator('#shot').evaluate((button) => button.onclick());
      await statusIs(page, /Snapshot taken/);
      assert.equal(await stageColor(page), 'blue');
      await keyboardSetOne(page);
      await statusIs(page, /^Shot 1 saved/);
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.equal(
        (await shotPicRecords(page)).A?.[1],
        undefined,
        'a transit frame must not become the slot 1 thumbnail',
      );
      const paintedBefore = await page.evaluate(() =>
        globalThis.gjSpherePainted(),
      );

      // Arrival: the settled refresh lands within the normal 700 + 300 ms
      // budget, not shifted by the clock step.
      await colorSnapshots(page, 'lime', 'image/jpeg');
      await trackFrameDecodes(page);
      await page.clock.runFor(1100);
      await page
        .waitForFunction(() => globalThis.probe.snapshotResponses === 3, null, {
          timeout: 3000,
        })
        .catch(() => {});
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshots),
        3,
        'initial, manual and settled snapshots',
      );
      const lime = (rgb) => {
        const [r, g, b] = String(rgb).split(',').map(Number);
        return r < 60 && g > 200 && b < 60;
      };
      const pic = (await shotPicRecords(page)).A?.[1];
      assert.ok(lime(pic), `slot 1 thumbnail is the arrival frame (${pic})`);
      assert.ok(
        lime((await stageColor(page)).join?.(',')),
        'the settled frame takes the stage',
      );
      assert.ok(
        (await page.evaluate(() => globalThis.gjSpherePainted())) >
          paintedBefore,
        'the settled frame paints the panorama',
      );
      await statusIs(page, /^Fresh frame/);

      // Nothing is left owed: no refresh is pushed out by the step's size.
      await page.clock.runFor(Math.abs(step) + 1000);
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshots),
        3,
        'no late refresh after the clock step',
      );
    },
  ]),
  ...['Tape View', 'a newer snapshot'].map((source) => [
    `Q819/Q890: ${source} keeps its exports while SET uses the matching camera capture`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      // Automatic snapshots refresh matching poses. Keep slot 1 off center
      // so only the explicit save below can give it a thumbnail (Q1233).
      await page.evaluate(() => {
        globalThis.probe.shots = [{ name: 'Side view', pan: 30, tilt: 0 }];
      });
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      const expected = await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'red';
        ctx.fillRect(0, 0, 1, 1);
        const blob = await new Promise((resolve) =>
          canvas.toBlob(resolve, 'image/jpeg'),
        );
        globalThis.probe.viewedFrame = blob;
        return Array.from(new Uint8Array(await blob.arrayBuffer()));
      });
      const shot = page.locator('#shot');
      const save = page.locator('#shotSave');
      if (source === 'Tape View') {
        await page.evaluate(() => {
          globalThis.probe.snapshotFrame = globalThis.probe.viewedFrame;
        });
        await shot.evaluate((button) => button.onclick());
        await save.evaluate((button) => button.onclick());
        // Put a different image on screen so View must select the saved one.
        await page.evaluate(() => (globalThis.probe.snapshotFrame = null));
        await shot.evaluate((button) => button.onclick());
        await colorSnapshots(page, 'blue', 'image/jpeg');
      }
      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.holdSnapshot = true;
        probe.olderSnapshot = document.getElementById('shot').onclick();
      });
      await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
      if (source === 'Tape View') {
        await page
          .locator('#tapeList button', { hasText: 'View' })
          .evaluate((button) => button.click());
      } else {
        await page.evaluate(() => {
          globalThis.probe.holdSnapshot = false;
          globalThis.probe.snapshotFrame = globalThis.probe.viewedFrame;
        });
        await shot.evaluate((button) => button.onclick());
      }
      await trackFrameDecodes(page);
      await page.evaluate(async () => {
        globalThis.probe.resumeSnapshot();
        await globalThis.probe.olderSnapshot;
      });
      await settleFrameDecodes(page);
      await settleShotPics(page);
      const snap = page.locator('#snap');
      assert.equal(await snap.isVisible(), true);
      const shown = await snap.evaluate(async (img) =>
        Array.from(new Uint8Array(await (await fetch(img.src)).arrayBuffer())),
      );
      assert.deepEqual(shown, expected);
      await save.evaluate((button) => button.click());
      const count = source === 'Tape View' ? 2 : 1;
      await page.waitForFunction(
        (n) => document.querySelectorAll('#tapeList li').length === n,
        count,
      );
      const saved = await page.evaluate(async () => {
        const tape = await import('/tape.js');
        const [newest] = await tape.list();
        return Array.from(new Uint8Array(await newest.blob.arrayBuffer()));
      });
      const downloading = page.waitForEvent('download');
      await page.locator('#shotDl').evaluate((button) => button.click());
      const downloaded = await readFile(await (await downloading).path());
      const bytes = Buffer.from(expected);
      assert.deepEqual(
        {
          saved: bytes.equals(Buffer.from(saved)),
          downloaded: bytes.equals(downloaded),
        },
        { saved: true, downloaded: true },
      );
      const expectedPic = source === 'Tape View' ? '0,0,254' : 'red';
      assert.equal(
        (await shotPicRecords(page)).A?.[1],
        undefined,
        'no slot 1 thumbnail before SET',
      );
      await trackFrameDecodes(page);
      await keyboardSetOne(page);
      await statusIs(page, /^Shot 1 saved/);
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.equal(
        (await shotPicRecords(page)).A[1],
        expectedPic,
        'camera thumbnail after SET',
      );
    },
  ]),
  ...[
    'refused',
    'late refusal',
    'server error',
    'network error',
    'refused then accepted',
    'refused then uncertain',
  ].map((outcome) => [
    `Q998: a pending snapshot survives only a definite nudge refusal (${outcome})`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await colorSnapshots(page, 'red');
      await mockLive(page);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.evaluate((outcome) => {
        const probe = globalThis.probe;
        probe.holdSnapshot = true;
        probe.pendingSnapshot = document.getElementById('shot').onclick();
        probe.holdMove = outcome === 'late refusal';
        probe.moveStatus = outcome === 'server error' ? 502 : 429;
        probe.failMove = outcome === 'network error';
      }, outcome);
      await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
      await page.locator('#live').press('Enter');
      await page.locator('.pad [data-dx="10"][data-dy="0"]').press('Enter');
      await page.waitForFunction(() => globalThis.probe.moves === 1);
      await trackFrameDecodes(page);
      if (outcome === 'late refusal') {
        await page.waitForFunction(() => globalThis.probe.resumeMove);
        // The first frame finishes while dispatch is still uncertain. It must
        // stay fenced, but a later refusal still owes a replacement (Q998).
        await page.evaluate(async () => {
          globalThis.probe.resumeSnapshot();
          await globalThis.probe.pendingSnapshot;
          globalThis.probe.holdSnapshot = false;
        });
        assert.equal(await page.locator('#snap').isHidden(), true);
        assert.equal(await lastFrameColor(page), 'none');
        await colorSnapshots(page, 'blue');
        await page.locator('#live').press('Enter');
        await page.evaluate(() => globalThis.probe.resumeMove());
      }
      await statusIs(page, /Lost the angle\. Move failed:/);
      if (outcome !== 'late refusal') {
        if (outcome.startsWith('refused then')) {
          await page.evaluate((outcome) => {
            globalThis.probe.moveStatus =
              outcome === 'refused then accepted' ? 0 : 502;
            globalThis.probe.moveError = 'later move uncertain';
          }, outcome);
          await page.clock.runFor(1150);
          await page.locator('.pad [data-dx="10"][data-dy="0"]').press('Enter');
          if (outcome === 'refused then accepted') {
            await statusIs(page, /^Nudged one small step/);
            await assertAim(page, 10, 0);
            await page.clock.runFor(1150);
            await page
              .locator('.pad [data-dx="-10"][data-dy="0"]')
              .press('Enter');
            await statusIs(page, /^Nudged one small step/);
            await assertAim(page, 0, 0);
          } else await statusIs(page, /Move failed: later move uncertain/);
        }
        await page.locator('#live').press('Enter');
        await page.evaluate(async () => {
          globalThis.probe.resumeSnapshot();
          await globalThis.probe.pendingSnapshot;
        });
      }
      await page.clock.runFor(5000);
      const refused = outcome === 'refused' || outcome === 'late refusal';
      if (outcome === 'late refusal') await statusIs(page, /^Fresh frame/);
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.equal(await page.locator('#snap').isVisible(), refused);
      assert.equal(await page.locator('#shotSave').isEnabled(), refused);
      assert.equal(await page.locator('#shotDl').isEnabled(), refused);
      assert.equal(
        await lastFrameColor(page),
        refused ? (outcome === 'refused' ? 'red' : '0,0,254') : 'none',
      );
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshots),
        outcome === 'late refusal' ? 2 : 1,
      );
      await assertAim(page, 0, 0);
      if (refused)
        assert.equal(
          await stageColor(page),
          outcome === 'refused' ? 'red' : 'blue',
        );
      await keyboardSetOne(page);
      await statusIs(page, /^Shot 1 saved/);
      await settleShotPics(page);
      assert.equal(
        (await shotPicRecords(page)).A?.[1],
        refused ? (outcome === 'refused' ? 'red' : '0,0,254') : undefined,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.shotPosts[0][1]),
        { name: 'Shot 1', pan: 0, tilt: 0, crop: null },
      );
    },
  ]),
  [
    'Q998/Q1258: Snapshot waits for a pending nudge to be definitely refused',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await colorSnapshots(page, 'red');
      await mockLive(page);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.evaluate(() => {
        globalThis.probe.holdMove = true;
        globalThis.probe.moveStatus = 429;
        globalThis.probe.holdSnapshot = true;
      });
      await page.locator('#live').press('Enter');
      await page.locator('.pad [data-dx="10"][data-dy="0"]').press('Enter');
      await page.waitForFunction(() => globalThis.probe.resumeMove);
      assert.equal(await page.locator('#shot').isDisabled(), true);
      await assertArrowsDisabled(page);
      // Even a programmatic click cannot capture at an unknown pose.
      await page.locator('#shot').evaluate((button) => button.onclick());
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 0);
      await page.evaluate(() => globalThis.probe.resumeMove());
      await statusIs(page, /Lost the angle\. Move failed:/);
      assert.equal(await page.locator('#shot').isEnabled(), true);
      await page.evaluate(() => {
        globalThis.probe.pendingSnapshot = document
          .getElementById('shot')
          .onclick();
      });
      await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
      await trackFrameDecodes(page);
      await page.evaluate(async () => {
        globalThis.probe.resumeSnapshot();
        await globalThis.probe.pendingSnapshot;
      });
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.equal(await page.locator('#snap').isVisible(), true);
      assert.equal(await stageColor(page), 'red');
      assert.equal(await page.locator('#shotSave').isEnabled(), true);
      assert.equal(await page.locator('#shotDl').isEnabled(), true);
      assert.equal(await lastFrameColor(page), 'red');
      await keyboardSetOne(page);
      await statusIs(page, /^Shot 1 saved/);
      await settleShotPics(page);
      assert.equal((await shotPicRecords(page)).A[1], 'red');
      await page.clock.runFor(5000);
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 1);
      await assertAim(page, 0, 0);
    },
  ],
  ...[
    'refused',
    'server error',
    'network error',
    'later movement',
    'later uncertainty',
  ].map((outcome) => [
    `Q998: SET keeps a held thumbnail only after an isolated definite refusal (${outcome})`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await colorSnapshots(page, 'red');
      await mockLive(page);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await trackFrameDecodes(page);
      await page.locator('#shot').evaluate((button) => button.onclick());
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.equal((await shotPicRecords(page)).A[1], 'red');
      await page.locator('#live').press('Enter');
      const later = outcome.startsWith('later');
      await page.evaluate(
        ([outcome, later]) => {
          globalThis.probe.holdMove = later;
          globalThis.probe.moveStatus = outcome === 'server error' ? 502 : 429;
          globalThis.probe.failMove = outcome === 'network error';
        },
        [outcome, later],
      );
      const nudge = (dx) =>
        page.locator(`.pad [data-dx="${dx}"][data-dy="0"]`).press('Enter');
      await nudge(10);
      if (later) {
        await page.waitForFunction(() => globalThis.probe.resumeMove);
        assert.equal(await page.locator('#shot').isDisabled(), true);
        await assertArrowsDisabled(page);
        // A later move must wait for this refusal. It still invalidates the
        // restored thumbnail, whether its reply is accepted or uncertain.
        await page.evaluate(() => {
          globalThis.probe.moveError = 'earlier nudge refused';
          globalThis.probe.resumeMove();
        });
        await statusIs(page, /Move failed: earlier nudge refused/);
        await page.evaluate((outcome) => {
          globalThis.probe.holdMove = false;
          globalThis.probe.moveStatus =
            outcome === 'later uncertainty' ? 502 : 0;
          globalThis.probe.moveError = 'later nudge uncertain';
        }, outcome);
        await page.clock.runFor(1150);
        await nudge(10);
        if (outcome === 'later movement') {
          await statusIs(page, /^Nudged one small step/);
          await assertAim(page, 10, 0);
          await page.clock.runFor(1150);
          await nudge(-10);
          await statusIs(page, /^Nudged one small step/);
          await assertAim(page, 0, 0);
        } else await statusIs(page, /Lost the angle\. Move failed:/);
      }
      await statusIs(
        page,
        outcome === 'network error'
          ? /Lost the angle\. Move failed:.*browser/
          : later
            ? outcome === 'later movement'
              ? /^Nudged one small step/
              : /Lost the angle\. Move failed: later nudge uncertain/
            : /Lost the angle\. Move failed: rate limited/,
      );
      await page.locator('#live').press('Enter');
      await assertAim(page, 0, 0);
      await keyboardSetOne(page);
      await statusIs(page, /^Shot 1 saved/);
      await settleShotPics(page);
      assert.equal(
        (await shotPicRecords(page)).A?.[1],
        outcome === 'refused' ? 'red' : undefined,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.shotPosts[0][1]),
        { name: 'Shot 1', pan: 0, tilt: 0, crop: null },
      );
      await page.clock.runFor(5000);
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 1);
    },
  ]),
  ...['stop', 'video error', 'playback failure'].flatMap((ending) =>
    [0, 1, 2, 'pending'].map((moves) => [
      `${moves ? 'Q993' : 'Q820'}: an in-flight snapshot ${moves ? (moves === 'pending' ? 'is rejected before a Live move acknowledgment' : moves === 1 ? 'is rejected after a Live move' : 'is rejected after Live moves away and back') : 'displays after Live without movement'} (${ending})`,
      async (page) => {
        const connect = await openApp(page, false, false);
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
        await colorSnapshots(page, 'red');
        await page.evaluate(() => {
          HTMLMediaElement.prototype.play = () =>
            new Promise((resolve, reject) => {
              globalThis.probe.failPlayback = () => reject(new Error('failed'));
            });
          HTMLMediaElement.prototype.load = () => {};
          Object.defineProperty(HTMLMediaElement.prototype, 'src', {
            set() {},
            get() {
              return '';
            },
            configurable: true,
          });
          globalThis.probe.holdSnapshot = true;
        });
        await connect('A');
        await page.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
        await page.evaluate(() => {
          globalThis.probe.pendingSnapshot = document
            .getElementById('shot')
            .onclick();
        });
        await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
        await page.evaluate(() => document.getElementById('live').click());
        const pendingMove = moves === 'pending';
        const moveCount = pendingMove ? 1 : moves;
        if (pendingMove)
          await page.evaluate(() => (globalThis.probe.holdMove = true));
        // The red response was requested at pan 0. Move only while Live owns
        // the stage, then deliver it strictly AFTER Live stops (Q993).
        for (let step = 0; step < moveCount; step++) {
          const dx = step === 0 ? 10 : -10;
          await page
            .locator(`.pad [data-dx="${dx}"][data-dy="0"]`)
            .evaluate((button) => button.click());
          await page.waitForFunction(
            (count) => globalThis.probe.moves === count,
            step + 1,
          );
          if (!pendingMove) await assertAim(page, step === 0 ? 10 : 0, 0);
          await page.clock.runFor(1150);
        }
        await page.evaluate((how) => {
          if (how === 'stop') document.getElementById('live').click();
          else if (how === 'video error')
            document.getElementById('video').onerror();
          else globalThis.probe.failPlayback();
        }, ending);
        await page.waitForFunction(
          () =>
            document.getElementById('live').getAttribute('aria-pressed') ===
            'false',
        );
        await trackFrameDecodes(page);
        await page.evaluate(async () => {
          globalThis.probe.resumeSnapshot();
          await globalThis.probe.pendingSnapshot;
        });
        await settleFrameDecodes(page);
        await settleShotPics(page);
        if (moves) {
          assert.equal(await page.locator('#snap').isHidden(), true);
          assert.equal(await page.locator('#shotSave').isDisabled(), true);
          assert.equal(await page.locator('#shotDl').isDisabled(), true);
          assert.equal(await lastFrameColor(page), 'none');
          assert.equal(
            await page.evaluate(() => globalThis.gjSpherePainted()),
            0,
          );
          if (pendingMove) {
            await page.evaluate(() => globalThis.probe.resumeMove());
            await page.waitForFunction(() =>
              document.getElementById('pose').textContent.includes('Pan +10'),
            );
            await assertAim(page, 10, 0);
          }
          await keyboardSetOne(page);
          await statusIs(page, /^Shot 1 saved/);
          await settleShotPics(page);
          assert.equal((await shotPicRecords(page)).A?.[1], undefined);
          assert.equal(
            await page.evaluate(() => globalThis.probe.shotPosts[0][1].pan),
            moveCount === 1 ? 10 : 0,
          );
          // A new blue capture at the current position is displayable and can
          // refresh the shot; only the obsolete red response was rejected.
          await colorSnapshots(page, 'blue', 'image/jpeg');
          await page.evaluate(() => (globalThis.probe.holdSnapshot = false));
          // A just-acknowledged nudge is still in its 700 ms travel budget;
          // a frame taken then cannot supply a preset (Q1232).
          if (pendingMove) await page.clock.runFor(705);
          await trackFrameDecodes(page);
          await page.locator('#shot').evaluate((button) => button.onclick());
          await settleFrameDecodes(page);
          await settleShotPics(page);
          assert.equal(await stageColor(page), 'blue');
          assert.equal((await shotPicRecords(page)).A[1], '0,0,254');
          return;
        }
        assert.equal(await page.locator('#snap').isVisible(), true);
        assert.equal(await page.locator('#video').isHidden(), true);
        assert.equal(await page.locator('#placeholder').isHidden(), true);
        assert.equal(await page.locator('#shotSave').isEnabled(), true);
        assert.equal(await page.locator('#shotDl').isEnabled(), true);
        const { shown, expected } = await page
          .locator('#snap')
          .evaluate(async (img) => ({
            shown: Array.from(
              new Uint8Array(await (await fetch(img.src)).arrayBuffer()),
            ),
            expected: Array.from(
              new Uint8Array(
                await globalThis.probe.snapshotFrame.arrayBuffer(),
              ),
            ),
          }));
        assert.deepEqual(shown, expected);
        // Same-position recovery must retain the camera thumbnail as well.
        await keyboardSetOne(page);
        await statusIs(page, /^Shot 1 saved/);
        await settleFrameDecodes(page);
        await settleShotPics(page);
        assert.equal((await shotPicRecords(page)).A[1], 'red');
        await page.clock.fastForward(2000);
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.snapshotBridges),
          ['A'],
        );
      },
    ]),
  ),
  ...[false, true].flatMap((auto) =>
    [false, true].map((fail) => [
      `${auto ? 'initial' : 'manual'} snapshot ${fail ? 'failure' : 'success'} cannot replace live`,
      async (page) => {
        const connect = await openApp(page, false);
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
        await page.evaluate(() => {
          HTMLMediaElement.prototype.play = () => new Promise(() => {});
          HTMLMediaElement.prototype.load = () => {};
          Object.defineProperty(HTMLMediaElement.prototype, 'src', {
            set() {},
            get() {
              return '';
            },
            configurable: true,
          });
          globalThis.probe.holdSnapshot = true;
        });
        await connect('A');
        await page.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
        await page.evaluate((failure) => {
          globalThis.probe.failSnapshot = failure;
        }, fail);
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.snapshotBridges),
          [],
          'no snapshot before the intended capture',
        );
        if (auto) await page.clock.fastForward(300);
        else await page.evaluate(() => document.getElementById('shot').click());
        await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
        const before = await page.evaluate(() => {
          document.getElementById('live').click();
          return document.getElementById('status').textContent;
        });
        await page.evaluate(() => globalThis.probe.resumeSnapshot());
        await page.waitForFunction(() => globalThis.probe.snapshotResponded);
        if (!fail)
          await page.waitForFunction(() => localStorage.getItem('lastFrame'));
        await page.clock.fastForward(1000);
        assert.deepEqual(
          await page.evaluate(() => ({
            snapshots: globalThis.probe.snapshotBridges,
            live: document.getElementById('live').getAttribute('aria-pressed'),
            videoHidden: document.getElementById('video').hidden,
            snapHidden: document.getElementById('snap').hidden,
            saveDisabled: document.getElementById('shotSave').disabled,
            downloadDisabled: document.getElementById('shotDl').disabled,
            status: document.getElementById('status').textContent,
          })),
          {
            snapshots: ['A'],
            live: 'true',
            videoHidden: false,
            snapHidden: true,
            saveDisabled: true,
            downloadDisabled: true,
            status: before,
          },
        );
      },
    ]),
  ),
  ...[
    ['live spans the initial timer', 'spans'],
    ['live is on when reload completes', 'reload'],
    ['live fails to start', 'failure'],
  ].map(([name, scenario]) => [
    name,
    async (page) => {
      const connect = await openApp(page, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        HTMLMediaElement.prototype.play = () => new Promise(() => {});
        HTMLMediaElement.prototype.load = () => {};
        Object.defineProperty(HTMLMediaElement.prototype, 'src', {
          set() {},
          get() {
            return '';
          },
          configurable: true,
        });
      });
      if (scenario === 'reload')
        await page.evaluate(() => (globalThis.probe.holdAim = 'A'));
      await connect('A');
      if (scenario === 'reload')
        await page.waitForFunction(() => globalThis.probe.resumeAim);
      else
        await page.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        [],
        'no snapshot before Live is clicked',
      );
      await page.evaluate(() => document.getElementById('live').click());
      if (scenario === 'reload') {
        await page.evaluate(() => globalThis.probe.resumeAim());
        await page.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
      }
      await page.clock.fastForward(400);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        [],
      );
      await page.evaluate((failed) => {
        if (failed) document.getElementById('video').onerror();
        else document.getElementById('live').click();
      }, scenario === 'failure');
      await page.clock.fastForward(1000);
      await page.waitForFunction(() => globalThis.probe.snapshots > 0);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A'],
      );
    },
  ]),
  [
    'Q751: a pre-scan decode cannot overwrite scan thumbnails',
    async (page) => {
      const connect = await openApp(page, false, false);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await holdDecodes(page, true);
      await page.clock.fastForward(305);
      await page.waitForFunction(() => globalThis.probe.heldDecodes >= 2);
      await page.evaluate(() => globalThis.probe.restoreDecodes());
      await colorSnapshots(page, 'red');
      await page.evaluate(() => document.getElementById('keyAll').click());
      await page.waitForFunction(() =>
        document
          .getElementById('status')
          .textContent.startsWith('All shots taken.'),
      );
      await page.waitForFunction(() => {
        const raw = globalThis.testStoredPictures(
          'gm-shotpics:' + location.origin + '/A',
        );
        return raw && Object.keys(JSON.parse(raw)).length === 9;
      });
      const newer = await shotPicRecords(page);
      assert.deepEqual(
        newer.A,
        Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [n, 'red'])),
      );
      await page.evaluate(async () => {
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
      });
      await page.clock.runFor(10);
      assert.deepEqual(await shotPicRecords(page), newer);
      assert.equal(
        await page.evaluate(() => localStorage.getItem('lastFrame')),
        null,
      );
    },
  ],
  // Bridge B stores red before bridge A's held dark decode finishes. Disable
  // frame-order checks for this case so bridge identity alone must reject A.
  [
    'Q753: a decode from a previous bridge cannot overwrite the last frame',
    (page) =>
      lastFrameRace(
        page,
        async (p, connect) => {
          await connect('B');
          await p.waitForFunction(
            () => !document.getElementById('shot').disabled,
          );
          await p.evaluate(() => document.getElementById('shot').click());
        },
        'frame',
      ),
  ],
  [
    'Q753: a decode from before a same-address reconnect cannot overwrite the last frame',
    (page) =>
      lastFrameRace(page, async (p, connect) => {
        await connect('A');
        await p.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
        await p.evaluate(() => document.getElementById('shot').click());
      }),
  ],
  [
    'Q753: a late decode of an older snapshot on the same bridge is dropped',
    (page) =>
      lastFrameRace(page, async (p) => {
        await p.evaluate(() => document.getElementById('shot').click());
      }),
  ],
  ...['success', 'failure', 'dead click'].map((outcome) => [
    outcome === 'dead click'
      ? 'Q1239: a dead Snapshot button leaves the paused initial refresh unclaimed'
      : `manual snapshot ${outcome} consumes the initial obligation`,
    async (page) => {
      const connect = await openApp(page, false);
      // Keep the 300 ms initial refresh pending until the manual action, even
      // when image decoding/IndexedDB setup is slow on a loaded test host.
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        [],
        'the paused initial refresh must not capture before the manual click',
      );
      const failure = outcome === 'failure';
      const clicks = await page.evaluate(
        ([failure, dead]) => {
          globalThis.probe.failSnapshot = failure;
          const shot = document.getElementById('shot');
          // Negative control: a no-op handler that only counts clicks, while
          // the automatic refresh stays intact (Q1239).
          if (dead) {
            globalThis.probe.deadClicks = 0;
            shot.onclick = () => globalThis.probe.deadClicks++;
          }
          shot.click();
          return dead ? globalThis.probe.deadClicks : null;
        },
        [failure, outcome === 'dead click'],
      );
      if (outcome === 'dead click') {
        assert.equal(clicks, 1, 'the no-op handler must see the click');
        // Give a live handler ample real time to reach the bridge. The clock
        // stays paused, so the 300 ms timer cannot stand in for the click.
        await page.waitForTimeout(500);
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.snapshotBridges),
          [],
          'a dead button must not produce a request while the clock is paused',
        );
        // This is the old, too-weak assertion: the timer alone satisfies it.
        await page.clock.fastForward(1000);
        await statusIs(page, /^Fresh frame\.$/);
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.snapshotBridges),
          ['A'],
        );
        return;
      }
      // The clock is still paused, so this request and its status can only
      // come from the click, not from the 300 ms initial refresh (Q1239).
      await page.waitForFunction(() => globalThis.probe.snapshots === 1);
      await statusIs(
        page,
        failure
          ? /^Lost the angle\. Snapshot failed: failed$/
          : /^Hold that frame\. Snapshot taken\.$/,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A'],
      );
      // Past the 300 ms deadline, the consumed obligation must not fire again.
      await page.clock.fastForward(1000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A'],
        'the initial refresh must not capture after a manual snapshot',
      );
    },
  ]),
  [
    "a manual snapshot before supersession and the new bridge's initial frame each fire once",
    async (page) => {
      const connect = await openApp(page, false);
      // Pause before connecting so A's 300 ms initial refresh can't fire
      // ahead of the manual click on a loaded host (Q1225).
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        [],
        'the paused initial refresh must not capture before the manual click',
      );
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(() => globalThis.probe.snapshots === 1);
      await connect('B');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A'],
        "B's initial frame must wait for its timer",
      );
      await page.clock.fastForward(1000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A', 'B'],
      );
    },
  ],
  ...['missing click', 'page closure'].map((failure) => [
    `Q1189: ${failure} rejects the Find fixture and releases its listener before the watchdog`,
    async (page) => {
      const target =
        failure === 'page closure' ? await page.context().newPage() : page;
      if (target !== page) await target.goto(page.url());
      let server;
      let pending;
      let watchdog;
      let closedAt;
      try {
        pending = withStalledFind(
          target,
          'headers',
          () => {
            assert.fail('a missing picture cannot enter the fixture callback');
          },
          {
            prepare: async (fixture) => {
              server = fixture.server;
              await target.evaluate(() => {
                document.getElementById('limitsGo').onclick = () => {};
              });
            },
            started: async () => {
              assert.equal(server.listenerCount('picture-read'), 1);
              if (failure === 'page closure') {
                closedAt = Date.now();
                await target.close();
              }
            },
          },
        );
        await assert.rejects(
          Promise.race([
            pending,
            new Promise((_, reject) => {
              watchdog = setTimeout(
                () => reject(new Error('probe watchdog fired')),
                5000,
              );
            }),
          ]),
          /aborted|closed/i,
        );
        assert.equal(server.listenerCount('picture-read'), 0);
        assert.equal(server.listening, false);
        if (closedAt) assert.ok(Date.now() - closedAt < 1000);
      } finally {
        clearTimeout(watchdog);
        // Rescue the broken helper too, so a failed regression cannot strand
        // the test runner's own HTTP listener.
        if (server?.listenerCount('picture-read'))
          server.emit('error', new Error('probe cleanup'));
        await pending?.catch(() => {});
        if (target !== page && !target.isClosed()) await target.close();
      }
    },
  ]),
  ...[
    'empty image',
    'picture deadline',
    'featureless image',
    'manual cancellation',
  ].map((outcome) => [
    `Q1190: Find limits preserves the final ${outcome} outcome`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      await page.evaluate((outcome) => {
        if (outcome === 'empty image')
          globalThis.probe.snapshotFrame = new Blob([]);
        if (outcome === 'picture deadline' || outcome === 'manual cancellation')
          globalThis.probe.stallProfiled = 'headers';
        document.getElementById('limitsGo').click();
      }, outcome);
      if (outcome === 'picture deadline' || outcome === 'manual cancellation') {
        await page.waitForFunction(() => globalThis.probe.profiledPending);
        if (outcome === 'picture deadline') await page.clock.fastForward(20001);
        else
          await page.evaluate(() =>
            document.getElementById('limitsStop').click(),
          );
      } else if (outcome === 'featureless image') {
        for (let i = 0; i < 30; i++) {
          if (await page.locator('#limitsStop').evaluate((el) => el.hidden))
            break;
          await page.clock.fastForward(1500);
          await page.waitForTimeout(20);
        }
      }
      await findIdle(page);
      const status = await page.locator('#status').textContent();
      const expected = {
        'empty image': /Mapping failed:.*could not be decoded/i,
        'picture deadline': /Mapping failed:.*picture timed out/i,
        'featureless image': /Mapping gave up.*could not tell the ends/i,
        'manual cancellation': /The neck could be anywhere/,
      };
      assert.match(status, expected[outcome]);
      if (outcome !== 'featureless image')
        assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
      // Let cleanup continuations finish without starting a new auto-snapshot.
      await page.evaluate(() => Promise.resolve());
      assert.equal(await page.locator('#status').textContent(), status);
    },
  ]),
  [
    'Q1191: every Find bitmap is rendered or closed, including noise and wall returns',
    async (page) => {
      const connect = await openApp(page, false, false, 'find-bitmaps');
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      await page.evaluate(() => {
        const decode = window.createImageBitmap;
        globalThis.probe.findBitmaps = [];
        window.createImageBitmap = async (...args) => {
          const bmp = await decode(...args);
          globalThis.probe.unusedFindBitmaps =
            (globalThis.probe.unusedFindBitmaps ?? 0) +
            globalThis.probe.findBitmaps.filter(
              (r) =>
                !r.closed &&
                !globalThis.probe.renderedFindBitmaps?.includes(r.bmp),
            ).length;
          const record = {
            bmp,
            width: args[1]?.resizeWidth ?? null,
            closed: false,
          };
          globalThis.probe.findBitmaps.push(record);
          const close = bmp.close.bind(bmp);
          bmp.close = () => {
            record.closed = true;
            close();
          };
          return bmp;
        };
        document.getElementById('limitsGo').click();
      });
      for (let i = 0; i < 30; i++) {
        if (await page.locator('#limitsStop').evaluate((el) => el.hidden))
          break;
        await page.clock.fastForward(1500);
        await page.waitForTimeout(20);
      }
      await findIdle(page);
      assert.deepEqual(
        await page.evaluate(() => {
          const records = globalThis.probe.findBitmaps;
          return {
            total: records.length,
            unused: globalThis.probe.unusedFindBitmaps,
            noise: records.filter((r) => r.width === null).length,
            walk: records.filter((r) => r.width === 480).length,
            rendered: records.filter((r) =>
              globalThis.probe.renderedFindBitmaps.includes(r.bmp),
            ).length,
            open: records.filter((r) => !r.closed).length,
          };
        }),
        { total: 14, unused: 0, noise: 2, walk: 12, rendered: 2, open: 0 },
      );
    },
  ],
  [
    'Q1193: active Find limits progress has an accessible name',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = true;
        document.querySelector('[data-tab="dials"]').click();
        document.getElementById('limitsGo').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      assert.equal(
        await page
          .getByRole('progressbar', {
            name: 'Find limits progress',
            exact: true,
          })
          .count(),
        1,
      );
      await page.clock.resume();
      await checkNoticeAccessibility(page);
      await page.evaluate(() => document.getElementById('limitsStop').click());
      await findIdle(page);
    },
  ],
  ...['switch bridges', 'cancel a newer Find', 'press ALL'].map((action) => [
    `${action === 'press ALL' ? 'Q1186/Q1215' : 'Q1186'}: ${action} during the delay after Find saves its calibration`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate((aim) => {
        globalThis.probe.aimResponses = { A: aim, B: aim };
      }, measuredAim);
      await installFindRoom(page);
      await connect('A');
      await aimReady(page);
      await page.locator('#limitsGo').evaluate((b) => b.click());
      await advanceFindUntil(page, async () =>
        (await page.locator('#status').textContent()).includes(
          'Estimated range saved',
        ),
      );
      const before = await page.evaluate(() => ({
        trips: globalThis.probe.travelRequests.length,
        saved: globalThis.probe.aimPosts.at(-1),
      }));
      if (action === 'switch bridges') {
        await connect('B');
        await aimReady(page);
      } else if (action === 'press ALL') {
        // Q1215: ALL on the same bridge takes the camera during the delay.
        // Its nine center shots are where Find left the neck: no trip, one
        // picture. A late automatic Sweep would travel and orphan the grid.
        await page.locator('#keyAll').evaluate((b) => b.click());
        assert.equal(await page.locator('#grid').isHidden(), false);
      } else {
        await page.locator('#limitsGo').evaluate((b) => b.click());
        await page.locator('#limitsStop').evaluate((b) => b.click());
        await findIdle(page);
      }
      await page.clock.fastForward(2500);
      const trips = await page.evaluate(() => globalThis.probe.travels);
      assert.ok(before.trips > 0);
      assert.deepEqual(
        trips.slice(before.trips),
        [],
        'no automatic travel after the handoff',
      );
      if (action === 'press ALL') {
        await page.waitForFunction(
          () => document.querySelectorAll('#grid .fresh').length === 9,
        );
        const grid = await cellState(page);
        assert.equal(grid.now, 0, 'no shot is left in progress');
        assert.doesNotMatch(grid.status, /sweep/i);
        assert.doesNotMatch(grid.pose, /moving/);
      }
      assert.equal(before.saved?.[0], 'A', 'A saved before reporting success');
      const { panMin, panMax, tiltMin, tiltMax, fovH, fovV, tiltDegPerUnit } =
        before.saved[1];
      assert.deepEqual([panMin, panMax, tiltMin, tiltMax], [-60, 60, -20, 20]);
      const cache = await cachedAim(page, 'A');
      assert.deepEqual(cache.lens, { fovH, fovV, tiltDegPerUnit });
      // A 40-pixel shift per 10 pan units measures a roughly 96-degree lens.
      assert.ok(Math.abs(fovH - 96) < 2);
    },
    20000,
  ]),
  ...['cancel', 'snapshot failure'].map((ending) => [
    `Q1187: ${ending} before the first Find move preserves the other tab's pose`,
    async (page) => {
      const other = await page.context().newPage();
      await other.goto(page.url());
      await withAimBridge(
        page,
        { pan: 0, tilt: 0 },
        async (a, attach, read) => {
          await page.route('**/sphereView.js', (route) => route.abort());
          const b = await attach(other);
          await a.connect();
          await b.connect();
          await page.evaluate(() => {
            globalThis.probe.holdProfiled = true;
            document.getElementById('limitsGo').click();
          });
          await page.waitForFunction(() => globalThis.probe.resumeProfiled);
          await nudgeRight(other);
          await other.waitForFunction(() =>
            document.getElementById('pose').textContent.startsWith('Pan +10 '),
          );
          await b.flush();
          assert.equal((await read()).pan, 10);
          assert.equal((await cachedAim(page, 'A')).pan, 10);
          await page.evaluate((ending) => {
            if (ending === 'cancel')
              document.getElementById('limitsStop').click();
            globalThis.probe.failSnapshot = true;
            globalThis.probe.resumeProfiled();
          }, ending);
          await findIdle(page);
          const after = await cachedAim(page, 'A');
          assert.equal(
            after.pan,
            10,
            'stopping Find preserved the shared browser cache',
          );
          await page.clock.fastForward(2000);
          assert.deepEqual(a.movements, []);
          assert.deepEqual(
            a.writes,
            [],
            'an unmoved Find must not publish aim',
          );
          assert.deepEqual(
            [after.pan, (await read()).pan, (await cachedAim(other, 'A')).pan],
            [10, 10, 10],
          );
        },
      );
    },
  ]),
  ...['move', 'travel'].flatMap((resource) =>
    ['headers', 'body'].map((stage) => [
      `Q1188: Stop closes a Find ${resource} response held at ${stage}`,
      async (page) => {
        const server = createServer((req, res) => {
          if (req.url !== '/A/api/' + resource)
            return res.end('<title>Find</title>');
          req.resume();
          res.once('close', () => server.emit('motion-closed'));
          server.emit('motion-started');
          if (stage === 'body') {
            // A refused step reads its error body; travel reads its receipt.
            res.writeHead(resource === 'move' ? 503 : 200, {
              'Content-Type': 'application/json',
            });
            res.write('{');
          }
        });
        try {
          await new Promise((resolve) =>
            server.listen(0, '127.0.0.1', resolve),
          );
          await page.goto(`http://127.0.0.1:${server.address().port}`);
          const connect = await openApp(page, false, false);
          await page.clock.pauseAt(
            await page.evaluate(() => Date.now() + 10000),
          );
          await installFindRoom(page);
          await connect('A');
          await aimReady(page);
          await page.route('**/A/api/' + resource, (route) => route.continue());
          await page.evaluate((resource) => {
            globalThis.probe.nativeFindMotion = resource;
          }, resource);
          let started = false;
          server.once('motion-started', () => {
            started = true;
          });
          await page.locator('#limitsGo').evaluate((b) => b.click());
          await advanceFindUntil(page, () => started);
          if (stage === 'body')
            await page.waitForFunction(() => globalThis.probe.readingMotion);
          const closed = once(server, 'motion-closed', {
            signal: AbortSignal.timeout(2000),
          });
          await Promise.all([
            closed,
            page.locator('#limitsStop').evaluate((b) => b.click()),
          ]);
          await page.clock.fastForward(21 * 60 * 1000);
          await findIdle(page);
        } finally {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
      },
    ]),
  ),
  ...['headers', 'body'].flatMap((stage) =>
    [
      'Stop',
      'reconnect A',
      'connect B',
      'jack-out',
      'picture deadline',
      'search cap',
    ].map((action) => [
      `${action === 'search cap' ? 'Q1192' : 'Q874'}: ${action} releases Find limits and closes stalled HTTP ${stage}`,
      async (page) => {
        await withStalledFind(
          page,
          stage,
          async (connect, read) => {
            if (action === 'Stop') {
              await page.evaluate(() =>
                document.getElementById('limitsStop').click(),
              );
            } else if (action === 'jack-out') {
              await page.evaluate(() =>
                document.getElementById('jackOut').click(),
              );
            } else if (
              action === 'picture deadline' ||
              action === 'search cap'
            ) {
              if (action === 'search cap') {
                const elapsed = await page.evaluate(
                  () => Date.now() - globalThis.probe.findStartedAt,
                );
                assert.ok(elapsed >= 20 * 60 * 1000 - 3000);
                await page.clock.fastForward(20 * 60 * 1000 - elapsed + 1);
              } else await page.clock.fastForward(20001);
            } else {
              await connect(action === 'connect B' ? 'B' : 'A');
              await aimReady(page);
            }
            await findIdle(page, action === 'jack-out');
            assert.equal(
              await page.evaluate(
                () => globalThis.probe.profiledSignals.at(-1).aborted,
              ),
              true,
            );
            if (stage === 'body')
              await page.waitForFunction(
                () => globalThis.probe.profiledRead.bodySettled,
              );
            assert.equal(
              await page.evaluate(() => globalThis.probe.moves),
              action === 'search cap' ? 1 : 0,
            );
            if (action === 'search cap') {
              assert.match(
                await page.locator('#status').textContent(),
                /time cap/,
              );
              await assertFindReadClosed(read);
              // This request has used less than 3 seconds of its own 20-second
              // allowance. Its closure must come from the overall run budget.
              assert.ok(
                await page.evaluate(
                  () =>
                    Date.now() - globalThis.probe.findStartedAt <=
                    20 * 60 * 1000 + 1,
                ),
              );
            }
            // Also reproduce the review's Stop-then-reconnect sequence.
            await page.evaluate(() => {
              globalThis.probe.nativeProfiled = null;
            });
            await connect('B');
            await aimReady(page);
            await findIdle(page);
            await page.clock.fastForward(21 * 60 * 1000);
            await findIdle(page);
            assert.equal(
              await page.evaluate(() => globalThis.probe.moves),
              action === 'search cap' ? 1 : 0,
            );
            // A fresh run can acquire the camera and can itself be stopped.
            await page.evaluate(() => {
              globalThis.probe.holdProfiled = true;
              document.getElementById('limitsGo').click();
            });
            await page.waitForFunction(() => globalThis.probe.resumeProfiled);
            assert.equal(await page.locator('#limitsGo').isDisabled(), true);
            await page.evaluate(() =>
              document.getElementById('limitsStop').click(),
            );
            await findIdle(page);
          },
          action === 'search cap'
            ? {
                prepare: async () => {
                  await page.evaluate(() => {
                    globalThis.probe.nativeProfiled = null;
                    globalThis.probe.holdMove = true;
                    globalThis.probe.findStartedAt = Date.now();
                  });
                },
                started: async ({ url }) => {
                  for (let i = 0; i < 30; i++) {
                    if (
                      await page.evaluate(() => !!globalThis.probe.resumeMove)
                    )
                      break;
                    await page.clock.fastForward(1500);
                    await page.waitForTimeout(20);
                  }
                  await page.waitForFunction(() => globalThis.probe.resumeMove);
                  const elapsed = await page.evaluate(
                    () => Date.now() - globalThis.probe.findStartedAt,
                  );
                  await page.clock.fastForward(20 * 60 * 1000 - elapsed - 3000);
                  await page.evaluate((url) => {
                    globalThis.probe.nativeProfiled = url;
                    globalThis.probe.resumeMove();
                  }, url);
                  await page.clock.fastForward(1301);
                },
              }
            : {},
        );
      },
    ]),
  ),
  ...['Stop', 'connect B'].map((action) => [
    `Q874: ${action} ignores a late body from an aborted Find limits run`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      // Unlike native fetch, this body deliberately ignores AbortSignal.
      await page.evaluate(() => {
        const fetch = window.fetch;
        globalThis.probe.holdFindBody = true;
        window.fetch = async (url, options) => {
          const response = await fetch(url, options);
          if (url.includes('profile=p1') && globalThis.probe.holdFindBody) {
            const body = response.blob();
            response.blob = async () => {
              await new Promise((resolve) => {
                globalThis.probe.releaseFindBody = resolve;
              });
              return body;
            };
          }
          return response;
        };
        document.getElementById('limitsGo').click();
      });
      await page.waitForFunction(() => globalThis.probe.releaseFindBody);
      if (action === 'Stop')
        await page.evaluate(() =>
          document.getElementById('limitsStop').click(),
        );
      else {
        await connect('B');
        await aimReady(page);
      }
      await findIdle(page);
      await page.evaluate(() => {
        globalThis.probe.holdFindBody = false;
        globalThis.probe.holdProfiled = true;
        document.getElementById('limitsGo').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      const status = await page.locator('#status').textContent();
      await page.evaluate(() => globalThis.probe.releaseFindBody());
      await page.clock.fastForward(1500);
      assert.equal(await page.locator('#limitsGo').isDisabled(), true);
      assert.equal(
        await page.locator('#limitsStop').evaluate((el) => el.hidden),
        false,
      );
      assert.equal(
        await page.locator('#limitsBar').evaluate((el) => el.hidden),
        false,
      );
      assert.equal(await page.locator('#status').textContent(), status);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
      await page.evaluate(() => document.getElementById('limitsStop').click());
      await findIdle(page);
    },
  ]),
  [
    'Q1192: the overall search timer releases a held non-picture operation',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      await page.evaluate(() => {
        globalThis.probe.holdMove = true;
        globalThis.probe.findStartedAt = Date.now();
        document.getElementById('limitsGo').click();
      });
      for (let i = 0; i < 30; i++) {
        if (await page.evaluate(() => !!globalThis.probe.resumeMove)) break;
        await page.clock.fastForward(1500);
        await page.waitForTimeout(20);
      }
      await page.waitForFunction(() => globalThis.probe.resumeMove);
      const elapsed = await page.evaluate(
        () => Date.now() - globalThis.probe.findStartedAt,
      );
      await page.clock.fastForward(20 * 60 * 1000 - elapsed - 1);
      assert.equal(
        await page.locator('#limitsStop').evaluate((el) => el.hidden),
        false,
      );
      await page.clock.fastForward(1);
      await findIdle(page);
      assert.match(await page.locator('#status').textContent(), /time cap/);
      await page.evaluate(() => globalThis.probe.resumeMove());
      await page.clock.fastForward(2000);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 1);
      await findIdle(page);
    },
  ],
  [
    'Q874: responsive Find limits keeps its normal featureless-picture behavior',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await aimReady(page);
      const info = await page.locator('#limitsInfo').textContent();
      await page.evaluate(() => document.getElementById('limitsGo').click());
      // Yield to decode between timer advances; do not spend real time walking.
      for (let i = 0; i < 30; i++) {
        if (await page.locator('#limitsStop').evaluate((el) => el.hidden))
          break;
        await page.clock.fastForward(1500);
        await page.waitForTimeout(20);
      }
      await findIdle(page);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 10);
      assert.match(
        await page.locator('#status').textContent(),
        /could not tell the ends/,
      );
      assert.equal(await page.locator('#limitsInfo').textContent(), info);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.travelRequests),
        [],
      );
    },
  ],
  ...['Survey', 'Find limits'].map((scan) => [
    `Q748: live inside the initial window cannot fire a snapshot during ${scan}`,
    async (page) => {
      const connect = await openApp(page, false);
      // Hold the clock before connecting so real browser latency cannot use
      // up the 300 ms window before the test starts live.
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        HTMLMediaElement.prototype.play = () => new Promise(() => {});
        HTMLMediaElement.prototype.load = () => {};
        Object.defineProperty(HTMLMediaElement.prototype, 'src', {
          set() {},
          get() {
            return '';
          },
          configurable: true,
        });
      });
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      // Go live before the 300 ms initial capture fires.
      await page.evaluate(() => document.getElementById('live').click());
      await page.clock.fastForward(60_000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotUrls ?? []),
        [],
      );
      // A red frame stands in for whatever the camera sees mid-scan; hold the
      // scan's own small grab so the scan is still running.
      await colorSnapshots(page, 'red');
      await page.evaluate((scan) => {
        globalThis.probe.holdProfiled = true;
        document
          .getElementById(scan === 'Survey' ? 'keyAll' : 'limitsGo')
          .click();
      }, scan);
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      const progress = await page.locator('#status').textContent();
      assert.match(
        progress,
        scan === 'Survey'
          ? /^All shots: 1 stops/
          : /(?:Mapping|Walking) the walls/,
      );
      await page.clock.fastForward(2000);
      const mid = await page.evaluate(() => ({
        urls: globalThis.probe.snapshotUrls,
        status: document.getElementById('status').textContent,
        live: document.getElementById('live').getAttribute('aria-pressed'),
      }));
      assert.deepEqual(mid.urls, ['profiled']);
      assert.equal(mid.live, 'false');
      assert.notEqual(mid.status, 'Fresh frame.');
      assert.equal(mid.status, progress);
      assert.deepEqual(await shotPicRecords(page), { A: null, B: null });
      if (scan === 'Find limits') {
        // Keep the first grab held throughout the regression. The harness
        // closes this case's browser context, ending the pending scan.
        return;
      }
      // The scan's own picture still fills every slot when it arrives, and
      // no full snapshot follows it.
      await page.evaluate(() => globalThis.probe.resumeProfiled());
      await page.waitForFunction(() =>
        document
          .getElementById('status')
          .textContent.startsWith('All shots taken.'),
      );
      await page.clock.fastForward(2000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotUrls),
        ['profiled'],
      );
    },
  ]),
  ...['success', 'failure', 'cancel', 'prior frame'].map((outcome) => [
    `Q933: ${outcome} before the first frame restores the main picture`,
    async (page) => {
      const connect = await openApp(page, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        HTMLMediaElement.prototype.play = () => new Promise(() => {});
        HTMLMediaElement.prototype.load = () => {};
      });
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      if (outcome === 'prior frame') {
        await page.clock.fastForward(300);
        await page.waitForFunction(
          () => !document.getElementById('snap').hidden,
        );
      }
      await page.evaluate((outcome) => {
        document.getElementById('live').click();
        globalThis.probe.holdProfiled = true;
        if (outcome === 'failure') globalThis.probe.failProfiledFrom = 0;
        document.getElementById('keyAll').click();
      }, outcome);
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      await page.clock.fastForward(2000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotUrls),
        outcome === 'prior frame' ? ['full', 'profiled'] : ['profiled'],
      );
      if (outcome === 'cancel') {
        await page.evaluate(() => document.getElementById('gridClose').click());
      } else {
        await page.evaluate(() => globalThis.probe.resumeProfiled());
        await page.waitForFunction(
          (outcome) =>
            document
              .getElementById('status')
              .textContent.startsWith(
                outcome === 'failure' ? 'No shots taken' : 'All shots taken.',
              ),
          outcome,
        );
        await page.evaluate(() => document.getElementById('gridClose').click());
      }
      await page.clock.fastForward(2000);
      await page.waitForFunction(
        (count) =>
          globalThis.probe.snapshotUrls.filter((url) => url === 'full')
            .length === count,
        outcome === 'prior frame' ? 2 : 1,
      );
      await page.waitForFunction(() => !document.getElementById('snap').hidden);
      assert.equal(
        await page.evaluate(() => document.getElementById('video').hidden),
        true,
      );
    },
  ]),
  ...[false, true].map((fail) => [
    `Q932/Q750: an in-flight initial snapshot ${fail ? 'failure' : 'success'} cannot overwrite a scan`,
    async (page) => {
      const connect = await openApp(page, false);
      // Hold the initial full snapshot after it has been sent.
      await page.evaluate(() => (globalThis.probe.holdSnapshot = true));
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.fastForward(300);
      await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
      const shownBefore = await page.evaluate(
        () => document.getElementById('snap').src,
      );
      // The held response keeps the default dark frame; the scan's own small
      // grab is red, and is held too so the scan is still running.
      await colorSnapshots(page, 'red');
      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.holdSnapshot = false;
        probe.holdProfiled = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      assert.equal(
        await page.evaluate(() => globalThis.probe.fullSignals[0].aborted),
        true,
        'the scan aborts the outstanding full snapshot',
      );
      const scanStatus = await page.evaluate(
        () => document.getElementById('status').textContent,
      );
      assert.match(scanStatus, /^All shots: 1 stops/);
      // Release only the pre-scan response.
      await page.evaluate((failure) => {
        const probe = globalThis.probe;
        probe.failSnapshot = failure;
        probe.resumeSnapshot();
      }, fail);
      await page.waitForFunction(() => globalThis.probe.snapshotResponded);
      await page.evaluate(() => (globalThis.probe.failSnapshot = false));
      await page.clock.fastForward(2000);
      const mid = await page.evaluate(() => ({
        urls: globalThis.probe.snapshotUrls,
        status: document.getElementById('status').textContent,
        shown: document.getElementById('snap').src,
        lastFrame: localStorage.getItem('lastFrame'),
      }));
      assert.deepEqual(mid.urls, ['full', 'profiled']);
      assert.equal(mid.status, scanStatus);
      assert.equal(mid.shown, shownBefore);
      assert.equal(mid.lastFrame, null);
      assert.deepEqual(await shotPicRecords(page), { A: null, B: null });
      // The scan's own picture still fills every slot when it arrives.
      await page.evaluate(() => globalThis.probe.resumeProfiled());
      await page.waitForFunction(() =>
        document
          .getElementById('status')
          .textContent.startsWith('All shots taken.'),
      );
      // The thumbnails are written after an async downscale.
      await page.waitForFunction(() => {
        const raw = globalThis.testStoredPictures(
          'gm-shotpics:' + location.origin + '/A',
        );
        return raw && Object.keys(JSON.parse(raw)).length === 9;
      });
      const after = await shotPicRecords(page);
      assert.equal(after.B, null);
      assert.deepEqual(
        after.A,
        Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [n, 'red'])),
      );
      // Aborting the first capture must not consume the stage's obligation.
      await page.evaluate(() => document.getElementById('gridClose').click());
      await page.clock.fastForward(2000);
      await page.waitForFunction(
        () => globalThis.probe.snapshotUrls.length === 3,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotUrls),
        ['full', 'profiled', 'full'],
      );
    },
  ]),
  [
    'disconnect cancels the pending initial snapshot',
    async (page) => {
      const connect = await openApp(page, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.evaluate(() => document.getElementById('jackOut').click());
      await page.clock.fastForward(1000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        [],
      );
    },
  ],
  [
    'a stopped live view cannot send a pending snapshot to a superseded connection',
    async (page) => {
      const connect = await openApp(page, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        HTMLMediaElement.prototype.play = () => new Promise(() => {});
        HTMLMediaElement.prototype.load = () => {};
        Object.defineProperty(HTMLMediaElement.prototype, 'src', {
          set() {},
          get() {
            return '';
          },
          configurable: true,
        });
      });
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        [],
        'no snapshot before Live is clicked',
      );
      await page.evaluate(() => document.getElementById('live').click());
      await page.clock.fastForward(400);
      await page.evaluate(() => document.getElementById('live').click());
      await page.evaluate(() => (globalThis.probe.holdAim = 'B'));
      await connect('B');
      await page.waitForFunction(() => globalThis.probe.resumeAim);
      await page.clock.fastForward(1000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        [],
      );
      await page.evaluate(() => globalThis.probe.resumeAim());
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.fastForward(1000);
      await page.waitForFunction(() => globalThis.probe.snapshots > 0);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['B'],
      );
    },
  ],
  [
    'a single connection gets one initial snapshot',
    async (page) => {
      const connect = await openApp(page, false);
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.fastForward(1000);
      await page.waitForFunction(() => globalThis.probe.snapshots > 0);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A'],
      );
    },
  ],
  [
    'the selected bridge gets one initial snapshot after a superseded reload',
    async (page) => {
      const connect = await openApp(page, false);
      await page.evaluate(() => (globalThis.probe.holdAim = 'A'));
      await connect('A');
      await page.waitForFunction(() => globalThis.probe.resumeAim);
      await connect('B');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.evaluate(() => globalThis.probe.resumeAim());
      await page.clock.fastForward(1000);
      await page.waitForFunction(() => globalThis.probe.snapshots > 0);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['B'],
      );
    },
  ],
  [
    "Q741: B displays its own initial frame after superseding A's in-flight capture",
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => (globalThis.probe.holdSnapshot = true));
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.fastForward(300);
      await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
      await connect('B');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.evaluate(async () => {
        const probe = globalThis.probe;
        // A's held response already has the default 300px-wide frame.
        const canvas = document.createElement('canvas');
        canvas.width = 17;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'blue';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        probe.snapshotFrame = await new Promise((resolve) =>
          canvas.toBlob(resolve),
        );
        probe.holdSnapshot = false;
        probe.resumeSnapshot();
      });
      await page.clock.fastForward(5000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A', 'B'],
      );
      const snap = page.locator('#snap');
      await snap.waitFor({ state: 'visible' });
      assert.equal(
        await snap.evaluate(async (img) => {
          await img.decode();
          return img.naturalWidth;
        }),
        17,
      );
      assert.equal(await page.locator('#shotSave').isEnabled(), true);
    },
  ],
  [
    "Q833: A's stale cleanup cannot consume C's initial snapshot while B is in flight",
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => (globalThis.probe.holdSnapshots = ['A', 'B']));
      await connect('A');
      await aimReady(page);
      await page.clock.fastForward(300);
      await page.waitForFunction(() => globalThis.probe.resumeSnapshots?.A);
      await connect('B');
      await aimReady(page);
      await page.clock.fastForward(300);
      await page.waitForFunction(() => globalThis.probe.resumeSnapshots?.B);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A', 'B'],
      );
      // B must already be in flight when A's stale finally settles. Otherwise
      // clearing the selected bridge's marker would look like correct cleanup.
      await page.evaluate(async () => {
        globalThis.probe.resumeSnapshots.A();
        for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      });
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshotResponses),
        1,
      );
      // Give C a distinguishable frame; both held responses captured the
      // default 300px-wide frame before this change.
      await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 19;
        globalThis.probe.snapshotFrame = await new Promise((resolve) =>
          canvas.toBlob(resolve),
        );
      });
      await connect('C');
      await aimReady(page);
      await page.evaluate(async () => {
        globalThis.probe.resumeSnapshots.B();
        for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      });
      await page.clock.fastForward(5000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['A', 'B', 'C'],
      );
      const snap = page.locator('#snap');
      await snap.waitFor({ state: 'visible' });
      assert.equal(
        await snap.evaluate(async (img) => {
          await img.decode();
          return img.naturalWidth;
        }),
        19,
      );
      assert.equal(await page.locator('#shotSave').isEnabled(), true);
    },
  ],
  [
    'a pending initial timer waits for the newly selected bridge to finish reload',
    async (page) => {
      const connect = await openApp(page, false);
      // Pause before connecting so A's initial timer is still pending when B
      // is selected, instead of racing it on a loaded host (Q1225).
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        [],
        "A's initial timer must still be pending when B is selected",
      );
      await page.evaluate(() => (globalThis.probe.holdAim = 'B'));
      await connect('B');
      await page.waitForFunction(() => globalThis.probe.resumeAim);
      await page.clock.fastForward(1000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        [],
      );
      await page.evaluate(() => globalThis.probe.resumeAim());
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.fastForward(1000);
      await page.waitForFunction(() => globalThis.probe.snapshots > 0);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['B'],
      );
    },
  ],
  [
    'Snapshot during reload preserves the saved panorama',
    async (page) => {
      await openApp(page);
      const shot = page.locator('#shot');
      assert.equal(await shot.isDisabled(), true);
      await shot.evaluate((button) => button.click());
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 1);
      // Give an early paint its full autosave window. After the reload the
      // new connection should capture once against the restored panorama.
      await page.clock.fastForward(4100);
      await releaseSave(page);
      await page.waitForFunction(
        () =>
          globalThis.gjSpherePainted() &&
          !document.getElementById('shot').disabled,
      );
      await page.clock.fastForward(350);
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 2);
      assert.equal(
        await page.evaluate(() => globalThis.probe.storedCorner()),
        17,
      );
      await shot.evaluate((button) => button.click());
      await page.waitForFunction(() => globalThis.gjSpherePainted() > 1);
    },
    // Native JPEG/IndexedDB work plus the bounded reload needs a journey budget.
    30000,
  ],
  [
    'superseded reload cannot enable Snapshot or post its lens to the selected bridge',
    async (page) => {
      const connect = await openApp(page);
      // Keep native JPEG/IndexedDB work from spending B's restore deadline
      // while its decode is deliberately held. Advance only the intended second.
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
      // Gate B's stored blob specifically: an eager read for the superseded
      // A reload may also decode after this hook is installed.
      await page.evaluate(() => {
        const decode = window.createImageBitmap;
        const get = IDBObjectStore.prototype.get;
        let target;
        IDBObjectStore.prototype.get = function (key) {
          const request = get.call(this, key);
          if (key === 'gm-sphere:' + location.origin + '/B')
            request.addEventListener('success', () => {
              target = request.result?.blob;
            });
          return request;
        };
        window.createImageBitmap = async (...args) => {
          if (!target || args[0] !== target) return decode(...args);
          window.createImageBitmap = decode;
          IDBObjectStore.prototype.get = get;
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
          pendingPosts: [],
          posts: [],
        },
      );
      assert.match(await page.locator('#limitsInfo').textContent(), /80°/);
      assert.equal(await page.locator('#shot').isEnabled(), true);
    },
    30000,
  ],
  ...[500, 502, 503, 404].map((status) => [
    `Q821: HTTP ${status} protects the saved aim until a successful reread (Q827)`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(
        ([code, aim]) => {
          globalThis.probe.aimStatus = { B: code };
          globalThis.probe.aimResponses = { B: aim };
        },
        [status, measuredAim],
      );
      await connect('B');
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.locator('#shot').evaluate((button) => button.onclick());
      assert.equal(await page.locator('#snap').isVisible(), true);
      // Let showPose's aim-save debounce expire: an unread stored range and
      // lens must never be replaced by this browser's default pan/tilt.
      await page.clock.fastForward(2000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
      // Q827: a successful reread unlocks writeback with B's complete record.
      await page.evaluate(() => (globalThis.probe.aimStatus = {}));
      await connect('B');
      await aimReady(page);
      await page.clock.runFor(1000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.aimPosts),
        [],
      );
      assert.equal((await cachedAim(page, 'B')).pan, measuredAim.pan);
    },
  ]),
  [
    "a failed aim read cannot save the new bridge's frame over the previous panorama",
    async (page) => {
      const connect = await openApp(page, false);
      // A: a saved all-red panorama with a measured 65-degree lens. B: blue frames.
      await page.evaluate(async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const key = (bridge) => 'gm-sphere:' + location.origin + '/' + bridge;
        const sphere = createSphere();
        const storage = keep(sphere);
        await storage.use(key('A'));
        const cx = sphere.canvas.getContext('2d');
        cx.fillStyle = '#f00';
        cx.fillRect(0, 0, sphere.canvas.width, sphere.canvas.height);
        sphere.ages.fill(17);
        sphere.painted = 1;
        sphere.calib = { fovH: 65, fovV: 40, tiltDegPerUnit: 1 };
        await storage.save();
        const canvas = document.createElement('canvas');
        const g = canvas.getContext('2d');
        g.fillStyle = '#00f';
        g.fillRect(0, 0, canvas.width, canvas.height);
        const probe = globalThis.probe;
        probe.snapshotFrame = await new Promise((r) => canvas.toBlob(r));
        probe.aimLens = { A: { fovH: 65, fovV: 40, tiltDegPerUnit: 1 } };
        probe.centers = async () => {
          // Let any autosave already started for either key finish first.
          for (const bridge of ['A', 'B'])
            await keep(createSphere()).use(key(bridge));
          const db = await new Promise((resolve, reject) => {
            const r = indexedDB.open('ghostjack-sphere', 1);
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
          });
          const center = async (bridge) => {
            const record = await new Promise((resolve, reject) => {
              const r = db
                .transaction('spheres')
                .objectStore('spheres')
                .get(key(bridge));
              r.onsuccess = () => resolve(r.result);
              r.onerror = () => reject(r.error);
            });
            if (!record) return null;
            const bmp = await createImageBitmap(record.blob);
            const c = document.createElement('canvas');
            c.width = bmp.width;
            c.height = bmp.height;
            const ctx = c.getContext('2d');
            ctx.drawImage(bmp, 0, 0);
            const [r, gr, b] = ctx.getImageData(
              c.width / 2,
              c.height / 2,
              1,
              1,
            ).data;
            return r > 200 && gr < 60 && b < 60
              ? 'red'
              : b > 200 && r < 60
                ? 'blue'
                : `${r},${gr},${b}`;
          };
          const result = { A: await center('A'), B: await center('B') };
          db.close();
          return result;
        };
      });
      await connect('A');
      await page.waitForFunction(
        () =>
          !document.getElementById('shot').disabled &&
          globalThis.gjSpherePainted() > 0,
      );
      await page.evaluate(() => {
        globalThis.probe.holdAim = 'B';
        globalThis.probe.rejectAim = 'B';
      });
      await connect('B');
      await page.waitForFunction(() => globalThis.probe.resumeAim);
      await page.clock.fastForward(500);
      await page.evaluate(() => globalThis.probe.resumeAim());
      await page.waitForFunction(
        () => !document.getElementById('shot').disabled,
      );
      await page.clock.fastForward(305);
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      // Give a paint of B's frame its decode and the full 4-second autosave window.
      await page.evaluate(async () => {
        await createImageBitmap(globalThis.probe.snapshotFrame);
      });
      await page.clock.fastForward(4100);
      const result = await page.evaluate(async () => ({
        snapshots: globalThis.probe.snapshotBridges,
        snapShown: !document.getElementById('snap').hidden,
        posts: globalThis.probe.posts.map(([bridge]) => bridge),
        centers: await globalThis.probe.centers(),
      }));
      assert.deepEqual(result.snapshots, ['B']);
      assert.equal(result.snapShown, true);
      // A keeps its own picture; B's unmeasured frame is shown but never saved under A.
      assert.equal(result.centers.A, 'red');
      assert.notEqual(result.centers.B, 'red');
      // Nothing is posted over B's unread aim copy.
      assert.equal(result.posts.includes('B'), false);
    },
  ],
];

// ---- Q757: survey and thumbnail races ----

const nineShots = (pan, name = 's') =>
  [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
    name: `${name}${n}`,
    pan: typeof pan === 'function' ? pan(n) : pan,
    tilt: 0,
    crop: null,
  }));

// A bridge whose nine shots are loaded and whose first snapshot has settled.
// Q1457: identical textured 160x90 frames (deterministic gray noise, seed
// 17), so Strip scan measures every step as a still one.
async function texturedSnapshots(page) {
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const g = canvas.getContext('2d');
    const img = g.createImageData(160, 90);
    let seed = 17;
    for (let i = 0; i < img.data.length; i += 4) {
      seed = (seed * 16807) % 2147483647;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = 30 + (seed % 190);
      img.data[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    globalThis.probe.snapshotFrame = await new Promise((r) =>
      canvas.toBlob(r, 'image/png'),
    );
  });
}
// Q1459: one composited screen pixel inside the displayed still, tint and
// all, as [r, g, b].
async function stagePixel(page) {
  const box = await page.locator('#snap').boundingBox();
  const png = await page.screenshot({
    clip: {
      x: Math.round(box.x + box.width * 0.3),
      y: Math.round(box.y + box.height * 0.6),
      width: 1,
      height: 1,
    },
  });
  return page.evaluate(async (data) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + data;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    return [...g.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }, png.toString('base64'));
}
async function surveyApp(
  page,
  { shots, calibrated, aimPan, panLimit, paused, withScene, isolate = '' } = {},
) {
  const connect = await openApp(page, false, false, isolate, withScene);
  // Paused: no timer fires until the test advances the clock.
  if (paused)
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
  await page.evaluate(
    ({ shots, calibrated, aimPan, panLimit }) => {
      const probe = globalThis.probe;
      probe.shots = shots ?? null;
      if (calibrated)
        probe.aimLens = { A: { fovH: 60, fovV: 40, tiltDegPerUnit: 1 } };
      if (aimPan !== undefined || panLimit !== undefined)
        probe.aimResponses = {
          A: {
            panMin: -(panLimit ?? 100),
            panMax: panLimit ?? 100,
            tiltMin: -20,
            tiltMax: 20,
            pan: aimPan ?? 0,
            tilt: 0,
          },
        };
    },
    { shots, calibrated, aimPan, panLimit },
  );
  await connect('A');
  await page.waitForFunction(() => !document.getElementById('shot').disabled);
  if (shots)
    await page.waitForFunction(() =>
      document
        .querySelector('#keys [data-slot="9"]')
        .getAttribute('aria-label')
        .includes('s9'),
    );
  return connect;
}
// Hold the survey's final checkpoint and expose completion of the real click
// handler, including its status update after the encoder and storage settle.
async function startHeldSurvey(page, lastProgress, wait = true) {
  await page.evaluate((lastProgress) => {
    const probe = globalThis.probe;
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
      if (
        this.width !== 2048 ||
        document.getElementById('status').textContent !== lastProgress
      )
        return encode.call(this, callback, ...args);
      HTMLCanvasElement.prototype.toBlob = encode;
      probe.releasePanorama = (fail) =>
        fail ? callback(null) : encode.call(this, callback, ...args);
    };
    const button = document.getElementById('keyAll');
    const start = button.onclick;
    button.onclick = (e) => (probe.surveyDone = start(e));
    button.click();
    button.onclick = start;
  }, lastProgress);
  if (wait) await page.waitForFunction(() => globalThis.probe.releasePanorama);
}

async function chooseFineAim(page) {
  await page.locator('#tab-dials').click();
  await page
    .locator('input[name="aim"][value="fine"]')
    .evaluate((el) => el.click());
  await statusIs(page, /^Aim speed: fine \(4 a step\)\.$/);
}

// Q1399-Q1402: a touch phone page with the survey bridge loaded.
async function touchSurveyApp(page, viewport, options) {
  const context = await page
    .context()
    .browser()
    .newContext({ hasTouch: true, isMobile: true, viewport });
  const touch = await context.newPage();
  await touch.goto(page.url());
  await surveyApp(touch, options);
  return { touch, context };
}
// A native touch at the element's center. CDP takes CSS pixels measured from
// the visual viewport, which a pinch zoom shifts inside the layout viewport.
async function nativeTap(page, selector) {
  const { x, y } = await page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect(),
      v = visualViewport;
    return {
      x: r.left + r.width / 2 - v.offsetLeft,
      y: r.top + r.height / 2 - v.offsetTop,
    };
  });
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y }],
  });
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
  await session.detach();
}
// Whether the element lies wholly inside the visual viewport.
const onScreen = (locator) =>
  locator.evaluate((el) => {
    const r = el.getBoundingClientRect(),
      v = visualViewport;
    return (
      r.width > 0 &&
      r.left >= v.offsetLeft - 1 &&
      r.top >= v.offsetTop - 1 &&
      r.right <= v.offsetLeft + v.width + 1 &&
      r.bottom <= v.offsetTop + v.height + 1
    );
  });
// What a person sees of the open Sphere: focused, with at least half of the
// panorama that could fit in the visual viewport and its Close button.
const SHOWN = { focused: true, panorama: true, close: true };
const sphereShown = (page) =>
  page.locator('.sphereview').evaluate((el) => {
    const r = el.getBoundingClientRect(),
      v = visualViewport,
      down =
        Math.min(r.bottom, v.offsetTop + v.height) -
        Math.max(r.top, v.offsetTop),
      across =
        Math.min(r.right, v.offsetLeft + v.width) -
        Math.max(r.left, v.offsetLeft),
      close = el.querySelector('.spherebar button:last-child'),
      c = close.getBoundingClientRect();
    return {
      focused: el === document.activeElement,
      panorama:
        down >= Math.min(r.height, v.height) / 2 &&
        across >= Math.min(r.width, v.width) / 2,
      close:
        c.left >= v.offsetLeft - 1 &&
        c.top >= v.offsetTop - 1 &&
        c.right <= v.offsetLeft + v.width + 1 &&
        c.bottom <= v.offsetTop + v.height + 1,
    };
  });
async function showStaleFrame(page) {
  await surveyApp(page, { shots: nineShots(0), aimPan: 0, paused: true });
  await settleFirstSnapshot(page);
  await statusIs(page, /^Fresh frame/);
  // Age the picture so the caption carries a real age, then fail a recall.
  await page.clock.fastForward(300_000);
  await page.evaluate(() => (globalThis.probe.snapshotFrame = new Blob()));
  await page.locator('#keys [data-slot="1"]').press('1');
  await statusIs(page, /Frame refresh failed/i);
  await page.locator('#lastBar').waitFor({ state: 'visible' });
  await page.clock.fastForward(3000); // Finish the connection overlay.
  await page.locator('#radar').waitFor({ state: 'hidden' });
}
async function settleFirstSnapshot(page) {
  await page.clock.fastForward(305);
  await page.waitForFunction(() => globalThis.probe.snapshotResponses >= 1);
  await page.clock.runFor(50);
}
// Q1248: the connection overlay's visibility and label.
const radar = (page) =>
  page.evaluate(() => ({
    hidden: document.getElementById('radar').hidden,
    label: document.querySelector('#radar .netlabel').textContent,
  }));
// Q1248: hold one bridge's (default A) first hello (headers) or status (JSON
// body) read until probe.releaseHandshake() is called. Q1263: `stage`
// 'headers' holds a status read before its response arrives instead; any
// other stage (e.g. 'body') holds it inside the body.
const holdHandshake = (page, resource, stage, bridge = 'A') =>
  page.evaluate(
    ([resource, stage, bridge]) => {
      const probe = globalThis.probe;
      const fetch = window.fetch;
      const hold = () =>
        new Promise((resolve) => (probe.releaseHandshake = resolve));
      let held = false;
      window.fetch = async (url, options) => {
        if (held || !url.endsWith('/' + bridge + '/api/' + resource))
          return fetch(url, options);
        held = true;
        if (resource === 'hello' || stage === 'headers') await hold();
        const response = await fetch(url, options);
        if (resource === 'status' && stage !== 'headers') {
          const json = response.json.bind(response);
          response.json = async () => {
            const body = await json();
            await hold();
            return body;
          };
        }
        return response;
      };
    },
    [resource, stage, bridge],
  );
// Run the real serialized camera adapter on the same simulated clock as the UI.
// Only the Keychain, Playwright and HTTP boundaries are synthetic.
async function routeTimedCamera(page) {
  const source = await readFile(
    new URL('../src/camera.mjs', import.meta.url),
    'utf8',
  );
  // A query string loads a fresh module instance (Q1292).
  await page.route(/\/timed-camera\.js(\?|$)/, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: source
        .replace(
          "import { execFile } from 'node:child_process';",
          'const execFile = globalThis.probe.execFile;',
        )
        .replace(
          "import { chromium } from 'playwright-core';",
          'const chromium = globalThis.probe.chromium;',
        )
        .replace('process.env.CAMERA_IP', 'undefined'),
    }),
  );
}

async function installTimedCamera(page, scenario) {
  await routeTimedCamera(page);
  await page.evaluate(async (scenario) => {
    const probe = globalThis.probe;
    probe.execFile = (_cmd, _args, _opts, done) =>
      done(null, '"acct"<blob>="fixture"');
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let reads = 0;
    probe.closed = 0;
    probe.chromium = {
      async launch() {
        await wait(4000);
        return {
          async close() {
            probe.closed++;
          },
          async newPage() {
            return {
              goto: () => wait(19700),
              waitForTimeout: wait,
              isEnabled: () => true,
              fill() {},
              click() {},
              waitForFunction: () => wait(14700),
              async evaluate(_fn, args) {
                if (!Array.isArray(args)) return wait(800); // logout
                if (args[1] !== 'ccm_video_srcs_get')
                  throw new Error('unexpected camera read');
                if (++reads === 1) {
                  await wait(args[3]);
                  return { ret: { code: 'timeout' } };
                }
                if (reads === 2) {
                  if (scenario === 'permanent stall')
                    return new Promise(() => {});
                  await wait(9900);
                }
                return {
                  vss: [{ extension: { conf: { mode: '', day_or_night: 1 } } }],
                };
              },
            };
          },
        };
      },
    };
    const camera = await import('/timed-camera.js');
    const fetch = window.fetch;
    window.fetch = async (url, options) => {
      if (!url.endsWith('/A/api/status')) return fetch(url, options);
      try {
        return Response.json(await camera.status());
      } catch (error) {
        return Response.json({ error: error.message }, { status: 502 });
      }
    };
  }, scenario);
}
const statusIs = (page, pattern) =>
  page.waitForFunction(
    ([source]) =>
      new RegExp(source).test(document.getElementById('status').textContent),
    [pattern.source],
  );
// Q1356/Q1357: an 8x8 PNG of one color stored as the last frame, the same way
// in the app's tab or a same-origin peer tab.
function storeLastFrame([color, at, forget, id]) {
  const c = document.createElement('canvas');
  c.width = c.height = 8;
  const brush = c.getContext('2d');
  brush.fillStyle = color;
  brush.fillRect(0, 0, 8, 8);
  const record = { at, data: c.toDataURL(), forget, id };
  localStorage.setItem('lastFrame', JSON.stringify(record));
}
async function holdJackInWithEmptyStage(page, connect) {
  await page.evaluate(() => (globalThis.probe.holdStatus = true));
  await connect('A');
  await page.waitForFunction(() => globalThis.probe.statusHeld);
  assert.ok(
    await page.locator('#snap').isHidden(),
    'Jack-in cleared the frame',
  );
}
// What Forget the ICE writes to shared storage from another tab.
function peerForget(generation) {
  localStorage.removeItem('lastFrame');
  localStorage.setItem('ghostjack-forget-generation', generation);
}
// Hold the first detached restore decode. Optionally delay the second one's
// delivery on the host clock, independently of the page's simulated HUD ticks.
async function holdRestoreDecode(page, delayReplacement = false) {
  if (delayReplacement)
    await page.exposeFunction(
      'delayReplacement',
      () => new Promise((resolve) => setTimeout(resolve, 1600)),
    );
  await page.addInitScript(() => {
    const decode = HTMLImageElement.prototype.decode;
    let probes = 0;
    HTMLImageElement.prototype.decode = function () {
      if (this.isConnected || !this.src.startsWith('data:'))
        return decode.call(this);
      probes++;
      if (probes === 1)
        return new Promise((resolve, reject) => {
          globalThis.releaseRestore = () =>
            decode.call(this).then(resolve, reject);
        });
      const decoded = decode.call(this);
      if (probes === 2 && globalThis.delayReplacement)
        return decoded.then(async () => {
          await globalThis.delayReplacement();
          globalThis.replacementDelivered = true;
        });
      return decoded;
    };
  });
}
const stageState = (page) =>
  page.evaluate(() => ({
    snap: document.getElementById('snap').hidden,
    placeholder: document.getElementById('placeholder').hasAttribute('hidden'),
    caption: document.getElementById('lastBar').hidden,
    alt: document.getElementById('snap').alt,
  }));
const offlineStage = {
  snap: false,
  placeholder: true,
  caption: false,
  alt: 'Last known camera frame, shown while not connected',
};
// No picture: an empty stage's alt text is not read, so it is not compared.
const emptyStage = { snap: true, placeholder: false, caption: true };
const shownStage = async (page) => {
  const { alt, ...stage } = await stageState(page);
  return stage.snap ? stage : { ...stage, alt };
};
// Read the durable panorama independently of the page that painted it.
// `center` is the pixel at yaw 0 and `at` the one at the given yaw (degrees),
// both on the horizon (pitch 0).
function readSphere(page, bridge, yaw = 0) {
  return page.evaluate(
    async ([bridge, yaw]) => {
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open('ghostjack-sphere', 1);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      const record = await new Promise((resolve, reject) => {
        const r = db
          .transaction('spheres')
          .objectStore('spheres')
          .get('gm-sphere:' + location.origin + '/' + bridge);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      db.close();
      if (!record) return null;
      const bmp = await createImageBitmap(record.blob);
      const c = document.createElement('canvas');
      c.width = bmp.width;
      c.height = bmp.height;
      const g = c.getContext('2d');
      g.drawImage(bmp, 0, 0);
      const pixel = (x) => {
        const [r, gr, b] = g.getImageData(x, c.height / 2, 1, 1).data;
        return r > 200 && gr < 60 && b < 60 ? 'red' : `${r},${gr},${b}`;
      };
      const center = pixel(c.width / 2);
      const at = pixel(Math.floor((yaw / 360 + 0.5) * c.width));
      bmp.close();
      return {
        cells: record.ages.filter(Boolean).length,
        center,
        at,
      };
    },
    [bridge, yaw],
  );
}
// A bridge's saved sphere once it reaches storage (real time: the save is an
// encode and a transaction, which the paused page clock does not drive).
async function savedSphere(page, bridge) {
  for (let i = 0; i < 40; i++) {
    const stored = await readSphere(page, bridge);
    if (stored) return stored;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no saved sphere for ${bridge}`);
}
const storedPics = async (page) => JSON.parse((await rawPics(page)) || '{}');
const rawPics = (page, bridge = 'A') =>
  page.evaluate(
    (bridge) =>
      globalThis.testStoredPictures(
        'gm-shotpics:' + location.origin + '/' + bridge,
      ),
    bridge,
  );
const cellState = (page) =>
  page.evaluate(() => ({
    now: document.querySelectorAll('#grid .now').length,
    fresh: document.querySelectorAll('#grid .fresh').length,
    status: document.getElementById('status').textContent,
    pics: Object.keys(
      JSON.parse(
        globalThis.testStoredPictures(
          'gm-shotpics:' + location.origin + '/A',
        ) || '{}',
      ),
    ),
    pose: document.getElementById('pose').textContent,
  }));

const clearShotSlot = (page, slot) =>
  page.evaluate((n) => {
    document.getElementById('keySet').click();
    document.querySelector(`#keys [data-slot="${n}"]`).click();
    document.getElementById('shotClear').click();
  }, slot);

// Each GET and POST sees the same slots, even if a response is held in one tab.
async function shareShots(tabs, shots) {
  for (const tab of tabs) {
    await tab.exposeFunction('peerShots', (slot, shot) => {
      if (slot) shots[slot - 1] = shot;
      return shots.slice();
    });
    await tab.evaluate(() => {
      const fetch = window.fetch;
      window.fetch = async (url, options) => {
        const path = new URL(url).pathname;
        if (path === '/A/api/shots' && !options.method) {
          const list = await globalThis.peerShots();
          if (globalThis.probe.holdPeerRead)
            await new Promise(
              (resolve) => (globalThis.probe.releasePeerRead = resolve),
            );
          return Response.json(list);
        }
        if (
          /^\/A\/api\/shots\/[1-9]$/.test(path) &&
          options.method === 'POST'
        ) {
          const probe = globalThis.probe;
          if (probe.rejectShotPost)
            return Response.json({ error: 'rejected' }, { status: 503 });
          const list = await globalThis.peerShots(
            Number(path.at(-1)),
            JSON.parse(options.body),
          );
          if (probe.holdShotAck)
            await new Promise((resolve) => (probe.releaseShotAck = resolve));
          return Response.json(list);
        }
        return fetch(url, options);
      };
    });
  }
}

async function dragOffCenterCrop(page) {
  // The uncropped 2:1 fixture fills a 512 by 256 image. Drag a 4x
  // selection with different horizontal and vertical origins.
  const size = await page.addStyleTag({
    content: '#stage { width: 514px; height: 258px; box-sizing: border-box; }',
  });
  const snap = page.locator('#snap');
  await snap.waitFor({ state: 'visible' });
  await snap.evaluate((image) => image.decode());
  await snap.scrollIntoViewIfNeeded();
  const { x, y } = await snap.boundingBox();
  await page.mouse.move(x + 64, y + 128);
  await page.mouse.down();
  await page.mouse.move(x + 192, y + 192);
  await page.mouse.up();
  await size.evaluate((style) => style.remove());
  await page.clock.fastForward(200);
  await statusIs(page, /^Hold that frame\. Zoomed snapshot taken/);
}

// Two independently connected tabs with synthetic shots and paused timers.
async function shotPeers(page, firstPan = 10, secondPan = 10) {
  const second = await page.context().newPage();
  await second.goto(page.url());
  const shots = nineShots((n) => n * 10);
  for (const [tab, aimPan] of [
    [page, firstPan],
    [second, secondPan],
  ]) {
    await surveyApp(tab, { shots, aimPan, paused: true });
    await tab.evaluate(() => {
      document.querySelector('input[name="keylabel"][value="pics"]').click();
    });
  }
  await shareShots([page, second], shots);
  return second;
}

// Q1122/Q1123: an editor tab aimed at pan +30 (blue frames) and a stale tab
// at center (red frames). Slot 1 starts as `first`; the rest sit at pan 50.
const CENTER_SHOT = { name: 'Center', pan: 0, tilt: 0, crop: null };
async function staleShotPeers(page, first) {
  const shots = nineShots(50);
  shots[0] = first;
  const editor = await page.context().newPage();
  editor.setDefaultTimeout(10000);
  await editor.goto(page.url());
  for (const [tab, aimPan] of [
    [page, 0],
    [editor, 30],
  ]) {
    await surveyApp(tab, { shots, aimPan, paused: true });
    await tab.evaluate(() =>
      document.querySelector('input[name="keylabel"][value="pics"]').click(),
    );
  }
  await shareShots([page, editor], shots);
  // The editor's frame at +30 is what a SET there binds to.
  await colorSnapshots(editor, 'blue');
  await trackFrameDecodes(editor);
  await settleFirstSnapshot(editor);
  await statusIs(editor, /^Fresh frame/);
  await settleFrameDecodes(editor);
  // The stale tab cannot refresh its slots until the test lets it.
  await page.evaluate(() => (globalThis.probe.holdPeerRead = true));
  return { editor, shots };
}
// The stale tab, still believing slot 1 means center, takes a later red
// center snapshot, then may refresh its slots from the bridge.
async function staleCenterCapture(page) {
  await colorSnapshots(page, 'red');
  await trackFrameDecodes(page);
  await page.clock.runFor(1000);
  await page.evaluate(() => document.getElementById('shot').click());
  await page.waitForFunction(() => globalThis.probe.snapshotResponses >= 1);
  await statusIs(page, /Fresh frame|Snapshot taken/);
  await settleFrameDecodes(page);
  await page.clock.runFor(50);
  await settleShotPics(page);
  await page.evaluate(() => {
    const probe = globalThis.probe;
    probe.holdPeerRead = false;
    probe.releasePeerRead?.();
  });
  for (let i = 0; i < 5; i++) {
    await page.clock.runFor(100);
    await settleShotPics(page);
  }
  await page.waitForFunction(
    () =>
      !document.querySelector('#keys [data-slot="1"]').disabled ||
      document.getElementById('keys').hidden,
  );
}

async function holdPictureLock(page) {
  const holder = await page.context().newPage();
  await holder.goto(page.url());
  await holder.evaluate(() => {
    navigator.locks.request(
      'gm-shotpics',
      () => new Promise((resolve) => (globalThis.releasePictures = resolve)),
    );
  });
  await holder.waitForFunction(() => globalThis.releasePictures);
  return holder;
}

async function fillShotQuota(page) {
  await page.evaluate(() => {
    let size = 1024 * 1024,
      i = 0;
    while (size >= 1) {
      try {
        localStorage.setItem('quota-fill-' + i++, 'x'.repeat(size));
      } catch (error) {
        if (error.name !== 'QuotaExceededError') throw error;
        size /= 2;
      }
    }
  });
}

// Both tabs share one page clock, so the second tab's setup also fires the
// first tab's initial (black) snapshot. Let it reach slot 1 before a race.
async function initialPeerFrame(page) {
  await page.waitForFunction(
    () =>
      JSON.parse(
        globalThis.testStoredPictures(
          'gm-shotpics:' + location.origin + '/A',
        ) || '{}',
      )[1]?.u,
  );
  await settleShotPics(page);
  return page.evaluate(() => globalThis.probe.snapshots);
}

export const surveyRaceCases = [
  [
    'Q1157(d): test filters reject empty selections and GJ_ONLY overrides its alias',
    async () => {
      const runner = new URL('./sphere-test-runner.mjs', import.meta.url).href;
      const source = `
        import { runSphereTests } from ${JSON.stringify(runner)};
        await runSphereTests([['Q757', async () => {}]]);
      `;
      const run = (args, filters) =>
        spawnSync(process.execPath, args, {
          env: {
            ...process.env,
            GJ_ONLY: '',
            SPHERE_TEST_FILTER: '',
            ...filters,
          },
          encoding: 'utf8',
          timeout: 15000,
        });
      for (const script of [
        'sphere-storage-test.mjs',
        'sphere-reload-test.mjs',
      ]) {
        for (const filters of [
          { GJ_ONLY: 'Q1157-no-such-case' },
          { SPHERE_TEST_FILTER: 'Q1157-no-such-case' },
          { GJ_ONLY: 'Q1157-no-such-case', SPHERE_TEST_FILTER: 'Q757' },
        ]) {
          const result = run(
            [fileURLToPath(new URL(script, import.meta.url))],
            filters,
          );
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stdout, /Selected 0 of \d+ cases/);
          assert.match(result.stderr, /No cases match/);
        }
      }
      for (const filters of [
        { SPHERE_TEST_FILTER: 'Q757' },
        { SPHERE_TEST_FILTER: 'Q754', GJ_ONLY: 'Q757' },
      ]) {
        const result = run(['--input-type=module', '-e', source], filters);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Passed 1, failed 0/);
      }
    },
    30000,
  ],
  [
    'Q1155: jack-out clears an active survey and a late picture cannot reopen it',
    async (page) => {
      await surveyApp(page, { shots: nineShots(0), paused: true });
      await settleFirstSnapshot(page);
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      assert.equal((await cellState(page)).now, 9);
      await page.evaluate(() => document.getElementById('jackOut').click());
      assert.equal(await page.locator('#grid').isVisible(), false);
      assert.equal((await cellState(page)).now, 0);
      assert.equal((await cellState(page)).fresh, 0);
      assert.equal(await page.locator('#grid img[src]').count(), 0);
      await page.keyboard.press('Escape');
      await page.evaluate(() => globalThis.probe.resumeProfiled());
      await page.clock.runFor(100);
      assert.equal(await page.locator('#grid').isVisible(), false);
      assert.equal((await cellState(page)).now, 0);
      assert.match((await cellState(page)).status, /Jacked out/);
    },
  ],
  [
    'Q1155: Escape dismisses an open grid while disconnected',
    async (page) => {
      await openApp(page, false, false);
      // Exercise the shortcut independently of automatic disconnect cleanup.
      await page.evaluate(() => {
        document.getElementById('grid').hidden = false;
        document.querySelector('#grid [data-cell]').classList.add('now');
      });
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#grid').isVisible(), false);
      assert.equal((await cellState(page)).now, 0);
    },
  ],
  ...['HTTP', 'exception'].map((kind) => [
    `Q1156: a survey fails when an ${kind} error has an empty message`,
    async (page) => {
      await surveyApp(page, { shots: nineShots(0), paused: true });
      await settleFirstSnapshot(page);
      await page.evaluate((kind) => {
        const fetch = window.fetch;
        window.fetch = (url, options) => {
          if (url.includes('/api/snapshot.jpg?profile=')) {
            if (kind === 'exception') return Promise.reject(new Error(''));
            return Promise.resolve(
              Response.json({ error: '' }, { status: 500 }),
            );
          }
          return fetch(url, options);
        };
        document.getElementById('keyAll').click();
      }, kind);
      await statusIs(page, /^No shots taken/);
      const state = await cellState(page);
      assert.equal(state.fresh, 0);
      assert.equal(state.now, 0);
      assert.match(state.status, /9 failed/);
      assert.match(
        state.status,
        kind === 'HTTP' ? /HTTP 500/ : /picture failed/,
      );
    },
  ]),
  ...['portrait', 'landscape', 'empty encoding'].map((shape) => [
    `Q1157(b): saved thumbnails handle ${shape} pictures`,
    async (page) => {
      await surveyApp(page, { shots: nineShots(0), paused: true });
      await settleFirstSnapshot(page);
      await page.waitForFunction(
        () =>
          Object.keys(
            JSON.parse(
              globalThis.testStoredPictures(
                'gm-shotpics:' + location.origin + '/A',
              ) || '{}',
            ),
          ).length === 9,
      );
      const before = await storedPics(page);
      await page.evaluate(async (shape) => {
        const canvas = document.createElement('canvas');
        canvas.width =
          shape === 'empty encoding' ? 300 : shape === 'portrait' ? 1 : 1024;
        canvas.height =
          shape === 'empty encoding' ? 150 : shape === 'portrait' ? 1024 : 1;
        canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height);
        const probe = globalThis.probe;
        probe.snapshotFrame = await new Promise((resolve) =>
          canvas.toBlob(resolve),
        );
        const encode = HTMLCanvasElement.prototype.toDataURL;
        probe.thumbnailEncodes = [];
        HTMLCanvasElement.prototype.toDataURL = function (...args) {
          probe.thumbnailEncodes.push([this.width, this.height]);
          return shape === 'empty encoding'
            ? 'data:,'
            : encode.apply(this, args);
        };
        document.getElementById('keyAll').click();
      }, shape);
      await statusIs(page, /^All shots taken/);
      await page.waitForFunction(
        () => globalThis.probe.thumbnailEncodes.length,
      );
      if (shape !== 'empty encoding')
        await page.waitForFunction((before) => {
          const pics = JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ) || '{}',
          );
          return (
            Object.keys(pics).length === 9 &&
            Object.values(pics).every((pic) => pic.u !== before)
          );
        }, before[1].u);
      await page.clock.runFor(100);
      await settleShotPics(page);
      const dimensions = await page.evaluate(
        () => globalThis.probe.thumbnailEncodes,
      );
      assert.ok(
        dimensions.every(([w, h]) => w >= 1 && h >= 1 && w <= 320 && h <= 320),
      );
      const pictures = await storedPics(page);
      assert.equal(Object.keys(pictures).length, 9);
      if (shape === 'empty encoding') assert.deepEqual(pictures, before);
      for (const picture of Object.values(pictures)) {
        assert.match(picture.u, /^data:image\/jpeg;base64,.+/);
        const size = await page.evaluate(async (u) => {
          const image = new Image();
          image.src = u;
          await image.decode();
          return [image.naturalWidth, image.naturalHeight];
        }, picture.u);
        assert.deepEqual(
          size,
          shape === 'empty encoding'
            ? [320, 160]
            : shape === 'portrait'
              ? [1, 320]
              : [320, 1],
        );
      }
    },
  ]),
  [
    'Q1154: an undecodable picture after arrival highlights the reached pose',
    async (page) => {
      await surveyApp(page, { shots: nineShots((n) => (n === 1 ? 0 : 30)) });
      await settleFirstSnapshot(page);
      await page.evaluate(() => {
        const fetch = window.fetch;
        window.fetch = (url, options) =>
          url.includes('/api/snapshot.jpg?profile=') &&
          globalThis.probe.travelRequests.length
            ? Promise.resolve(
                new Response(new Blob(['unreadable'], { type: 'image/jpeg' })),
              )
            : fetch(url, options);
        document.getElementById('keyAll').click();
      });
      await statusIs(page, /^Only 1 of 9 shots taken/);
      const state = await cellState(page);
      assert.equal(state.fresh, 1);
      assert.match(state.pose, /^Pan \+30 /);
      const current = page.locator('#keys [aria-current="location"]');
      assert.equal(await current.count(), 1);
      assert.equal(await current.getAttribute('data-slot'), '2');
      assert.equal(
        await page.locator('#keys .at').getAttribute('data-slot'),
        '2',
      );
    },
  ],
  ...[true, false].flatMap((ordered) =>
    [false, true].map((newerFirst) => [
      `Q1121/Q899/Q915/Q1062: equal-time two-color captures converge with ${ordered ? 'shared order' : 'unavailable counter'} and ${newerFirst ? 'newer' : 'older'} request decoded first`,
      async (page) => {
        if (!ordered) {
          // Exercise the timestamp tie-breaker itself, even when the shared
          // capture counter is unavailable. Web Locks still serialize writes.
          await page.context().addInitScript(() => {
            const open = IDBFactory.prototype.open;
            IDBFactory.prototype.open = function (name, ...args) {
              if (name === 'ghostjack-shot-order')
                throw new DOMException(
                  'offline counter fixture',
                  'SecurityError',
                );
              return open.call(this, name, ...args);
            };
          });
        }
        const second = await shotPeers(page);
        const holder = await holdPictureLock(page);
        const tabs = [page, second];
        const stamp = new Date('2035-01-01T00:00:00Z');
        for (const [tab, color] of [
          [page, 'red'],
          [second, 'blue'],
        ]) {
          await tab.evaluate(() => {
            const set = Storage.prototype.setItem;
            globalThis.probe.picWrites = 0;
            Storage.prototype.setItem = function (key, value) {
              const base = 'gm-shotpics:' + location.origin + '/A';
              if (key === base || key.startsWith(base + ':slot:')) {
                if (++globalThis.probe.picWrites > 24)
                  throw new Error(
                    'thumbnail write loop exceeded fixture budget',
                  );
                const picture =
                  key === base ? JSON.parse(value)[1] : JSON.parse(value);
                globalThis.probe.firstPictureWrite ??= picture;
              }
              return set.call(this, key, value);
            };
          });
          await tab.clock.setFixedTime(stamp);
          await colorSnapshots(tab, color);
          await holdDecodes(tab, true);
          await tab.evaluate(() => document.getElementById('shot').click());
          await tab.waitForFunction(() => globalThis.probe.heldDecodes > 0);
        }
        const slot = '#keys [data-slot="1"]';
        const before = await rawPics(page);
        const urls = new Map();
        const decodeOrder = newerFirst ? [second, page] : tabs;
        for (const tab of decodeOrder) {
          const previous = await tab
            .locator(slot)
            .evaluate((b) => b.style.backgroundImage);
          await tab.evaluate(() => globalThis.probe.releaseDecodes());
          await tab.waitForFunction(
            ([s, previous]) => {
              const shown = document.querySelector(s).style.backgroundImage;
              return shown && shown !== previous;
            },
            [slot, previous],
          );
          const css = await tab
            .locator(slot)
            .evaluate((b) => b.style.backgroundImage);
          urls.set(tab, /^url\("(.+)"\)$/.exec(css)[1]);
        }
        assert.notEqual(urls.get(page), urls.get(second));
        assert.ok((await rawPics(page)) === before, 'both images are pending');
        // Shared request order wins when available; otherwise the JPEG URL is
        // a stable tie-breaker that every tab can compare without a clock.
        const winner = ordered
          ? urls.get(second)
          : [...urls.values()].sort().at(-1);
        await holder.evaluate(() => globalThis.releasePictures());
        await Promise.all(tabs.map(settleShotPics));
        const firstTab = decodeOrder[0];
        const firstWrite = await firstTab.evaluate(
          () => globalThis.probe.firstPictureWrite,
        );
        assert.equal(firstWrite.cap, +stamp);
        assert.ok(
          firstWrite.u === urls.get(firstTab),
          'the requested first flush ran first',
        );
        const saved = JSON.parse(await rawPics(page))[1];
        assert.equal(saved.cap, +stamp);
        assert.equal(saved.takenAt, +stamp);
        if (ordered)
          assert.ok(Number.isSafeInteger(saved.order) && saved.order > 0);
        else assert.equal(saved.order, null);
        assert.ok(
          saved.u === winner,
          'the exact winning JPEG must survive either flush order',
        );
        for (const tab of tabs)
          await tab.waitForFunction(
            ([s, u]) =>
              document.querySelector(s).style.backgroundImage.includes(u),
            [slot, winner],
          );
        const writes = () =>
          Promise.all(
            tabs.map((tab) => tab.evaluate(() => globalThis.probe.picWrites)),
          );
        const firstCounts = await writes();
        assert.ok(
          firstCounts.every((count) => count <= 2),
          'convergence needs at most two writes per tab',
        );
        for (const tab of tabs)
          assert.ok(JSON.parse(await rawPics(tab))[1].u === winner);
        // Leave both tabs idle for longer than the reported 650 ms oscillation.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assert.deepEqual(
          await writes(),
          firstCounts,
          'thumbnail writes must stop',
        );
      },
    ]),
  ),
  [
    'Q900/Q914: numbered and survey keys wait for the peer thumbnail and destination',
    async (page) => {
      const second = await shotPeers(page, 30, 0);
      await colorSnapshots(page, 'blue');
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(() => globalThis.probe.snapshotResponses > 0);
      await settleShotPics(page);
      const holder = await holdPictureLock(page);
      await setSlot(page, 1, 'new view');
      await statusIs(page, /^Shot 1 saved/);
      await second.waitForFunction(
        () => document.querySelector('#keys [data-slot="1"]').disabled,
      );
      assert.equal(await second.locator('#keyAll').isDisabled(), true);
      await second.locator('#keyAll').evaluate((button) => button.click());
      await second.locator('#keySet').focus();
      await second.keyboard.press('a');
      assert.equal(await second.locator('#grid').isHidden(), true);
      await second.evaluate(() =>
        document.querySelector('#keys [data-slot="1"]').click(),
      );
      assert.equal(
        await second.evaluate(() => globalThis.probe.travelRequests.length),
        0,
      );
      await holder.evaluate(() => globalThis.releasePictures());
      await second.waitForFunction(() => {
        const button = document.querySelector('#keys [data-slot="1"]');
        const pic = JSON.parse(
          globalThis.testStoredPictures(
            'gm-shotpics:' + location.origin + '/A',
          ) || '{}',
        )[1];
        return (
          !button.disabled &&
          pic?.pose === '30,0,' &&
          button.style.backgroundImage.includes(pic.u) &&
          button.getAttribute('aria-label').includes('new view')
        );
      });
      assert.equal(await second.locator('#keyAll').isEnabled(), true);
      await second.evaluate(() =>
        document.querySelector('#keys [data-slot="1"]').click(),
      );
      await second.waitForFunction(
        () => globalThis.probe.travelRequests.length > 0,
      );
      const move = await second.evaluate(
        () => globalThis.probe.travelRequests[0],
      );
      assert.equal(move.dx, 30);
      assert.equal(move.dy, 0);
    },
  ],
  [
    'Q1298: a peer destination edit stops the survey before its verification GET returns',
    async (page) => {
      const peer = await shotPeers(page, 10, 30);
      await initialPeerFrame(page);
      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.holdProfiled = probe.holdPeerRead = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      await setSlot(peer, 2, 'moved');
      await statusIs(peer, /^Shot 2 saved/);
      await page.waitForFunction(() => globalThis.probe.releasePeerRead);
      assert.equal(await page.locator('#keyAll').isDisabled(), true);
      await page.evaluate(() => globalThis.probe.resumeProfiled());
      await page.clock.runFor(1000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.travelRequests),
        [],
        'the retired +20 stop must receive no move',
      );
      assert.equal(await page.locator('#grid').isHidden(), true);
      await page.evaluate(() => globalThis.probe.releasePeerRead());
      await page.waitForFunction(
        () => !document.getElementById('keyAll').disabled,
      );
    },
  ],
  [
    'Q1299: a peer GET refreshes an unmarked external destination for rollback and recall',
    async (page) => {
      const peer = await shotPeers(page, 10, 30);
      await peer.evaluate(() =>
        globalThis.peerShots(7, {
          name: 'external',
          pan: -60,
          tilt: 0,
          crop: null,
        }),
      );
      await setSlot(peer, 1, 'changed');
      await statusIs(peer, /^Shot 1 saved/);
      await page.waitForFunction(() => {
        const key = document.querySelector('#keys [data-slot="1"]');
        return !key.disabled && key.title === '1: changed';
      });
      const slot = page.locator('#keys [data-slot="7"]');
      assert.equal(await slot.getAttribute('title'), '7: external');
      await page.evaluate(() => (globalThis.probe.rejectShotPost = true));
      await setSlot(page, 7, 'rejected');
      await statusIs(page, /^Shot not saved: rejected/);
      await slot.click();
      await page.waitForFunction(() => globalThis.probe.travelRequests.length);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.travelRequests.map(({ dx, dy }) => [dx, dy]),
        ),
        [[-70, 0]],
      );
    },
  ],
  ...[true, false].map((pending) => [
    `Q1299: an older peer GET ${pending ? 'preserves a pending local edit' : 'rechecks a slot edited during the read'}`,
    async (page) => {
      const peer = await shotPeers(page, 10, 30);
      // The form is already open when the peer's edit gates the keypad.
      await page.evaluate(() => {
        globalThis.probe.holdPeerRead = true;
        document.getElementById('keySet').click();
        document.querySelector('#keys [data-slot="7"]').click();
        document.getElementById('shotName').value = 'local';
      });
      await setSlot(peer, 1, 'changed');
      await page.waitForFunction(() => globalThis.probe.releasePeerRead);
      await page.evaluate(() => {
        globalThis.probe.holdShotAck = true;
        document.getElementById('shotForm').requestSubmit();
      });
      await page.waitForFunction(() => globalThis.probe.releaseShotAck);
      if (!pending) {
        await page.evaluate(() => globalThis.probe.releaseShotAck());
        await statusIs(page, /^Shot 7 saved/);
        await peer.evaluate(() =>
          globalThis.peerShots(7, {
            name: 'newest',
            pan: -30,
            tilt: 0,
            crop: null,
          }),
        );
      }
      await page.evaluate(() => {
        globalThis.probe.holdPeerRead = false;
        globalThis.probe.releasePeerRead();
      });
      await page.waitForFunction(() => {
        const key = document.querySelector('#keys [data-slot="1"]');
        return !key.disabled && key.title === '1: changed';
      });
      const slot = page.locator('#keys [data-slot="7"]');
      assert.equal(
        await slot.getAttribute('title'),
        pending ? '7: local' : '7: newest',
      );
      if (pending) {
        await page.evaluate(() => globalThis.probe.releaseShotAck());
        await statusIs(page, /^Shot 7 saved/);
      }
    },
  ]),
  ...[401, 503].map((status) => [
    `Q1300: peer refresh HTTP ${status} ${status === 401 ? 'requires reauthentication and stops retries' : 'keeps the advertised retry deadline across a snapshot (Q1317)'}`,
    async (page) => {
      const peer = await shotPeers(page, 10, 30);
      await initialPeerFrame(page);
      await page.evaluate((status) => {
        const fetch = window.fetch;
        const probe = globalThis.probe;
        probe.peerReadStatus = status;
        probe.peerReads = 0;
        window.fetch = (url, options) => {
          if (url.endsWith('/A/api/shots') && !options.method) {
            probe.peerReads++;
            if (probe.peerReadStatus)
              return Promise.resolve(
                new Response(null, { status: probe.peerReadStatus }),
              );
          }
          return fetch(url, options);
        };
      }, status);
      await setSlot(peer, 2, 'changed');
      await statusIs(peer, /^Shot 2 saved/);
      if (status === 401) {
        await statusIs(
          page,
          /^Bridge token expired\. Reauthenticate in Uplink, then Jack in again\.$/,
        );
        assert.equal(
          await page.locator('#uplinkState').textContent(),
          'Flatline',
        );
        await page.clock.fastForward(31000);
        assert.equal(await page.evaluate(() => globalThis.probe.peerReads), 1);
        assert.equal(
          await page.locator('#keys [data-slot]:disabled').count(),
          9,
        );
        assert.ok(await page.locator('#keyAll').isDisabled());
      } else {
        const notice = page.locator('#shotsLoadStatus');
        const reads = () => page.evaluate(() => globalThis.probe.peerReads);
        const firstRetry =
          'Saved shots could not be loaded. Retrying in 1 second.';
        const secondRetry =
          'Saved shots could not be loaded. Retrying in 2 seconds.';
        await notice.waitFor({ state: 'visible' });
        assert.equal(await notice.textContent(), firstRetry);
        assert.ok(await page.locator('#keyAll').isDisabled());
        await page.clock.fastForward(999);
        assert.equal(await reads(), 1);
        await page.clock.fastForward(1);
        assert.equal(await reads(), 2);
        assert.equal(await notice.textContent(), secondRetry);

        await page.clock.fastForward(400);
        const slot = page.locator('#keys [data-slot="1"]');
        const before = await slot.evaluate((b) => b.style.backgroundImage);
        await colorSnapshots(page, 'red');
        await page.evaluate(() => document.getElementById('shot').click());
        // The new thumbnail reaches renderKeys and its flush in the same turn.
        await page.waitForFunction((before) => {
          const image = document.querySelector('#keys [data-slot="1"]').style
            .backgroundImage;
          return image && image !== before;
        }, before);
        assert.equal(await reads(), 2);
        assert.equal(await notice.textContent(), secondRetry);
        await page.evaluate(() => (globalThis.probe.peerReadStatus = 0));
        await page.clock.fastForward(1599);
        assert.equal(await reads(), 2);
        await page.clock.fastForward(1);
        assert.equal(await reads(), 3);
        await page.waitForFunction(() => {
          const key = document.querySelector('#keys [data-slot="2"]');
          return !key.disabled && key.title === '2: changed';
        });
        assert.ok(await notice.isHidden());
      }
    },
  ]),
  // Q1318: a peer refresh shows the bridge's repair advice, as the initial
  // load does, then the plain notice for a transient 503, then recovers.
  ...[409, 503].map((status) => [
    `Q1318: peer refresh HTTP ${status} oversized shots.json shows the repair advice, then a transient 503, then recovers`,
    async (page) => {
      const peer = await shotPeers(page, 10, 30);
      await initialPeerFrame(page);
      await page.evaluate((status) => {
        const fetch = window.fetch;
        const probe = globalThis.probe;
        // Real bridge answers: 409 once a valid list was known, 503 before.
        probe.peerReplies = [
          [
            status,
            {
              error:
                'Repair shots.json on the bridge: file too large; compact it to 16 KiB or less.',
            },
          ],
          [503, null],
        ];
        probe.peerReads = 0;
        window.fetch = (url, options) => {
          if (url.endsWith('/A/api/shots') && !options.method) {
            probe.peerReads++;
            const reply = probe.peerReplies.shift();
            if (reply)
              return Promise.resolve(
                new Response(reply[1] && JSON.stringify(reply[1]), {
                  status: reply[0],
                  headers: { 'Content-Type': 'application/json' },
                }),
              );
          }
          return fetch(url, options);
        };
      }, status);
      await setSlot(peer, 2, 'changed');
      await statusIs(peer, /^Shot 2 saved/);
      const notice = page.locator('#shotsLoadStatus');
      const reads = () => page.evaluate(() => globalThis.probe.peerReads);
      await notice.waitFor({ state: 'visible' });
      // The same advice the initial load gives for this file (Q1208).
      assert.equal(
        await notice.textContent(),
        'Repair shots.json on the bridge: the file is too large; compact it to 16 KiB or less. Retrying in 1 second.',
      );
      assert.ok(await page.locator('#keyAll').isDisabled());
      await page.clock.fastForward(999);
      assert.equal(await reads(), 1);
      await page.clock.fastForward(1);
      assert.equal(await reads(), 2);
      await page.waitForFunction(
        () =>
          document.getElementById('shotsLoadStatus').textContent ===
          'Saved shots could not be loaded. Retrying in 2 seconds.',
      );
      assert.ok(await page.locator('#keyAll').isDisabled());
      // The file is fixed: the next read returns the shared list.
      await page.clock.fastForward(1999);
      assert.equal(await reads(), 2);
      await page.clock.fastForward(1);
      assert.equal(await reads(), 3);
      await page.waitForFunction(() => {
        const key = document.querySelector('#keys [data-slot="2"]');
        return !key.disabled && key.title === '2: changed';
      });
      assert.ok(await notice.isHidden());
    },
  ]),
  // Q1314: an open naming form is bound to the shot it showed. A peer's
  // unverified edit to that slot holds Save and Clear; once verified, the
  // replacement is shown before either can act. Other slots stay usable.
  ...['same', 'none', 'other'].map((peerSlot) => [
    `Q1314: an open Clear form ${
      {
        same: 'holds through a peer replacement and 503 until it shows it',
        none: 'clears and saves its slot with no peer edit',
        other: 'stays usable when a peer edits another slot',
      }[peerSlot]
    }`,
    async (page) => {
      const peer = await shotPeers(page, 10, 30);
      await initialPeerFrame(page);
      const shared = () => peer.evaluate(() => globalThis.peerShots());
      await page.evaluate(() => {
        const fetch = window.fetch;
        const probe = globalThis.probe;
        probe.peerReadStatus = 503;
        window.fetch = (url, options) => {
          if (
            url.endsWith('/A/api/shots') &&
            !options.method &&
            probe.peerReadStatus
          )
            return Promise.resolve(
              new Response(null, { status: probe.peerReadStatus }),
            );
          return fetch(url, options);
        };
        document.getElementById('keySet').click();
        document.querySelector('#keys [data-slot="1"]').click();
      });
      const form = page.locator('#shotForm');
      const clear = page.locator('#shotClear');
      const save = page.locator('#shotSubmit');
      assert.equal(await page.locator('#shotName').inputValue(), 's1');
      if (peerSlot === 'none') {
        assert.ok(await clear.isEnabled());
        await clear.click();
        await statusIs(page, /^Shot 1 cleared\.$/);
        assert.equal((await shared())[0], null);
        await setSlot(page, 1, 'again');
        await statusIs(page, /^Shot 1 saved: again\.$/);
        assert.equal((await shared())[0].name, 'again');
        return;
      }
      const slot = peerSlot === 'same' ? 1 : 2;
      await setSlot(peer, slot, 'replacement');
      await statusIs(peer, new RegExp(`^Shot ${slot} saved`));
      const notice = page.locator('#shotsLoadStatus');
      await notice.waitFor({ state: 'visible' });
      assert.match(await notice.textContent(), /Retrying in \d+ seconds?\./);
      assert.ok(await page.locator('#keyAll').isDisabled());
      assert.equal((await shared())[slot - 1].name, 'replacement');
      if (peerSlot === 'other') {
        assert.ok(await clear.isEnabled());
        assert.ok(await save.isEnabled());
        await clear.click();
        await statusIs(page, /^Shot 1 cleared\.$/);
        const list = await shared();
        assert.equal(list[0], null);
        assert.equal(list[1].name, 'replacement');
        return;
      }
      assert.ok(await clear.isDisabled(), 'Clear waits for verification');
      assert.ok(await save.isDisabled(), 'Save waits for verification');
      await statusIs(page, /^Shot 1 was changed in another window\. Checking/);
      // Even a programmatic tap or submit is refused while unverified.
      await page.evaluate(() => {
        document.getElementById('shotClear').onclick();
        document.getElementById('shotForm').requestSubmit();
      });
      await page.clock.runFor(500);
      assert.equal((await shared())[0].name, 'replacement');
      assert.ok(await form.isVisible());
      // Verification lands: the form shows the replacement before acting.
      await page.evaluate(() => (globalThis.probe.peerReadStatus = 0));
      await page.clock.fastForward(31000);
      await page.waitForFunction(
        () => !document.getElementById('shotClear').disabled,
      );
      assert.equal(await page.locator('#shotName').inputValue(), 'replacement');
      await statusIs(
        page,
        /^Shot 1 was changed in another window: now replacement\./,
      );
      assert.equal((await shared())[0].name, 'replacement');
      // Having seen it, a deliberate Clear now applies.
      await clear.click();
      await statusIs(page, /^Shot 1 cleared\.$/);
      assert.equal((await shared())[0], null);
    },
  ]),
  ...[
    ['Q1301', 'rename', 10, 10, 1, true],
    ['Q1301', 'pan', 10, 30, 1, false],
    ['Q1301', 'crop', 10, 10, 1, false],
    ['Q1315', 'unrelated rename within recall tolerance', 11, 20, 2, true],
  ].map(([id, change, firstPan, secondPan, edited, current]) => [
    `${id}: peer ${change} revalidates the recalled shot's current marker`,
    async (page) => {
      const peer = await shotPeers(page, firstPan, secondPan);
      await initialPeerFrame(page);
      const slot = page.locator('#keys [data-slot="1"]');
      await slot.focus();
      await page.keyboard.press('1');
      assert.equal(await slot.getAttribute('aria-current'), 'location');
      assert.ok(await slot.evaluate((b) => b.classList.contains('at')));
      if (change === 'crop')
        await peer.locator('#zoom').evaluate((slider) => {
          slider.value = '2';
          slider.dispatchEvent(new Event('input'));
        });
      await setSlot(peer, edited, 'edited');
      await statusIs(peer, new RegExp(`^Shot ${edited} saved`));
      await page.waitForFunction((n) => {
        const key = document.querySelector(`#keys [data-slot="${n}"]`);
        return !key.disabled && key.title === `${n}: edited`;
      }, edited);
      assert.equal(
        await slot.getAttribute('aria-current'),
        current ? 'location' : null,
      );
      assert.equal(
        await slot.evaluate((b) => b.classList.contains('at')),
        current,
      );
      assert.equal(
        (await cellState(page)).pose,
        `Pan +${firstPan} · Tilt 0 (estimated)`,
      );
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.travelRequests),
        [],
      );
    },
  ]),
  ...['rename', 'pan', 'crop'].map((change) => [
    `Q1316: a peer ${change} during travel revalidates the arrival marker`,
    async (page) => {
      const peer = await shotPeers(page, -30, change === 'pan' ? 30 : 10);
      const slot = page.locator('#keys [data-slot="1"]');
      await page.evaluate(() => (globalThis.probe.holdTravel = true));
      await slot.focus();
      await page.keyboard.press('1');
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      if (change === 'crop')
        await peer.locator('#zoom').evaluate((slider) => {
          slider.value = '2';
          slider.dispatchEvent(new Event('input'));
        });
      await setSlot(peer, 1, 'edited');
      await statusIs(peer, /^Shot 1 saved/);
      await page.waitForFunction(() => {
        const key = document.querySelector('#keys [data-slot="1"]');
        return !key.disabled && key.title === '1: edited';
      });
      await page.evaluate(() => globalThis.probe.resumeTravel());
      await page.clock.runFor(2200);
      await statusIs(page, /^There\./);
      assert.match(
        (await cellState(page)).pose,
        /^Pan \+10 · Tilt 0 \(estimated\)/,
      );
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.travelRequests.map(({ dx, dy }) => [dx, dy]),
        ),
        [[40, 0]],
      );
      assert.equal(
        await slot.getAttribute('aria-current'),
        change === 'rename' ? 'location' : null,
      );
      assert.equal(
        await slot.evaluate((b) => b.classList.contains('at')),
        change === 'rename',
      );
    },
  ]),
  ...['final nudge', 'recovered trip'].flatMap((path) =>
    ['empty', 'partial'].map((failure) => [
      `Q1325: ${path} marks the retained frame stale on ${failure} destination response`,
      async (page) => {
        const recovered = path === 'recovered trip';
        const pan = recovered ? 40 : 10;
        const shots = nineShots(pan);
        await surveyApp(page, { shots, aimPan: 0, paused: true });
        await settleFirstSnapshot(page);
        await statusIs(page, /^Fresh frame/);
        await assertAim(page, 0, 0);
        const slot = page.locator('#keys [data-slot="1"]');
        const image = page.locator('#snap');
        const recall = async () => {
          await slot.press('1');
          await page.waitForFunction(
            (p) =>
              document.getElementById('pose').textContent ===
              `Pan +${p} · Tilt 0 (estimated, moving)`,
            pan,
          );
        };
        if (recovered) {
          await page.evaluate(() => {
            globalThis.probe.travelReply = {
              dx: 40,
              dy: 0,
              ms: 3000,
              ticket: 1,
            };
          });
          await recall();
          assert.equal(
            await page.evaluate(() => globalThis.probe.travelRequests.length),
            1,
          );

          // Reload the same tab while moving. The bridge has counted the
          // displacement and still has two seconds on its physical guard.
          const connect = await openApp(page, false, false);
          await page.clock.pauseAt(
            await page.evaluate(() => Date.now() + 10000),
          );
          await page.evaluate((shots) => {
            globalThis.probe.shots = shots;
            globalThis.probe.aimResponses = {
              A: {
                pan: 40,
                tilt: 0,
                issued: 1,
                openMoves: [],
                trip: { remainingMs: 2000 },
              },
            };
          }, shots);
          await connect('A');
          await aimReady(page);
          await assertAim(page, 40, 0, true);
          await colorSnapshots(page, 'blue');
          await page.locator('#shot').evaluate((b) => b.click());
          await statusIs(page, /Snapshot taken/);
          assert.equal(await stageColor(page), 'blue');
          await page.evaluate(
            () => delete globalThis.probe.aimResponses.A.trip,
          );
        }
        const previous = await image.getAttribute('src');
        assert.ok(previous);
        assert.equal(await image.getAttribute('alt'), 'Latest camera snapshot');
        if (failure === 'partial') {
          await page.route('**/partial-recall.jpg', (route) =>
            route.continue(),
          );
          await page.evaluate(
            () => (globalThis.probe.nativeFull = '/partial-recall.jpg'),
          );
        } else {
          await page.evaluate(
            () => (globalThis.probe.snapshotFrame = new Blob()),
          );
        }
        if (recovered) {
          await page.clock.fastForward(2000);
          await assertAim(page, pan, 0);
          await page.clock.fastForward(300);
        } else {
          await recall();
          await page.clock.fastForward(700);
          assert.equal(await slot.getAttribute('aria-current'), 'location');
          await page.clock.fastForward(300);
        }
        assert.deepEqual(
          await page.evaluate(() => [
            globalThis.probe.moves,
            globalThis.probe.travelRequests.length,
            globalThis.probe.fullSignals.length,
          ]),
          [recovered ? 0 : 1, 0, 2],
        );
        if (failure === 'partial') {
          await page.waitForFunction(
            () => globalThis.probe.fullRead?.bodyStarted,
          );
          await page.clock.fastForward(29_999);
          assert.deepEqual(
            await page.evaluate(() => [
              globalThis.probe.fullRead.bodySettled,
              globalThis.probe.fullSignals.at(-1).aborted,
            ]),
            [false, false],
          );
          await page.clock.fastForward(1);
          assert.equal(
            await page.evaluate(
              () => globalThis.probe.fullSignals.at(-1).aborted,
            ),
            true,
          );
          await page.waitForFunction(
            () => globalThis.probe.fullRead.bodySettled,
          );
        }
        await statusIs(page, /failed:/);
        await assertAim(page, pan, 0);
        assert.equal(await image.getAttribute('src'), previous);
        assert.ok(await image.isVisible());
        assert.match(await image.getAttribute('alt'), /previous camera frame/i);
        assert.ok(await page.locator('#lastBar').isVisible());
        assert.match(await page.locator('#lastBar').innerText(), /stale/i);
        assert.match(
          await page.locator('#status').innerText(),
          failure === 'partial'
            ? /^Arrived\. Frame refresh failed: the bridge did not answer in time/
            : /^Arrived\. Frame refresh failed: empty snapshot response/,
        );
      },
    ]),
  ),
  ...['black', 'white'].map((frame) => [
    `Q1329: stale label and caption contrast over a ${frame} frame`,
    async (page) => {
      await surveyApp(page, { shots: nineShots(0), aimPan: 0, paused: true });
      await colorSnapshots(page, frame);
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.evaluate(() => (globalThis.probe.snapshotFrame = new Blob()));
      await page.locator('#keys [data-slot="1"]').press('1');
      const bar = page.locator('#lastBar');
      await statusIs(page, /Frame refresh failed/i);
      await bar.waitFor({ state: 'visible' });
      assert.equal(await bar.locator('strong').innerText(), 'STALE');
      await page.clock.fastForward(3000); // Finish the connection overlay.
      await page.locator('#radar').waitFor({ state: 'hidden' });
      await page.clock.resume();
      await page.addScriptTag({ content: axe.source });
      for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        for (const theme of ['dark', 'light']) {
          await page.evaluate((theme) => {
            if (document.documentElement.dataset.theme !== theme)
              document.getElementById('theme').click();
          }, theme);
          const result = await bar.evaluate(async (bar) => {
            // axe can leave image-backed contrast incomplete. Composite the
            // computed bar color over a pixel from the displayed solid frame.
            const ctx = document.createElement('canvas').getContext('2d');
            ctx.drawImage(document.getElementById('snap'), 0, 0, 1, 1);
            const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
            const { Color, flattenColors, getContrast } =
              window.axe.commons.color;
            const color = (css) => new Color().parseString(css);
            const background = flattenColors(
              color(getComputedStyle(bar).backgroundColor),
              new Color(r, g, b),
            );
            const ratio = (element) =>
              getContrast(background, color(getComputedStyle(element).color));
            return {
              theme: document.documentElement.dataset.theme,
              frame: [r, g, b],
              label: ratio(bar.querySelector('strong')),
              caption: ratio(bar),
              age: ratio(bar.querySelector('#lastAge')),
              fits: document.documentElement.scrollWidth <= window.innerWidth,
              violations: (await window.axe.run(bar)).violations.map(
                (v) => v.id,
              ),
            };
          });
          const at = `${width}px ${theme} over ${frame}`;
          assert.equal(result.theme, theme, at);
          assert.deepEqual(
            result.frame,
            Array(3).fill(frame === 'white' ? 255 : 0),
            at,
          );
          for (const part of ['label', 'caption', 'age'])
            assert.ok(result[part] >= 4.5, `${at}: ${part} ${result[part]}:1`);
          assert.ok(result.fits, at);
          assert.deepEqual(result.violations, [], at);
        }
      }
    },
    30_000, // Six layout and axe checks per frame.
  ]),
  [
    'Q1334: a backward clock correction preserves frame age after offline reload',
    async (page) => {
      await surveyApp(page, { shots: nineShots(0), aimPan: 0, paused: true });
      await colorSnapshots(page, 'blue');
      await trackFrameDecodes(page);
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await settleFrameDecodes(page);
      const firstAt = await page.evaluate(
        () => JSON.parse(localStorage.getItem('lastFrame')).at,
      );
      assert.equal(await stageColor(page), 'blue');
      assert.equal(await page.locator('#stills').inputValue(), '0');

      const correctedAt = await page.evaluate(() => Date.now() - 3_600_000);
      await page.clock.setSystemTime(correctedAt);
      await colorSnapshots(page, 'red');
      await trackFrameDecodes(page);
      await page.locator('#shot').evaluate((button) => button.click());
      await statusIs(page, /Snapshot taken/);
      await settleFrameDecodes(page);
      const stored = await page.evaluate(() =>
        JSON.parse(localStorage.getItem('lastFrame')),
      );
      assert.equal(
        stored.at,
        correctedAt,
        'cache stores the capture wall time',
      );
      assert.ok(
        stored.at < firstAt,
        'the later capture has an earlier wall time',
      );
      assert.equal(await stageColor(page), 'red');
      assert.equal(await lastFrameColor(page), 'red', 'the later capture wins');

      await page.clock.fastForward(600_000);
      await page.evaluate(() => (globalThis.probe.snapshotFrame = new Blob()));
      await page.locator('#keys [data-slot="1"]').press('1');
      await statusIs(page, /^Arrived\. Frame refresh failed: empty snapshot/);
      const age = page.locator('#lastAge');
      const liveAge = await age.textContent();
      assert.equal(liveAge, '(10 min ago)');
      assert.equal(await stageColor(page), 'red');
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 3);

      assert.deepEqual(await disconnectedFrame(page), {
        cached: 'red',
        shown: 'red',
      });
      assert.ok(await page.locator('#lastBar').isVisible());
      assert.match(await page.locator('#lastBar').innerText(), /signal lost/i);
      assert.equal(await age.textContent(), liveAge);
      assert.match(
        await page.locator('#snap').getAttribute('alt'),
        /last known camera frame.*not connected/i,
      );
    },
  ],
  [
    'Q1339: a restored frame dated 23 hours ahead still has unknown age six hours later',
    async (page) => {
      await page.evaluate(() => {
        localStorage.setItem(
          'lastFrame',
          JSON.stringify({
            at: Date.now() + 23 * 3_600_000,
            data: document.createElement('canvas').toDataURL(),
          }),
        );
      });
      await openApp(page, false, false);
      const age = page.locator('#lastAge');
      await age.waitFor({ state: 'visible' });
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.fastForward(6 * 3_600_000);
      assert.equal(await age.textContent(), '(age unknown)');
    },
  ],
  [
    'Q1339: rolling the clock back after the last capture leaves its age unknown through an offline reload',
    async (page) => {
      await surveyApp(page, { shots: nineShots(0), aimPan: 0, paused: true });
      await colorSnapshots(page, 'red');
      await trackFrameDecodes(page);
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await settleFrameDecodes(page);
      assert.equal(await stageColor(page), 'red');
      assert.equal(await page.locator('#stills').inputValue(), '0');
      const cached = () =>
        page.evaluate(() => localStorage.getItem('lastFrame'));
      const original = await cached();
      const { at } = JSON.parse(original);
      await jackOut(page);
      await statusIs(page, /^Jacked out/);
      const age = page.locator('#lastAge');
      assert.equal(await age.textContent(), '(just now)');

      await page.clock.setSystemTime(at - 3_600_000);
      await page.clock.fastForward(1000); // The HUD updates the existing caption.
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.fastForward(1_799_000);
      assert.deepEqual(await disconnectedFrame(page), {
        cached: 'red',
        shown: 'red',
      });
      assert.ok(await page.locator('#lastBar').isVisible());
      assert.equal(
        await page.locator('#frameState').textContent(),
        'SIGNAL LOST',
      );
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.fastForward(1000);
      assert.equal(await age.textContent(), '(age unknown)');
      assert.equal(await cached(), original, 'no replacement capture');
    },
  ],
  [
    'Q1344/Q1385/Q1433: after a clock rollback, identical equal-time captures get distinct IDs within and across tabs',
    async (page) => {
      const connect = await surveyApp(page, {
        shots: nineShots(0),
        aimPan: 0,
        paused: true,
      });
      await colorSnapshots(page, 'red');
      await trackFrameDecodes(page);
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await settleFrameDecodes(page);
      assert.equal(await page.locator('#stills').inputValue(), '0');
      const snapshots = await page.evaluate(() => globalThis.probe.snapshots);
      const cached = () =>
        page.evaluate(() => localStorage.getItem('lastFrame'));
      const original = await cached();
      const { at } = JSON.parse(original);
      await jackOut(page);
      await statusIs(page, /^Jacked out/);
      const age = page.locator('#lastAge');
      assert.equal(await age.textContent(), '(just now)');

      await page.clock.setSystemTime(at - 3_600_000);
      await page.clock.fastForward(1000);
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.fastForward(3_598_000); // One second before the capture.
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.fastForward(1000); // The clock reaches the capture time.
      assert.equal(await page.evaluate(() => Date.now()), at);
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.fastForward(1000);
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.fastForward(600_000);
      assert.equal(await age.textContent(), '(age unknown)');
      assert.equal(await stageColor(page), 'red');
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshots),
        snapshots,
        'no new capture',
      );
      assert.equal(await cached(), original, 'no replacement capture');

      // Q1370: the retained camera picture and its stored thumbnail share
      // the rollback observation even though the thumbnail was re-encoded.
      await page.evaluate(() => (globalThis.probe.statusBody = '{}'));
      await connect('A');
      await statusIs(page, /Lost the angle/);
      await page.locator('#snap').waitFor({ state: 'visible' });
      assert.equal(await stageColor(page), 'red');
      assert.equal(await age.textContent(), '(age unknown)');

      // The peer takes two snapshots without advancing its clock. An ID
      // allocated once per writer would distinguish tabs but reuse the ID here.
      const first = JSON.parse(original);
      assert.equal(typeof first.id, 'string');
      assert.ok(first.id.length);
      const ids = new Set([first.id]);
      const peer = await page.context().newPage();
      try {
        await peer.goto(new URL('/', page.url()).href);
        await surveyApp(peer, { paused: true });
        await peer.clock.setSystemTime(at);
        await colorSnapshots(peer, 'red');
        for (let count = 1; count <= 2; count++) {
          await trackFrameDecodes(peer);
          await peer.locator('#shot').evaluate((button) => button.onclick());
          await settleFrameDecodes(peer);
          assert.equal(
            await peer.evaluate(() => globalThis.probe.snapshots),
            count,
          );
          const next = JSON.parse(await cached());
          assert.equal(next.at, first.at);
          assert.equal(next.data, first.data);
          assert.equal(next.forget, first.forget);
          assert.equal(typeof next.id, 'string');
          assert.ok(next.id.length);
          assert.ok(!ids.has(next.id), 'each capture gets its own ID');
          ids.add(next.id);
        }
      } finally {
        await peer.close();
      }

      await page.clock.setSystemTime(at + 60_000);
      await holdJackInWithEmptyStage(page, connect);
      await jackOut(page);
      await page.evaluate(() => globalThis.probe.resumeStatus());
      assert.equal(await stageColor(page), 'red');
      assert.equal(await age.textContent(), '(1 min ago)');
    },
  ],
  [
    'Q1344: a restored frame dated ahead keeps an unknown age after the clock passes it; a reload re-reads its stored time',
    async (page) => {
      const day = 86_400_000;
      const at = await page.evaluate(() => {
        const at = Date.now() + 3_600_000;
        const c = document.createElement('canvas');
        c.width = c.height = 8;
        const brush = c.getContext('2d');
        brush.fillStyle = 'red';
        brush.fillRect(0, 0, 8, 8);
        localStorage.setItem(
          'lastFrame',
          JSON.stringify({ at, data: c.toDataURL() }),
        );
        return at;
      });
      await openApp(page, false, false);
      assert.equal(await stageColor(page), 'red');
      const age = page.locator('#lastAge');
      assert.ok(await age.isVisible());
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.setSystemTime(at - 1000);
      await page.clock.fastForward(1000); // The clock reaches the stored time.
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.fastForward(day);
      assert.equal(await age.textContent(), '(age unknown)');

      // A reload has no record of the rollback this page saw: it vets the
      // stored time against the clock afresh, as every offline restore does.
      assert.deepEqual(await disconnectedFrame(page), {
        cached: 'red',
        shown: 'red',
      });
      assert.ok(await page.locator('#lastBar').isVisible());
      assert.equal(await age.textContent(), '(24 h ago)');
      await page.clock.setSystemTime(at - 60_000);
      await page.clock.fastForward(1000);
      assert.equal(await age.textContent(), '(age unknown)');
    },
  ],
  [
    'Q1334/Q1342: a cache write finishing 5 minutes after capture keeps the capture time and age',
    async (page) => {
      await surveyApp(page, { shots: nineShots(0), aimPan: 0, paused: true });
      await colorSnapshots(page, 'blue');
      await trackFrameDecodes(page);
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await settleFrameDecodes(page);
      const blue = /^0,0,2[45]\d$/; // JPEG thumbnails round slightly
      assert.match(await lastFrameColor(page), blue);

      // Capture red, then hold its cache write for five minutes.
      await colorSnapshots(page, 'red');
      const capturedAt = await page.evaluate(() => Date.now());
      await holdFrameCache(page);
      assert.equal(await stageColor(page), 'red');
      assert.match(await lastFrameColor(page), blue, 'write is held');
      await page.clock.fastForward(300_000);
      await settleFrameDecodes(page);
      const stored = await page.evaluate(() =>
        JSON.parse(localStorage.getItem('lastFrame')),
      );
      assert.equal(await lastFrameColor(page), 'red');
      assert.equal(
        stored.at,
        capturedAt,
        'the delayed write stores the capture time, not the write time',
      );

      await page.evaluate(() => (globalThis.probe.snapshotFrame = new Blob()));
      await page.locator('#keys [data-slot="1"]').press('1');
      await statusIs(page, /^Arrived\. Frame refresh failed: empty snapshot/);
      const age = page.locator('#lastAge');
      assert.equal(await age.textContent(), '(5 min ago)');
      assert.equal(await stageColor(page), 'red');

      assert.deepEqual(await disconnectedFrame(page), {
        cached: 'red',
        shown: 'red',
      });
      assert.ok(await page.locator('#lastBar').isVisible());
      assert.equal(await age.textContent(), '(5 min ago)');
    },
  ],
  [
    'Q1340: at 390px with touch, Sphere hides the frame caption and Escape reveals its current age',
    async (page) => {
      const context = await page
        .context()
        .browser()
        .newContext({
          hasTouch: true,
          isMobile: true,
          viewport: { width: 390, height: 844 },
        });
      try {
        const touch = await context.newPage();
        await touch.goto(page.url());
        const day = 86_400_000;
        await touch.evaluate((day) => {
          const c = document.createElement('canvas');
          c.width = c.height = 8;
          const brush = c.getContext('2d');
          brush.fillStyle = 'red';
          brush.fillRect(0, 0, 8, 8);
          localStorage.setItem(
            'lastFrame',
            JSON.stringify({ at: Date.now() - 12 * day, data: c.toDataURL() }),
          );
        }, day);
        await openApp(touch, false, false);
        assert.equal(await stageColor(touch), 'red');
        const bar = touch.locator('#lastBar');
        const age = touch.locator('#lastAge');
        assert.ok(await bar.isVisible());
        assert.equal(await age.textContent(), '(12 days ago)');

        await touch.locator('#keySphere').tap();
        await touch.locator('.sphereview').waitFor({ state: 'visible' });
        assert.equal(await bar.isVisible(), false, 'caption labels the sphere');
        assert.equal(
          await touch
            .getByRole('note')
            .filter({ hasText: /last known/i })
            .count(),
          0,
        );
        // A day passes while the sphere is open; nothing ticks meanwhile.
        await touch.clock.setSystemTime(
          await touch.evaluate((day) => Date.now() + day, day),
        );
        assert.equal(await bar.isVisible(), false);

        await touch.keyboard.press('Escape');
        assert.equal(await touch.locator('.sphereview').isHidden(), true);
        assert.ok(await bar.isVisible());
        assert.equal(await age.textContent(), '(13 days ago)');
        assert.equal(
          await touch.locator('#keySphere').getAttribute('aria-pressed'),
          'false',
        );
        const fits = await touch.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        );
        assert.ok(fits, 'no horizontal scroll at 390px');
      } finally {
        await context.close();
      }
    },
    20000,
  ],
  ...[
    ['an empty', ''],
    ['an empty-canvas', 'data:,'],
    ['a corrupt', 'data:image/png;base64,iVBORw0KGgoAAAA'],
  ].map(([kind, data]) => [
    `Q1341: ${kind} cached image keeps the no-picture placeholder`,
    async (page) => {
      await page.evaluate((data) => {
        localStorage.setItem(
          'lastFrame',
          JSON.stringify({ at: Date.now() - 60_000, data }),
        );
      }, data);
      await openApp(page, false, false);
      await page.waitForFunction(
        () => document.getElementById('hConn').textContent === 'FLATLINE',
      );
      // Let a decode of the same record fail first, then a few frames pass.
      await page.evaluate(async (data) => {
        const img = new Image();
        img.src = data;
        await img.decode().catch(() => {});
        for (let i = 0; i < 3; i++)
          await new Promise((r) => requestAnimationFrame(r));
      }, data);
      await page.clock.runFor(1500);
      assert.deepEqual(
        await page.evaluate(() => ({
          snap: document.getElementById('snap').hidden,
          placeholder: document
            .getElementById('placeholder')
            .hasAttribute('hidden'),
          caption: document.getElementById('lastBar').hidden,
        })),
        { snap: true, placeholder: false, caption: true },
      );
    },
  ]),
  ...[
    [1600, 1, 640, 1],
    [1, 103, 6, 640],
    [1, 1600, 1, 640],
  ].map(([width, height, targetWidth, targetHeight]) => [
    `Q1341/Q1346: a ${width}x${height} snapshot survives the offline JPEG round trip`,
    async (page) => {
      await openRedSnapshot(page);
      const prior = await page.evaluate(() =>
        localStorage.getItem('lastFrame'),
      );
      await page.evaluate(
        async ([width, height]) => {
          const c = document.createElement('canvas');
          c.width = width;
          c.height = height;
          const brush = c.getContext('2d');
          brush.fillStyle = 'blue';
          brush.fillRect(0, 0, width, height);
          globalThis.probe.snapshotFrame = await new Promise((r) =>
            c.toBlob(r, 'image/png'),
          );
        },
        [width, height],
      );
      await page.locator('#shot').press('Enter');
      await page.waitForFunction(
        (prior) => localStorage.getItem('lastFrame') !== prior,
        prior,
      );
      const size = await page.evaluate(async () => {
        const { data } = JSON.parse(localStorage.getItem('lastFrame'));
        const img = new Image();
        img.src = data;
        await img.decode();
        return [
          data.startsWith('data:image/jpeg;base64,'),
          img.naturalWidth,
          img.naturalHeight,
        ];
      });
      assert.deepEqual(size, [true, targetWidth, targetHeight]);
      await page.reload();
      assert.equal(await stageColor(page), 'blue');
      assert.ok(await page.locator('#lastBar').isVisible());
      assert.equal(await page.locator('#placeholder').isHidden(), true);
    },
    20_000, // Two native snapshot encodes and an offline reload.
  ]),
  [
    'Q1346: an empty JPEG encode preserves the entire prior offline frame record',
    async (page) => {
      await openRedSnapshot(page);
      const prior = await page.evaluate(() =>
        localStorage.getItem('lastFrame'),
      );
      await colorSnapshots(page, 'blue');
      await page.evaluate(() => {
        const encode = HTMLCanvasElement.prototype.toDataURL;
        HTMLCanvasElement.prototype.toDataURL = function (...args) {
          if (args[0] === 'image/jpeg' && this.width === 640) {
            globalThis.probe.failedLastEncode = true;
            return 'data:,';
          }
          return encode.apply(this, args);
        };
      });
      await page.locator('#shot').press('Enter');
      await page.waitForFunction(() => globalThis.probe.failedLastEncode);
      await page.evaluate(() =>
        navigator.locks.request('ghostjack-last-frame', () => {}),
      );
      assert.equal(await stageColor(page), 'blue');
      assert.equal(
        await page.evaluate(() => localStorage.getItem('lastFrame')),
        prior,
      );
      await page.reload();
      assert.equal(await stageColor(page), 'red');
      assert.ok(await page.locator('#lastBar').isVisible());
    },
    20_000, // Two native snapshot encodes and an offline reload.
  ],
  ...['Forget', 'a fresh snapshot'].map((newer) => [
    `Q1341: a restored frame decoding after ${newer} does not take the stage`,
    async (page) => {
      await page.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = c.height = 8;
        const brush = c.getContext('2d');
        brush.fillStyle = 'red';
        brush.fillRect(0, 0, 8, 8);
        localStorage.setItem(
          'lastFrame',
          JSON.stringify({ at: Date.now() - 60_000, data: c.toDataURL() }),
        );
      });
      // Hold the first data-URL decode (the restore probe) until released.
      await page.addInitScript(() => {
        const decode = HTMLImageElement.prototype.decode;
        let held = false;
        HTMLImageElement.prototype.decode = function () {
          if (held || !this.src.startsWith('data:')) return decode.call(this);
          held = true;
          return new Promise((resolve, reject) => {
            globalThis.releaseRestore = () =>
              decode.call(this).then(resolve, reject);
          });
        };
      });
      const connect = await openApp(page, false, false);
      await page.waitForFunction(() => globalThis.releaseRestore);
      assert.equal(await page.locator('#snap').isHidden(), true);
      let expected;
      if (newer === 'Forget') {
        await page.locator('#forgetIce').evaluate((button) => button.click());
        expected = { snap: true, placeholder: false, caption: true, alt: '' };
      } else {
        await colorSnapshots(page, 'blue', 'image/jpeg');
        await connect('A');
        await page.waitForFunction(
          () => !document.getElementById('snap').hidden,
        );
        assert.equal(await stageColor(page), 'blue');
        expected = {
          snap: false,
          placeholder: true,
          caption: true,
          alt: 'Latest camera snapshot',
        };
      }
      await page.evaluate(() => globalThis.releaseRestore());
      for (let i = 0; i < 3; i++)
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      await page.clock.runFor(1000);
      assert.deepEqual(
        await page.evaluate(() => ({
          snap: document.getElementById('snap').hidden,
          placeholder: document
            .getElementById('placeholder')
            .hasAttribute('hidden'),
          caption: document.getElementById('lastBar').hidden,
          alt: document.getElementById('snap').alt,
        })),
        expected,
      );
      if (newer !== 'Forget') assert.equal(await stageColor(page), 'blue');
    },
  ]),
  ...['while the status reply is held', 'after the status reply'].map(
    (when) => [
      `Q1343: a restore decoding ${when} leaves Jack-in's first frame on stage`,
      async (page) => {
        // A 12-day-old red frame whose restore decode Jack-in overtakes.
        await page.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = c.height = 8;
          const brush = c.getContext('2d');
          brush.fillStyle = 'red';
          brush.fillRect(0, 0, 8, 8);
          localStorage.setItem(
            'lastFrame',
            JSON.stringify({
              at: Date.now() - 12 * 86_400_000,
              data: c.toDataURL(),
            }),
          );
        });
        await page.addInitScript(() => {
          const decode = HTMLImageElement.prototype.decode;
          let held = false;
          HTMLImageElement.prototype.decode = function () {
            if (held || !this.src.startsWith('data:')) return decode.call(this);
            held = true;
            return new Promise((resolve, reject) => {
              globalThis.releaseRestore = () =>
                decode.call(this).then(resolve, reject);
            });
          };
        });
        const connect = await openApp(page, false, false);
        await page.waitForFunction(() => globalThis.releaseRestore);
        await colorSnapshots(page, 'blue', 'image/jpeg');
        await page.evaluate(() => (globalThis.probe.holdStatus = true));
        await connect('A');
        await page.waitForFunction(() => globalThis.probe.statusHeld);
        const header = page.locator('#hConn');
        assert.equal(await header.textContent(), 'CONNECTING');
        const settle = async () => {
          await page.evaluate(() => globalThis.releaseRestore());
          for (let i = 0; i < 3; i++)
            await page.evaluate(
              () => new Promise((r) => requestAnimationFrame(r)),
            );
        };
        if (when.startsWith('while')) await settle();
        await page.evaluate(() => globalThis.probe.resumeStatus());
        await page.waitForFunction(
          () => document.getElementById('hConn').textContent === 'JACKED IN',
        );
        if (!when.startsWith('while')) await settle();
        // The first successful capture reaches the cache ...
        await page.waitForFunction(() => {
          const raw = localStorage.getItem('lastFrame');
          return raw && JSON.parse(raw).at > Date.now() - 60_000;
        });
        await page.clock.runFor(3000);
        const cached = await page.evaluate(async () => {
          const img = new Image();
          img.src = JSON.parse(localStorage.getItem('lastFrame')).data;
          await img.decode();
          const c = document.createElement('canvas');
          c.width = c.height = 1;
          c.getContext('2d').drawImage(img, 0, 0, 1, 1);
          const [r, g, b] = c.getContext('2d').getImageData(0, 0, 1, 1).data;
          return b > 240 && g < 10 && r < 10 ? 'blue' : [r, g, b];
        });
        assert.equal(cached, 'blue');
        // ... and the stage, with no offline name or caption left behind.
        assert.equal(await header.textContent(), 'JACKED IN');
        assert.equal(await stageColor(page), 'blue');
        assert.deepEqual(
          await page.evaluate(() => ({
            snap: document.getElementById('snap').hidden,
            placeholder: document
              .getElementById('placeholder')
              .hasAttribute('hidden'),
            caption: document.getElementById('lastBar').hidden,
            alt: document.getElementById('snap').alt,
          })),
          {
            snap: false,
            placeholder: true,
            caption: true,
            alt: 'Latest camera snapshot',
          },
        );
      },
    ],
  ),
  ...[
    ['a different image', 'blue', 'blue'],
    ['the same image', 'red', 'red'],
    ['a different image with delayed delivery (Q1359)', 'blue', 'blue', true],
  ].map(([kind, write, shown, delayed]) => [
    `Q1345: a peer writing ${kind} during the startup restore shows the latest record and its age`,
    async (page) => {
      const day = 86_400_000;
      const blank = page.url();
      // An 8x8 PNG of one color, painted the same way in either tab.
      const store = ([color, at]) => {
        const c = document.createElement('canvas');
        c.width = c.height = 8;
        const brush = c.getContext('2d');
        brush.fillStyle = color;
        brush.fillRect(0, 0, 8, 8);
        localStorage.setItem(
          'lastFrame',
          JSON.stringify({ at, data: c.toDataURL() }),
        );
      };
      const old = await page.evaluate((day) => Date.now() - 12 * day, day);
      await page.evaluate(store, ['red', old]);
      await holdRestoreDecode(page, delayed);
      await openApp(page, false, false);
      await page.waitForFunction(() => globalThis.releaseRestore);
      assert.equal(await page.locator('#snap').isHidden(), true);

      // A same-origin peer tab stores a valid frame captured a minute ago.
      const at = await page.evaluate(() => Date.now() - 60_000);
      const peer = await page.context().newPage();
      try {
        await peer.goto(blank);
        await peer.evaluate(store, [write, at]);
      } finally {
        await peer.close();
      }
      await page.waitForFunction(
        (at) => JSON.parse(localStorage.getItem('lastFrame')).at === at,
        at,
      );

      await page.evaluate(() => globalThis.releaseRestore());
      for (let i = 0; i < 3; i++)
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      await page.clock.runFor(3000); // Three HUD ticks.
      await page.locator('#snap').waitFor({ state: 'visible' });
      if (delayed)
        assert.equal(
          await page.evaluate(() => globalThis.replacementDelivered),
          true,
        );
      assert.deepEqual(
        await page.evaluate(() => ({
          snap: document.getElementById('snap').hidden,
          placeholder: document
            .getElementById('placeholder')
            .hasAttribute('hidden'),
          caption: document.getElementById('lastBar').hidden,
          alt: document.getElementById('snap').alt,
        })),
        {
          snap: false,
          placeholder: true,
          caption: false,
          alt: 'Last known camera frame, shown while not connected',
        },
      );
      assert.equal(await stageColor(page), shown);
      assert.equal(await page.locator('#lastAge').textContent(), '(1 min ago)');
    },
  ]),
  ...[
    'moved focus',
    'removed opener',
    'superseding request',
    'Escape during import',
  ].map((kind) => [
    kind === 'Escape during import'
      ? 'Q1369: Escape during the first Sphere import leaves SET focused'
      : `Q1360: a slow first Sphere load restores focus with ${kind}`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await connect('A');
      await aimReady(page);
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      let requestStarted;
      const requested = new Promise((resolve) => (requestStarted = resolve));
      await page.route('**/sphereView.js', async (route) => {
        requestStarted();
        await gate;
        await route.fallback();
      });
      try {
        if (kind === 'Escape during import') {
          await page.locator('#keySet').focus();
          await page.keyboard.press('o');
          await requested;
          await page.keyboard.press('Escape');
          const focused = () => page.evaluate(() => document.activeElement.id);
          assert.equal(await focused(), 'keySet');
          release();
          const sphere = page.locator('.sphereview');
          await sphere.waitFor({ state: 'attached' });
          assert.ok(await sphere.isHidden());
          assert.equal(await focused(), 'keySet');
          return;
        }
        if (kind === 'removed opener') {
          await page.locator('#keyAll').focus();
          await page.keyboard.press('o');
        } else await page.locator('#keySphere').press('Enter');
        await requested;
        assert.equal(await page.locator('.sphereview').count(), 0);
        if (kind === 'removed opener') {
          await page.locator('#keyAll').evaluate((el) => el.remove());
          await page.locator('#keySet').focus();
        } else {
          await page.keyboard.press('Shift+Tab');
          assert.equal(
            await page.evaluate(() => document.activeElement.id),
            'keyAll',
          );
          if (kind === 'superseding request') {
            await page.keyboard.press('Escape');
            await page.locator('#keyAll').focus();
            await page.keyboard.press('o');
          }
        }
        release();
        await page.waitForFunction(() =>
          document.activeElement.matches('.sphereview'),
        );
        await page.keyboard.press('Escape');
        assert.ok(await page.locator('.sphereview').isHidden());
        assert.equal(
          await page.evaluate(() => document.activeElement.id),
          kind === 'superseding request' ? 'keyAll' : 'keySphere',
        );
      } finally {
        release();
        await page.unrouteAll({ behavior: 'wait' });
      }
    },
  ]),
  [
    'Q1358: a pending question and Sphere toolbar both accept pointer input on short desktops and phones',
    async (page) => {
      await showStaleFrame(page);
      await page.evaluate(() => {
        globalThis.probe.pendingAsk = {
          id: 'sphere-question',
          question:
            'Which of the following pictures would you like me to save for this room? Please check before choosing a view.',
          choices: [
            'The long view from the window beside the table',
            'The bookshelf near the corner',
            'The kitchen counter near the stove',
            'The garden door and its handle',
          ],
          other: true,
        };
      });
      await page.clock.fastForward(2000);
      const other = page.getByRole('textbox', { name: 'Another answer' });
      await other.waitFor();
      for (const [width, height] of [
        [1440, 600],
        [1024, 600],
        [320, 568],
        [390, 844],
      ]) {
        await page.setViewportSize({ width, height });
        for (const theme of ['dark', 'light']) {
          await page.evaluate((theme) => {
            if (document.documentElement.dataset.theme !== theme)
              document.getElementById('theme').click();
          }, theme);
          await page.locator('#keySphere').press('Enter');
          await page.locator('.sphereview').waitFor();
          const picture = await page.locator('#stage').boundingBox();
          const form = await page.locator('#askBar').boundingBox();
          const at = `${width}x${height} ${theme}`;
          assert.ok(form.y >= picture.y + picture.height, `${at}: own row`);
          const buttons = page.locator('.spherebar button');
          assert.equal(await buttons.count(), 5);
          for (const button of await buttons.all()) {
            await button.scrollIntoViewIfNeeded();
            assert.ok(
              await button.evaluate((el) => {
                const r = el.getBoundingClientRect();
                return el.contains(
                  document.elementFromPoint(
                    r.left + r.width / 2,
                    r.top + r.height / 2,
                  ),
                );
              }),
              `${at}: ${await button.textContent()} accepts pointer input`,
            );
          }
          // The question remains reachable while Sphere is open.
          await other.click();
          await other.fill('A different view');
          assert.ok(
            await other.evaluate((el) => el === document.activeElement),
          );
          assert.equal(await page.locator('#askChoices button').count(), 5);
          await page.locator('.spherebar button').last().click();
          assert.ok(await page.locator('.sphereview').isHidden());
          assert.ok(await other.isVisible());
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            `${at}: no horizontal scroll`,
          );
        }
      }
      await page.locator('#keySphere').press('Enter');
      await page.locator('.sphereview').waitFor();
      await page.clock.resume();
      await checkNoticeAccessibility(page);
    },
    30_000,
  ],
  [
    'Q1366: a pending desktop question keeps its own row when Sphere hands off to All shots',
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 400 });
      await showStaleFrame(page);
      await page.evaluate(() => {
        globalThis.probe.pendingAsk = {
          id: 'grid-question',
          question:
            'Which of the following pictures would you like me to save for this room? Please check before choosing a view.',
          choices: [
            'The long view from the window beside the table',
            'The bookshelf near the corner',
            'The kitchen counter near the stove',
            'The garden door and its handle',
          ],
          other: true,
        };
      });
      await page.clock.fastForward(2000);
      const other = page.getByRole('textbox', { name: 'Another answer' });
      await other.waitFor();
      const grid = page.locator('#grid');
      for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => {
          if (document.documentElement.dataset.theme !== theme)
            document.getElementById('theme').click();
        }, theme);
        await page.locator('#keySphere').press('Enter');
        const panorama = page.getByRole('application', {
          name: /photo sphere/i,
        });
        await panorama.waitFor();
        await page.keyboard.press('a');
        await grid.waitFor();
        assert.equal(await panorama.count(), 0);
        assert.ok(await other.isVisible(), `${theme}: question pending`);
        const picture = await page.locator('#stage').boundingBox();
        const form = await page.locator('#askBar').boundingBox();
        assert.ok(form.y >= picture.y + picture.height, `${theme}: own row`);
        const controls = [
          ...(await page.locator('#grid [data-cell]').all()),
          page.locator('#gridClose'),
        ];
        assert.equal(controls.length, 10);
        for (const control of controls) {
          await control.scrollIntoViewIfNeeded();
          const target = await control.evaluate((el) => {
            const r = el.getBoundingClientRect();
            const top = document.elementFromPoint(
              r.left + r.width / 2,
              r.top + r.height / 2,
            );
            return {
              hit: el.contains(top),
              inQuestion: !!top?.closest('#askBar'),
              what: el.dataset.cell ?? el.id,
            };
          });
          assert.ok(
            target.hit && !target.inQuestion,
            `${theme}: ${target.what} accepts pointer input`,
          );
        }
        await page.locator('#gridClose').click();
        assert.ok(await grid.isHidden(), `${theme}: Close closed the grid`);
        assert.ok(await other.isVisible(), `${theme}: question still pending`);
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          `${theme}: no horizontal scroll`,
        );
      }
    },
    30_000,
  ],
  [
    'Q1348: Sphere removes covered camera controls and the image from keyboard and accessibility navigation',
    async (page) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await showStaleFrame(page);
      const cdp = await page.context().newCDPSession(page);
      async function stageAccess() {
        const { nodes } = await cdp.send('Accessibility.getFullAXTree');
        const exposed = (role, name) =>
          nodes.some(
            (node) =>
              !node.ignored &&
              node.role?.value === role &&
              name.test(node.name?.value),
          );
        return {
          camera: exposed('image', /previous camera frame/i),
          tilt: exposed('button', /^Tilt down$/),
          sphere: exposed('application', /photo sphere/i),
        };
      }
      const tilt = page.getByRole('button', { name: 'Tilt down' });
      const before = { camera: true, tilt: true, sphere: false };
      assert.deepEqual(await stageAccess(), before);
      assert.ok(await tilt.isEnabled());
      await page.locator('#keySphere').press('Enter');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      assert.ok(await panorama.evaluate((el) => el === document.activeElement));
      assert.deepEqual(await stageAccess(), {
        camera: false,
        tilt: false,
        sphere: true,
      });
      const moves = await page.evaluate(() => globalThis.probe.moves);
      await page.keyboard.press('Shift+Tab');
      assert.equal(
        await page.evaluate(() => !!document.activeElement.closest('#stage')),
        false,
      );
      await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => globalThis.probe.moves), moves);
      await page.keyboard.press('Escape');
      assert.equal(await panorama.count(), 0);
      assert.deepEqual(await stageAccess(), before);
      assert.ok(await tilt.isEnabled());
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        'keySphere',
      );
      await tilt.focus();
      assert.ok(await tilt.evaluate((el) => el === document.activeElement));
    },
  ],
  [
    'Q1349: opening and closing the nine-shot grid by keyboard hides and re-ages the stale caption',
    async (page) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await showStaleFrame(page);
      const bar = page.getByRole('note').filter({ hasText: /last known/i });
      assert.match(await bar.innerText(), /5 min ago/i);
      await page.locator('#keyAll').press('Enter');
      await page.locator('#grid').waitFor();
      assert.equal(await page.locator('#grid [data-cell]:visible').count(), 9);
      assert.equal(await bar.count(), 0);
      await page.clock.setSystemTime(
        await page.evaluate(() => Date.now() + 120_000),
      );
      await page.keyboard.press('Escape');
      assert.ok(await page.locator('#grid').isHidden());
      assert.match(await bar.innerText(), /7 min ago/i);
    },
  ],
  [
    'Q1352: Sphere and All shots keep a usable picture and reachable controls on a short desktop',
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 400 });
      await showStaleFrame(page);
      const stage = page.locator('#stage');
      const hits = (locator) =>
        locator.evaluate((el) => {
          el.scrollIntoView({ block: 'nearest' });
          const r = el.getBoundingClientRect();
          const top = document.elementFromPoint(
            r.left + r.width / 2,
            r.top + r.height / 2,
          );
          return el === top || el.contains(top);
        });
      const before = await stage.boundingBox();
      assert.ok(before.height >= 150, `before: ${before.height}`);
      await page.locator('#keySphere').press('Enter');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      let box = await stage.boundingBox();
      assert.ok(
        box.width >= 250 && box.height >= 150,
        `Sphere: ${box.width}x${box.height}`,
      );
      const closeSphere = page.locator('.spherebar button').last();
      assert.ok(await hits(closeSphere), 'Sphere toolbar reachable');
      await page.keyboard.press('Escape');
      await panorama.waitFor({ state: 'detached' });
      await page.locator('#keyAll').press('Enter');
      await page.locator('#grid').waitFor();
      box = await stage.boundingBox();
      assert.ok(
        box.width >= 250 && box.height >= 150,
        `grid: ${box.width}x${box.height}`,
      );
      assert.ok(await hits(page.locator('#grid [data-cell="5"]')), 'cell 5');
      assert.ok(await hits(page.locator('#gridClose')), 'grid close');
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
        true,
      );
      await page.keyboard.press('Escape');
      assert.ok(await page.locator('#grid').isHidden());
      box = await stage.boundingBox();
      assert.ok(box.height >= 150, `after: ${box.height}`);
    },
  ],
  [
    'Q1368: A from Sound reveals the focused grid on a small phone',
    async (page) => {
      await page.setViewportSize({ width: 320, height: 568 });
      await surveyApp(page, { shots: nineShots(0) });
      await page.locator('#sound').focus();
      await page
        .locator('#sound')
        .evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await page.keyboard.press('a');
      const visibleFocus = await page.locator('#grid').evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          el === document.activeElement &&
          r.top < innerHeight &&
          r.bottom > 0 &&
          r.left < innerWidth &&
          r.right > 0
        );
      });
      assert.ok(
        visibleFocus,
        'the focused grid intersects the viewport on open',
      );
    },
  ],
  ...['Shift+Tab', 'Tab'].map((key) => [
    `Q1353: ${key} out of the open grid never reaches a covered camera control (Q1372)`,
    async (page) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await showStaleFrame(page);
      const cdp = await page.context().newCDPSession(page);
      async function exposed() {
        const { nodes } = await cdp.send('Accessibility.getFullAXTree');
        const has = (role, name) =>
          nodes.some(
            (node) =>
              !node.ignored &&
              node.role?.value === role &&
              name.test(node.name?.value),
          );
        return {
          camera: has('image', /previous camera frame/i),
          tilt: has('button', /^Tilt (up|down)$/),
          grid: has('group', /^All nine shots/),
        };
      }
      const moves = () => page.evaluate(() => globalThis.probe.moves);
      const start = await moves();
      await page.locator('#keyAll').press('Enter');
      await page.locator('#grid').waitFor();
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        'grid',
      );
      assert.deepEqual(await exposed(), {
        camera: false,
        tilt: false,
        grid: true,
      });
      if (key === 'Tab') await page.locator('#gridClose').focus();
      // Walk past the grid's far end and well beyond it; every stop must be
      // a control the person can see at its own center.
      let previousId;
      for (let i = 0; i < 14; i++) {
        await page.keyboard.press(key);
        const where = await page.evaluate(() => {
          const el = document.activeElement;
          const covered =
            el.closest('#cameraStage') && !el.closest('#grid')
              ? el.ariaLabel || el.id || el.tagName
              : '';
          if (el === document.body) return { body: true };
          el.scrollIntoView({ block: 'nearest' });
          const r = el.getBoundingClientRect();
          const top = document.elementFromPoint(
            r.left + r.width / 2,
            r.top + r.height / 2,
          );
          return {
            covered,
            id: el.id,
            hit: el.contains(top),
            target: top
              ? [top.tagName, top.id || top.ariaLabel].filter(Boolean).join(' ')
              : 'outside viewport',
          };
        });
        if (where.body) {
          // Reverse tabbing past the first control crosses browser chrome.
          assert.equal(key, 'Shift+Tab');
          assert.equal(previousId, 'uplinkState');
        } else {
          assert.equal(where.covered, '', `${key} ${i + 1}`);
          assert.equal(where.hit, true, `${key} ${i + 1} hit ${where.target}`);
        }
        previousId = where.id;
      }
      for (const arrow of await page.locator('#stage .pad button').all()) {
        await arrow.focus();
        assert.equal(
          await arrow.evaluate((el) => el === document.activeElement),
          false,
        );
      }
      assert.equal(await moves(), start);
      assert.ok(await page.locator('#grid').isVisible());
      if (key === 'Tab') {
        // The open grid passes axe at 1440 and 390, dark and light. axe
        // waits on real timers.
        await page.clock.resume();
        await checkNoticeAccessibility(page);
        await page.setViewportSize({ width: 390, height: 844 });
      }

      // Closing gives the camera back.
      await page.locator('#gridClose').focus();
      await page.keyboard.press('Escape');
      assert.ok(await page.locator('#grid').isHidden());
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        'keyAll',
      );
      assert.deepEqual(await exposed(), {
        camera: true,
        tilt: true,
        grid: false,
      });
      const tilt = page.getByRole('button', { name: 'Tilt down' });
      await tilt.focus();
      assert.ok(await tilt.evaluate((el) => el === document.activeElement));
      await page.keyboard.press('Enter');
      await page.waitForFunction((n) => globalThis.probe.moves > n, start);
    },
    30_000,
  ]),
  [
    'Q1354: modified arrows on the panorama do not move the camera, and Enter still aims',
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await showStaleFrame(page);
      const moves = () => page.evaluate(() => globalThis.probe.moves);
      const start = await moves();
      await page.locator('#keySphere').press('Enter');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      assert.ok(await panorama.evaluate((el) => el === document.activeElement));
      for (const key of [
        'ArrowRight',
        'Control+ArrowRight',
        'Alt+ArrowLeft',
        'Meta+ArrowUp',
        'Shift+ArrowDown',
      ]) {
        await page.keyboard.press(key);
        assert.equal(await moves(), start, key);
      }
      await page.clock.runFor(1500);
      assert.equal(await moves(), start);
      // Hold a modified arrow down: no page repeat timer starts either.
      await page.keyboard.down('Control');
      await page.keyboard.down('ArrowRight');
      await page.clock.runFor(3500);
      await page.keyboard.up('ArrowRight');
      await page.keyboard.up('Control');
      assert.equal(await moves(), start);
      assert.ok(await panorama.evaluate((el) => el === document.activeElement));
      // Sphere's own Enter still reaches its aim action.
      await page.keyboard.press('Enter');
      await statusIs(page, /sphere/i);
      assert.equal(await moves(), start);
      await page.keyboard.press('Escape');
      await panorama.waitFor({ state: 'detached' });
    },
    30_000,
  ],
  [
    'Q1354: opening Sphere stops a camera pad already held down',
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await showStaleFrame(page);
      const moves = () => page.evaluate(() => globalThis.probe.moves);
      const start = await moves();
      const right = page.getByRole('button', { name: 'Pan right' });
      const r = await right.boundingBox();
      await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
      await page.mouse.down();
      await page.waitForFunction((n) => globalThis.probe.moves > n, start);
      await page.keyboard.press('o');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      const atOpen = await moves();
      await page.clock.runFor(3500);
      assert.equal(await moves(), atOpen);
      await page.mouse.up();
      assert.equal(await moves(), atOpen);
      await page.keyboard.press('Escape');
      await panorama.waitFor({ state: 'detached' });
      // The pad works again once the camera has the stage back.
      await page.clock.runFor(2000);
      await right.click();
      await page.waitForFunction((n) => globalThis.probe.moves > n, atOpen);
    },
    30_000,
  ],
  ...['the A key', 'the ALL button'].map((how) => [
    `Q1355: All shots by ${how} closes Sphere and shows the grid before the camera travels (Q1371)`,
    async (page) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await surveyApp(page, { shots: nineShots(10), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.locator('#keySphere').press('Enter');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      assert.ok(await panorama.evaluate((el) => el === document.activeElement));
      const before = await page.evaluate(
        () => (globalThis.probe.travels ?? []).length,
      );
      if (how === 'the A key') await page.keyboard.press('a');
      else await page.locator('#keyAll').click();
      // Sphere hands the stage over before the survey's first trip.
      assert.equal(await panorama.count(), 0);
      assert.equal(
        await page.locator('#keySphere').getAttribute('aria-pressed'),
        'false',
      );
      assert.equal(
        await page.locator('#cameraStage').evaluate((el) => el.inert),
        false,
      );
      const grid = page.getByRole('group', { name: /^All nine shots/ });
      assert.ok(await grid.isVisible());
      // Opening the grid always focuses the grid itself, the same as every
      // other way to open it (Q1353), so a held Enter can't press a cell.
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        'grid',
      );
      await statusIs(page, /^All shots taken/);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.firstTravelStage),
        {
          focus: 'grid',
          sphereVisible: false,
          gridVisible: true,
          stageInert: false,
        },
      );
      assert.deepEqual(
        await page.evaluate(
          (before) =>
            globalThis.probe.travels
              .slice(before)
              .map(([bridge, { dx, dy }]) => [bridge, dx, dy]),
          before,
        ),
        [['A', 10, 0]],
      );
      assert.ok(
        await page.locator('#grid [data-cell="5"]').evaluate((cell) => {
          const r = cell.getBoundingClientRect();
          return cell.contains(
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
          );
        }),
        'the middle cell is on top',
      );
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        'grid',
      );
      await page.keyboard.press('Escape');
      assert.ok(await page.locator('#grid').isHidden());
      assert.equal(await panorama.count(), 0);
    },
  ]),
  ...['the grid group', 'a grid cell'].map((where) => [
    `Q1362: arrow keys on ${where} after All shots never move the camera`,
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.locator('#keySphere').press('Enter');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      await page.keyboard.press('a');
      await statusIs(page, /^All shots taken/);
      const motion = () =>
        page.evaluate(() => [
          globalThis.probe.moves,
          (globalThis.probe.travels ?? []).length,
        ]);
      const start = await motion();
      const target =
        where === 'the grid group'
          ? page.locator('#grid')
          : page.locator('#grid [data-cell="5"]');
      await target.focus();
      const focused = () =>
        target.evaluate((el) => el === document.activeElement);
      assert.ok(await focused());
      for (const key of [
        'ArrowRight',
        'Control+ArrowRight',
        'Shift+ArrowLeft',
        'Control+ArrowUp',
        'ArrowDown',
      ]) {
        await page.keyboard.press(key);
        await page.clock.runFor(1200);
        assert.deepEqual(await motion(), start, key);
        assert.ok(await page.locator('#grid').isVisible(), key);
        assert.ok(await focused(), key);
      }
      // Held, plain and modified: no page repeat timer starts either.
      for (const modifier of [null, 'Control', 'Shift']) {
        if (modifier) await page.keyboard.down(modifier);
        await page.keyboard.down('ArrowRight');
        await page.clock.runFor(3500);
        await page.keyboard.up('ArrowRight');
        if (modifier) await page.keyboard.up(modifier);
        assert.deepEqual(await motion(), start, `held ${modifier ?? 'plain'}`);
        assert.ok(await page.locator('#grid').isVisible());
      }
      // Once the grid closes, the page arrows aim the camera again.
      await page.keyboard.press('Escape');
      assert.ok(await page.locator('#grid').isHidden());
      await page.evaluate(() => document.activeElement.blur());
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction((n) => globalThis.probe.moves > n, start[0]);
    },
    30_000,
  ]),
  [
    'Q1363: opening Sphere during All shots ends the survey before its next trip',
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : 10)),
        aimPan: 0,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const travels = () =>
        page.evaluate(() => (globalThis.probe.travels ?? []).length);
      const before = await travels();
      await page.evaluate(() => (globalThis.probe.holdProfiled = true));
      await page.keyboard.press('a');
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      assert.ok(await page.locator('#grid').isVisible());
      await page.keyboard.press('o');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      await page.waitForFunction(() =>
        document.activeElement?.closest?.('[role="application"]'),
      );
      assert.equal(await travels(), before);
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = false;
        globalThis.probe.resumeProfiled();
      });
      await page.clock.runFor(5000);
      assert.equal(await travels(), before, 'no trip after the handoff');
      // Sphere ended the survey and took the grid down before covering it.
      assert.ok(await page.locator('#grid').isHidden());
      assert.ok(
        await panorama.evaluate((el) => el.contains(document.activeElement)),
      );
      assert.doesNotMatch(
        await page.locator('#status').textContent(),
        /All shots taken|shots taken/,
      );
      // Closing Sphere gives back a usable stage and the ALL key.
      await page.keyboard.press('Escape');
      await panorama.waitFor({ state: 'detached' });
      assert.equal(
        await page.locator('#cameraStage').evaluate((el) => el.inert),
        false,
      );
      assert.ok(await page.locator('#keyAll').isEnabled());
    },
    30_000,
  ],
  [
    'Q1364: releasing a model drag held into Sphere never moves the camera',
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const motion = () =>
        page.evaluate(() => [
          globalThis.probe.moves,
          (globalThis.probe.travels ?? []).length,
        ]);
      const start = await motion();
      const box = await page.locator('#model').boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 45, y);
      await page.mouse.move(x + 90, y);
      await page.keyboard.press('o');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      await page.waitForFunction(() =>
        document.activeElement?.closest?.('[role="application"]'),
      );
      await page.mouse.up();
      await page.clock.runFor(5000);
      assert.deepEqual(await motion(), start);
      assert.ok(
        await panorama.evaluate((el) => el.contains(document.activeElement)),
      );
      // After Sphere closes, a new drag still aims the camera.
      await page.keyboard.press('Escape');
      await panorama.waitFor({ state: 'detached' });
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 45, y);
      await page.mouse.up();
      await page.waitForFunction((n) => globalThis.probe.moves > n, start[0]);
    },
    30_000,
  ],
  ...[false, true].map((online) => [
    online
      ? 'Q1378: a drag dropped by Sphere posts no aim and sends no move'
      : "Q1378: a drag dropped offline by Sphere keeps another tab's newer aim",
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      // Let any save from the Jack in finish before counting.
      await page.clock.runFor(2000);
      const motion = () =>
        page.evaluate(() => ({
          moves: globalThis.probe.moves,
          travels: (globalThis.probe.travels ?? []).length,
          posts: globalThis.probe.aimPosts.length,
        }));
      const start = await motion();
      const box = await page.locator('#model').boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 45, y);
      await page.mouse.move(x + 90, y);
      const key = await page.evaluate(() => 'gm-aim:' + location.origin + '/A');
      const saved = () =>
        page.evaluate((key) => {
          const aim = JSON.parse(localStorage.getItem(key));
          return {
            pan: aim.pan,
            tilt: aim.tilt,
            shared: [
              localStorage.getItem('gm-pan'),
              localStorage.getItem('gm-tilt'),
            ],
          };
        }, key);
      let expected;
      if (!online) {
        await jackOut(page);
        await page.waitForFunction(
          () => document.getElementById('hConn').textContent === 'FLATLINE',
        );
        // Another tab on the same bridge nudges right once and saves +10.
        const other = await page.context().newPage();
        await other.goto(page.url());
        await other.evaluate((key) => {
          const aim = JSON.parse(localStorage.getItem(key));
          localStorage.setItem(key, JSON.stringify({ ...aim, pan: 10 }));
          localStorage.setItem('gm-pan', '10');
        }, key);
        await other.close();
        expected = await saved();
        assert.equal(expected.pan, 10);
      } else expected = await saved();
      await page.keyboard.press('o');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      await page.mouse.up();
      await page.clock.runFor(5000);
      // Dropping the preview only redraws: nothing saved, posted or sent.
      assert.deepEqual(await saved(), expected);
      assert.deepEqual(await motion(), start);
      assert.ok(
        await panorama.evaluate((el) => el.contains(document.activeElement)),
      );
    },
    30_000,
  ]),
  ...['pointercancel', 'lostpointercapture'].map((how) => [
    `Q1378: a model preview ended by ${how} saves and posts no aim`,
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.clock.runFor(2000);
      const motion = () =>
        page.evaluate(() => ({
          moves: globalThis.probe.moves,
          travels: (globalThis.probe.travels ?? []).length,
          posts: globalThis.probe.aimPosts.length,
        }));
      const start = await motion();
      const box = await page.locator('#model').boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      await page.evaluate(() => {
        const m = document.getElementById('model');
        m.addEventListener(
          'pointerdown',
          (e) => (globalThis.modelPointer = e.pointerId),
          { capture: true, once: true },
        );
      });
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 90, y);
      // Another tab on the same bridge saves a newer aim of +10.
      const key = await page.evaluate(() => 'gm-aim:' + location.origin + '/A');
      await page.evaluate((key) => {
        const aim = JSON.parse(localStorage.getItem(key));
        localStorage.setItem(key, JSON.stringify({ ...aim, pan: 10 }));
        localStorage.setItem('gm-pan', '10');
      }, key);
      await page.evaluate((how) => {
        const m = document.getElementById('model');
        const pointerId = globalThis.modelPointer;
        if (how === 'pointercancel')
          m.dispatchEvent(
            new PointerEvent('pointercancel', { pointerId, bubbles: true }),
          );
        else m.releasePointerCapture(pointerId);
      }, how);
      await page.mouse.up();
      await page.clock.runFor(5000);
      // The preview never moved the camera: it is only redrawn.
      assert.deepEqual(
        await page.evaluate(
          (key) => [
            JSON.parse(localStorage.getItem(key)).pan,
            localStorage.getItem('gm-pan'),
          ],
          key,
        ),
        [10, '10'],
      );
      assert.deepEqual(await motion(), start);
      assert.match(await page.locator('#pose').textContent(), /^Pan 0 /);
    },
    30_000,
  ]),
  ...[false, true].map((releasedFirst) => [
    releasedFirst
      ? 'Q1379: O stops the unsent steps of a drag released just before it'
      : 'Q1379: a drag released during a slow Sphere import never moves the camera',
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const moves = () =>
        page.evaluate(() => [
          globalThis.probe.moves,
          (globalThis.probe.travels ?? []).length,
        ]);
      const [start, trips] = await moves();
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      let requestStarted;
      const requested = new Promise((resolve) => (requestStarted = resolve));
      await page.route('**/sphereView.js', async (route) => {
        requestStarted();
        await gate;
        await route.fallback();
      });
      try {
        const box = await page.locator('#model').boundingBox();
        const x = box.x + box.width / 2,
          y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 45, y);
        await page.mouse.move(x + 90, y);
        // Released first: the first of three steps goes out at once.
        const sent = releasedFirst ? 1 : 0;
        if (releasedFirst) {
          await page.mouse.up();
          await page.waitForFunction((n) => globalThis.probe.moves > n, start);
        }
        await page.keyboard.press('o');
        await requested;
        assert.deepEqual(await moves(), [start + sent, trips], 'at request');
        if (!releasedFirst) await page.mouse.up();
        await page.clock.runFor(3000);
        assert.deepEqual(await moves(), [start + sent, trips], 'held import');
        release();
        const panorama = page.getByRole('application', {
          name: /photo sphere/i,
        });
        await panorama.waitFor();
        await page.waitForFunction(() =>
          document.activeElement?.closest?.('[role="application"]'),
        );
        assert.deepEqual(await moves(), [start + sent, trips], 'at show');
        await page.clock.runFor(5000);
        assert.deepEqual(await moves(), [start + sent, trips], 'settled');
        assert.equal(
          await page.locator('#pose').textContent(),
          `Pan ${sent ? '+10' : '0'} · Tilt 0 (estimated)`,
        );
      } finally {
        release();
        await page.unroute('**/sphereView.js');
      }
    },
    30_000,
  ]),
  [
    'Q1380: a model drag released through All shots leaves the grid and camera alone',
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const motion = () =>
        page.evaluate(() => [
          globalThis.probe.moves,
          (globalThis.probe.travels ?? []).length,
        ]);
      const start = await motion();
      const box = await page.locator('#model').boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 45, y);
      await page.mouse.move(x + 90, y);
      await page.keyboard.press('a');
      await statusIs(page, /All shots taken/);
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        'grid',
      );
      assert.equal(
        await page
          .locator('#model')
          .evaluate((el) =>
            [1, 2, 3, 4, 5].some((id) => el.hasPointerCapture(id)),
          ),
        false,
      );
      await page.mouse.up();
      await page.clock.runFor(5000);
      assert.deepEqual(await motion(), start);
      assert.ok(await page.locator('#grid').isVisible());
      assert.equal(
        await page.locator('#grid [data-cell] img:not([hidden])').count(),
        9,
      );
      assert.match(
        await page.locator('#status').textContent(),
        /All shots taken/,
      );
      assert.equal(
        await page.locator('#pose').textContent(),
        'Pan 0 · Tilt 0 (estimated)',
      );
    },
    30_000,
  ],
  ...['while its trip is held', 'during its first picture'].map((when) => [
    `Q1381/Q1429: canceling All shots ${when} retires its progress and stale shot`,
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      const tripHeld = when === 'while its trip is held';
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : 30)),
        aimPan: 0,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      // Shot 1 is where the camera already is: it becomes current.
      await page.locator('body').evaluate((body) => {
        body.tabIndex = -1;
        body.focus();
      });
      await page.keyboard.press('1');
      // Q1435: read every slot's visual highlight and ARIA state, so a stale
      // .at class or a non-location aria-current on an inactive slot fails.
      const slots = page
        .getByRole('group', { name: /^Saved shots:/ })
        .getByRole('button', { disabled: false })
        .and(page.locator('[data-slot]'));
      const current = async () => {
        const states = await slots.evaluateAll((buttons) =>
          buttons
            .filter((b) => b.tabIndex >= 0)
            .map((b) => ({
              slot: +b.dataset.slot,
              at: b.classList.contains('at'),
              aria: b.getAttribute('aria-current'),
            })),
        );
        assert.deepEqual(
          states.map((s) => s.slot),
          [1, 2, 3, 4, 5, 6, 7, 8, 9],
        );
        const lit = states.filter((s) => s.at).map((s) => s.slot);
        const marked = states
          .filter((s) => s.aria !== null && s.aria !== 'false')
          .map((s) => s.slot);
        assert.deepEqual(marked, lit, 'ARIA current matches the highlight');
        for (const s of states)
          if (s.at) assert.equal(s.aria, 'location', `slot ${s.slot}`);
        return lit;
      };
      await page.waitForFunction(
        () =>
          document
            .querySelector('#keys [data-slot="1"]')
            .getAttribute('aria-current') === 'location',
      );
      assert.deepEqual(await current(), [1]);
      const selected = slots.and(page.locator('[aria-current="location"]'));
      await selected.focus();
      assert.ok(await selected.evaluate((b) => b === document.activeElement));
      const travels = () =>
        page.evaluate(() => (globalThis.probe.travels ?? []).length);
      const before = await travels();
      if (tripHeld)
        await page.evaluate(() => (globalThis.probe.holdTravel = true));
      else await page.evaluate(() => (globalThis.probe.holdProfiled = true));
      await page.keyboard.press('a');
      if (tripHeld) {
        await page.waitForFunction(
          (n) => (globalThis.probe.travels ?? []).length > n,
          before,
        );
        await statusIs(page, /^All shots: 1 of 2\.$/);
      } else {
        await page.waitForFunction(() => globalThis.probe.resumeProfiled);
        await statusIs(page, /^All shots: 2 stops on the shortest route\.$/);
      }
      await page.keyboard.press('o');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      assert.equal(
        await page.locator('#status').textContent(),
        'All shots stopped.',
      );
      await page.evaluate((tripHeld) => {
        const probe = globalThis.probe;
        if (tripHeld) {
          probe.holdTravel = false;
          probe.resumeTravel();
        } else {
          probe.holdProfiled = false;
          probe.resumeProfiled();
        }
      }, tripHeld);
      await page.clock.fastForward(25_000);
      await page.keyboard.press('Escape');
      await panorama.waitFor({ state: 'detached' });
      assert.equal(
        await page.locator('#status').textContent(),
        'All shots stopped.',
      );
      if (tripHeld) {
        // The accepted trip still landed, off shot 1.
        assert.equal(
          await page.locator('#pose').textContent(),
          'Pan +30 · Tilt 0 (estimated)',
        );
        assert.deepEqual(await current(), []);
      } else {
        assert.equal(await travels(), before);
        assert.equal(
          await page.locator('#pose').textContent(),
          'Pan 0 · Tilt 0 (estimated)',
        );
        assert.deepEqual(await current(), [1]);
      }
    },
    30_000,
  ]),
  ...[
    ['Q1381/Q1396/Q1409', 1024, 1, 'failed'],
    ['Q1410 long detail', 320, 2, 'z'.repeat(8192)],
    ['Q1410 empty detail', 320, 2, '   '],
    ['Q1421 character boundary', 390, 2, 'x'.repeat(94) + '📷bad'],
  ].map(([name, width, slots, detail]) => [
    `${name}: canceling All shots right after a failed stop preserves its failure detail`,
    async (page) => {
      await page.setViewportSize({ width, height: 768 });
      await surveyApp(page, {
        shots: nineShots((n) => (n <= slots ? 0 : 30)),
        aimPan: 0,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.evaluate((detail) => {
        globalThis.probe.snapshotResponse = Response.json(
          { error: detail },
          { status: 503 },
        );
        globalThis.probe.holdTravel = true;
      }, detail);
      await page.locator('#keyAll').press('a');
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      const status = page.locator('#status');
      const failure = (await status.textContent()).replace(
        /^Lost the angle\. /,
        '',
      );
      if (slots === 1) assert.equal(failure, 'Shot 1 failed: failed.');
      else if (detail.includes('📷')) {
        assert.ok(failure.isWellFormed());
        assert.equal(failure, `Shots 1, 2 failed: ${'x'.repeat(94)}….`);
      } else if (detail.trim()) {
        assert.ok(failure.length < 160, 'bounded live progress');
        assert.match(failure, /^Shots 1, 2 failed: z+…\.$/);
      } else assert.equal(failure, 'Shots 1, 2 failed: HTTP 503.');
      await page.keyboard.press('o');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      await page.evaluate(() => {
        globalThis.probe.holdTravel = false;
        globalThis.probe.resumeTravel();
      });
      await page.clock.fastForward(5000);
      await page.keyboard.press('Escape');
      await panorama.waitFor({ state: 'detached' });
      const stopped = await status.textContent();
      assert.ok(stopped.isWellFormed());
      assert.equal(stopped, 'All shots stopped. ' + failure);
      if (width === 320) {
        assert.ok(stopped.length < 160, 'bounded cancellation announcement');
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth),
          width,
        );
        if (detail.trim()) await checkNoticeAccessibility(page);
      }
    },
    30_000,
  ]),
  [
    'Q1405: a held Sphere import stops a three-stop survey at the trip already sent',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => Math.min(n - 1, 2) * 20),
        aimPan: 0,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      const requested = page.waitForRequest('**/sphereView.js');
      await page.route('**/sphereView.js', async (route) => {
        await gate;
        await route.fallback();
      });
      try {
        await page.evaluate(() => {
          globalThis.probe.failProfiledFrom = 0;
          globalThis.probe.holdTravel = true;
        });
        await page.locator('#keyAll').press('a');
        await page.waitForFunction(() => globalThis.probe.resumeTravel);
        await statusIs(page, /^Lost the angle\. Shot 1 failed: failed\.$/);
        const trips = () =>
          page.evaluate(() => globalThis.probe.travelRequests.length);
        assert.equal(await trips(), 1);
        await page.keyboard.press('o');
        await requested;
        await page.evaluate(() => {
          globalThis.probe.holdTravel = false;
          globalThis.probe.resumeTravel();
        });
        await page.clock.runFor(5000);
        assert.equal(
          await trips(),
          1,
          'no second trip while Sphere is loading',
        );
        assert.equal(
          await page.locator('#pose').textContent(),
          'Pan +20 · Tilt 0 (estimated)',
        );
        release();
        const panorama = page.getByRole('application', {
          name: /photo sphere/i,
        });
        await panorama.waitFor();
        await page.keyboard.press('Escape');
        await panorama.waitFor({ state: 'detached' });
        assert.equal(
          await page.evaluate(() => document.activeElement.id),
          'keyAll',
        );
        assert.equal(await trips(), 1);
      } finally {
        release();
      }
    },
    30_000,
  ],
  ...['during', 'after'].map((when) => [
    `Q1415: a validated thumbnail decoded ${when} the next trip survives closing All shots`,
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : 20)),
        aimPan: 0,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.waitForFunction(() =>
        localStorage.getItem('gm-shotpics:' + location.origin + '/A:slot:1'),
      );
      const old = (await storedPics(page))[1].u;
      await colorSnapshots(page, 'red');
      await holdDecodes(page, true, { profiledOnly: true });
      await page.evaluate(() => (globalThis.probe.holdTravel = true));
      await page.locator('#keyAll').press('a');
      await page.waitForFunction(
        () => globalThis.probe.resumeTravel && globalThis.probe.heldDecodes,
      );
      assert.equal(await stageColor(page, '#grid .fresh img'), 'red');
      await page.keyboard.press('o');
      await page.locator('.sphereview').waitFor();
      assert.ok(await page.locator('#grid').isHidden());
      const finishTrip = async () => {
        await page.evaluate(() => globalThis.probe.resumeTravel());
        await page.waitForFunction(
          () =>
            document.getElementById('pose').textContent ===
            'Pan +20 · Tilt 0 (estimated)',
        );
      };
      if (when === 'after') await finishTrip();
      await page.evaluate(async () => {
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
      });
      // The writer also awaits its capture-order transaction, which can finish
      // after the decode and the picture-lock barrier. Until then no writer
      // has to be queued, so wait for the durable record itself (Q1427).
      await page.waitForFunction((old) => {
        const raw = globalThis.testStoredPictures(
          'gm-shotpics:' + location.origin + '/A',
        );
        const u = JSON.parse(raw || '{}')[1]?.u;
        return u && u !== old;
      }, old);
      assert.deepEqual((await shotPicRecords(page)).A, { 1: 'red' });
      if (when === 'during') await finishTrip();
    },
    30_000,
  ]),
  ...[false, true].map((newerStatus) => [
    `Q1416: a failed final checkpoint after Sphere opens ${newerStatus ? 'preserves a newer setting' : 'reports the storage failure'} and retries`,
    async (page) => {
      await surveyApp(page, {
        calibrated: true,
        shots: nineShots(0),
        paused: true,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await colorSnapshots(page, 'red');
      await startHeldSurvey(page, 'All shots: 1 of 1.');
      await page.keyboard.press('o');
      await page.locator('.sphereview').waitFor();
      const result = 'All shots taken. Press one to go there.';
      assert.equal(await page.locator('#status').textContent(), result);
      if (newerStatus) await chooseFineAim(page);
      await page.evaluate(() => {
        globalThis.probe.releasePanorama(true);
        return globalThis.probe.surveyDone;
      });
      assert.equal(
        await page.locator('#status').textContent(),
        newerStatus
          ? 'Aim speed: fine (4 a step).'
          : result + ' Panorama could not be saved.',
      );
      await page.locator('.sphereview').press('Escape');
      await page.locator('.sphereview').waitFor({ state: 'hidden' });
      // Wait for the retry's actual storage transaction. JPEG encoding runs
      // on the browser's clock even when the page clock is paused.
      await page.evaluate(() => {
        const put = IDBObjectStore.prototype.put;
        globalThis.probe.retrySaved = new Promise((resolve) => {
          IDBObjectStore.prototype.put = function (value, key) {
            if (
              this.name === 'spheres' &&
              key === 'gm-sphere:' + location.origin + '/A'
            ) {
              IDBObjectStore.prototype.put = put;
              this.transaction.addEventListener('complete', resolve, {
                once: true,
              });
            }
            return put.call(this, value, key);
          };
        });
      });
      await page.clock.fastForward(4100);
      await page.clock.resume();
      await page.nativePhase('the retried panorama save', () =>
        page.evaluate(async () => {
          await globalThis.probe.retrySaved;
        }),
      );
      assert.equal((await readSphere(page, 'A')).center, 'red');
    },
    30_000,
  ]),
  [
    'Q1420: a newer setting keeps its announcement after the active survey save settles',
    async (page) => {
      await surveyApp(page, {
        calibrated: true,
        shots: nineShots(0),
        paused: true,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await startHeldSurvey(page, 'All shots: 1 of 1.');
      await chooseFineAim(page);
      assert.ok(await page.locator('#grid').isVisible());
      await page.evaluate(() => {
        globalThis.probe.releasePanorama();
        return globalThis.probe.surveyDone;
      });
      assert.ok(await readSphere(page, 'A'));
      assert.equal(
        await page.locator('#status').textContent(),
        'Aim speed: fine (4 a step).',
      );
    },
    30_000,
  ],
  [
    "Q1428: an earlier survey's late failed save leaves a newer survey its progress",
    async (page) => {
      await surveyApp(page, {
        calibrated: true,
        shots: nineShots(0),
        paused: true,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await colorSnapshots(page, 'red');
      await startHeldSurvey(page, 'All shots: 1 of 1.');
      await page.keyboard.press('o');
      await page.locator('.sphereview').waitFor();
      // A second survey on the same bridge, stalled at its first picture,
      // owns the status while the first survey's final save is still held.
      await page.evaluate(() => {
        globalThis.probe.stallProfiled = 'headers';
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.profiledPending);
      const status = page.locator('#status');
      const progress = 'All shots: 1 stops on the shortest route.';
      assert.equal(await status.textContent(), progress);
      // Every survey needs its own status owner: one shared owner would let
      // the first survey's failure replace the second survey's progress.
      await page.evaluate(() => {
        globalThis.probe.releasePanorama(true);
        return globalThis.probe.surveyDone;
      });
      assert.equal(await status.textContent(), progress);
    },
    30_000,
  ],
  [
    'Q1417: a deferred startup frame fills the display and cache while Sphere preserves the partial survey result',
    async (page) => {
      const shots = nineShots(0);
      for (const shot of shots.slice(1)) shot.crop = [0, 0, 0.5, 0.5];
      await surveyApp(page, { calibrated: true, shots, paused: true });
      await page.evaluate(() => (globalThis.probe.failProfiledFrom = 1));
      await startHeldSurvey(
        page,
        'Lost the angle. Shots 2, 3, 4, 5, 6, 7, 8, 9 failed: failed.',
      );
      await page.keyboard.press('o');
      await page.locator('.sphereview').waitFor();
      const result =
        'Only 1 of 9 shots taken. 8 failed (shots 2, 3, 4, 5, 6, 7, 8, 9): failed.';
      assert.equal(await page.locator('#status').textContent(), result);
      await page.evaluate(() => {
        globalThis.probe.releasePanorama();
        return globalThis.probe.surveyDone;
      });
      await colorSnapshots(page, 'red');
      await page.clock.fastForward(500);
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotUrls),
        ['profiled', 'profiled', 'full'],
      );
      assert.equal(await lastFrameColor(page), 'red');
      await page.locator('.sphereview').press('Escape');
      await page.locator('.sphereview').waitFor({ state: 'hidden' });
      assert.equal(await stageColor(page), 'red');
      assert.equal(await page.locator('#status').textContent(), result);
    },
    30_000,
  ],
  ...[false, true].map((cancel) => [
    `Q1418: a ${cancel ? 'canceled' : 'completed'} survey identifies the slots for its latest failure`,
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => Math.min(n - 1, 2) * 20),
        aimPan: 0,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.evaluate(() => {
        // Reach the trip ceiling before arrival polling needs a picture.
        globalThis.probe.travelMs = 100;
        globalThis.probe.holdTravel = true;
        globalThis.probe.snapshotResponse = Response.json(
          { error: 'sensor unavailable' },
          { status: 503 },
        );
      });
      await page.locator('#keyAll').press('a');
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      await statusIs(
        page,
        /^Lost the angle\. Shot 1 failed: sensor unavailable\.$/,
      );
      await page.evaluate(() => {
        globalThis.probe.snapshotResponse = Response.json(
          { error: 'exposure timeout' },
          { status: 503 },
        );
        globalThis.probe.resumeTravel();
      });
      await page.waitForFunction(
        () => globalThis.probe.travelRequests.length === 2,
      );
      await statusIs(
        page,
        /^Lost the angle\. Shot 2 failed: exposure timeout\.$/,
      );
      if (cancel) {
        await page.keyboard.press('o');
        await page.locator('.sphereview').waitFor();
      }
      await page.evaluate(() => {
        delete globalThis.probe.snapshotResponse;
        globalThis.probe.resumeTravel();
      });
      if (!cancel) await statusIs(page, /^Only 7 of 9 shots taken/);
      assert.equal(
        await page.locator('#status').textContent(),
        (cancel
          ? 'All shots stopped. Shots 1, 2 failed.'
          : 'Only 7 of 9 shots taken. 2 failed (shots 1, 2).') +
          ' Shot 2 failed: exposure timeout.',
      );
    },
    30_000,
  ]),
  ...['long', 'blank'].map((detail) => [
    `Q1419: every live announcement for a ${detail} travel refusal is bounded`,
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n <= 2 ? 10 : 20)),
        aimPan: 0,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.evaluate((detail) => {
        const probe = globalThis.probe;
        probe.travelStatus = 429;
        probe.travelError = detail === 'long' ? 'z'.repeat(8192) : '   ';
        probe.lines = [];
        new MutationObserver((records) => {
          for (const record of records)
            for (const node of record.addedNodes)
              probe.lines.push(node.textContent);
        }).observe(document.getElementById('status'), { childList: true });
      }, detail);
      await page.locator('#keyAll').press('a');
      await statusIs(page, /^No shots taken/);
      const lines = await page.evaluate(() => globalThis.probe.lines);
      const why =
        detail === 'long' ? 'z'.repeat(95) + '…' : 'no detail available';
      assert.ok(
        lines.every((line) => line.length <= 160),
        'every live-region write fits',
      );
      assert.ok(lines.includes(`Lost the angle. Shots 1, 2 failed: ${why}.`));
      assert.ok(
        lines.includes(
          `Lost the angle. Shots 3, 4, 5, 6, 7, 8, 9 failed: ${why}.`,
        ),
      );
      assert.equal(
        lines.at(-1),
        `No shots taken. 9 failed (shots 1, 2, 3, 4, 5, 6, 7, 8, 9): ${why}.`,
      );
    },
    30_000,
  ]),
  ...['acknowledged', 'held reply'].map((phase) => [
    `Q1422: All shots waits out a nudge (${phase}) before it pictures the first stop`,
    async (page) => {
      const held = phase === 'held reply';
      // Slot 1 is the nudge's destination, so the first stop needs no trip
      // and travel pacing cannot hide an early picture (Q1444). Acknowledged:
      // the other slots are a trip away. Held reply: every slot is there.
      await surveyApp(page, {
        shots: nineShots((n) => (held || n === 1 ? 10 : 30)),
        aimPan: 0,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const old = await rawPics(page);
      // The camera shows its transit color until the settling deadline.
      await colorSnapshots(page, 'red');
      const profiled = () =>
        page.evaluate(
          () =>
            (globalThis.probe.snapshotUrls ?? []).filter(
              (s) => s === 'profiled',
            ).length,
        );
      await page.evaluate((held) => {
        globalThis.probe.holdMove = held;
        globalThis.probe.holdTravel = !held;
        globalThis.probe.travelMs = 100;
      }, held);
      await nudgeRight(page);
      if (held) await page.waitForFunction(() => globalThis.probe.resumeMove);
      else await statusIs(page, /^Nudged one small step/);
      await page.locator('#keyAll').press('a');
      await statusIs(page, /^All shots: waiting for the previous move\.$/);
      assert.equal(await profiled(), 0, 'no picture while the nudge is out');
      if (held) {
        // The paused clock has not moved: the reply arrives now, and its
        // 700 ms settling time starts with it.
        await page.evaluate(() => {
          globalThis.probe.holdMove = false;
          globalThis.probe.resumeMove();
        });
        await page.waitForFunction(
          () =>
            document.getElementById('pose').textContent ===
            'Pan +10 · Tilt 0 (estimated)',
        );
      }
      // 1 ms before the deadline, still in transit: no picture yet.
      await page.clock.runFor(699);
      assert.equal(await profiled(), 0, 'no picture while settling');
      assert.equal(
        await page.locator('#status').textContent(),
        'All shots: waiting for the previous move.',
      );
      // The camera reaches its destination: every later frame is blue.
      await colorSnapshots(page, 'blue');
      await page.clock.runFor(1);
      for (let i = 0; i < 40; i++) {
        if (
          await page
            .locator('#grid [data-cell="1"]')
            .evaluate((b) => b.matches('.fresh'))
        )
          break;
        await page.clock.runFor(50);
      }
      if (held)
        for (let i = 0; i < 40; i++) {
          if (
            /^All shots taken/.test(await page.locator('#status').textContent())
          )
            break;
          await page.clock.runFor(250);
        }
      await page.waitForFunction(() =>
        document.querySelector('#grid [data-cell="1"]').matches('.fresh'),
      );
      assert.equal(await stageColor(page, '#grid [data-cell="1"] img'), 'blue');
      const slots = held ? [1, 2, 3, 4, 5, 6, 7, 8, 9] : [1];
      await page.waitForFunction(
        ([old, slots]) => {
          const raw = globalThis.testStoredPictures(
            'gm-shotpics:' + location.origin + '/A',
          );
          const before = JSON.parse(old || '{}');
          const now = JSON.parse(raw || '{}');
          return slots.every((n) => now[n]?.u && now[n].u !== before[n]?.u);
        },
        [old, slots],
      );
      const records = (await shotPicRecords(page)).A;
      const blue = (rgb) => {
        const [r, g, b] = String(rgb).split(',').map(Number);
        return r < 60 && g < 60 && b > 200;
      };
      for (const n of slots)
        assert.ok(blue(records[n]), `slot ${n} holds the arrival frame`);
      if (held) {
        assert.equal(
          await page.locator('#status').textContent(),
          'All shots taken. Press one to go there.',
        );
        assert.equal(await profiled(), 1);
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.travelRequests),
          [],
        );
      } else {
        assert.equal(await profiled(), 1);
        await page.evaluate(() => {
          globalThis.probe.holdTravel = false;
          globalThis.probe.resumeTravel?.();
        });
      }
    },
    30_000,
  ]),
  ...['closed early', 'open', 'open, long detail', 'newer line'].map(
    (order) => [
      `Q1423: a deferred startup frame (Sphere ${order}) keeps the survey result and a failed panorama save visible`,
      async (page) => {
        // Q1442: a long unbroken detail must wrap on a phone, not scroll.
        const long = order === 'open, long detail';
        const open = order === 'open' || long;
        const detail = long ? 'W'.repeat(1024) : 'failed';
        const shots = nineShots(0);
        for (const shot of shots.slice(1)) shot.crop = [0, 0, 0.5, 0.5];
        await surveyApp(page, { calibrated: true, shots, paused: true });
        await page.evaluate(() => (globalThis.probe.failProfiledFrom = 1));
        await startHeldSurvey(
          page,
          'Lost the angle. Shots 2, 3, 4, 5, 6, 7, 8, 9 failed: failed.',
        );
        await page.keyboard.press('o');
        await page.locator('.sphereview').waitFor();
        const result =
          'Only 1 of 9 shots taken. 8 failed (shots 2, 3, 4, 5, 6, 7, 8, 9): failed.';
        const status = page.locator('#status');
        assert.equal(await status.textContent(), result);
        if (!open) {
          await page.locator('.sphereview').press('Escape');
          await page.locator('.sphereview').waitFor({ state: 'hidden' });
        }
        if (order === 'newer line') await chooseFineAim(page);
        const shown =
          order === 'newer line' ? 'Aim speed: fine (4 a step).' : result;
        if (open)
          await page.evaluate((detail) => {
            globalThis.probe.snapshotResponse = Response.json(
              { error: detail },
              { status: 500 },
            );
          }, detail);
        else await colorSnapshots(page, 'red');
        await page.clock.fastForward(500);
        await page.waitForFunction(() =>
          globalThis.probe.snapshotUrls.includes('full'),
        );
        if (open)
          await page.waitForFunction(
            () => !document.getElementById('frameNotice').hidden,
          );
        else
          await page.waitForFunction(() => localStorage.getItem('lastFrame'));
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.snapshotUrls),
          ['profiled', 'profiled', 'full'],
        );
        assert.equal(await status.textContent(), shown);
        await page.evaluate(() => {
          globalThis.probe.releasePanorama(true);
          return globalThis.probe.surveyDone;
        });
        assert.equal(
          await status.textContent(),
          order === 'newer line'
            ? shown
            : result + ' Panorama could not be saved.',
        );
        if (open) {
          assert.equal(
            await page.locator('#frameNotice').textContent(),
            long
              ? `First frame failed: ${'W'.repeat(95)}….`
              : 'First frame failed: failed.',
          );
          await page.locator('.sphereview').press('Escape');
          await page.locator('.sphereview').waitFor({ state: 'hidden' });
          // axe schedules its own timers.
          await page.clock.resume();
          await checkNoticeAccessibility(
            page,
            long ? [1440, 390, 320] : undefined,
          );
          assert.ok(await page.locator('#frameNotice').isVisible());
        } else {
          assert.ok(await page.locator('#frameNotice').isHidden());
          assert.equal(await lastFrameColor(page), 'red');
        }
      },
      30_000,
    ],
  ),
  ...[
    ['Q1424 mixed short and long', 'busy', 'z'.repeat(1024), false],
    ['Q1424 mixed, failed save', 'busy', 'z'.repeat(1024), true],
    [
      'Q1425 shared prefix',
      'x'.repeat(95) + ' pan guard',
      'x'.repeat(95) + ' tilt guard',
      false,
    ],
  ].map(([name, first, second, save]) => [
    `${name}: travel refusals keep every live announcement bounded and name the latest slots`,
    async (page) => {
      // With a save, slot 1 is pictured at the start pose so the panorama
      // has something to keep; its encode is then failed.
      await surveyApp(page, {
        calibrated: save,
        // A running clock would let a timed autosave take the panorama
        // before the final checkpoint whose encode this case fails.
        paused: save,
        shots: nineShots((n) =>
          save ? ([0, 10][n - 1] ?? 20) : n === 1 ? 10 : 20,
        ),
        // An explicit aim reply would drop the calibrated lens.
        aimPan: save ? undefined : 0,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.evaluate((first) => {
        const probe = globalThis.probe;
        probe.travelStatus = 429;
        probe.travelError = first;
        probe.holdTravel = true;
        probe.lines = [];
        new MutationObserver((records) => {
          for (const record of records)
            for (const node of record.addedNodes)
              probe.lines.push(node.textContent);
        }).observe(document.getElementById('status'), { childList: true });
      }, first);
      // The status when the final checkpoint encodes, with a save.
      const lastProgress = `Lost the angle. Shots 3, 4, 5, 6, 7, 8, 9 failed: ${second.slice(0, 95)}….`;
      if (save) await startHeldSurvey(page, lastProgress, false);
      else await page.locator('#keyAll').press('a');
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      await page.evaluate(() => {
        const probe = globalThis.probe;
        const resume = probe.resumeTravel;
        delete probe.resumeTravel;
        resume();
      });
      // The second trip waits out the bridge's one-move-a-second pacing.
      while (
        !(await page.evaluate(
          () =>
            globalThis.probe.travelRequests.length === 2 &&
            !!globalThis.probe.resumeTravel,
        ))
      )
        await page.clock.runFor(200);
      await page.evaluate((second) => {
        const probe = globalThis.probe;
        probe.travelError = second;
        probe.holdTravel = false;
        probe.resumeTravel();
      }, second);
      if (save) {
        await page.waitForFunction(() => globalThis.probe.releasePanorama);
        await page.evaluate(() => {
          globalThis.probe.releasePanorama(true);
          return globalThis.probe.surveyDone;
        });
      } else await statusIs(page, /^No shots taken/);
      const lines = await page.evaluate(() => globalThis.probe.lines);
      for (const line of lines) {
        assert.ok(line.length <= 160, `${line.length} units: ${line}`);
        assert.ok(line.isWellFormed());
      }
      const final = lines.at(-1);
      const latest = save
        ? 'Shots 3, 4, 5, 6, 7, 8, 9'
        : 'Shots 2, 3, 4, 5, 6, 7, 8, 9';
      const head = save
        ? `Only 1 of 9 shots taken. 8 failed (shots 2, 3, 4, 5, 6, 7, 8, 9). ${latest} failed: `
        : `No shots taken. 9 failed (shots 1, 2, 3, 4, 5, 6, 7, 8, 9). ${latest} failed: `;
      const tail = save ? '. Panorama could not be saved.' : '.';
      assert.ok(final.startsWith(head), final);
      assert.ok(final.endsWith('…' + tail), final);
      const shown = final.slice(head.length, -tail.length - 1);
      assert.ok(shown.length > 0 && second.startsWith(shown), final);
      assert.equal(final.length, 160);
      assert.equal(await page.locator('#status').textContent(), final);
    },
    30_000,
  ]),
  ...['during', 'after'].map((when) => [
    `Q1426: a thumbnail decoded after an infrared poll (${when} the next trip) keeps its own frame's flag`,
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : 20)),
        aimPan: 0,
        isolate: 'ir-poll',
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.waitForFunction(() =>
        localStorage.getItem('gm-shotpics:' + location.origin + '/A:slot:1'),
      );
      const old = (await storedPics(page))[1].u;
      await colorSnapshots(page, 'red');
      await holdDecodes(page, true, { profiledOnly: true });
      await page.evaluate(() => (globalThis.probe.holdTravel = true));
      await page.locator('#keyAll').press('a');
      await page.waitForFunction(
        () => globalThis.probe.resumeTravel && globalThis.probe.heldDecodes,
      );
      const cell = page.locator('#grid [data-cell="1"]');
      assert.equal(await stageColor(page, '#grid .fresh img'), 'red');
      assert.equal(
        await cell.evaluate((b) => b.classList.contains('ir')),
        false,
      );
      await page.keyboard.press('o');
      await page.locator('.sphereview').waitFor();
      const finishTrip = async () => {
        await page.evaluate(() => {
          globalThis.probe.holdTravel = false;
          globalThis.probe.resumeTravel();
        });
        await page.waitForFunction(
          () =>
            document.getElementById('pose').textContent ===
            'Pan +20 · Tilt 0 (estimated)',
        );
      };
      if (when === 'after') await finishTrip();
      // The next status poll reports infrared while the thumbnail decodes.
      await page.evaluate(() => {
        globalThis.probe.statusBody = JSON.stringify({
          night: 'auto',
          inNightVision: true,
        });
      });
      await page.evaluate(() => globalThis.testPollIR());
      await page.waitForFunction(() => globalThis.testIR());
      await page.evaluate(async () => {
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
      });
      await page.waitForFunction(
        (old) =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ) || '{}',
          )[1]?.u !== old,
        old,
      );
      assert.equal((await shotPicRecords(page)).A[1], 'red');
      assert.equal((await storedPics(page))[1].ir, false);
      if (when === 'during') await finishTrip();
    },
    30_000,
  ]),
  ...[
    ['excluded once it settles', -100],
    ['reachable only once it settles', 110],
  ].map(([name, shotPan]) => [
    `Q1439: All shots classifies its stops against the limits a held nudge leaves (${name})`,
    async (page) => {
      // At the +100 end of a -100..+100 range, a +10 nudge shifts the
      // measured range to -90..+110 when its reply arrives.
      await surveyApp(page, {
        shots: nineShots(shotPan),
        aimPan: 100,
        panLimit: 100,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await colorSnapshots(page, 'red');
      await page.evaluate(() => (globalThis.probe.holdMove = true));
      await nudgeRight(page);
      await page.waitForFunction(() => globalThis.probe.resumeMove);
      await page.locator('#keyAll').press('a');
      await statusIs(page, /^All shots: waiting for the previous move\.$/);
      await page.evaluate(() => {
        globalThis.probe.holdMove = false;
        globalThis.probe.resumeMove();
      });
      await page.waitForFunction(
        () =>
          document.getElementById('pose').textContent ===
          'Pan +110 · Tilt 0 (estimated)',
      );
      const final = shotPan < 0 ? /^No shots taken/ : /^All shots taken/;
      for (let i = 0; i < 40; i++) {
        if (final.test(await page.locator('#status').textContent())) break;
        await page.clock.runFor(250);
      }
      // Every shot is either beyond the settled range or already in view:
      // nothing may travel.
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.travelRequests),
        [],
      );
      const status = await page.locator('#status').textContent();
      if (shotPan < 0) {
        assert.equal(
          status,
          'No shots taken. 9 failed (shots 1, 2, 3, 4, 5, 6, 7, 8, 9): the shot is beyond the measured limits.',
        );
        assert.equal(await page.locator('#grid .fresh').count(), 0);
        assert.ok(
          !(await page.evaluate(() => globalThis.probe.snapshotUrls)).includes(
            'profiled',
          ),
        );
      } else {
        assert.equal(status, 'All shots taken. Press one to go there.');
        assert.equal(await page.locator('#grid .fresh').count(), 9);
        await page.waitForFunction(() => {
          const now = JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ) || '{}',
          );
          return [1, 2, 3, 4, 5, 6, 7, 8, 9].every((n) => now[n]?.u);
        });
        const records = (await shotPicRecords(page)).A;
        for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9])
          assert.equal(records[n], 'red', `slot ${n} pictured at +110`);
      }
    },
    30_000,
  ]),
  ...['held picture', 'travel pacing', 'expanded range'].map((when) => [
    `${when === 'expanded range' ? 'Q1467' : 'Q1451'}: All shots honors a conflicting shared range during ${when}`,
    async (page) => {
      const start = {
        pan: 90,
        tilt: 0,
        panMin: -100,
        panMax: 100,
        tiltMin: -20,
        tiltMax: 20,
      };
      await withAimBridge(
        page,
        start,
        async (client, attach, read, replace) => {
          await page.evaluate(
            (s) => (globalThis.probe.shots = s),
            nineShots((n) =>
              n === 1 ? 100 : when === 'expanded range' ? 110 : -100,
            ),
          );
          await client.connect();
          await settleFirstSnapshot(page);
          await statusIs(page, /^Fresh frame/);
          client.holdMove = true;
          const held = new Promise((resolve) => (client.held = resolve));
          await nudgeRight(page);
          await held;
          await page.locator('#keyAll').press('a');
          await statusIs(page, /waiting for the previous move/);
          await page.evaluate(() => (globalThis.probe.holdProfiled = true));
          client.holdMove = false;
          client.release();
          await page.waitForFunction(() =>
            document.getElementById('pose').textContent.startsWith('Pan +100 '),
          );
          await page.clock.runFor(700);
          await page.waitForFunction(() => globalThis.probe.resumeProfiled);
          const release = () =>
            page.evaluate(() => {
              globalThis.probe.holdProfiled = false;
              globalThis.probe.resumeProfiled();
            });
          if (when === 'travel pacing') {
            await release();
            await page.locator('#grid [data-cell="2"].now').waitFor();
          }
          const { revision, openMoves } = await read();
          assert.equal(openMoves.length, 1);
          assert.equal(
            (
              await replace({
                ...start,
                panMin: -90,
                panMax: 110,
                settle: { revision, tickets: [] },
              })
            ).status,
            200,
          );
          // Only advance to the debounced write. Observe the bounds the page
          // adopted before letting its pacing timer or its next stop run.
          await page.clock.runFor(100);
          await page.waitForFunction(
            () =>
              JSON.parse(
                localStorage.getItem('gm-aim:' + location.origin + '/A'),
              )?.limits?.panMin === -90,
          );
          assert.deepEqual(
            client.writes.map(([, status]) => status),
            [409],
          );
          // The production bridge's movement guard runs on real time.
          await new Promise((resolve) => setTimeout(resolve, 1200));
          if (when !== 'travel pacing') {
            await page.clock.runFor(800);
            await page.waitForFunction(
              () =>
                !JSON.parse(
                  localStorage.getItem('gm-aim:' + location.origin + '/A'),
                ).moves,
            );
            const shared = await read();
            assert.deepEqual(
              [shared.pan, shared.panMin, shared.panMax, shared.openMoves],
              [100, -90, 110, []],
            );
            await release();
          }
          for (let i = 0; i < 50; i++) {
            if (
              client.movements.length > 1 ||
              /shots taken/i.test(await page.locator('#status').textContent())
            )
              break;
            await page.clock.runFor(100);
          }
          if (when === 'expanded range') {
            for (let i = 0; i < 60; i++) {
              if (
                /^All shots taken/.test(
                  await page.locator('#status').textContent(),
                )
              )
                break;
              await page.clock.runFor(100);
            }
            assert.deepEqual(
              client.movements,
              [
                ['/api/move', 200],
                ['/api/travel', 200],
              ],
              `latest shared range includes all nine slots; fresh=${await page.locator('#grid .fresh').count()}`,
            );
            await statusIs(page, /^All shots taken/);
            assert.equal(await page.locator('#grid .fresh').count(), 9);
            await settleShotPics(page);
            assert.equal(Object.keys(await storedPics(page)).length, 9);
            assert.equal((await read()).panMax, 110);
            return;
          }
          assert.deepEqual(
            client.movements,
            [['/api/move', 200]],
            `shared pan ${(await read()).pan} after route dispatch`,
          );
          await statusIs(
            page,
            /^Only 1 of 9 shots taken\. 8 failed \(shots 2, 3, 4, 5, 6, 7, 8, 9\): the shot is beyond the measured limits\./,
          );
          await page.clock.runFor(800);
          await page.waitForFunction(
            () =>
              !JSON.parse(
                localStorage.getItem('gm-aim:' + location.origin + '/A'),
              ).moves,
          );
          assert.equal((await read()).pan, 100);
          assert.deepEqual(
            client.writes.map(([, status]) => status),
            [409, 200],
          );
          assert.equal(await page.locator('#grid .fresh').count(), 1);
        },
      );
    },
    30_000,
  ]),
  ...[
    ['Q1452', 'Stop before the first All shots'],
    ['Q1452', 'reload before the startup frame'],
    ['Q1453', 'Snapshot before the measuring frame'],
  ].map(([issue, when]) => [
    `${issue}: an unmeasured strip step fences ${when}`,
    async (page) => {
      await withAimBridge(
        page,
        { pan: 0, tilt: 0 },
        async (client, attach, read) => {
          let motor = 0;
          const motorFrame = () =>
            colorSnapshots(page, motor === -4 ? 'red' : 'black');
          client.moved = async ({ dx }) => {
            motor += dx;
            await motorFrame();
          };
          const configure = () =>
            page.evaluate((s) => (globalThis.probe.shots = s), nineShots(0));
          await configure();
          await client.connect();
          await settleFirstSnapshot(page);
          await statusIs(page, /^Fresh frame/);
          await page.waitForFunction(() =>
            localStorage.getItem(
              'gm-shotpics:' + location.origin + '/A:slot:9',
            ),
          );
          const old = await rawPics(page);
          const originalColors = Object.values((await shotPicRecords(page)).A);
          assert.equal(originalColors.length, 9);
          assert.ok(!originalColors.includes('red'));
          await page.clock.fastForward(3000);
          await page.locator('#keySphere').press('o');
          await page.locator('.sphereview').waitFor();
          await page.evaluate(() => globalThis.testOpenStrips());
          client.holdMove = true;
          const held = new Promise((resolve) => (client.held = resolve));
          await page
            .getByRole('button', { name: /Start the strip scan/ })
            .evaluate((b) => b.click());
          for (let i = 0; i < 60 && !client.movements.length; i++) {
            await page.clock.fastForward(250);
            await page.waitForTimeout(20); // allow native decode and the bridge reply
          }
          await held;
          const profiled = () =>
            page.evaluate(
              () =>
                globalThis.probe.snapshotUrls.filter((s) => s === 'profiled')
                  .length,
            );
          const before = await profiled();
          assert.equal(before, 4);
          assert.equal(motor, -4);
          if (when.startsWith('Stop'))
            await page
              .getByRole('button', { name: 'Stop the strip scan' })
              .evaluate((b) => b.click());
          client.holdMove = false;
          client.release();
          await aimReady(page);
          if (when.startsWith('Stop')) {
            await page.clock.fastForward(3000);
            await statusIs(page, /^Strip scan stopped/);
            await page.locator('#keyAll').press('a');
            await page.clock.fastForward(1500);
            await page.waitForFunction(() =>
              /^(All shots stopped|All shots taken)/.test(
                document.getElementById('status').textContent,
              ),
            );
          } else if (when.startsWith('reload')) {
            assert.deepEqual((await read()).openMoves, [1]);
            const again = await attach(page);
            await configure();
            await motorFrame();
            await again.connect();
            await settleFirstSnapshot(page);
            await page.clock.runFor(1200);
            await statusIs(page, /^Fresh frame/);
            assert.deepEqual(again.movements, []);
          } else {
            await page.locator('#shot').evaluate((b) => b.click());
            await statusIs(page, /Snapshot taken/);
            assert.equal(await profiled(), before);
          }
          await page.evaluate(() => globalThis.testStripPicWrite);
          await settleShotPics(page);
          const colors = Object.values((await shotPicRecords(page)).A);
          const result = {
            fresh: await page.locator('#grid .fresh').count(),
            colors: [...new Set(colors)],
            poses: [
              ...new Set(
                Object.values(await storedPics(page)).map((p) => p.pose),
              ),
            ],
          };
          assert.deepEqual(result, {
            fresh: 0,
            colors: [...new Set(originalColors)],
            poses: ['0,0,'],
          });
          assert.equal(await rawPics(page), old);
          assert.deepEqual(client.movements, [['/api/move', 200]]);
          if (when.startsWith('Stop')) {
            await statusIs(page, /^All shots stopped\. A Strip scan step/);
            assert.equal(await profiled(), before);
          } else assert.equal(await stageColor(page), 'red');
          if (issue === 'Q1452')
            assert.deepEqual((await read()).openMoves, [1]);
        },
        'strip-guard',
      );
    },
    40_000,
  ]),
  [
    'Q1440: a held Strip scan step keeps All shots from picturing or saving a stop',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(0),
        aimPan: 0,
        isolate: 'strip',
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.waitForFunction(() =>
        localStorage.getItem('gm-shotpics:' + location.origin + '/A:slot:9'),
      );
      await settleShotPics(page);
      const old = await rawPics(page);
      await page.keyboard.press('o');
      await page.locator('.sphereview').waitFor();
      await page.evaluate(async () => {
        globalThis.probe.holdMove = true;
        await globalThis.testOpenStrips();
      });
      await page.getByRole('button', { name: /Start the strip scan/ }).click();
      await page.waitForFunction(() => globalThis.probe.resumeMove, null, {
        timeout: 20_000,
      });
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.moveRequests.map(([, b]) => [b.dx, b.dy]),
        ),
        [[-4, 0]],
      );
      await colorSnapshots(page, 'red');
      const profiled = () =>
        page.evaluate(
          () =>
            globalThis.probe.snapshotUrls.filter((s) => s === 'profiled')
              .length,
        );
      const before = await profiled();
      // Stop real time while the reply is held: the page's 5 s move-reply
      // timeout would otherwise end the hold, and the fixture's
      // reconciliation would report a move that never reached the camera.
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 500));
      await page.locator('#keyAll').press('a');
      await statusIs(page, /^All shots: waiting for the previous move\.$/);
      await page.clock.runFor(2000);
      assert.equal(
        await page.locator('#grid .fresh').count(),
        0,
        'no fresh cell while the step is out',
      );
      assert.equal(
        await profiled(),
        before,
        'no picture while the step is out',
      );
      assert.equal(await rawPics(page), old);
      assert.equal(
        await page.locator('#status').textContent(),
        'All shots: waiting for the previous move.',
      );
      // The reply arrives after Strip scan stopped, so no picture measured
      // the step: the survey stops instead of picturing a stop beside it.
      await page.evaluate(() => {
        globalThis.probe.holdMove = false;
        globalThis.probe.resumeMove();
      });
      // The stopped scan's next picture wait ends it; the guard follows.
      for (let i = 0; i < 40; i++) {
        const line = await page.locator('#status').textContent();
        if (/^All shots stopped\. A Strip scan step/.test(line)) break;
        await page.clock.runFor(250);
      }
      await statusIs(page, /^All shots stopped\. A Strip scan step/);
      await page.clock.runFor(3000);
      await settleShotPics(page);
      assert.equal(
        await page.locator('#grid .fresh').count(),
        0,
        'no fresh cell after the stop',
      );
      assert.equal(await profiled(), before);
      assert.equal(await rawPics(page), old);
      assert.ok(
        !Object.values((await shotPicRecords(page)).A).includes('red'),
        'no red thumbnail saved',
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.travelRequests),
        [],
      );
    },
    40_000,
  ],
  [
    'Q1441: the refresh a held nudge still owes keeps a later failed survey result',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(10),
        aimPan: 0,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const fulls = () =>
        page.evaluate(
          () =>
            globalThis.probe.snapshotUrls.filter((s) => s === 'full').length,
        );
      const fullBefore = await fulls();
      await page.evaluate(() => {
        globalThis.probe.holdMove = true;
        globalThis.probe.failProfiledFrom = 0;
      });
      await nudgeRight(page);
      await page.waitForFunction(() => globalThis.probe.resumeMove);
      await page.locator('#keyAll').press('a');
      await statusIs(page, /^All shots: waiting for the previous move\.$/);
      await colorSnapshots(page, 'red');
      await page.evaluate(() => {
        globalThis.probe.holdMove = false;
        globalThis.probe.resumeMove();
      });
      await page.waitForFunction(
        () =>
          document.getElementById('pose').textContent ===
          'Pan +10 · Tilt 0 (estimated)',
      );
      const result =
        'No shots taken. 9 failed (shots 1, 2, 3, 4, 5, 6, 7, 8, 9): failed.';
      await page.clock.runFor(700);
      await statusIs(page, /^No shots taken/);
      const status = page.locator('#status');
      assert.equal(await status.textContent(), result);
      assert.equal(await fulls(), fullBefore, 'the refresh is still owed');
      // Cross the owed refresh's deadline (1,000 ms after the reply).
      for (let i = 0; i < 40; i++) {
        if ((await lastFrameColor(page)) === 'red') break;
        await page.clock.runFor(100);
      }
      assert.equal(await fulls(), fullBefore + 1);
      assert.equal(await lastFrameColor(page), 'red', 'the frame refreshed');
      await page.clock.runFor(2000);
      assert.equal(await status.textContent(), result);
      assert.ok(await page.locator('#grid').isVisible());
      assert.ok(await page.locator('#frameNotice').isHidden());
    },
    30_000,
  ],
  ...['survey', 'snapshot'].flatMap((path) =>
    [false, true].map((from) => [
      `Q1443: a ${path} frame keeps the infrared flag it arrived with when a poll turns infrared ${from ? 'off' : 'on'} during its decode`,
      async (page) => {
        await surveyApp(page, {
          shots: nineShots(0),
          aimPan: 0,
          isolate: 'ir-poll',
        });
        await settleFirstSnapshot(page);
        await statusIs(page, /^Fresh frame/);
        await page.waitForFunction(() =>
          localStorage.getItem('gm-shotpics:' + location.origin + '/A:slot:1'),
        );
        await settleShotPics(page);
        const old = (await storedPics(page))[1].u;
        const poll = async (on) => {
          await page.evaluate((on) => {
            globalThis.probe.statusBody = JSON.stringify({
              night: 'auto',
              inNightVision: on,
            });
            return globalThis.testPollIR();
          }, on);
          await page.waitForFunction((on) => globalThis.testIR() === on, on);
        };
        if (from) await poll(true);
        await colorSnapshots(page, 'red');
        // Hold the first decode: the one that validates the received bytes.
        await holdDecodes(page, false, { profiledOnly: path === 'survey' });
        if (path === 'survey') await page.locator('#keyAll').press('a');
        else await page.locator('#shot').click();
        await page.waitForFunction(() => globalThis.probe.heldDecodes >= 1);
        await poll(!from);
        await page.evaluate(async () => {
          globalThis.probe.restoreDecodes();
          globalThis.probe.releaseDecodes();
          await Promise.all(globalThis.probe.decodes);
        });
        await page.waitForFunction(
          (old) =>
            JSON.parse(
              globalThis.testStoredPictures(
                'gm-shotpics:' + location.origin + '/A',
              ) || '{}',
            )[1]?.u !== old,
          old,
        );
        await settleShotPics(page);
        assert.equal((await shotPicRecords(page)).A[1], 'red');
        const pics = await storedPics(page);
        for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9])
          assert.equal(pics[n].ir, from, `slot ${n} keeps the received flag`);
        if (path === 'survey') {
          await statusIs(page, /^All shots taken/);
          assert.deepEqual(
            await page
              .locator('#grid [data-cell]')
              .evaluateAll((cells) =>
                cells.map(
                  (b) =>
                    b.classList.contains('fresh') && b.classList.contains('ir'),
                ),
              ),
            Array(9).fill(from),
          );
        }
      },
      30_000,
    ]),
  ),
  [
    'Q1454: a refresh whose timer expires during a held survey picture runs once the grid closes',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(10),
        aimPan: 0,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const startup = await lastFrameColor(page);
      assert.notEqual(startup, 'red');
      const trace = () => page.evaluate(() => globalThis.probe.snapshotUrls);
      const before = (await trace()).length;
      await page.evaluate(() => (globalThis.probe.holdMove = true));
      await nudgeRight(page);
      await page.waitForFunction(() => globalThis.probe.resumeMove);
      await page.locator('#keyAll').press('a');
      await statusIs(page, /^All shots: waiting for the previous move\.$/);
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = true;
        globalThis.probe.holdMove = false;
        globalThis.probe.resumeMove();
      });
      await page.waitForFunction(
        () =>
          document.getElementById('pose').textContent ===
          'Pan +10 · Tilt 0 (estimated)',
      );
      await page.clock.runFor(700);
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      // The owed refresh's deadline (1,000 ms after the reply) passes while
      // the survey's one picture is still out.
      await page.clock.runFor(400);
      assert.deepEqual((await trace()).slice(before), ['profiled']);
      await colorSnapshots(page, 'red');
      await page.evaluate(() => {
        globalThis.probe.failProfiledFrom = 0;
        globalThis.probe.holdProfiled = false;
        globalThis.probe.resumeProfiled();
      });
      const result =
        'No shots taken. 9 failed (shots 1, 2, 3, 4, 5, 6, 7, 8, 9): failed.';
      await statusIs(page, /^No shots taken/);
      assert.equal(await page.locator('#status').textContent(), result);
      await page.evaluate(() => document.getElementById('gridClose').click());
      await statusIs(page, /^Grid closed\.$/);
      for (let i = 0; i < 60; i++) {
        if ((await lastFrameColor(page)) === 'red') break;
        await page.clock.runFor(100);
      }
      assert.deepEqual((await trace()).slice(before), ['profiled', 'full']);
      assert.equal(await lastFrameColor(page), 'red', 'the frame refreshed');
      assert.equal(await stageColor(page), 'red');
      await page.clock.runFor(2000);
      // The line that followed the survey keeps the status; nothing failed.
      assert.equal(await page.locator('#status').textContent(), 'Grid closed.');
      assert.ok(await page.locator('#frameNotice').isHidden());
      assert.deepEqual((await trace()).slice(before), ['profiled', 'full']);
    },
    30_000,
  ],
  [
    'Q1458: the refresh a held nudge owes keeps a newer line chosen after the failed survey',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(10),
        aimPan: 0,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const trace = () => page.evaluate(() => globalThis.probe.snapshotUrls);
      const before = (await trace()).length;
      await page.evaluate(() => {
        globalThis.probe.holdMove = true;
        globalThis.probe.failProfiledFrom = 0;
      });
      await nudgeRight(page);
      await page.waitForFunction(() => globalThis.probe.resumeMove);
      await page.locator('#keyAll').press('a');
      await statusIs(page, /^All shots: waiting for the previous move\.$/);
      await colorSnapshots(page, 'red');
      await page.evaluate(() => {
        globalThis.probe.holdMove = false;
        globalThis.probe.resumeMove();
      });
      await page.waitForFunction(
        () =>
          document.getElementById('pose').textContent ===
          'Pan +10 · Tilt 0 (estimated)',
      );
      await page.clock.runFor(700);
      await statusIs(page, /^No shots taken/);
      assert.deepEqual((await trace()).slice(before), ['profiled']);
      // A newer line from the person replaces the survey result.
      await chooseFineAim(page);
      const line = 'Aim speed: fine (4 a step).';
      for (let i = 0; i < 40; i++) {
        if ((await lastFrameColor(page)) === 'red') break;
        await page.clock.runFor(100);
      }
      assert.deepEqual((await trace()).slice(before), ['profiled', 'full']);
      assert.equal(await lastFrameColor(page), 'red', 'the frame refreshed');
      await page.clock.runFor(2000);
      assert.equal(await page.locator('#status').textContent(), line);
      assert.ok(await page.locator('#frameNotice').isHidden());
    },
    30_000,
  ],
  [
    'Q1458: a failed refresh a held nudge owes reports in the frame notice, not over a newer line',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(10),
        aimPan: 0,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.evaluate(() => {
        globalThis.probe.holdMove = true;
        globalThis.probe.failProfiledFrom = 0;
      });
      await nudgeRight(page);
      await page.waitForFunction(() => globalThis.probe.resumeMove);
      await page.locator('#keyAll').press('a');
      await statusIs(page, /^All shots: waiting for the previous move\.$/);
      await page.evaluate(() => {
        globalThis.probe.holdMove = false;
        globalThis.probe.resumeMove();
      });
      await page.waitForFunction(
        () =>
          document.getElementById('pose').textContent ===
          'Pan +10 · Tilt 0 (estimated)',
      );
      await page.clock.runFor(700);
      await statusIs(page, /^No shots taken/);
      await chooseFineAim(page);
      await page.evaluate(() => (globalThis.probe.failSnapshot = true));
      await page.clock.runFor(600);
      await page
        .locator('#frameNotice')
        .waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(
        await page.locator('#frameNotice').textContent(),
        'Frame refresh failed: failed.',
      );
      assert.equal(
        await page.locator('#status').textContent(),
        'Aim speed: fine (4 a step).',
      );
    },
    30_000,
  ],
  ...[
    ['cancellation', false],
    ['its deadline', true],
  ].map(([name, deadline]) => [
    `Q1455: a stalled Strip scan picture decode ends at ${name} while the decode is still held`,
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(0),
        aimPan: 0,
        isolate: 'strip',
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await settleShotPics(page);
      const old = await rawPics(page);
      await page.keyboard.press('o');
      await page.locator('.sphereview').waitFor();
      await page.evaluate(async () => {
        globalThis.probe.holdMove = true;
        await globalThis.testOpenStrips();
      });
      await page.getByRole('button', { name: /Start the strip scan/ }).click();
      await page.waitForFunction(() => globalThis.probe.resumeMove, null, {
        timeout: 20_000,
      });
      // Acknowledge the first step; the next picture's decode never ends.
      await holdDecodes(page, false, { profiledOnly: true });
      await page.evaluate(() => {
        globalThis.probe.holdMove = false;
        globalThis.probe.resumeMove();
      });
      await page.waitForFunction(
        () => globalThis.probe.heldDecodes >= 1,
        null,
        {
          timeout: 20_000,
        },
      );
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 500));
      const profiled = () =>
        page.evaluate(
          () =>
            globalThis.probe.snapshotUrls.filter((s) => s === 'profiled')
              .length,
        );
      if (deadline) {
        // Each attempt is bounded; four stalled attempts end the scan.
        const status = page.locator('#status');
        // Jump over each deadline: the open Sphere draws every frame of a
        // stepped clock, which makes runFor slow here.
        for (let i = 0; i < 40; i++) {
          if (/^Strip scan failed/.test(await status.textContent())) break;
          await page.clock.fastForward(2000);
          await page.clock.runFor(50);
        }
        assert.equal(
          await status.textContent(),
          'Strip scan failed: the picture did not decode in time Partial coverage.',
        );
        assert.equal(
          await page.evaluate(() => globalThis.probe.heldDecodes),
          4,
        );
        assert.deepEqual(
          await page.evaluate(() =>
            globalThis.probe.moveRequests.map(([, b]) => [b.dx, b.dy]),
          ),
          [[-4, 0]],
        );
        await page.evaluate(async () => {
          globalThis.probe.restoreDecodes();
          globalThis.probe.releaseDecodes();
          await Promise.all(globalThis.probe.decodes);
        });
        assert.deepEqual(
          await page.evaluate(() =>
            globalThis.probe.decodedBitmaps.map((b) => [b.width, b.height]),
          ),
          Array.from({ length: 4 }, () => [0, 0]),
        );
        return;
      }
      const before = await profiled();
      await page.locator('#keyAll').press('a');
      const stop = /^All shots stopped\. A Strip scan step ended unmeasured/;
      for (let i = 0; i < 40; i++) {
        if (stop.test(await page.locator('#status').textContent())) break;
        await page.clock.runFor(250);
      }
      // The decode is still held: cancellation alone ended the wait.
      assert.equal(await page.evaluate(() => globalThis.probe.heldDecodes), 1);
      await statusIs(page, stop);
      assert.equal(await page.locator('#grid .fresh').count(), 0);
      assert.equal(await profiled(), before, 'no further picture');
      // A bitmap that arrives late is closed unused.
      await page.evaluate(async () => {
        globalThis.probe.restoreDecodes();
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
      });
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.decodedBitmaps.map((b) => [b.width, b.height]),
        ),
        [[0, 0]],
      );
      await page.clock.runFor(3000);
      await settleShotPics(page);
      assert.equal(await page.locator('#grid .fresh').count(), 0);
      assert.equal(await rawPics(page), old);
      await statusIs(page, stop);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.moveRequests.map(([, b]) => [b.dx, b.dy]),
        ),
        [[-4, 0]],
      );
    },
    60_000,
  ]),
  [
    "Q1456: a canceled Strip scan leaves the replacement survey's failure on the status line",
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(0),
        aimPan: 0,
        isolate: 'strip',
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.keyboard.press('o');
      await page.locator('.sphereview').waitFor();
      await page.evaluate(() => globalThis.testOpenStrips());
      await page.getByRole('button', { name: /Start the strip scan/ }).click();
      await statusIs(page, /^Looking for the left wall\.$/);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 400));
      await page.evaluate(() => (globalThis.probe.failProfiledFrom = 0));
      const result =
        'No shots taken. 9 failed (shots 1, 2, 3, 4, 5, 6, 7, 8, 9): failed.';
      await page.locator('#keyAll').press('a');
      for (let i = 0; i < 40; i++) {
        if ((await page.locator('#status').textContent()) === result) break;
        await page.clock.runFor(100);
      }
      assert.equal(await page.locator('#status').textContent(), result);
      // The scan's own wait ends after the survey: it notes its stop in its
      // panel and leaves the survey's line alone.
      await page.clock.runFor(1800);
      await page.waitForFunction(
        () =>
          document.querySelector('.stripnote').textContent ===
          'Strip scan stopped. Partial coverage.',
      );
      assert.equal(await page.locator('#status').textContent(), result);
      assert.ok(await page.locator('#grid').isVisible());
      assert.equal(
        await page.evaluate(() => (globalThis.probe.moveRequests ?? []).length),
        0,
      );
    },
    40_000,
  ],
  [
    'Q1457: a step confirmed still at the left wall is settled before the first row starts',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(0),
        aimPan: 0,
        isolate: 'strip',
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.keyboard.press('o');
      await page.locator('.sphereview').waitFor();
      await texturedSnapshots(page);
      // Hold the first row's baseline read: the third profiled read after
      // the third (still) step. The step before it already has its two
      // settled, matching pictures.
      await page.evaluate(async () => {
        const probe = globalThis.probe;
        const fetch = window.fetch;
        let afterThird = 0;
        window.fetch = async (url, options) => {
          if (
            /\/api\/snapshot\.jpg\?profile=/.test(url) &&
            (probe.moveRequests ?? []).length === 3 &&
            ++afterThird === 3
          ) {
            probe.rowReadHeld = true;
            await new Promise((resolve) => (probe.releaseRowRead = resolve));
          }
          return fetch(url, options);
        };
        await globalThis.testOpenStrips();
      });
      await page.getByRole('button', { name: /Start the strip scan/ }).click();
      await page.waitForFunction(() => globalThis.probe.rowReadHeld, null, {
        timeout: 40_000,
      });
      const moves = () =>
        page.evaluate(() =>
          globalThis.probe.moveRequests.map(([, b]) => [b.dx, b.dy]),
        );
      assert.deepEqual(await moves(), [
        [-4, 0],
        [-4, 0],
        [-4, 0],
      ]);
      await page.locator('#keyAll').press('a');
      await page.evaluate(() => globalThis.probe.releaseRowRead());
      const status = page.locator('#status');
      for (let i = 0; i < 100; i++) {
        if (/^All shots taken/.test(await status.textContent())) break;
        await page.waitForTimeout(100);
      }
      assert.equal(
        await status.textContent(),
        'All shots taken. Press one to go there.',
      );
      assert.equal(await page.locator('#grid .fresh').count(), 9);
      assert.deepEqual(await moves(), [
        [-4, 0],
        [-4, 0],
        [-4, 0],
      ]);
    },
    60_000,
  ],
  ...[false, true].map((from) => [
    `Q1459: the displayed still keeps its own infrared tint when a poll turns infrared ${from ? 'off' : 'on'} during its decode`,
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(0),
        aimPan: 0,
        isolate: 'ir-poll',
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const poll = async (on) => {
        await page.evaluate((on) => {
          globalThis.probe.statusBody = JSON.stringify({
            night: 'auto',
            inNightVision: on,
          });
          return globalThis.testPollIR();
        }, on);
        await page.waitForFunction((on) => globalThis.testIR() === on, on);
      };
      if (from) await poll(true);
      await colorSnapshots(page, 'rgb(128, 128, 128)');
      await holdDecodes(page);
      await page.locator('#shot').click();
      await page.waitForFunction(() => globalThis.probe.heldDecodes >= 1);
      await poll(!from);
      await page.evaluate(async () => {
        globalThis.probe.restoreDecodes();
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
      });
      await statusIs(page, /^Hold that frame\. Snapshot taken\.$/);
      const tinted = ([r, g, b]) => r - g > 60 && r - b > 60;
      // The stage's own overlays darken the still; untinted stays neutral.
      const gray = ([r, g, b]) =>
        Math.max(r, g, b) - Math.min(r, g, b) <= 6 && r > 20;
      const check = async (why) => {
        const pixel = await stagePixel(page);
        assert.ok(from ? tinted(pixel) : gray(pixel), `${why}: ${pixel}`);
        assert.equal(
          await page
            .locator('#stage')
            .evaluate((el) => el.classList.contains('ir')),
          from,
        );
      };
      await check('after the decode');
      await page.waitForFunction(() =>
        localStorage.getItem('lastFrame')?.includes('"ir":'),
      );
      assert.equal(
        await page.evaluate(
          () => JSON.parse(localStorage.getItem('lastFrame')).ir,
        ),
        from,
      );
      assert.equal(await lastFrameColor(page), '128,128,128');
      // A later poll the other way still does not retint this still.
      await poll(from);
      await poll(!from);
      await check('after another poll');
    },
    30_000,
  ]),
  ...[false, true].map((failed) => [
    `Q1406: Sphere keeps a completed survey result during the final save after a ${failed ? 'failed' : 'successful'} last stop`,
    async (page) => {
      await surveyApp(page, {
        calibrated: true,
        shots: nineShots((n) => (failed && n > 1 ? 10 : 0)),
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.evaluate((failed) => {
        if (failed) globalThis.probe.failProfiledFrom = 1;
        const encode = HTMLCanvasElement.prototype.toBlob;
        HTMLCanvasElement.prototype.toBlob = function (...args) {
          const lastLine = document.getElementById('status').textContent;
          if (
            this.width !== 2048 ||
            !(failed
              ? lastLine.startsWith('Lost the angle. Shots 2,')
              : lastLine === 'All shots: 1 of 1.')
          )
            return encode.apply(this, args);
          HTMLCanvasElement.prototype.toBlob = encode;
          globalThis.probe.releasePanorama = () => encode.apply(this, args);
        };
      }, failed);
      await page.locator('#keyAll').press('a');
      await page.waitForFunction(() => globalThis.probe.releasePanorama);
      assert.equal(await page.locator('#grid .fresh').count(), failed ? 1 : 9);
      const result = failed
        ? 'Only 1 of 9 shots taken. 8 failed (shots 2, 3, 4, 5, 6, 7, 8, 9): failed.'
        : 'All shots taken. Press one to go there.';
      await page.keyboard.press('o');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      assert.ok(await page.locator('#grid').isHidden());
      assert.equal(await page.locator('#status').textContent(), result);
      await page.evaluate(() => globalThis.probe.releasePanorama());
      await savedSphere(page, 'A');
      await page.keyboard.press('Escape');
      await panorama.waitFor({ state: 'detached' });
      assert.equal(await page.locator('#status').textContent(), result);
    },
    30_000,
  ]),
  [
    'Q1407: a later successful stop keeps the earlier failure in the cancellation summary',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => Math.min(n - 1, 2) * 20),
        aimPan: 0,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.evaluate(() => {
        globalThis.probe.snapshotResponse = Response.json(
          { error: 'sensor unavailable' },
          { status: 503 },
        );
        globalThis.probe.holdTravel = true;
      });
      await page.locator('#keyAll').press('a');
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      await statusIs(
        page,
        /^Lost the angle\. Shot 1 failed: sensor unavailable\.$/,
      );
      await page.evaluate(() => {
        delete globalThis.probe.snapshotResponse;
        globalThis.probe.resumeTravel();
      });
      await page.waitForFunction(
        () => globalThis.probe.travelRequests.length === 2,
      );
      await statusIs(page, /^All shots: 2 of 3\.$/);
      assert.equal(await page.locator('#grid .fresh').count(), 1);
      await page.keyboard.press('o');
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      await page.evaluate(() => {
        globalThis.probe.holdTravel = false;
        globalThis.probe.resumeTravel();
      });
      await page.clock.fastForward(5000);
      await page.keyboard.press('Escape');
      await panorama.waitFor({ state: 'detached' });
      assert.equal(
        await page.locator('#status').textContent(),
        'All shots stopped. Shot 1 failed: sensor unavailable.',
      );
    },
    30_000,
  ],
  [
    "Q1386/Q1397: an interrupted preview leaves a shot's newer steps moving",
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      // Shot 2 is one step away: pressing it steps there (no trip).
      await surveyApp(page, {
        shots: nineShots((n) => (n === 2 ? 10 : 0)),
        aimPan: 0,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.evaluate(() => {
        const m = document.getElementById('model');
        m.addEventListener(
          'pointerdown',
          (e) => (globalThis.modelPointer = e.pointerId),
          { capture: true },
        );
      });
      const box = await page.locator('#model').boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      // Freeze time so the shot's steps stay moving (their arrival wait)
      // until the preview has ended.
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 30, y);
      await page.locator('body').evaluate((body) => {
        body.tabIndex = -1;
        body.focus();
      });
      // The shot claims the camera while the preview is still held.
      await page.keyboard.press('2');
      await page.waitForFunction(
        () =>
          document.getElementById('pose').textContent ===
          'Pan +10 · Tilt 0 (estimated, moving)',
      );
      // Then the held preview ends without a release.
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            const m = document.getElementById('model');
            m.addEventListener('lostpointercapture', () => resolve(), {
              once: true,
            });
            m.releasePointerCapture(globalThis.modelPointer);
          }),
      );
      assert.equal(
        await page.locator('#pose').textContent(),
        'Pan +10 · Tilt 0 (estimated, moving)',
      );
      await page.clock.resume();
      await page.mouse.up();
      await page.clock.runFor(5000);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.moveRequests.map(([, { dx, dy }]) => [dx, dy]),
        ),
        [[10, 0]],
      );
      assert.equal(
        await page.locator('#pose').textContent(),
        'Pan +10 · Tilt 0 (estimated)',
      );
    },
    30_000,
  ],
  [
    'Q1386/Q1397: a preview whose capture never took effect does not swallow the next press',
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      // Release the capture in the same press, before it takes effect: no
      // lostpointercapture follows.
      await page.evaluate(() => {
        const m = document.getElementById('model');
        m.addEventListener(
          'pointerdown',
          (e) => m.releasePointerCapture(e.pointerId),
          { once: true },
        );
      });
      const box = await page.locator('#model').boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      const off = { x: box.x + box.width / 2, y: box.y - 10 };
      assert.equal(
        await page.evaluate(
          ({ x, y }) => !!document.elementFromPoint(x, y)?.closest('#model'),
          off,
        ),
        false,
      );
      await page.mouse.move(x, y);
      await page.mouse.down();
      // Released off the model: the model sees no move and no release.
      await page.mouse.move(off.x, off.y);
      await page.mouse.up();
      // The next press comes straight down on the model, as a touch does.
      const session = await page.context().newCDPSession(page);
      const touch = (type, touchPoints) =>
        session.send('Input.dispatchTouchEvent', { type, touchPoints });
      await touch('touchStart', [{ x, y, id: 1 }]);
      await touch('touchMove', [{ x: x + 16, y, id: 1 }]);
      await touch('touchMove', [{ x: x + 31, y, id: 1 }]);
      await touch('touchEnd', []);
      await page.clock.runFor(5000);
      assert.deepEqual(
        await page.evaluate(() =>
          (globalThis.probe.moveRequests ?? []).map(([, { dx, dy }]) => [
            dx,
            dy,
          ]),
        ),
        [[10, 0]],
      );
    },
    30_000,
  ],
  ...['Sphere', 'lost capture'].map((how) => [
    `Q1382/Q1386/Q1430: a second drag ended by ${how} leaves a settled pose that a stationary click keeps`,
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      // Q1437: the Sphere variant renders the real scene, so the model's
      // moving color is observed as well as the pose text.
      const withScene = how === 'Sphere';
      await surveyApp(page, { shots: nineShots(0), aimPan: 0, withScene });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      if (withScene)
        await page.waitForFunction(() => !!globalThis.gjSceneMoving);
      const sceneMoving = () =>
        withScene
          ? page.evaluate(() => globalThis.gjSceneMoving())
          : Promise.resolve(null);
      assert.equal(await sceneMoving(), withScene ? false : null);
      const moves = () => page.evaluate(() => globalThis.probe.moves);
      const start = await moves();
      const box = await page.locator('#model').boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      await page.evaluate(() => {
        const m = document.getElementById('model');
        m.addEventListener(
          'pointerdown',
          (e) => (globalThis.modelPointer = e.pointerId),
          { capture: true },
        );
      });
      // Freeze time so the second press lands between steps one and two.
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 45, y);
      await page.mouse.move(x + 90, y);
      await page.mouse.up();
      await page.waitForFunction(
        () =>
          document.getElementById('pose').textContent ===
          'Pan +10 · Tilt 0 (estimated, moving)',
      );
      assert.equal(await moves(), start + 1);
      assert.equal(await sceneMoving(), withScene ? true : null);
      // Observe the ball's own draw callback, only in this window. 80 ms
      // allows a render while the next camera step is still pending.
      const drawsInWindow = async () => {
        await page.evaluate(() => (globalThis.gjModelDraws = []));
        await page.clock.runFor(80);
        return page.evaluate(() => {
          const colors = globalThis.gjModelDraws;
          delete globalThis.gjModelDraws;
          return colors;
        });
      };
      if (withScene)
        assert.ok(
          (await drawsInWindow()).includes(0xffb000),
          'amber draw between steps',
        );
      // Press the model again, before the second step goes out.
      await page.mouse.move(x, y);
      await page.mouse.down();
      assert.ok(
        await page.evaluate(() =>
          document
            .getElementById('model')
            .hasPointerCapture(globalThis.modelPointer),
        ),
      );
      await page.clock.resume();
      if (how === 'Sphere') {
        await page.keyboard.press('o');
        const panorama = page.getByRole('application', {
          name: /photo sphere/i,
        });
        await panorama.waitFor();
        assert.equal(
          await page.locator('#pose').textContent(),
          'Pan +10 · Tilt 0 (estimated)',
          'Sphere settled the pose before pointer release',
        );
        assert.equal(await sceneMoving(), false, 'Sphere settled the color');
        await page.mouse.up();
        await page.clock.fastForward(9000);
        await page.keyboard.press('Escape');
        await panorama.waitFor({ state: 'detached' });
        assert.ok(
          (await drawsInWindow()).includes(0x19e3ff),
          'cyan draw after Escape',
        );
      } else {
        await page.evaluate(() =>
          document
            .getElementById('model')
            .releasePointerCapture(globalThis.modelPointer),
        );
        await page.mouse.move(x + 30, y);
        await page.mouse.up();
        await page.clock.runFor(4500);
      }
      assert.equal(await moves(), start + 1);
      assert.equal(
        await page.locator('#pose').textContent(),
        'Pan +10 · Tilt 0 (estimated)',
      );
      // The model's color settled with the label, before the stationary
      // click below could clear it.
      assert.equal(await sceneMoving(), withScene ? false : null);
      // A stationary click aims at the real pose: nothing to send. Q1434:
      // click through an actionable locator and require that the model
      // itself received the press and release. The down listener runs after
      // the app handler, while the mouse is still pressed.
      await page.evaluate(() => {
        const m = document.getElementById('model');
        globalThis.modelClicks = [];
        m.addEventListener('pointerdown', (e) =>
          globalThis.modelClicks.push([
            e.type,
            e.pointerType,
            m.hasPointerCapture(e.pointerId),
          ]),
        );
        m.addEventListener('pointerup', (e) =>
          globalThis.modelClicks.push([e.type, e.pointerType]),
        );
      });
      assert.equal(
        await page.locator('#cameraStage').evaluate((el) => el.inert),
        false,
      );
      await page
        .locator('#model')
        .click({ position: { x: x - box.x, y: y - box.y }, timeout: 5000 });
      assert.deepEqual(await page.evaluate(() => globalThis.modelClicks), [
        ['pointerdown', 'mouse', true],
        ['pointerup', 'mouse'],
      ]);
      await page.clock.runFor(5000);
      assert.equal(await moves(), start + 1);
      assert.equal(
        await page.locator('#pose').textContent(),
        'Pan +10 · Tilt 0 (estimated)',
      );
    },
    30_000,
  ]),
  [
    'Q1387: a model drag held into a running survey releases over the grid without moving',
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const motion = () =>
        page.evaluate(() => [
          globalThis.probe.moves,
          (globalThis.probe.travels ?? []).length,
        ]);
      const start = await motion();
      const box = await page.locator('#model').boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 60, y);
      await page.evaluate(() => (globalThis.probe.holdProfiled = true));
      await page.keyboard.press('a');
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      assert.ok(await page.locator('#grid').isVisible());
      assert.equal(
        await page
          .locator('#model')
          .evaluate((el) =>
            [1, 2, 3, 4, 5].some((id) => el.hasPointerCapture(id)),
          ),
        false,
      );
      await page.mouse.up();
      await page.clock.runFor(3300);
      // The survey still owns the camera and its grid.
      assert.deepEqual(await motion(), start);
      assert.ok(await page.locator('#grid').isVisible());
      assert.match(await page.locator('#status').textContent(), /^All shots: /);
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = false;
        globalThis.probe.resumeProfiled();
      });
      await statusIs(page, /All shots taken/);
      assert.deepEqual(await motion(), start);
      assert.ok(await page.locator('#grid').isVisible());
    },
    30_000,
  ],
  [
    "Q1388: a stationary model touch never reverses another finger's pad nudge",
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const session = await page.context().newCDPSession(page);
      const touch = (type, touchPoints) =>
        session.send('Input.dispatchTouchEvent', { type, touchPoints });
      const box = await page.locator('#model').boundingBox();
      const held = {
        x: box.x + box.width / 2,
        y: box.y + box.height / 2,
        id: 1,
      };
      const pad = await page.locator('.pad .right').boundingBox();
      const tap = {
        x: pad.x + pad.width / 2,
        y: pad.y + pad.height / 2,
        id: 2,
      };
      await touch('touchStart', [held]);
      await touch('touchStart', [held, tap]);
      // touchEnd lifts the listed point: the pad finger, first.
      await touch('touchEnd', [tap]);
      await page.waitForFunction(() =>
        document.getElementById('pose').textContent.startsWith('Pan +10 '),
      );
      await touch('touchEnd', []);
      await page.clock.runFor(5000);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.moveRequests.map(([, { dx, dy }]) => [dx, dy]),
        ),
        [[10, 0]],
      );
      assert.equal(
        await page.locator('#pose').textContent(),
        'Pan +10 · Tilt 0 (estimated)',
      );
    },
    30_000,
  ],
  // Q1389 needed no fix of its own (Q1395): leaving the old line already
  // drops a held preview (Q1378). This case guards that drop.
  [
    "Q1389: a touch held on the old bridge never blocks a drag on the new one (guards Q1378's line-ending drop)",
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      const connect = await surveyApp(page, {
        shots: nineShots(0),
        aimPan: 0,
      });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const session = await page.context().newCDPSession(page);
      const touch = (type, touchPoints) =>
        session.send('Input.dispatchTouchEvent', { type, touchPoints });
      const box = await page.locator('#model').boundingBox();
      const old = {
        x: box.x + box.width / 2 - 20,
        y: box.y + box.height / 2,
        id: 1,
      };
      const model = page.locator('#model');
      await model.evaluate((el) =>
        el.addEventListener(
          'pointerdown',
          (e) => {
            globalThis.probe.oldPointer = e.pointerId;
          },
          { once: true },
        ),
      );
      const holdsOldPointer = () =>
        model.evaluate((el) =>
          el.hasPointerCapture(globalThis.probe.oldPointer),
        );
      await touch('touchStart', [old]);
      await touch('touchMove', [{ ...old, x: old.x + 30 }]);
      assert.equal(await holdsOldPointer(), true, 'old finger captured');
      await connect('B');
      assert.equal(
        await holdsOldPointer(),
        false,
        'old finger released on reconnect',
      );
      await page.waitForFunction(
        () =>
          !document.getElementById('keySet').disabled &&
          !document.querySelector('.pad .right').disabled,
      );
      const held = { ...old, x: old.x + 30 };
      const fresh = { ...old, x: old.x + 10, y: old.y + 10, id: 2 };
      await touch('touchStart', [held, fresh]);
      await touch('touchMove', [held, { ...fresh, x: fresh.x + 15 }]);
      const moved = { ...fresh, x: fresh.x + 30 };
      await touch('touchMove', [held, moved]);
      // touchEnd lifts the listed point: the new finger, first.
      await touch('touchEnd', [moved]);
      await page.waitForFunction(() => globalThis.probe.moves === 1);
      // The old bridge's touch lifts last and sends nothing.
      await touch('touchEnd', []);
      await page.clock.runFor(5000);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.moveRequests.map(([bridge, { dx, dy }]) => [
            bridge,
            dx,
            dy,
          ]),
        ),
        [['B', 10, 0]],
      );
    },
    30_000,
  ],
  ...['secondary button', 'primary button', 'touch'].map((how) => [
    `Q1391: a ${how} drag across the model ${how === 'secondary button' ? 'sends no move' : 'still aims the camera'}`,
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      const box = await page.locator('#model').boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      if (how === 'touch') {
        const session = await page.context().newCDPSession(page);
        const touch = (type, touchPoints) =>
          session.send('Input.dispatchTouchEvent', { type, touchPoints });
        await touch('touchStart', [{ x, y, id: 1 }]);
        await touch('touchMove', [{ x: x + 16, y, id: 1 }]);
        await touch('touchMove', [{ x: x + 31, y, id: 1 }]);
        await touch('touchEnd', []);
      } else {
        const button = how === 'secondary button' ? 'right' : 'left';
        await page.mouse.move(x, y);
        await page.mouse.down({ button });
        await page.mouse.move(x + 16, y);
        await page.mouse.move(x + 31, y);
        await page.mouse.up({ button });
      }
      await page.clock.runFor(5000);
      assert.deepEqual(
        await page.evaluate(() =>
          (globalThis.probe.moveRequests ?? []).map(([, { dx, dy }]) => [
            dx,
            dy,
          ]),
        ),
        how === 'secondary button' ? [] : [[10, 0]],
      );
    },
    30_000,
  ]),
  [
    'Q1367: a late Strip scan import never covers the grid that replaced Sphere',
    async (page) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      let requestStarted;
      const requested = new Promise((resolve) => (requestStarted = resolve));
      await page.route('**/stripView.js', async (route) => {
        requestStarted();
        await gate;
        await route.fallback();
      });
      try {
        await page.locator('#keySphere').press('Enter');
        const panorama = page.getByRole('application', {
          name: /photo sphere/i,
        });
        await panorama.waitFor();
        await page
          .locator('.spherebar button')
          .filter({ hasText: 'Strip scan' })
          .click();
        await requested;
        await panorama.focus();
        await page.keyboard.press('a');
        const grid = page.locator('#grid');
        await grid.waitFor();
        assert.equal(await panorama.count(), 0);
        assert.equal(
          await page.evaluate(() => document.activeElement.id),
          'grid',
        );
        release();
        // The same module records the page's own imports use: once these
        // resolve, the app's pending open has its modules too.
        await page.evaluate(() =>
          Promise.all([
            import(new URL('stripView.js', location.href).href),
            import(new URL('strips.js', location.href).href),
          ]),
        );
        for (let i = 0; i < 3; i++)
          await page.evaluate(
            () => new Promise((r) => requestAnimationFrame(r)),
          );
        await statusIs(page, /^(All|Only \d+ of 9|No) shots taken/);
        assert.equal(await page.locator('.stripview:visible').count(), 0);
        assert.equal(
          await page.evaluate(() => document.activeElement.id),
          'grid',
        );
        assert.ok(await grid.isVisible());
        await page.keyboard.press('Escape');
        assert.ok(await grid.isHidden());
        // Strip scan still opens from a fresh Sphere afterward.
        await page.locator('#keySphere').press('Enter');
        await panorama.waitFor();
        await page
          .locator('.spherebar button')
          .filter({ hasText: 'Strip scan' })
          .click();
        await page.locator('.stripview').waitFor({ state: 'visible' });
        assert.equal(
          await page.evaluate(() => document.activeElement.className),
          'stripview',
        );
      } finally {
        release();
        await page.unrouteAll({ behavior: 'wait' });
      }
    },
    30_000,
  ],
  ...['first finger first', 'second finger first', 'Sphere opens'].map(
    (how) => [
      `Q1374: two stationary touches on the model send no nudge when ${how}`,
      async (page) => {
        await page.setViewportSize({ width: 1024, height: 768 });
        await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
        await settleFirstSnapshot(page);
        await statusIs(page, /^Fresh frame/);
        const model = page.locator('#model');
        await model.evaluate((el) => {
          globalThis.probe.modelTouches = [];
          el.addEventListener('pointerdown', (e) =>
            globalThis.probe.modelTouches.push(e.pointerId),
          );
        });
        const session = await page.context().newCDPSession(page);
        const touch = (type, touchPoints) =>
          session.send('Input.dispatchTouchEvent', { type, touchPoints });
        const box = await model.boundingBox();
        const first = {
          x: box.x + box.width / 2 - 15,
          y: box.y + box.height / 2,
          id: 1,
        };
        const second = { ...first, x: first.x + 30, id: 2 };
        const captures = () =>
          model.evaluate((el) =>
            globalThis.probe.modelTouches.map((id) => el.hasPointerCapture(id)),
          );
        await touch('touchStart', [first]);
        await touch('touchStart', [first, second]);
        assert.equal(
          (await captures()).length,
          2,
          'both touches reached the model',
        );
        if (how === 'Sphere opens') {
          await page.keyboard.press('o');
          await page
            .getByRole('application', { name: /photo sphere/i })
            .waitFor();
          assert.deepEqual(await captures(), [false, false]);
        }
        await touch('touchEnd', [
          how === 'second finger first' ? second : first,
        ]);
        await touch('touchEnd', []);
        await page.clock.fastForward(5000);
        assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
      },
    ],
  ),
  [
    'Q1374/Q1394: only the owning touch turns the rendered model and sends its nudge',
    async (page) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await surveyApp(page, { aimPan: 0, withScene: true });
      await settleFirstSnapshot(page);
      await page.waitForFunction(() => !!globalThis.gjModelPose);
      const model = page.locator('#model');
      await model.scrollIntoViewIfNeeded();
      const box = await model.boundingBox();
      const owner = {
        x: box.x + box.width / 2 - 20,
        y: box.y + box.height / 2,
        id: 1,
      };
      const other = { ...owner, x: owner.x + 40, id: 2 };
      const session = await page.context().newCDPSession(page);
      const touch = (type, touchPoints) =>
        session.send('Input.dispatchTouchEvent', { type, touchPoints });
      const pose = async () => {
        await page.clock.runFor(100); // Give the renderer a frame after input.
        return page.evaluate(() => globalThis.gjModelPose());
      };
      const nudges = () =>
        page.evaluate(() =>
          (globalThis.probe.moveRequests ?? []).map(([, { dx, dy }]) => [
            dx,
            dy,
          ]),
        );
      await touch('touchStart', [owner]);
      await touch('touchStart', [owner, other]);
      owner.x += 30; // One right nudge, or 17.5 degrees across this pan range.
      await touch('touchMove', [owner, other]);
      const [pan, tilt] = await pose();
      assert.ok(Math.abs(pan - 17.5) < 0.001);
      assert.ok(Math.abs(tilt) < 0.001);
      other.y -= 30; // An upward nudge if the second finger owned the drag.
      await touch('touchMove', [owner, other]);
      assert.deepEqual(await pose(), [pan, tilt]);
      assert.deepEqual(await nudges(), []);
      await touch('touchEnd', [other]);
      assert.deepEqual(await pose(), [pan, tilt]);
      assert.deepEqual(await nudges(), []);
      await touch('touchEnd', []);
      await page.waitForFunction(() => globalThis.probe.moves === 1);
      await page.clock.fastForward(5000);
      assert.deepEqual(await nudges(), [[10, 0]]);
    },
    30_000,
  ],
  [
    'Q1375: Down outside the open grid keeps native behavior until Escape',
    async (page) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await surveyApp(page, { shots: nineShots(0), aimPan: 0 });
      await page.locator('#keyAll').press('Enter');
      await statusIs(page, /^All shots taken/);
      const grid = page.locator('#grid');
      const summary = page
        .locator('summary')
        .filter({ hasText: 'Voice and chime' });
      await summary.focus();
      assert.ok(await summary.evaluate((el) => el === document.activeElement));
      await page.evaluate(() => {
        globalThis.probe.downPrevented = [];
        window.addEventListener('keydown', (e) => {
          if (e.key === 'ArrowDown')
            globalThis.probe.downPrevented.push(e.defaultPrevented);
        });
      });
      await page.keyboard.press('ArrowDown');
      assert.ok(await grid.isVisible());
      await page.locator('#pose').click();
      await page.keyboard.press('ArrowDown');
      assert.ok(await grid.isVisible());
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.downPrevented),
        [false, false],
      );
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
      await page.keyboard.press('Escape');
      assert.ok(await grid.isHidden());
      await page.keyboard.press('ArrowDown');
      await page.waitForFunction(() =>
        document
          .getElementById('pose')
          .textContent.startsWith('Pan 0 · Tilt -10 '),
      );
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 1);
    },
  ],
  ...['o', 'Enter'].map((key) => [
    `Q1376: ${key} reveals the focused Sphere on a 320px phone`,
    async (page) => {
      await page.setViewportSize({ width: 320, height: 568 });
      await surveyApp(page, { shots: nineShots(0) });
      await page.locator(key === 'o' ? '#sound' : '#keySphere').focus();
      await page
        .locator('#sound')
        .evaluate((el) => el.scrollIntoView({ block: 'start' }));
      assert.ok(
        await page
          .locator('#stage')
          .evaluate((el) => el.getBoundingClientRect().bottom <= 0),
      );
      await page.keyboard.press(key);
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      assert.ok(
        await panorama.evaluate((el) => {
          const box = el.getBoundingClientRect();
          return (
            el === document.activeElement &&
            box.top >= 0 &&
            box.bottom <= innerHeight
          );
        }),
      );
    },
  ]),
  [
    'Q1392: holding O keeps Sphere open until a fresh press closes it',
    async (page) => {
      await surveyApp(page);
      await page.locator('#sound').focus();
      const button = page.locator('#keySphere');
      await page.keyboard.down('o');
      await page.getByRole('application', { name: /photo sphere/i }).waitFor();
      for (let i = 0; i < 3; i++) {
        await page.keyboard.down('o');
        assert.equal(await button.getAttribute('aria-pressed'), 'true');
      }
      await page.keyboard.up('o');
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      await page.keyboard.press('o');
      assert.equal(await button.getAttribute('aria-pressed'), 'false');
    },
  ],
  ...['Find limits with Enter', 'direct SPH tap'].map((how) => [
    `Q1390: ${how} reveals the focused panorama on a 320px phone`,
    async (page) => {
      await page.setViewportSize({ width: 320, height: 568 });
      await surveyApp(page);
      if (how === 'Find limits with Enter') {
        await page.locator('#tab-dials').click();
        await page.locator('#limitsGo').focus();
      } else {
        await page
          .locator('#keySphere')
          .evaluate((el) => el.scrollIntoView({ block: 'start' }));
      }
      assert.ok(
        await page
          .locator('#stage')
          .evaluate((el) => el.getBoundingClientRect().bottom <= 0),
      );
      if (how === 'Find limits with Enter') {
        await page.keyboard.press('Enter');
      } else {
        const session = await page.context().newCDPSession(page);
        const box = await page.locator('#keySphere').boundingBox();
        await session.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [
            { x: box.x + box.width / 2, y: box.y + box.height / 2 },
          ],
        });
        await session.send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        });
      }
      const panorama = page.getByRole('application', { name: /photo sphere/i });
      await panorama.waitFor();
      assert.ok(
        await panorama.evaluate((el) => {
          const box = el.getBoundingClientRect();
          return (
            el === document.activeElement &&
            box.bottom > 0 &&
            box.top < innerHeight &&
            box.right > 0 &&
            box.left < innerWidth
          );
        }),
      );
    },
  ]),
  [
    'Q1398: typing into a field while Sphere loads keeps the text, focus and camera',
    async (page) => {
      await page.setViewportSize({ width: 320, height: 568 });
      await surveyApp(page, { aimPan: 30 });
      let release;
      const held = new Promise((resolve) => (release = resolve));
      await page.route('**/sphereView.js', async (route) => {
        await held;
        await route.fallback();
      });
      await page.locator('#tab-glass').click();
      await page.locator('#keySphere').click();
      const field = page.locator('#sayText');
      await field.click();
      await page.keyboard.type('c');
      release();
      await page.locator('.sphereview').waitFor({ state: 'attached' });
      await page.evaluate(() => new Promise((r) => setTimeout(r, 50)));
      await page.keyboard.type('a');
      await page.waitForTimeout(500);
      assert.equal(await field.inputValue(), 'ca');
      assert.ok(await field.evaluate((el) => el === document.activeElement));
      assert.equal(
        await page.locator('#keySphere').getAttribute('aria-pressed'),
        'false',
      );
      assert.ok(await page.locator('.sphereview').isHidden());
      assert.ok(await page.locator('#grid').isHidden());
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.travels ?? []),
        [],
      );
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
    },
  ],
  // Q1411: Strip scan open and idle, still loading, or asked for during Find
  // never covers the preview's Cancel.
  ...[null, 'open', 'loading', 'during'].map((strip) => [
    `Q1399: on a 320px touch phone, the Find preview has its own Cancel that stops further steps${strip ? ` (Q1411: Strip scan ${strip})` : ''}`,
    async (page) => {
      const { touch, context } = await touchSurveyApp(page, {
        width: 320,
        height: 568,
      });
      let release;
      try {
        const stripButton = '.spherebar button:nth-child(2)';
        if (strip === 'open' || strip === 'loading') {
          if (strip === 'loading') {
            const held = new Promise((resolve) => (release = resolve));
            await touch.route('**/stripView.js', async (route) => {
              await held;
              await route.fallback();
            });
          }
          await nativeTap(touch, '#keySphere');
          await touch.locator('.sphereview').waitFor();
          assert.equal(
            await touch.locator(stripButton).innerText(),
            'Strip scan',
          );
          await nativeTap(touch, stripButton);
          if (strip === 'open') await touch.locator('.stripview').waitFor();
        }
        await touch.evaluate(() => (globalThis.probe.holdProfiled = true));
        await touch.locator('#tab-dials').tap();
        await touch
          .locator('#limitsGo')
          .evaluate((el) => el.scrollIntoView({ block: 'start' }));
        assert.ok(
          await touch
            .locator('#stage')
            .evaluate((el) => el.getBoundingClientRect().bottom <= 0),
        );
        await nativeTap(touch, '#limitsGo');
        await touch.waitForFunction(() => globalThis.probe.resumeProfiled);
        const cancel = touch.getByRole('button', {
          name: /^Cancel Find limits/,
        });
        await cancel.waitFor();
        if (strip === 'loading') {
          release();
          await touch.locator('.stripview').waitFor({ state: 'attached' });
          await touch.waitForTimeout(100);
        }
        if (strip === 'during') {
          assert.equal(await touch.locator(stripButton).isDisabled(), true);
          await nativeTap(touch, stripButton);
          await touch.waitForTimeout(300);
        }
        if (strip)
          assert.equal(await touch.locator('.stripview').isVisible(), false);
        assert.equal(await onScreen(cancel), true, 'Cancel is on screen');
        await touch.evaluate(() => {
          globalThis.probe.downOn = [];
          addEventListener(
            'pointerdown',
            (e) => globalThis.probe.downOn.push(e.target.className),
            true,
          );
        });
        await nativeTap(touch, '.spherefind');
        assert.deepEqual(await touch.evaluate(() => globalThis.probe.downOn), [
          'spherefind',
        ]);
        await touch.waitForFunction(
          () => globalThis.probe.profiledSignals.at(-1).aborted,
          null,
          { timeout: 2000 },
        );
        await touch.evaluate(() => {
          globalThis.probe.holdProfiled = false;
          globalThis.probe.resumeProfiled();
        });
        await touch.waitForFunction(
          () =>
            !document.getElementById('limitsGo').disabled ||
            globalThis.probe.moves > 0,
        );
        await touch.waitForTimeout(1500);
        assert.equal(await touch.evaluate(() => globalThis.probe.moves), 0);
        assert.ok(await cancel.isHidden());
        assert.ok(await touch.locator('#limitsStop').isHidden());
        assert.ok(
          await touch.evaluate(
            () =>
              document.activeElement === document.querySelector('.sphereview'),
          ),
        );
        // Strip scan comes back once Find is over.
        assert.equal(await touch.locator(stripButton).isDisabled(), false);
      } finally {
        release?.();
        await context.close();
      }
    },
    20000,
  ]),
  ...[1440, 390].flatMap((width) =>
    ['dark', 'light'].map((theme) => [
      `Q1399: the Find preview's Cancel passes axe at ${width}px in ${theme} without sideways scroll`,
      async (page) => {
        await page.setViewportSize({ width, height: 900 });
        await surveyApp(page);
        await page.evaluate((theme) => {
          globalThis.probe.holdProfiled = true;
          if (document.documentElement.dataset.theme !== theme)
            document.getElementById('theme').click();
        }, theme);
        await page.locator('#tab-dials').click();
        await page.locator('#limitsGo').press('Enter');
        await page.waitForFunction(() => globalThis.probe.resumeProfiled);
        const cancel = page.locator('.sphereview').getByRole('button', {
          name: /^Cancel Find limits/,
        });
        assert.equal(await cancel.innerText(), 'Cancel Find limits');
        assert.equal(await onScreen(cancel), true);
        await page.addScriptTag({ content: axe.source });
        const violations = await page.evaluate(async () =>
          (await window.axe.run('.sphereview')).violations.map((v) => v.id),
        );
        assert.deepEqual(violations, []);
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        );
        await cancel.click();
        await page.evaluate(() => globalThis.probe.resumeProfiled());
        await page.waitForFunction(
          () => !document.getElementById('limitsGo').disabled,
        );
      },
      20000,
    ]),
  ),
  ...[
    // [width, height, page scale]
    [568, 320, 2],
    [320, 568, 4],
  ].map(([width, height, scale]) => [
    `Q1412: at ${scale * 100}% zoom on a ${width}x${height} touch phone, Find's preview Cancel stays on screen and a native tap stops Find`,
    async (page) => {
      const { touch, context } = await touchSurveyApp(page, { width, height });
      try {
        await touch.evaluate(() => (globalThis.probe.holdProfiled = true));
        await touch.locator('#tab-dials').tap();
        const session = await context.newCDPSession(touch);
        await session.send('Emulation.setPageScaleFactor', {
          pageScaleFactor: scale,
        });
        await touch.waitForFunction(
          (scale) => visualViewport.scale === scale,
          scale,
        );
        await touch
          .locator('#limitsGo')
          .evaluate((el) => el.scrollIntoView({ block: 'start' }));
        await nativeTap(touch, '#limitsGo');
        await touch.waitForFunction(() => globalThis.probe.resumeProfiled);
        const cancel = touch.getByRole('button', {
          name: /^Cancel Find limits/,
        });
        await cancel.waitFor();
        await touch.waitForTimeout(300); // let layout settle after the scroll
        assert.equal(await onScreen(cancel), true, 'Cancel is on screen');
        assert.deepEqual(await sphereShown(touch), SHOWN);
        await touch.evaluate(() => {
          globalThis.probe.downOn = [];
          addEventListener(
            'pointerdown',
            (e) => globalThis.probe.downOn.push(e.target.className),
            true,
          );
        });
        await nativeTap(touch, '.spherefind');
        assert.deepEqual(await touch.evaluate(() => globalThis.probe.downOn), [
          'spherefind',
        ]);
        await touch.waitForFunction(
          () => globalThis.probe.profiledSignals.at(-1).aborted,
          null,
          { timeout: 2000 },
        );
        await touch.evaluate(() => {
          globalThis.probe.holdProfiled = false;
          globalThis.probe.resumeProfiled();
        });
        await touch.waitForFunction(
          () => !document.getElementById('limitsGo').disabled,
        );
        await touch.waitForTimeout(1500);
        assert.equal(await touch.evaluate(() => globalThis.probe.moves), 0);
        assert.ok(await cancel.isHidden());
      } finally {
        await context.close();
      }
    },
    20000,
  ]),
  ...['Find alone', 'SPH asked first', 'Sphere already open'].map((state) => [
    `Q1413: canceling Find while Sphere's module loads (${state}) ${state === 'Find alone' ? 'never opens Sphere later or takes focus from Glassmouth' : 'keeps the Sphere asked for'}`,
    async (page) => {
      await page.setViewportSize({ width: 320, height: 568 });
      await surveyApp(page);
      let release;
      const held = new Promise((resolve) => (release = resolve));
      if (state === 'Sphere already open') {
        await page.locator('#keySphere').click();
        await page.locator('.sphereview').waitFor();
      } else
        await page.route('**/sphereView.js', async (route) => {
          await held;
          await route.fallback();
        });
      try {
        await page.evaluate(() => (globalThis.probe.holdProfiled = true));
        if (state === 'SPH asked first')
          await page.locator('#keySphere').click();
        await page.locator('#tab-dials').click();
        await page.locator('#limitsGo').click();
        await page.waitForFunction(() => globalThis.probe.resumeProfiled);
        await page.locator('#limitsStop').click();
        await page.waitForFunction(
          () => !document.getElementById('limitsGo').disabled,
        );
        await page.locator('#tab-glass').click();
        release();
        if (state === 'Find alone') {
          await page.locator('.sphereview').waitFor({ state: 'attached' });
          await page.waitForTimeout(300);
          assert.ok(await page.locator('.sphereview').isHidden());
          assert.equal(
            await page.evaluate(() => document.activeElement.id),
            'tab-glass',
          );
        } else {
          await page.locator('.sphereview').waitFor();
          assert.equal(await page.locator('.spherefind').isHidden(), true);
        }
        assert.equal(
          await page.locator('#keySphere').getAttribute('aria-pressed'),
          state === 'Find alone' ? 'false' : 'true',
        );
        await page.evaluate(() => {
          globalThis.probe.holdProfiled = false;
          globalThis.probe.resumeProfiled();
        });
        await page.waitForTimeout(1500);
        assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
      } finally {
        release();
      }
    },
    20000,
  ]),
  ...['at 200% zoom', 'with the stage bottom at y=2'].map((how) => [
    `Q1400: a native tap on SPH ${how} reveals the panorama and its toolbar`,
    async (page) => {
      const { touch, context } = await touchSurveyApp(page, {
        width: 320,
        height: 568,
      });
      try {
        const button = touch.locator('#keySphere');
        if (how === 'at 200% zoom') {
          const session = await context.newCDPSession(touch);
          await session.send('Emulation.setPageScaleFactor', {
            pageScaleFactor: 2,
          });
          await touch.waitForFunction(() => visualViewport.scale === 2);
          await button.evaluate((el) => el.scrollIntoView({ block: 'start' }));
        } else {
          await touch.locator('#stage').evaluate((el) => {
            scrollBy(0, el.getBoundingClientRect().bottom - 2);
          });
          assert.equal(
            await touch
              .locator('#stage')
              .evaluate((el) => Math.round(el.getBoundingClientRect().bottom)),
            2,
          );
        }
        await touch.evaluate(() => {
          globalThis.probe.downOn = [];
          addEventListener(
            'pointerdown',
            (e) => globalThis.probe.downOn.push(e.target.closest('button')?.id),
            true,
          );
        });
        await nativeTap(touch, '#keySphere');
        assert.deepEqual(await touch.evaluate(() => globalThis.probe.downOn), [
          'keySphere',
        ]);
        await touch.locator('.sphereview').waitFor();
        await touch.waitForTimeout(300); // let layout settle after the scroll
        assert.deepEqual(await sphereShown(touch), SHOWN);
      } finally {
        await context.close();
      }
    },
    20000,
  ]),
  ...['already open', 'newly opened'].map((state) => [
    `Q1401: Enter on Find limits with Sphere ${state} reveals and focuses the preview, and Close returns to a control`,
    async (page) => {
      await page.setViewportSize({ width: 320, height: 568 });
      await surveyApp(page);
      await page.evaluate(() => (globalThis.probe.holdProfiled = true));
      if (state === 'already open') {
        await page.locator('#keySphere').click();
        await page.locator('.sphereview').waitFor();
      }
      await page.locator('#tab-dials').click();
      await page.locator('#limitsGo').focus();
      await page
        .locator('#limitsGo')
        .evaluate((el) => el.scrollIntoView({ block: 'start' }));
      assert.ok(
        await page
          .locator('#stage')
          .evaluate((el) => el.getBoundingClientRect().bottom <= 0),
      );
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      await page.waitForTimeout(300);
      assert.deepEqual(await sphereShown(page), SHOWN);
      await page.keyboard.press('Escape');
      assert.ok(await page.locator('.sphereview').isHidden());
      const back = await page.evaluate(() => document.activeElement.id);
      assert.ok(['limitsGo', 'keySphere'].includes(back), back);
      await page.locator('#limitsStop').click();
      await page.evaluate(() => globalThis.probe.resumeProfiled());
      await page.waitForFunction(
        () => !document.getElementById('limitsGo').disabled,
      );
    },
    20000,
  ]),
  [
    'Q1402: Enter on Find limits with the stage bottom at y=2 on a 320x844 phone reveals the panorama and toolbar',
    async (page) => {
      await page.setViewportSize({ width: 320, height: 844 });
      await surveyApp(page);
      await page.evaluate(() => (globalThis.probe.holdProfiled = true));
      await page.locator('#tab-dials').click();
      const find = page.locator('#limitsGo');
      await find.focus();
      await page.locator('#stage').evaluate((el) => {
        scrollBy(0, el.getBoundingClientRect().bottom - 2);
      });
      assert.equal(
        await page
          .locator('#stage')
          .evaluate((el) => Math.round(el.getBoundingClientRect().bottom)),
        2,
      );
      assert.equal(await onScreen(find), true, 'Find is on screen');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      await page.waitForTimeout(300);
      assert.deepEqual(await sphereShown(page), SHOWN);
      await page.locator('#limitsStop').evaluate((b) => b.click());
      await page.evaluate(() => globalThis.probe.resumeProfiled());
      await page.waitForFunction(
        () => !document.getElementById('limitsGo').disabled,
      );
    },
    20000,
  ],
  ...[
    // [letter typed, physical key, layout]: the letter decides (Q1403).
    // Q1414: remapped A and another letter on physical KeyA (AZERTY).
    ['o', 'KeyS', 'Sphere'],
    ['r', 'KeyO', 'nothing'],
    ['s', 'Semicolon', 'SET'],
    ['o', 'KeyO', 'Sphere'],
    ['a', 'KeyQ', 'All shots'],
    ['q', 'KeyA', 'nothing'],
  ].map(([key, code, expected]) => [
    `Q1403: the letter ${key} on physical ${code} opens ${expected}`,
    async (page) => {
      await surveyApp(page);
      await page.waitForFunction(
        () => !document.getElementById('keyAll').disabled,
      );
      await page.locator('#sound').focus();
      // Every letter shortcut claims its key with preventDefault, so a
      // window listener (after the document's) counts activations directly,
      // without waiting for what they open (Q1414).
      await page.evaluate(() => {
        globalThis.probe.shortcuts = [];
        addEventListener('keydown', (e) => {
          if (e.defaultPrevented) globalThis.probe.shortcuts.push(e.key);
        });
      });
      const session = await page.context().newCDPSession(page);
      for (const type of ['keyDown', 'keyUp'])
        await session.send('Input.dispatchKeyEvent', {
          type,
          key,
          code,
          text: type === 'keyDown' ? key : undefined,
          windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
        });
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.shortcuts),
        expected === 'nothing' ? [] : [key],
      );
      const pressed = (id) => page.locator(id).getAttribute('aria-pressed');
      // Sphere shows (and presses SPH) once its view is built; wait for the
      // expected state under the case deadline, not a fixed sample.
      if (expected === 'Sphere')
        await page.waitForFunction(
          () => document.getElementById('keySphere').ariaPressed === 'true',
        );
      if (expected === 'All shots') await page.locator('#grid').waitFor();
      assert.equal(
        await pressed('#keySphere'),
        expected === 'Sphere' ? 'true' : 'false',
      );
      assert.equal(
        await pressed('#keySet'),
        expected === 'SET' ? 'true' : 'false',
      );
      assert.equal(
        await page.locator('#grid').isVisible(),
        expected === 'All shots',
      );
    },
  ]),
  [
    'Q1377: holding A starts one survey and only aborts a previous survey once',
    async (page) => {
      await surveyApp(page, { shots: nineShots(0), paused: true });
      await settleFirstSnapshot(page);
      await page.evaluate(() => (globalThis.probe.stallProfiled = 'headers'));
      for (const previous of [0, 1]) {
        await page.keyboard.down('a');
        await page.waitForFunction(
          (previous) => globalThis.probe.profiledSignals?.length > previous,
          previous,
        );
        for (let i = 0; i < 5; i++) await page.keyboard.down('a');
        const counts = await page.evaluate((previous) => {
          const signals = globalThis.probe.profiledSignals;
          return {
            started: signals.length - previous,
            aborted: signals.filter((s) => s.aborted).length,
          };
        }, previous);
        assert.deepEqual(counts, { started: 1, aborted: previous });
        await page.keyboard.up('a');
      }
      await page.keyboard.press('Escape');
    },
  ],
  ...['a failed status read', 'Jack out while connecting'].map((how) => [
    `Q1356: ${how} after the clock catches up keeps a rolled-back restored frame's age unknown until a peer replaces it (Q1370)`,
    async (page) => {
      const at = await page.evaluate(() => Date.now() + 3_600_000);
      await page.evaluate(storeLastFrame, ['red', at]);
      const connect = await openApp(page, false, false);
      await page.locator('#snap').waitFor({ state: 'visible' });
      const age = page.locator('#lastAge');
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.setSystemTime(at - 1000);
      await page.clock.fastForward(1000); // The clock reaches the stored time.
      assert.equal(await age.textContent(), '(age unknown)');
      await page.clock.fastForward(60_000);
      assert.equal(await age.textContent(), '(age unknown)');
      const record = () =>
        page.evaluate(() => localStorage.getItem('lastFrame'));
      const original = await record();
      if (how === 'a failed status read') {
        await page.evaluate(() => (globalThis.probe.statusBody = '{}'));
        await connect('A');
        await statusIs(page, /Lost the angle/);
      } else {
        await holdJackInWithEmptyStage(page, connect);
        await jackOut(page);
        await statusIs(page, /^Jacked out/);
        await page.evaluate(() => globalThis.probe.resumeStatus());
      }
      await page.waitForFunction(
        () => document.getElementById('hConn').textContent === 'FLATLINE',
      );
      await page.locator('#snap').waitFor({ state: 'visible' });
      await page.clock.runFor(3000); // Three HUD ticks.
      assert.equal(await stageColor(page), 'red');
      assert.ok(await page.locator('#lastBar').isVisible());
      assert.equal(await age.textContent(), '(age unknown)');
      assert.equal(await record(), original, 'the same stored record');
      assert.equal(await page.evaluate(() => globalThis.probe.snapshots), 0);

      // Q1370: a peer replaces the legacy record at the exact same wall time.
      const peer = await page.context().newPage();
      try {
        await peer.goto(new URL('/', page.url()).href);
        await peer.evaluate(storeLastFrame, ['blue', at]);
      } finally {
        await peer.close();
      }
      const handshakes = await page.evaluate(
        () => globalThis.probe.handshakes?.length ?? 0,
      );
      await page.evaluate(() => (globalThis.probe.statusBody = '{}'));
      await connect('A');
      await page.waitForFunction(
        (handshakes) =>
          globalThis.probe.handshakes.length > handshakes &&
          document.getElementById('hConn').textContent === 'FLATLINE' &&
          !document.getElementById('snap').hidden,
        handshakes,
      );
      await page.clock.runFor(1000);
      assert.equal(await stageColor(page), 'blue');
      assert.equal(await age.textContent(), '(1 min ago)');
    },
  ]),
  ...[
    ['Q1383/Q1431: an unchanged frame with an object ID', { bad: 1 }, false],
    ['Q1431: an unchanged frame with an empty string ID', '', false],
    [
      'Q1384/Q1432: a legacy frame restored in the same generation',
      undefined,
      false,
    ],
    [
      'Q1445: a legacy frame restored in the same nonempty generation',
      undefined,
      false,
      'prior-generation',
    ],
    [
      'Q1384/Q1432: an identical legacy frame written after Forget',
      undefined,
      true,
    ],
    // Q1436: a second Forget, from a nonempty generation to a new one.
    [
      'Q1436: an identical legacy frame written after a second Forget',
      undefined,
      true,
      'first Forget',
    ],
  ].map(([name, id, forget, startingGeneration]) => [
    `${name} has ${forget ? 'a known' : 'an unknown'} age after Jack-in is canceled`,
    async (page) => {
      const peer = forget ? await page.context().newPage() : null;
      if (peer) {
        await peer.goto(page.url());
        await openApp(peer, false, false);
      }
      const forgetInPeer = async () => {
        await peer.locator('#forgetIce').evaluate((button) => button.onclick());
        const generation = await peer.evaluate(() =>
          localStorage.getItem('ghostjack-forget-generation'),
        );
        assert.ok(generation, 'Forget wrote a nonempty generation');
        return generation;
      };
      const at = await page.evaluate(() => Date.now() + 3_600_000);
      let prior = startingGeneration;
      if (startingGeneration === 'first Forget') prior = await forgetInPeer();
      else if (prior)
        await page.evaluate(
          (prior) => localStorage.setItem('ghostjack-forget-generation', prior),
          prior,
        );
      await page.evaluate(storeLastFrame, ['red', at, prior, id]);
      const record = () =>
        page.evaluate(() => localStorage.getItem('lastFrame'));
      const original = await record();
      assert.equal(JSON.parse(original).forget, prior);
      const connect = await openApp(page, false, false);
      // Bring only the picture into view. The caption must be readable there
      // both in its own row on phones and over the picture on desktop.
      const checkAge = async (expected) => {
        const snap = page.locator('#snap');
        const age = page.locator('#lastAge');
        for (const width of [320, 390, 1440]) {
          await page.setViewportSize({ width, height: 900 });
          assert.ok(await snap.isVisible(), 'picture shown');
          await snap.evaluate((el) =>
            el.scrollIntoView({ block: 'center', behavior: 'instant' }),
          );
          assert.ok(await age.isVisible(), 'age shown');
          assert.equal(await age.textContent(), expected);
          const readable = await age.evaluate((el) => {
            const picture = document
              .getElementById('snap')
              .getBoundingClientRect();
            const caption = document
              .getElementById('lastBar')
              .getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(el);
            const text = range.getBoundingClientRect();
            return (
              text.width > 0 &&
              text.height > 0 &&
              text.left >= Math.max(0, caption.left, picture.left) &&
              text.right <=
                Math.min(innerWidth, caption.right, picture.right) &&
              text.top >= Math.max(0, caption.top) &&
              text.bottom <= Math.min(innerHeight, caption.bottom) &&
              (caption.top >= picture.bottom ||
                (text.top >= picture.top && text.bottom <= picture.bottom))
            );
          });
          assert.ok(
            readable,
            `${expected} fits the visible caption at ${width}px`,
          );
        }
      };
      assert.equal(await stageColor(page), 'red');
      await checkAge('(age unknown)');
      await page.clock.setSystemTime(at + 60_000);
      await page.clock.fastForward(1000);
      await checkAge('(age unknown)');

      await holdJackInWithEmptyStage(page, connect);
      if (peer) {
        try {
          const generation = await forgetInPeer();
          // A second Forget moves to a new nonempty generation (Q1436).
          if (prior) assert.notEqual(generation, prior);
          await peer.evaluate(storeLastFrame, ['red', at, generation]);
          // The reader can still see the removal while the peer's replacement
          // is propagating. Check its exact contents once this tab sees it.
          await page.waitForFunction(
            (generation) =>
              JSON.parse(localStorage.getItem('lastFrame'))?.forget ===
              generation,
            generation,
          );
          assert.deepEqual(JSON.parse(await record()), {
            ...JSON.parse(original),
            forget: generation,
          });
        } finally {
          await peer.close();
        }
      }
      await jackOut(page);
      await page.evaluate(() => globalThis.probe.resumeStatus());
      assert.equal(await stageColor(page), 'red');
      await checkAge(forget ? '(1 min ago)' : '(age unknown)');
      if (!forget) assert.equal(await record(), original);
      await page.clock.fastForward(60_000);
      await checkAge(forget ? '(2 min ago)' : '(age unknown)');
      if (id !== undefined) {
        // Reusing the same malformed ID and timestamp on different bytes
        // must take the legacy path too, this time recognizing a new frame.
        await page.evaluate(storeLastFrame, ['blue', at, undefined, id]);
        await page.evaluate(() => {
          globalThis.probe.holdStatus = false;
          globalThis.probe.statusBody = '{}';
        });
        await connect('A');
        await statusIs(page, /Lost the angle/);
        assert.equal(await stageColor(page), 'blue');
        await checkAge('(2 min ago)');
      }
    },
  ]),
  [
    'Q1357: a Forget in another tab clears an offline frame already on screen, but not the next generation',
    async (page) => {
      const blank = page.url();
      const old = await page.evaluate(() => Date.now() - 60_000);
      await page.evaluate(storeLastFrame, ['red', old]);
      const connect = await openApp(page, false, false);
      await page.locator('#snap').waitFor({ state: 'visible' });
      await page.clock.runFor(1000);
      assert.equal(await stageColor(page), 'red');
      assert.equal(await page.locator('#lastAge').textContent(), '(1 min ago)');
      assert.deepEqual(await stageState(page), offlineStage);

      const peer = await page.context().newPage();
      let at;
      try {
        await peer.goto(blank);
        await peer.evaluate(peerForget, 'peer-forget');
        await page.waitForFunction(
          () => localStorage.getItem('lastFrame') === null,
        );
        await page.locator('#snap').waitFor({ state: 'hidden' });
        await page.clock.runFor(5000); // Five HUD ticks.
        assert.deepEqual(await shownStage(page), emptyStage);

        // Control: the peer's next frame, under the new generation.
        at = await page.evaluate(() => Date.now() - 120_000);
        await peer.evaluate(storeLastFrame, ['blue', at, 'peer-forget']);
      } finally {
        await peer.close();
      }
      await page.waitForFunction(
        (at) => JSON.parse(localStorage.getItem('lastFrame'))?.at === at,
        at,
      );
      await page.evaluate(() => (globalThis.probe.statusBody = '{}'));
      await connect('A');
      await page.waitForFunction(
        () =>
          globalThis.probe.handshakes?.length &&
          document.getElementById('hConn').textContent === 'FLATLINE' &&
          !document.getElementById('snap').hidden,
      );
      // A late delivery of the old Forget's event leaves it alone.
      await page.evaluate(() =>
        dispatchEvent(
          new StorageEvent('storage', {
            key: 'ghostjack-forget-generation',
            oldValue: '',
            newValue: 'peer-forget',
          }),
        ),
      );
      await page.clock.runFor(5000);
      assert.deepEqual(await stageState(page), offlineStage);
      assert.equal(await stageColor(page), 'blue');
      assert.equal(await page.locator('#lastAge').textContent(), '(2 min ago)');
    },
  ],
  ...[
    ['nothing new', false],
    ['the next generation', true],
  ].map(([kind, write]) => [
    `Q1357: a Forget in another tab during the restore decode shows ${kind} (Q1373)`,
    async (page) => {
      const blank = page.url();
      const old = await page.evaluate(() => Date.now() - 12 * 86_400_000);
      await page.evaluate(storeLastFrame, ['red', old]);
      await holdRestoreDecode(page, write);
      await openApp(page, false, false);
      await page.waitForFunction(() => globalThis.releaseRestore);
      assert.ok(await page.locator('#snap').isHidden());
      const at = await page.evaluate(() => Date.now() - 60_000);
      const peer = await page.context().newPage();
      try {
        await peer.goto(blank);
        await peer.evaluate(peerForget, 'peer-forget');
        if (write)
          await peer.evaluate(storeLastFrame, ['blue', at, 'peer-forget']);
      } finally {
        await peer.close();
      }
      await page.waitForFunction(
        (write) =>
          localStorage.getItem('ghostjack-forget-generation') ===
            'peer-forget' && !!localStorage.getItem('lastFrame') === write,
        write,
      );
      await page.evaluate(() => globalThis.releaseRestore());
      if (write) {
        await page.locator('#snap').waitFor({ state: 'visible' });
        assert.equal(
          await page.evaluate(() => globalThis.replacementDelivered),
          true,
        );
        assert.deepEqual(await shownStage(page), offlineStage);
        assert.equal(await stageColor(page), 'blue');
        assert.equal(
          await page.locator('#lastAge').textContent(),
          '(1 min ago)',
        );
      } else {
        for (let i = 0; i < 3; i++)
          await page.evaluate(
            () => new Promise((r) => requestAnimationFrame(r)),
          );
        await page.clock.runFor(3000);
        assert.deepEqual(await shownStage(page), emptyStage);
      }
    },
  ]),
  ...['after Jack out', 'while still connected'].map((when) => [
    `Q1365: a Forget in another tab ${when} clears the capture Jack out keeps on stage`,
    async (page) => {
      const blank = page.url();
      const connect = await openApp(page, false, false);
      await colorSnapshots(page, 'red', 'image/jpeg');
      await connect('A');
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      assert.equal(await stageColor(page), 'red');
      const forget = async () => {
        const peer = await page.context().newPage();
        try {
          await peer.goto(blank);
          await peer.evaluate(peerForget, 'peer-forget');
        } finally {
          await peer.close();
        }
        await page.waitForFunction(
          () =>
            localStorage.getItem('ghostjack-forget-generation') ===
              'peer-forget' && localStorage.getItem('lastFrame') === null,
        );
      };
      if (when === 'after Jack out') {
        await jackOut(page);
        await statusIs(page, /^Jacked out/);
        // Jack out keeps the very capture on stage, not a decoded restore.
        assert.match(await page.locator('#snap').getAttribute('src'), /^blob:/);
        assert.deepEqual(await stageState(page), offlineStage);
        await forget();
      } else {
        await forget();
        await page.clock.runFor(3000); // Three HUD ticks.
        // A connected tab keeps showing its own camera's output.
        assert.equal(await stageColor(page), 'red');
        await jackOut(page);
        await statusIs(page, /^Jacked out/);
      }
      await page.locator('#snap').waitFor({ state: 'hidden' });
      await page.clock.runFor(3000); // Three HUD ticks.
      assert.deepEqual(await shownStage(page), emptyStage);
      assert.equal(
        await page.evaluate(() => localStorage.getItem('lastFrame')),
        null,
      );
    },
  ]),
  [
    'Q1365: a capture taken after another tab forgot stays on stage after Jack out',
    async (page) => {
      const blank = page.url();
      const connect = await openApp(page, false, false);
      await colorSnapshots(page, 'red', 'image/jpeg');
      await connect('A');
      await page.waitForFunction(() => localStorage.getItem('lastFrame'));
      const peer = await page.context().newPage();
      try {
        await peer.goto(blank);
        await peer.evaluate(peerForget, 'peer-forget');
      } finally {
        await peer.close();
      }
      await page.waitForFunction(
        () => localStorage.getItem('lastFrame') === null,
      );
      await colorSnapshots(page, 'blue');
      await page.locator('#shot').click();
      await page.waitForFunction(
        () =>
          JSON.parse(localStorage.getItem('lastFrame') ?? 'null')?.forget ===
          'peer-forget',
      );
      assert.equal(await stageColor(page), 'blue');
      await jackOut(page);
      await statusIs(page, /^Jacked out/);
      // A late delivery of the older Forget's event leaves it alone.
      await page.evaluate(() =>
        dispatchEvent(
          new StorageEvent('storage', {
            key: 'ghostjack-forget-generation',
            oldValue: '',
            newValue: 'peer-forget',
          }),
        ),
      );
      await page.clock.runFor(3000); // Three HUD ticks.
      assert.deepEqual(await stageState(page), offlineStage);
      assert.equal(await stageColor(page), 'blue');
    },
  ],
  ...[
    [
      'Q1347: a four-choice question stays inside the desktop picture and leaves every warning glyph visible',
      [
        [390, 844],
        [900, 600],
        [1024, 600],
        [1440, 600],
        [1440, 900],
      ],
      true,
    ],
    ['Q1338: the stale caption clears controls at 900x600', [[900, 600]]],
    ['Q1338: the stale caption clears controls at 1024x600', [[1024, 600]]],
    [
      'Q1335: no stage control covers the stale caption on any screen width',
      [
        [320, 900],
        [390, 900],
        [900, 900],
        [1440, 900],
        [1440, 600],
      ],
    ],
  ].map(([name, sizes, question]) => [
    name,
    async (page) => {
      await showStaleFrame(page);
      if (question) {
        await page.evaluate(() => {
          globalThis.probe.pendingAsk = {
            id: 'test-question',
            question: 'Which of these saved views would you like to see next?',
            choices: [
              'The front window',
              'The bookshelf',
              'The kitchen counter',
              'The garden door',
            ],
            other: true,
          };
        });
        await page.clock.fastForward(2000);
        await page.getByRole('textbox', { name: 'Another answer' }).waitFor();
        assert.equal(await page.locator('#askChoices button').count(), 5);
      }
      const bar = page.locator('#lastBar');
      const overlaps = () =>
        bar.evaluate((bar) => {
          // Include the saved-shot keys directly below the stage.
          const others = [
            ...document.querySelectorAll(
              '#stage button, #stage .hud span, #model, #keys button',
            ),
          ]
            .filter((el) => el.getClientRects().length)
            .map((el) => [el, el.getBoundingClientRect()]);
          const glyphs = [];
          const walker = document.createTreeWalker(bar, NodeFilter.SHOW_TEXT);
          for (let node; (node = walker.nextNode());)
            for (let i = 0; i < node.data.length; i++) {
              if (!node.data[i].trim()) continue;
              const range = document.createRange();
              range.setStart(node, i);
              range.setEnd(node, i + 1);
              for (const rect of range.getClientRects())
                glyphs.push([node.data[i], rect]);
            }
          // The caption ignores the pointer; let it answer hit tests while we
          // ask what is on top of each glyph's center.
          bar.style.pointerEvents = 'auto';
          const problems = [];
          for (const [char, r] of glyphs) {
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            const top = document.elementFromPoint(x, y);
            if (!bar.contains(top))
              problems.push(`${char} under ${top?.ariaLabel || top?.id}`);
            for (const [el, o] of others)
              if (
                r.left < o.right &&
                o.left < r.right &&
                r.top < o.bottom &&
                o.top < r.bottom
              )
                problems.push(`${char} touches ${el.ariaLabel || el.id}`);
            if (r.left < 0 || r.right > window.innerWidth)
              problems.push(`${char} off the screen`);
          }
          bar.style.pointerEvents = '';
          return {
            text: bar.innerText,
            glyphs: glyphs.length,
            controls: others.filter(([el]) => el.closest('#stage')).length,
            slots: others.filter(([el]) => el.matches('#keys [data-slot]'))
              .length,
            fits: document.documentElement.scrollWidth <= window.innerWidth,
            problems,
          };
        });
      const states = [
        ['Stale', '5 min', '(5 min ago)'],
        ['Stale', '12 days', '(12 days ago)'],
        ...(question ? [] : [['SIGNAL LOST', '12 days', '(12 days ago)']]),
      ];
      for (const [state, when, ageText] of states) {
        if (state === 'SIGNAL LOST') {
          await jackOut(page);
          await statusIs(page, /^Jacked out/);
        } else if (when === '12 days') {
          // The longest age wording; jump the wall clock without replaying
          // every HUD tick, then let one tick rewrite the age.
          await page.clock.setSystemTime(
            await page.evaluate(() => Date.now() + 12 * 86_400_000),
          );
          await page.clock.fastForward(1000);
        }
        assert.equal(await page.locator('#frameState').textContent(), state);
        assert.equal(await page.locator('#lastAge').textContent(), ageText);
        for (const [width, height] of sizes) {
          await page.setViewportSize({ width, height });
          for (const theme of ['dark', 'light']) {
            await page.evaluate((theme) => {
              if (document.documentElement.dataset.theme !== theme)
                document.getElementById('theme').click();
            }, theme);
            if (question) {
              const picture = await page.locator('#stage').boundingBox();
              const form = await page.locator('#askBar').boundingBox();
              const warning = await bar.boundingBox();
              const inset = width >= 900 ? 8 : 0;
              assert.ok(
                warning.y >= picture.y + picture.height,
                'reserved caption row',
              );
              assert.ok(
                Math.abs(form.x - picture.x - inset) < 1,
                `left inset at ${width}`,
              );
              assert.ok(
                Math.abs(form.width - picture.width + 2 * inset) < 1,
                `form width at ${width}`,
              );
              if (width >= 900)
                assert.ok(
                  form.y >= picture.y &&
                    form.y + form.height <= picture.y + picture.height,
                );
              else assert.ok(form.y >= warning.y + warning.height);
            }
            const result = await overlaps();
            const at = `${width}x${height} ${theme}, ${state} ${when} old`;
            assert.ok(result.text.includes(state.toUpperCase()), at);
            assert.ok(result.text.includes(ageText.toUpperCase()), at);
            assert.ok(result.glyphs >= 29, `${at}: ${result.glyphs} glyphs`);
            assert.ok(result.controls >= 5, `${at}: ${result.controls}`);
            assert.equal(result.slots, 9, at);
            assert.ok(result.fits, at);
            assert.deepEqual(
              result.problems,
              [],
              `${at}: ${result.problems.join('; ')}`,
            );
          }
        }
      }
      if (question) {
        await page.clock.resume();
        await checkNoticeAccessibility(page);
      }
    },
    30_000,
  ]),
  [
    'Q1332/Q1336: a stale frame caption counts from its capture, with Stills off and after Jack out',
    async (page) => {
      await surveyApp(page, { shots: nineShots(10), aimPan: 0, paused: true });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await assertAim(page, 0, 0);
      assert.equal(await page.locator('#stills').inputValue(), '0');
      // The picture was taken during the paused settle, within a second of now.
      const capturedAt = await page.evaluate(() => Date.now());
      const image = page.locator('#snap');
      const previous = await image.getAttribute('src');
      const bar = page.locator('#lastBar');
      const age = page.locator('#lastAge');
      const state = page.locator('#frameState');
      const snapshots = () => page.evaluate(() => globalThis.probe.snapshots);
      let taken = await snapshots();
      const unchanged = async (when) => {
        assert.equal(await snapshots(), taken, `no picture was taken ${when}`);
        assert.equal(await image.getAttribute('src'), previous, when);
        assert.ok(await image.isVisible(), when);
      };
      // Five quiet minutes pass before anything fails, so the picture's age
      // and the time since the warning appeared differ (Q1336).
      await page.clock.fastForward(300_000);
      await unchanged('while the picture aged');
      assert.ok(await bar.isHidden());
      await page.evaluate(() => (globalThis.probe.snapshotFrame = new Blob()));
      await page.locator('#keys [data-slot="1"]').press('1');
      await page.waitForFunction(
        () =>
          document.getElementById('pose').textContent ===
          'Pan +10 · Tilt 0 (estimated, moving)',
      );
      await page.clock.fastForward(700);
      await page.clock.fastForward(300);
      await statusIs(page, /^Arrived\. Frame refresh failed: empty snapshot/);
      assert.ok(await bar.isVisible());
      assert.equal(await state.textContent(), 'Stale');
      assert.equal(await age.textContent(), '(5 min ago)');
      assert.equal(await image.getAttribute('src'), previous);
      taken = await snapshots(); // The failed recall's own request.
      await jackOut(page);
      await statusIs(page, /^Jacked out/);
      assert.ok(await bar.isVisible());
      assert.equal(await state.textContent(), 'SIGNAL LOST');
      assert.equal(await age.textContent(), '(5 min ago)');
      await unchanged('at Jack out');
      // Cross the next minute boundary (ages round to the nearest minute),
      // then ten minutes, offline and with no new picture.
      const until = async (sinceCapture) =>
        page.clock.fastForward(
          capturedAt + sinceCapture - (await page.evaluate(() => Date.now())),
        );
      await until(329_000);
      assert.equal(await age.textContent(), '(5 min ago)');
      await until(331_000);
      assert.equal(await age.textContent(), '(6 min ago)');
      await unchanged('in the sixth minute');
      await until(601_000);
      assert.equal(await age.textContent(), '(10 min ago)');
      assert.equal(await state.textContent(), 'SIGNAL LOST');
      assert.ok(await bar.isVisible());
      assert.equal(await page.locator('#stills').inputValue(), '0');
      await unchanged('ten minutes on');
    },
  ],
  [
    'Q1326: same-slot recall waits for the acknowledged nudge to settle',
    async (page) => {
      await surveyApp(page, { shots: nineShots(10), aimPan: 0, paused: true });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await assertAim(page, 0, 0);
      const image = page.locator('#snap');
      const previous = await image.getAttribute('src');
      const slot = page.locator('#keys [data-slot="1"]');
      const fullCount = () =>
        page.evaluate(() => globalThis.probe.fullSignals.length);
      await nudgeRight(page);
      await statusIs(page, /^Nudged one small step/);
      await assertAim(page, 10, 0);
      await colorSnapshots(page, 'red');
      await slot.press('1');
      assert.equal(await fullCount(), 1);
      await page.clock.fastForward(699);
      assert.equal(await fullCount(), 1);
      assert.equal(await image.getAttribute('src'), previous);
      assert.equal(await slot.getAttribute('aria-current'), null);
      await colorSnapshots(page, 'blue');
      await page.clock.fastForward(1);
      await statusIs(page, /^Fresh frame/);
      assert.equal(await stageColor(page), 'blue');
      assert.equal(await slot.getAttribute('aria-current'), 'location');
      await page.clock.fastForward(300);
      assert.equal(await fullCount(), 2);
    },
  ],
  ...[
    ...['save/save', 'clear/save', 'save/clear'].map((order) => [
      `Q912: a delayed ${order} acknowledgment preserves both tabs' destination and rollback (Q1302, Q1319, Q1323, Q1324)`,
      order,
    ]),
    [
      'Q1321: an empty recall frame after rollback leaves the old picture marked stale',
      'save/save',
      'empty',
    ],
    [
      'Q1322: a partial recall body times out after arrival and releases the frame request',
      'save/save',
      'partial',
    ],
  ].map(([name, order, failure]) => [
    `${name} (Q1333)`,
    async (page) => {
      const second = await shotPeers(page, -30, 30);
      await second
        .locator('.pad [data-dy="10"]')
        .evaluate((button) => button.click());
      await statusIs(second, /^Nudged one small step/);
      await second.clock.fastForward(1200);
      await dragOffCenterCrop(second);
      await page.evaluate(() => (globalThis.probe.holdShotAck = true));
      if (order.startsWith('clear')) await clearShotSlot(page, 1);
      else await setSlot(page, 1, 'older');
      await page.waitForFunction(() => globalThis.probe.releaseShotAck);
      const cleared = order.endsWith('clear');
      if (cleared) await clearShotSlot(second, 1);
      else await setSlot(second, 1, 'latest');
      await statusIs(
        second,
        cleared ? /^Shot 1 cleared/ : /^Shot 1 saved: latest/,
      );
      const expected = cleared
        ? null
        : {
            name: 'latest',
            pan: 30,
            tilt: 10,
            crop: [0.125, 0.5, 0.25, 0.25],
          };
      assert.deepEqual(
        await second.evaluate(async () => (await globalThis.peerShots())[0]),
        expected,
      );
      await page.evaluate(() => globalThis.probe.releaseShotAck());
      const label = cleared ? '1: center (empty)' : '1: latest';
      await page.waitForFunction(
        (expected) =>
          document.querySelector('#keys [data-slot="1"]').title === expected,
        label,
      );
      await settleShotPics(second);
      await page.clock.resume();
      // Move the writer off its saved pose so it must recall both axes too.
      if (!cleared) {
        await second.locator('#recenter').press('Enter');
        await statusIs(second, /^There\./);
      }
      for (const [tab, displacement] of [
        [page, cleared ? [30, 0] : [60, 10]],
        [second, cleared ? [-30, -10] : [30, 10]],
      ]) {
        const slot = tab.locator('#keys [data-slot="1"]');
        assert.equal(await slot.getAttribute('title'), label);
        // The rejected edit and the live view use a third framing (1.25x).
        await colorSnapshots(tab, 'red');
        const zoom = tab.locator('#zoom');
        await zoom.press('Home');
        await zoom.press('ArrowRight');
        await statusIs(tab, /^Hold that frame\. Zoomed snapshot taken/);
        await tab.evaluate(() => {
          globalThis.probe.rejectShotPost = true;
          globalThis.probe.travelMs = 2000;
          globalThis.probe.travelRequests = [];
        });
        await setSlot(tab, 1, 'rejected');
        await statusIs(tab, /^Shot not saved: rejected/);
        assert.equal(
          await slot.getAttribute('title'),
          label,
          'rollback uses the bridge slot',
        );
        const image = tab.locator('#snap');
        const previous = await image.getAttribute('src');
        assert.equal(await stageColor(tab), 'red');
        if (failure === 'partial') {
          await tab.route('**/partial-recall.jpg', (route) => route.continue());
          await tab.evaluate(
            () => (globalThis.probe.nativeFull = '/partial-recall.jpg'),
          );
        }
        await tab.clock.pauseAt(await tab.evaluate(() => Date.now() + 1500));
        await tab.evaluate(() => (globalThis.probe.recallEvents = []));
        await trackFrameDecodes(tab);
        const probesBefore = await tab.evaluate(
          () => globalThis.probe.profiledSignals?.length ?? 0,
        );
        await slot.focus();
        await tab.keyboard.press('1');
        const destination = cleared ? 'Pan 0 · Tilt 0' : 'Pan +30 · Tilt +10';
        await tab.waitForFunction(
          (pose) => document.getElementById('pose').textContent === pose,
          destination + ' (estimated, moving)',
        );
        // Q1331/Q1333: the bridge's receipt says 2,000 ms. Through its last
        // millisecond the camera is still turning (the fixture keeps red),
        // so no arrival, no full capture and no picture change may happen.
        // Step through the 500 ms first probe and 150 ms comparison cadence.
        // Native bitmap decodes must finish before advancing again, or a
        // blank-frame guard mutation can pass without comparing two frames.
        for (const step of [...Array(19).fill(100), 99]) {
          await tab.clock.runFor(step);
          await tab.evaluate(() => Promise.all(globalThis.probe.decodes));
        }
        await settleFrameDecodes(tab);
        assert.ok(
          (await tab.evaluate(
            () => globalThis.probe.profiledSignals?.length ?? 0,
          )) -
            probesBefore >=
            2,
          'at least two travel probes ran before the receipt time',
        );
        const events = () => tab.evaluate(() => globalThis.probe.recallEvents);
        assert.deepEqual(
          await events(),
          ['travel'],
          'no arrival or full capture before the receipt time',
        );
        assert.equal(await image.getAttribute('src'), previous);
        assert.equal(await stageColor(tab), 'red');
        assert.equal(await slot.getAttribute('aria-current'), null);
        // Only a request made after this point can return the blue arrival frame.
        if (failure === 'empty')
          await tab.evaluate(
            () => (globalThis.probe.snapshotFrame = new Blob()),
          );
        else await colorSnapshots(tab, 'blue');
        await tab.clock.runFor(1);
        await tab.waitForFunction(() =>
          globalThis.probe.recallEvents.includes('travel/done'),
        );
        assert.equal(await slot.getAttribute('aria-current'), 'location');
        await tab.waitForFunction(() =>
          globalThis.probe.recallEvents.includes('full snapshot'),
        );
        assert.deepEqual(await events(), [
          'travel',
          'travel/done',
          'full snapshot',
        ]);
        assert.deepEqual(
          await tab.evaluate(() =>
            globalThis.probe.travelRequests.map(({ dx, dy }) => [dx, dy]),
          ),
          [displacement],
        );
        assert.equal(await zoom.inputValue(), cleared ? '1' : '4');
        assert.deepEqual(
          await tab.evaluate(
            () => globalThis.probe.fullCrop?.split(',').map(Number) ?? null,
          ),
          expected?.crop ?? null,
        );
        await tab.clock.resume();
        if (failure === 'partial') {
          await tab.waitForFunction(
            () => globalThis.probe.fullRead?.bodyStarted,
          );
          // Q1331: the read's 30-second deadline starts when it is asked
          // for. One millisecond before it, the body is still open.
          await tab.clock.pauseAt(
            await tab.evaluate(() => globalThis.probe.fullAt + 29_999),
          );
          assert.deepEqual(
            await tab.evaluate(() => [
              globalThis.probe.fullRead.bodySettled,
              globalThis.probe.fullSignals.at(-1).aborted,
            ]),
            [false, false],
          );
          // The deadline is armed within a millisecond of the request.
          await tab.clock.fastForward(2);
          assert.equal(
            await tab.evaluate(
              () => globalThis.probe.fullSignals.at(-1).aborted,
            ),
            true,
          );
          await tab.clock.resume();
          await tab.waitForFunction(
            () => globalThis.probe.fullRead.bodySettled,
          );
        }
        if (failure) {
          await tab.waitForFunction(() =>
            document
              .querySelector('#keys [data-slot="1"]')
              .hasAttribute('aria-current'),
          );
          assert.equal(await slot.getAttribute('aria-current'), 'location');
          assert.equal(
            (await cellState(tab)).pose,
            destination + ' (estimated)',
          );
          assert.match(
            await tab.locator('#status').innerText(),
            failure === 'partial'
              ? /^Arrived\. Frame refresh failed: the bridge did not answer in time/
              : /^Arrived\. Frame refresh failed: empty snapshot response/,
          );
          assert.equal(await image.getAttribute('src'), previous);
          assert.equal(await image.isVisible(), true);
          assert.match(
            await image.getAttribute('alt'),
            /previous camera frame/i,
          );
          assert.match(await tab.locator('#lastBar').innerText(), /stale/i);
          assert.equal(await tab.locator('#lastBar').isVisible(), true);
        } else {
          await statusIs(tab, /^There\./);
          assert.equal(await stageColor(tab), 'blue');
        }
      }
    },
    20_000, // Two tabs each complete a separate rollback, trip and frame read.
  ]),
  ...['partial', 'held'].map((frame) => [
    `Q1328: a long recall selects its slot and says it is refreshing as soon as travel is done (${frame} frame)`,
    async (page) => {
      const { slot, image, events } = await farRecall(page, frame);
      await page.waitForFunction(() =>
        globalThis.probe.recallEvents.includes('full snapshot'),
      );
      assert.deepEqual(await events(), [
        'travel',
        'travel/done',
        'full snapshot',
      ]);
      if (frame === 'partial') {
        await page.waitForFunction(
          () => globalThis.probe.fullRead?.bodyStarted,
        );
        // Well into the frame's 30-second deadline, motion is long over.
        await page.clock.fastForward(25_900);
      }
      const arrived = async () => {
        assert.match(
          await page.locator('#status').innerText(),
          /^Arrived\. Refreshing the frame\./,
        );
        assert.equal(await slot.getAttribute('aria-current'), 'location');
        assert.equal(
          (await cellState(page)).pose,
          'Pan +40 · Tilt 0 (estimated)',
        );
        assert.match(await image.getAttribute('alt'), /previous camera frame/i);
        assert.equal(await page.locator('#lastBar').isVisible(), true);
        assert.match(await page.locator('#lastBar').innerText(), /refreshing/i);
        assert.equal(await stageColor(page), 'red');
      };
      await arrived();
      if (frame === 'partial') {
        assert.equal(
          await page.evaluate(() => globalThis.probe.fullRead.bodySettled),
          false,
        );
        await page.clock.fastForward(4_200);
        await statusIs(
          page,
          /^Arrived\. Frame refresh failed: the bridge did not answer in time/,
        );
        assert.match(await page.locator('#lastBar').innerText(), /stale/i);
        assert.equal(await slot.getAttribute('aria-current'), 'location');
        return;
      }
      // The owned read replaces the pending picture when it lands.
      await page.evaluate(() => globalThis.probe.releaseHeldFrame());
      await statusIs(page, /^There\./);
      assert.equal(await image.getAttribute('alt'), 'Latest camera snapshot');
      assert.equal(await page.locator('#lastBar').isVisible(), false);
      assert.equal(await stageColor(page), 'blue');
      assert.equal(await slot.getAttribute('aria-current'), 'location');
    },
  ]),
  [
    'Q1327: a superseded recall frame that times out cannot overwrite a newer snapshot error',
    async (page) => {
      const { slot, image } = await farRecall(page, 'partial');
      await page.waitForFunction(() => globalThis.probe.fullRead?.bodyStarted);
      // The newer snapshot gets an empty body while the recall's is held.
      await page.evaluate(() => {
        globalThis.probe.nativeFull = null;
        globalThis.probe.snapshotFrame = new Blob();
        document.getElementById('shot').click();
      });
      await page.waitForFunction(emptySnapshotFailed);
      // Now the older recall read hits its own deadline and settles.
      await page.clock.fastForward(30_001);
      await page.waitForFunction(
        () =>
          globalThis.probe.fullSignals[0].aborted &&
          globalThis.probe.fullRead.bodySettled,
      );
      await page.clock.runFor(500);
      assert.equal(await page.evaluate(emptySnapshotFailed), true);
      assert.match(await image.getAttribute('alt'), /failed refresh/i);
      assert.match(await page.locator('#lastBar').innerText(), /stale/i);
      assert.equal(await stageColor(page), 'red');
      assert.equal(await slot.getAttribute('aria-current'), 'location');
    },
  ],
  [
    'Q912: a stale peer record cannot replace the slot returned by the bridge',
    async (page) => {
      const second = await shotPeers(page, 10, 30);
      await colorSnapshots(second, 'red');
      await setSlot(second, 1, 'latest');
      await statusIs(second, /^Shot 1 saved: latest/);
      await second.evaluate(() => document.getElementById('shot').click());
      await second.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ) || '{}',
          )[1]?.pose === '30,0,',
      );
      await settleShotPics(second);
      const picture = JSON.parse(await rawPics(second))[1].u;
      await second.evaluate(() => (globalThis.probe.holdPeerRead = true));
      // A peer running an older page publishes a delayed clear acknowledgment.
      await page.evaluate(() => {
        const key = 'gm-shotedit:gm-shotpics:' + location.origin + '/A:1';
        const record = JSON.parse(localStorage.getItem(key));
        localStorage.setItem(
          key,
          JSON.stringify({
            ...record,
            at: record.at + 1000,
            clear: true,
            shot: null,
          }),
        );
      });
      await second.waitForFunction(() => globalThis.probe.releasePeerRead);
      const slot = second.locator('#keys [data-slot="1"]');
      assert.equal(await slot.isDisabled(), true);
      await second.evaluate(() => globalThis.probe.releasePeerRead());
      await second.waitForFunction(
        () => !document.querySelector('#keys [data-slot="1"]').disabled,
      );
      assert.equal(await slot.getAttribute('title'), '1: latest');
      assert.ok(
        (await slot.evaluate((b) => b.style.backgroundImage)).includes(picture),
      );
      await second.evaluate(() => (globalThis.probe.rejectShotPost = true));
      await setSlot(second, 1, 'rejected');
      await statusIs(second, /^Shot not saved: rejected/);
      assert.equal(await slot.getAttribute('title'), '1: latest');
    },
  ],
  [
    'Q913: a quota-limited thumbnail retries while peer edits and keyboard recall work',
    async (page) => {
      const second = await shotPeers(page, 10, 15);
      await settleFirstSnapshot(second);
      await setSlot(second, 2, 'abcdefghijklmnopqrstuvwx');
      await statusIs(second, /^Shot 2 saved:/);
      await settleShotPics(second);
      await page.waitForFunction(() =>
        document
          .querySelector('#keys [data-slot="2"]')
          .title.includes('abcdefghijklmnopqrstuvwx'),
      );
      await page.evaluate(() => {
        for (let n = 1; n <= 9; n++)
          localStorage.removeItem(
            'gm-shotpics:' + location.origin + '/A:slot:' + n,
          );
      });
      await fillShotQuota(page);
      const before = await page
        .locator('#keys [data-slot="1"]')
        .evaluate((b) => b.style.backgroundImage);
      await colorSnapshots(page, 'red');
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction((previous) => {
        const shown = document.querySelector('#keys [data-slot="1"]').style
          .backgroundImage;
        return shown && shown !== previous;
      }, before);
      await settleShotPics(page);
      await setSlot(second, 2, 'short');
      await statusIs(second, /^Shot 2 saved: short/);
      await page.waitForFunction(
        () =>
          document.querySelector('#keys [data-slot="2"]').title === '2: short',
      );
      assert.equal(await page.locator('#keys [data-slot]:disabled').count(), 0);
      assert.ok(!JSON.parse((await rawPics(page)) || '{}')[1]?.u);
      await page.clock.fastForward(31000);
      await settleShotPics(page);
      assert.equal(await page.locator('#keys [data-slot]:disabled').count(), 0);
      await page.keyboard.press('3');
      await page.waitForFunction(() => globalThis.probe.travelRequests.length);
      assert.equal(
        await page.evaluate(() => globalThis.probe.travelRequests[0].dx),
        20,
      );
      await page.evaluate(() => localStorage.removeItem('quota-fill-0'));
      await page.clock.fastForward(31000);
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ) || '{}',
          )[1]?.u,
      );
      assert.equal((await shotPicRecords(page)).A[1], 'red');
    },
  ],
  ...['per-slot', 'legacy'].map((format) => [
    `Q901: a quota-limited ${format} clear survives a peer pending capture`,
    async (page) => {
      const second = await shotPeers(page);
      await colorSnapshots(page, 'red');
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ) || '{}',
          )[1]?.u,
      );
      let survivingPicture;
      if (format === 'legacy') {
        survivingPicture = await page.evaluate(() => {
          const key = 'gm-shotpics:' + location.origin + '/A';
          const picture = JSON.parse(localStorage.getItem(key + ':slot:1'));
          // Slot 2 is at pan 20; its picture names that view (Q1124).
          const second = { ...picture, pose: '20,0,' };
          localStorage.setItem(key, JSON.stringify({ 1: picture, 2: second }));
          localStorage.removeItem(key + ':slot:1');
          return second;
        });
      }
      await second.waitForFunction(
        () =>
          document.querySelector('#keys [data-slot="1"]').style.backgroundImage,
      );
      const holder = await holdPictureLock(page);
      await colorSnapshots(second, 'blue');
      await second.evaluate(() => document.getElementById('shot').click());
      await second.waitForFunction(async () =>
        (await navigator.locks.query()).pending.some(
          (lock) => lock.name === 'gm-shotpics',
        ),
      );
      await fillShotQuota(page);
      await clearShotSlot(page, 1);
      await statusIs(page, /^Shot 1 cleared\./);
      const cleared = await page.evaluate(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )[1],
      );
      assert.equal(cleared.cleared.clear, true);
      await holder.evaluate(() => globalThis.releasePictures());
      await settleShotPics(second);
      await settleShotPics(page);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const after = await page.evaluate(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )[1],
      );
      assert.ok(!after?.u, 'the stale peer must not restore a picture');
      if (format === 'legacy')
        assert.deepEqual(JSON.parse(await rawPics(page))[2], survivingPicture);
      assert.equal(
        await second
          .locator('#keys [data-slot="1"]')
          .evaluate((b) => b.style.backgroundImage),
        '',
      );
    },
  ]),
  ...['Stop', 'featureless give-up', 'search cap', 'measured range'].map(
    (ending) => [
      `Q852/Q853: Find limits ${ending} settles a travelling survey with a held decode`,
      async (page) => {
        await surveyApp(page, {
          shots: nineShots(30),
          calibrated: true,
          paused: true,
        });
        await settleFirstSnapshot(page);
        // HTTP completion precedes the initial sphere bitmap decode (Q854).
        await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
        const priorPaint = await page.evaluate(() =>
          globalThis.gjSpherePainted(),
        );
        assert.ok(priorPaint > 0);
        // Q1220: hold only the survey's own picture bodies. A startup decode
        // that lands after the gate (here forced on purpose) passes through
        // instead of being counted as a survey decode.
        await holdDecodes(page, false, { profiledOnly: true });
        await page.evaluate(async () => {
          const canvas = document.createElement('canvas');
          const blob = await new Promise((r) => canvas.toBlob(r));
          globalThis.probe.lateDecode = createImageBitmap(blob);
        });
        assert.deepEqual(
          await page.evaluate(() => [
            globalThis.probe.heldDecodes,
            globalThis.probe.passedDecodes,
          ]),
          [0, 1],
          'a late non-survey decode must not count as a held survey decode',
        );
        await page.evaluate(async () =>
          (await globalThis.probe.lateDecode).close(),
        );
        await page.evaluate(() => {
          globalThis.probe.travelMs = 2000;
          document.getElementById('keyAll').click();
        });
        await page.waitForFunction(() =>
          /^Pan \+30 .*moving/.test(
            document.getElementById('pose').textContent,
          ),
        );
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.travelRequests),
          [{ dx: 30, dy: 0, trackAim: true }],
        );
        // Q854 keeps Find from taking a neck that is physically still moving.
        assert.equal(await page.locator('#limitsGo').isDisabled(), true);
        await page.clock.runFor(510);
        await page.waitForFunction(() => globalThis.probe.heldDecodes === 1);
        // The trip ceiling releases movement even while its decode is held.
        // The survey then waits on its final picture: Find can take over here.
        await page.clock.runFor(1500);
        await page.waitForFunction(() => globalThis.probe.heldDecodes === 2);
        assert.deepEqual(await page.evaluate(() => globalThis.probe.done), [
          'A',
        ]);
        assert.doesNotMatch((await cellState(page)).pose, /moving/);
        assert.equal((await cellState(page)).now, 9);
        const infoBefore = await page.locator('#limitsInfo').textContent();
        const aimPostsBefore = await page.evaluate(
          () => globalThis.probe.aimPosts.length,
        );
        await page.evaluate(() => {
          const probe = globalThis.probe;
          probe.surveyPictureSignal = probe.profiledSignals.at(-1);
          probe.restoreDecodes();
        });
        // Q1219: one ending succeeds in a textured room, so the handoff is
        // proven to reach a measured range, its save and the Sweep.
        if (ending === 'measured range') {
          await page.evaluate(() => (globalThis.probe.travelMs = 800));
          await installFindRoom(page);
        } else
          await page.evaluate(() => {
            const probe = globalThis.probe;
            probe.holdProfiled = true;
            // Every walk's progress line reports its measured steps.
            probe.walkSteps = [];
            new MutationObserver((records) => {
              for (const record of records)
                for (const node of record.addedNodes) {
                  const m = /: (\d+) steps\.$/.exec(node.textContent);
                  if (m) probe.walkSteps.push(Number(m[1]));
                }
            }).observe(document.getElementById('limitsInfo'), {
              childList: true,
              characterData: true,
              subtree: true,
            });
          });
        await page.evaluate(() => {
          globalThis.probe.findStartedAt = Date.now();
          document.getElementById('limitsGo').click();
        });
        if (ending !== 'measured range')
          await page.waitForFunction(() => globalThis.probe.resumeProfiled);
        assert.equal(
          await page.evaluate(
            () => globalThis.probe.surveyPictureSignal.aborted,
          ),
          true,
          'Find must abort the pending survey picture when it takes ownership',
        );
        assert.equal((await cellState(page)).now, 0);
        assert.equal(
          await page.locator('#grid').evaluate((el) => el.hidden),
          true,
        );
        const status = (await cellState(page)).status;
        // Actually resolve both old decodes; a late survey cannot reclaim
        // Find's status, grid, sphere or thumbnails after ownership changes.
        await page.evaluate(async () => {
          globalThis.probe.releaseDecodes();
          await Promise.all(globalThis.probe.decodes);
        });
        await page.clock.runFor(50);
        assert.equal((await cellState(page)).status, status);
        assert.equal((await cellState(page)).fresh, 0);
        assert.equal(await rawPics(page), null);
        // Find previews in a separate sphere. The original room must retain
        // its first picture and receive nothing from the superseded survey.
        assert.equal(
          await page.evaluate(() => globalThis.gjSpherePainted()),
          priorPaint,
        );
        if (ending === 'measured range') {
          await advanceFindUntil(page, async () =>
            (await page.locator('#status').textContent()).includes(
              'Estimated range saved',
            ),
          );
          const saved = await page.evaluate(() =>
            globalThis.probe.aimPosts.at(-1),
          );
          assert.equal(saved?.[0], 'A', 'the owning bridge saves the range');
          const {
            panMin,
            panMax,
            tiltMin,
            tiltMax,
            fovH,
            fovV,
            tiltDegPerUnit,
          } = saved[1];
          assert.deepEqual(
            [panMin, panMax, tiltMin, tiltMax],
            [-60, 60, -20, 20],
          );
          // A 40-pixel shift per 10 pan units measures a roughly 96-degree lens.
          assert.ok(Math.abs(fovH - 96) < 2, `measured fovH ${fovH}`);
          assert.deepEqual((await cachedAim(page, 'A')).lens, {
            fovH,
            fovV,
            tiltDegPerUnit,
          });
          assert.match(
            await page.locator('#limitsInfo').textContent(),
            /pan 12 steps of 10/,
          );
          // The superseded survey still left no thumbnails behind.
          assert.equal(await rawPics(page), null);
          // After its pause, the Sweep fills the rest of A's room.
          const trips = await page.evaluate(
            () => globalThis.probe.travels.length,
          );
          await page.clock.fastForward(1500);
          let travels = trips;
          for (let i = 0; i < 40 && travels === trips; i++) {
            await page.waitForTimeout(50);
            travels = await page.evaluate(
              () => globalThis.probe.travels.length,
            );
          }
          assert.ok(travels > trips, 'the Sweep must start after the save');
          const sweepTrip = await page.evaluate(
            (n) => globalThis.probe.travels[n],
            trips,
          );
          assert.equal(sweepTrip[0], 'A', 'the Sweep runs on the owner');
          // It starts at one end of the measured range: the left column.
          assert.equal(sweepTrip[1].dx, -60);
          return;
        }
        if (ending === 'Stop')
          await page.evaluate(() =>
            document.getElementById('limitsStop').click(),
          );
        else if (ending === 'search cap')
          // A camera move that never answers, held well past the 20 s
          // picture deadline: only the overall 20-minute cap can end it.
          await page.evaluate(() => (globalThis.probe.holdMove = true));
        await page.evaluate(() => {
          globalThis.probe.holdProfiled = false;
          globalThis.probe.resumeProfiled();
        });
        if (ending === 'search cap') {
          for (let i = 0; i < 30; i++) {
            if (await page.evaluate(() => !!globalThis.probe.resumeMove)) break;
            await page.clock.fastForward(1500);
            await page.waitForTimeout(20);
          }
          await page.waitForFunction(() => globalThis.probe.resumeMove);
          const heldAt = await page.evaluate(() => Date.now());
          const elapsed =
            heldAt -
            (await page.evaluate(() => globalThis.probe.findStartedAt));
          await page.clock.fastForward(20 * 60 * 1000 - elapsed - 1);
          // Just before expiry: Find still owns the camera.
          assert.equal(
            await page.locator('#limitsStop').evaluate((el) => el.hidden),
            false,
            'Find must still run 1 ms before its overall cap',
          );
          assert.equal(await page.locator('#limitsGo').isDisabled(), true);
          assert.equal((await cellState(page)).status, status);
          assert.ok(
            (await page.evaluate(() => Date.now())) - heldAt > 20000,
            'the held move outlasted the picture deadline',
          );
          await page.clock.fastForward(1);
        }
        if (ending === 'featureless give-up') {
          for (let i = 0; i < 30; i++) {
            if (await page.locator('#limitsStop').evaluate((el) => el.hidden))
              break;
            await page.clock.fastForward(1500);
            await page.waitForTimeout(20);
          }
        }
        await findIdle(page);
        assert.match(
          (await cellState(page)).status,
          ending === 'Stop'
            ? /The neck could be anywhere/
            : /^Mapping gave up \(a step or time cap/,
        );
        // Stop came before any step; the other two endings sent steps, so
        // their pose is no longer measured (Q1216).
        const moved = ending !== 'Stop';
        if (ending === 'search cap') {
          assert.equal(
            (await page.evaluate(() => Date.now())) -
              (await page.evaluate(() => globalThis.probe.findStartedAt)),
            20 * 60 * 1000,
            'the overall search cap, not a picture deadline, ended Find',
          );
          assert.equal(await page.evaluate(() => globalThis.probe.moves), 1);
          await page.evaluate(() => {
            globalThis.probe.holdMove = false;
            globalThis.probe.resumeMove();
          });
          await page.clock.fastForward(2000);
          assert.equal(await page.evaluate(() => globalThis.probe.moves), 1);
        }
        if (ending === 'featureless give-up') {
          // Featureless pictures: every small step measured zero movement.
          // Each walk stops at its third still step past the backlash; that
          // fifth step returns before reporting, so 10 steps leave 8 lines.
          assert.deepEqual(
            await page.evaluate(() => globalThis.probe.walkSteps),
            Array(8).fill(0),
          );
          assert.equal(await page.evaluate(() => globalThis.probe.moves), 10);
        }
        if (ending === 'Stop')
          assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
        // Nothing was measured: no trip back, no saved range, no new info.
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.travelRequests),
          [{ dx: 30, dy: 0, trackAim: true }],
        );
        // The page may re-share its pose, but never a new range or lens.
        for (const [bridge, aim] of await page.evaluate(
          (n) => globalThis.probe.aimPosts.slice(n),
          aimPostsBefore,
        ))
          assert.deepEqual(
            [
              bridge,
              aim.panMin,
              aim.panMax,
              aim.tiltMin,
              aim.tiltMax,
              aim.fovH,
            ],
            ['A', -100, 100, -20, 20, 60],
          );
        assert.equal(
          await page.locator('#limitsInfo').textContent(),
          infoBefore,
        );
        assert.doesNotMatch((await cellState(page)).pose, /moving/);
        if (moved) {
          assert.match((await cellState(page)).status, /Position unknown/);
          assert.match(
            (await cellState(page)).pose,
            /^Position unknown\. Run Find limits/,
          );
        } else assert.match((await cellState(page)).pose, /^Pan \+30 · Tilt 0/);
        // Q1222: the explicit manual Snapshot, not a quiet refresh.
        const snapshots = await page.evaluate(() => globalThis.probe.snapshots);
        assert.doesNotMatch((await cellState(page)).status, /Snapshot taken/);
        await colorSnapshots(page, 'red');
        await page.evaluate(() => document.getElementById('shot').click());
        await statusIs(page, /Snapshot taken|^Fresh frame/);
        assert.match(
          (await cellState(page)).status,
          /^Hold that frame\. Snapshot taken\.$/,
          'the Snapshot button must take the manual path',
        );
        assert.equal(
          await page.evaluate(() => globalThis.probe.snapshots),
          snapshots + 1,
        );
        if (moved) {
          // Q1216: the picture is shown and kept for Download, but it is
          // filed neither into thumbnails nor into the room.
          await page.clock.runFor(50);
          await settleShotPics(page);
          assert.equal(await rawPics(page), null);
          assert.equal(
            await page.evaluate(() => globalThis.gjSpherePainted()),
            priorPaint,
          );
          assert.equal(await page.locator('#shotDl').isDisabled(), false);
          return;
        }
        // The durable thumbnails prove the manual press captured a picture.
        await page.waitForFunction(() => {
          const pics = JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ) || '{}',
          );
          return Object.keys(pics).length === 9;
        });
        assert.deepEqual(
          (await shotPicRecords(page)).A,
          Object.fromEntries(
            [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [n, 'red']),
          ),
        );
        // Q1221: the same capture is painted into the room at its known pose
        // (pan +30 of a 350-degree, 200-unit range: yaw 52.5 degrees). The
        // first picture at yaw 0 stays.
        let painted = priorPaint;
        for (let i = 0; i < 20 && painted === priorPaint; i++) {
          await page.waitForTimeout(50);
          painted = await page.evaluate(() => globalThis.gjSpherePainted());
        }
        assert.equal(
          painted,
          priorPaint + 1,
          'the manual snapshot must paint the panorama',
        );
        await page.clock.fastForward(4001); // the panorama's quiet autosave
        let stored = null;
        for (let i = 0; i < 40 && stored?.at !== 'red'; i++) {
          await page.waitForTimeout(100);
          stored = await readSphere(page, 'A', 52.5);
        }
        assert.equal(stored?.at, 'red', 'new panorama pixel at yaw 52.5');
        assert.notEqual(stored.center, 'red');
      },
      // Room for the paint, autosave and Sweep waits to reach their own
      // assertions instead of the default 10 s case limit.
      30000,
    ],
  ),
  ...['after its first accepted step', 'before its first move'].map(
    (moment) => [
      `Q1216: Cancel ${moment} decides whether Snapshot may file the view under the shown pose`,
      async (page) => {
        const moved = moment === 'after its first accepted step';
        await surveyApp(page, {
          shots: nineShots(0),
          calibrated: true,
          paused: true,
        });
        // Blue is the view at pan 0, where all nine shots point.
        await colorSnapshots(page, 'blue');
        await settleFirstSnapshot(page);
        // Thumbnails are re-encoded: name each by its dominant channel.
        const tints = async () =>
          Object.fromEntries(
            Object.entries((await shotPicRecords(page)).A ?? {}).map(
              ([n, c]) => {
                if (c === 'red') return [n, 'red'];
                const [r, g, b] = c.split(',').map(Number);
                return [
                  n,
                  b > 200 && r < 60 && g < 60
                    ? 'blue'
                    : g > 200 && r < 60 && b < 60
                      ? 'green'
                      : c,
                ];
              },
            ),
          );
        const nine = (tint) =>
          Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [n, tint]));
        const blue = nine('blue');
        await page.waitForFunction(
          () =>
            Object.keys(
              JSON.parse(
                globalThis.testStoredPictures(
                  'gm-shotpics:' + location.origin + '/A',
                ) || '{}',
              ),
            ).length === 9,
        );
        await settleShotPics(page);
        assert.deepEqual(await tints(), blue);
        await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
        const painted = await page.evaluate(() => globalThis.gjSpherePainted());
        if (moved) {
          await page.locator('#limitsGo').evaluate((b) => b.click());
          for (let i = 0; i < 40; i++) {
            if (await page.evaluate(() => globalThis.probe.moves)) break;
            await page.clock.fastForward(100);
            await page.waitForTimeout(10);
          }
        } else {
          await page.evaluate(() => {
            globalThis.probe.holdProfiled = true;
            document.getElementById('limitsGo').click();
          });
          await page.waitForFunction(() => globalThis.probe.resumeProfiled);
        }
        await page.locator('#limitsStop').evaluate((b) => b.click());
        await page.evaluate(() => {
          globalThis.probe.holdProfiled = false;
          globalThis.probe.resumeProfiled?.();
        });
        await findIdle(page);
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.moveRequests ?? []),
          moved ? [['A', { dx: -10, dy: 0, speed: 100 }]] : [],
        );
        // The neck now sees red (one step left of 0). Unmoved, it still
        // looks at 0, which a later picture shows in green.
        await colorSnapshots(page, moved ? 'red' : 'lime');
        const state = await cellState(page);
        if (moved) {
          assert.match(state.status, /could be anywhere.*Position unknown/);
          assert.match(state.status, /Snapshot and Download still work/);
          assert.match(state.status, /Find limits/);
          assert.match(state.pose, /^Position unknown\. Run Find limits/);
        } else {
          assert.doesNotMatch(state.status, /Position unknown/);
          assert.match(state.pose, /^Pan 0 /);
        }
        await page.evaluate(() => document.getElementById('shot').click());
        await statusIs(page, /^Hold that frame\. Snapshot taken\./);
        // A manual Snapshot is always kept for Download.
        assert.equal(await page.locator('#shotDl').isDisabled(), false);
        assert.deepEqual(await stageColor(page), moved ? 'red' : [0, 255, 0]);
        if (moved) {
          await page.clock.runFor(50);
          await page.waitForTimeout(50);
          await settleShotPics(page);
          assert.deepEqual(
            await tints(),
            blue,
            'no pan 0 thumbnail may take the view one step away',
          );
          assert.equal(
            await page.evaluate(() => globalThis.gjSpherePainted()),
            painted,
            'the panorama may not paint the view at the stale pose',
          );
          assert.equal((await cachedAim(page, 'A')).findInterrupted, true);
          // ALL travels relative to the stale pose: refused until Find.
          await page.locator('#keyAll').evaluate((b) => b.click());
          await statusIs(page, /Position unknown\. Run Find limits/);
          assert.deepEqual(
            await page.evaluate(() => globalThis.probe.travelRequests),
            [],
          );
        } else {
          await page.waitForFunction(
            (painted) => globalThis.gjSpherePainted() > painted,
            painted,
          );
          for (let i = 0; i < 20; i++) {
            const pics = await tints();
            if (Object.values(pics).every((c) => c === 'green')) break;
            await page.clock.runFor(50);
            await page.waitForTimeout(20);
          }
          assert.deepEqual(await tints(), nine('green'));
          assert.equal((await cachedAim(page, 'A')).findInterrupted, undefined);
        }
      },
    ],
  ),
  [
    'Q1218: Cancel before the first Find move keeps a seeded panorama through a late survey decode',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(30),
        calibrated: true,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
      // Exact pixels and coverage of the room before anything else runs.
      const seeded = () =>
        page.evaluate(() => {
          const canvas = globalThis.gjSphereCanvas();
          const data = canvas
            .getContext('2d')
            .getImageData(0, 0, canvas.width, canvas.height).data;
          let hash = 2166136261,
            lit = 0;
          for (let i = 0; i < data.length; i++) {
            hash = Math.imul(hash ^ data[i], 16777619) >>> 0;
            if (i % 4 === 3 && data[i]) lit++;
          }
          return { hash, lit, painted: globalThis.gjSpherePainted() };
        });
      const before = await seeded();
      assert.ok(before.lit > 0);
      // Hold only survey picture bodies, never a late startup decode (Q1220).
      await holdDecodes(page, false, { profiledOnly: true });
      await page.evaluate(() => {
        globalThis.probe.travelMs = 2000;
        document.getElementById('keyAll').click();
      });
      await page.clock.runFor(510);
      await page.waitForFunction(() => globalThis.probe.heldDecodes === 1);
      await page.clock.runFor(1500);
      await page.waitForFunction(() => globalThis.probe.heldDecodes === 2);
      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.restoreDecodes();
        probe.holdProfiled = true;
        document.getElementById('limitsGo').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      await page.evaluate(() => document.getElementById('limitsStop').click());
      // The old survey's held decodes finish after Cancel.
      await page.evaluate(async () => {
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
        globalThis.probe.holdProfiled = false;
        globalThis.probe.resumeProfiled();
      });
      await findIdle(page);
      await page.clock.runFor(50);
      await page.waitForTimeout(50);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
      assert.deepEqual(await seeded(), before);
    },
  ],
  [
    'Q867: a held thumbnail lock allows both slot POSTs and cleanup after reload',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 9 ? 10 : n * 10)),
        aimPan: 10,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )?.[1],
      );
      const original = JSON.parse(await rawPics(page));
      assert.deepEqual(Object.keys(original), ['1', '9']);
      const holder = await page.context().newPage();
      await holder.goto(new URL(page.url()).origin);
      await holder.evaluate(
        () =>
          new Promise((held) => {
            navigator.locks.request(
              'gm-shotpics',
              () =>
                new Promise((release) => {
                  globalThis.releasePics = release;
                  held();
                }),
            );
          }),
      );
      await clearShotSlot(page, 1);
      await page.waitForFunction(
        () => globalThis.probe.shotLists?.A[0] === null,
      );
      await clearShotSlot(page, 2);
      await page.clock.fastForward(120000);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.shotPosts), [
        ['A', null, 1],
        ['A', null, 2],
      ]);
      assert.deepEqual(JSON.parse(await rawPics(page)), original);

      const shots = await page.evaluate(() => {
        localStorage.setItem('token', 'test');
        return globalThis.probe.shotLists.A;
      });
      await page.route('**/A/api/**', (route) => {
        const resource = new URL(route.request().url()).pathname
          .split('/')
          .pop();
        if (resource === 'snapshot.jpg') return route.abort();
        return route.fulfill({
          json: { status: cameraStatus, shots, voices: [] }[resource] ?? {
            ok: true,
          },
        });
      });
      await page.reload();
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      const lockPending = () =>
        navigator.locks
          .query()
          .then(({ pending }) =>
            pending.some(({ name }) => name === 'gm-shotpics'),
          );
      await holder.waitForFunction(lockPending);
      await page.clock.fastForward(120000);
      assert.equal(
        await holder.evaluate(lockPending),
        false,
        'lock wait expired',
      );
      await holder.evaluate(() => globalThis.releasePics());
      await page.clock.fastForward(120000);
      await page.waitForFunction(
        () =>
          !JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )[1],
      );
      assert.deepEqual(JSON.parse(await rawPics(page)), { 9: original[9] });
    },
  ],
  [
    'Q870: an unrelated clear preserves a quota-limited capture until it reaches storage',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => n * 10),
        aimPan: 10,
        paused: true,
      });
      await page.evaluate(() => {
        document.querySelector('input[name="keylabel"][value="pics"]').click();
        // Use progressively smaller blocks until even a one-character write fails.
        let block = 1024 * 1024,
          i = 0;
        while (block >= 1) {
          try {
            localStorage.setItem('quota-filler-' + i, 'x'.repeat(block));
            i++;
          } catch (error) {
            if (error.name !== 'QuotaExceededError') throw error;
            block /= 2;
          }
        }
      });
      const first = page.locator('#keys [data-slot="1"]');
      await settleFirstSnapshot(page);
      await page.waitForFunction(
        () =>
          document.querySelector('#keys [data-slot="1"]').style.backgroundImage,
      );
      const picture = await first.evaluate((b) => b.style.backgroundImage);
      assert.deepEqual(JSON.parse(await rawPics(page)) ?? {}, {});
      await clearShotSlot(page, 2);
      await statusIs(page, /^Shot 2 cleared\./);
      await settleShotPics(page);
      assert.equal(
        await first.evaluate((b) => b.style.backgroundImage),
        picture,
      );
      assert.deepEqual(JSON.parse(await rawPics(page)) ?? {}, {});

      await page.evaluate(() => localStorage.removeItem('quota-filler-0'));
      await clearShotSlot(page, 3);
      await statusIs(page, /^Shot 3 cleared/);
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )?.[1],
      );
      const saved = JSON.parse(await rawPics(page));
      assert.ok(picture.includes(saved[1].u));
      // Once persisted, this capture must no longer override the shared map.
      const other = await page.context().newPage();
      await other.goto(new URL(page.url()).origin);
      await other.evaluate(() =>
        localStorage.removeItem('gm-shotpics:' + location.origin + '/A:slot:1'),
      );
      // The peer storage event temporarily gates the slots during reconciliation.
      // Wait for its removal to land before clicking another slot.
      await page.waitForFunction(
        () =>
          !document.querySelector('#keys [data-slot="1"]').style
            .backgroundImage,
      );
      await clearShotSlot(page, 4);
      await statusIs(page, /^Shot 4 cleared/);
      await settleShotPics(page);
      assert.deepEqual(Object.keys(JSON.parse(await rawPics(page)) ?? {}), []);
      assert.equal(await first.evaluate((b) => b.style.backgroundImage), '');
    },
  ],
  [
    'Q1049: SET after the trip ceiling saves the pose and waits for a settled thumbnail',
    async (page) => {
      await surveyApp(page, { shots: nineShots(30), paused: true });
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await page.evaluate(() => {
        globalThis.probe.travelMs = 10000;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() =>
        /^Pan \+30 .*moving/.test(document.getElementById('pose').textContent),
      );
      await page.evaluate(() => document.getElementById('gridClose').click());
      await colorSnapshots(page, 'red');
      await page.locator('#shot').evaluate((b) => b.onclick());
      assert.match((await cellState(page)).pose, /moving/);
      await page.clock.fastForward(10000);
      assert.doesNotMatch((await cellState(page)).pose, /moving/);
      assert.equal(await stageColor(page), 'red');
      assert.deepEqual((await cellState(page)).pics, []);

      await trackFrameDecodes(page);
      await setSlot(page, 5, 'arrival');
      await statusIs(page, /^Shot 5 saved: arrival/);
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.shotPosts), [
        ['A', { name: 'arrival', pan: 30, tilt: 0, crop: null }, 5],
      ]);
      assert.equal(
        await page.evaluate(() => globalThis.probe.fullSignals.length),
        2,
      );
      assert.deepEqual((await cellState(page)).pics, []);

      await colorSnapshots(page, 'blue');
      await page.locator('#shot').evaluate((b) => b.onclick());
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )?.[5]?.u,
      );
      assert.equal((await shotPicRecords(page)).A[5], '0,0,254');
    },
  ],
  ...[false, true].map((beforeAck) => [
    `Q854: cancellation ${beforeAck ? 'before' : 'after'} trip acknowledgment guards transit captures until the ceiling`,
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(30),
        calibrated: true,
        paused: true,
      });
      await settleFirstSnapshot(page);
      // Snapshot HTTP completion precedes the initial sphere bitmap decode.
      // Count transit paints only after the stationary frame has landed.
      await page.waitForFunction(() => globalThis.gjSpherePainted() > 0);
      await statusIs(page, /^Fresh frame\.$/);
      const painted = await page.evaluate(() => globalThis.gjSpherePainted());
      const pictures = await rawPics(page);
      await page.evaluate((hold) => {
        globalThis.probe.travelMs = 10000;
        globalThis.probe.holdTravel = hold;
        document.getElementById('keyAll').click();
      }, beforeAck);
      if (beforeAck) {
        await page.waitForFunction(() => globalThis.probe.resumeTravel);
        await page.evaluate(() => {
          document.getElementById('gridClose').click();
          globalThis.probe.resumeTravel();
        });
      }
      await page.waitForFunction(() =>
        /^Pan \+30 .*moving/.test(document.getElementById('pose').textContent),
      );
      if (!beforeAck)
        await page.evaluate(() => document.getElementById('gridClose').click());
      await page.clock.runFor(510);
      await colorSnapshots(page, 'red');
      await page.evaluate(() => document.getElementById('shot').click());
      await statusIs(page, /^Hold that frame\. Snapshot taken\./);
      await page.clock.runFor(50);
      assert.equal(
        await page.evaluate(() => globalThis.gjSpherePainted()),
        painted,
      );
      assert.equal(await rawPics(page), pictures);
      assert.match((await cellState(page)).pose, /moving/);
      // A transit capture that answers after the ceiling stays a transit
      // capture; its late response cannot acquire the destination's pose.
      await page.evaluate(() => {
        globalThis.probe.holdSnapshot = true;
        document.getElementById('shot').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
      await statusIs(page, /^(Hold on|Hold still|Easy now)\.$/);
      await page.clock.runFor(10000);
      assert.doesNotMatch((await cellState(page)).pose, /moving/);
      await page.evaluate(() => {
        globalThis.probe.holdSnapshot = false;
        globalThis.probe.resumeSnapshot();
      });
      await statusIs(page, /^Hold that frame\. Snapshot taken\./);
      await page.clock.runFor(50);
      assert.equal(
        await page.evaluate(() => globalThis.gjSpherePainted()),
        painted,
      );
      assert.equal(await rawPics(page), pictures);
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(
        (n) => globalThis.gjSpherePainted() > n,
        painted,
      );
      await page.waitForFunction(() => {
        const pics = JSON.parse(
          globalThis.testStoredPictures(
            'gm-shotpics:' + location.origin + '/A',
          ) || '{}',
        );
        return Object.keys(pics).length === 9;
      });
    },
  ]),
  [
    'Q1046: a healthy trip longer than twenty seconds completes both stops',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : 380)),
        panLimit: 480,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await page.evaluate(async () => {
        const frames = [];
        for (const color of ['red', 'blue']) {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 32;
          const context = canvas.getContext('2d');
          context.fillStyle = color;
          context.fillRect(0, 0, 32, 32);
          frames.push(await new Promise((resolve) => canvas.toBlob(resolve)));
        }
        const fetchFrame = window.fetch;
        let count = 0;
        window.fetch = (url, options) => {
          if (url.includes('/api/snapshot.jpg?profile=p1'))
            globalThis.probe.snapshotFrame = frames[count++ % 2];
          return fetchFrame(url, options);
        };
        globalThis.probe.travelMs = 27100;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.travelRequests.length);
      await page.clock.runFor(21000);
      assert.match((await cellState(page)).pose, /moving/);
      assert.doesNotMatch((await cellState(page)).status, /failed|Only/);
      await page.clock.runFor(7000);
      await statusIs(page, /^All shots taken/);
      assert.equal((await cellState(page)).fresh, 9);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.travelRequests.map((r) => r.dx),
        ),
        [380],
      );
    },
    30000,
  ],
  [
    'Q1046: the route resumes after a stalled probe and physical trip settle',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : n === 2 ? 30 : 60)),
        paused: true,
      });
      await settleFirstSnapshot(page);
      await page.evaluate(() => {
        globalThis.probe.travelMs = 30000;
        globalThis.probe.stallProfiled = 'headers';
        document.getElementById('keyAll').click();
      });
      // The stationary capture times out first; the next stall is an arrival
      // probe during the accepted physical move.
      await page.waitForFunction(() => globalThis.probe.profiledPending);
      await page.clock.runFor(20100);
      await page.waitForFunction(() => globalThis.probe.travelRequests.length);
      await page.clock.runFor(21000);
      assert.match((await cellState(page)).pose, /moving/);
      await page.evaluate(() => {
        globalThis.probe.stallProfiled = null;
        globalThis.probe.travelMs = 800;
      });
      await page.clock.runFor(11000);
      await page.waitForFunction(
        () => globalThis.probe.travelRequests.length === 2,
      );
      await page.clock.runFor(2000);
      await statusIs(page, /^Only .* shots taken/);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.travelRequests.map((r) => r.dx),
        ),
        [30, 30],
      );
    },
    30000,
  ],
  ...['headers', 'body', 'decode'].flatMap((stage) =>
    [false, true].map((cancel) => [
      `Q857/Q1057: a travel arrival probe stalled during ${stage} is ${cancel ? 'aborted on cancellation' : 'bounded by the survey deadline'}`,
      async (page) => {
        await surveyApp(page, { shots: nineShots(30), paused: true });
        await settleFirstSnapshot(page);
        if (stage === 'decode') await holdDecodes(page);
        await page.evaluate((stage) => {
          globalThis.probe.travelMs = 60000;
          if (stage !== 'decode') globalThis.probe.stallProfiled = stage;
          document.getElementById('keyAll').click();
        }, stage);
        await page.waitForFunction(() =>
          /^Pan \+30 .*moving/.test(
            document.getElementById('pose').textContent,
          ),
        );
        await page.clock.runFor(510);
        await page.waitForFunction(
          () =>
            globalThis.probe.profiledPending ||
            globalThis.probe.decodes?.length,
        );
        if (cancel) {
          await page.evaluate(() =>
            document.getElementById('gridClose').click(),
          );
        } else {
          await page.clock.runFor(20000);
          await statusIs(page, /^No shots taken/);
          assert.match((await cellState(page)).status, /took too long/);
        }
        assert.equal(
          await page.evaluate(
            () => globalThis.probe.profiledSignals[0].aborted,
          ),
          true,
        );
        if (stage !== 'decode')
          assert.equal(
            await page.evaluate(() => globalThis.probe.profiledAborted),
            true,
          );
        const state = await cellState(page);
        assert.equal(state.fresh, 0);
        assert.equal(state.now, 0);
        assert.match(state.pose, /moving/);
        if (stage === 'decode') {
          await page.evaluate(async () => {
            globalThis.probe.releaseDecodes();
            await Promise.all(globalThis.probe.decodes);
          });
          await page.clock.runFor(50);
          assert.deepEqual(await cellState(page), state);
        }
        await page.clock.runFor(60000);
        assert.doesNotMatch((await cellState(page)).pose, /moving/);
        if (cancel)
          assert.equal((await cellState(page)).status, 'Grid closed.');
      },
    ]),
  ),
  [
    'Q1050: recalling another shot cannot restore a thumbnail cleared by a peer',
    async (page) => {
      const shots = nineShots((n) => (n === 1 ? 0 : 30));
      await surveyApp(page, { shots, paused: true });
      await colorSnapshots(page, 'red');
      await settleFirstSnapshot(page);
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )?.[1]?.u,
      );
      assert.deepEqual((await shotPicRecords(page)).A, { 1: 'red' });

      const second = await page.context().newPage();
      await second.goto(page.url());
      await surveyApp(second, { shots, paused: true });
      await shareShots([page, second], shots);
      // Finish both startup captures before the clear. A later center
      // snapshot would legitimately give the empty (center) slot a picture.
      await colorSnapshots(second, 'red');
      await trackFrameDecodes(second);
      await settleFirstSnapshot(second);
      await statusIs(second, /^Fresh frame/);
      await settleFrameDecodes(second);
      await settleShotPics(second);
      await clearShotSlot(second, 1);
      await statusIs(second, /^Shot 1 cleared\./);
      await settleShotPics(second);
      assert.equal(shots[0], null);
      assert.deepEqual((await cellState(page)).pics, []);

      await colorSnapshots(page, 'blue');
      await page.locator('#keys [data-slot="2"]').click();
      await page.waitForFunction(() =>
        /^Pan \+30 .*moving/.test(document.getElementById('pose').textContent),
      );
      await page.clock.runFor(1200);
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )?.[9]?.u,
      );
      const destination = Object.fromEntries(
        Array.from({ length: 8 }, (_, i) => [i + 2, '0,0,254']),
      );
      assert.deepEqual((await shotPicRecords(second)).A, destination);
    },
  ],
  ...[
    ['an empty slot gets its first save', null, ['Wall']],
    ['a center slot is remapped, then renamed', CENTER_SHOT, ['Wall', 'Mural']],
  ].map(([label, first, names]) => [
    `Q1122: a stale center capture cannot replace the picture after ${label}`,
    async (page) => {
      const { editor, shots } = await staleShotPeers(page, first);
      for (const name of names) {
        await setSlot(editor, 1, name);
        await statusIs(editor, new RegExp(`^Shot 1 saved: ${name}\\.`));
        await settleShotPics(editor);
      }
      assert.equal(shots[0].name, names.at(-1));
      assert.equal((await storedPics(editor))[1]?.pose, '30,0,');
      await staleCenterCapture(page);
      assert.equal(
        await page.locator('#keys [data-slot="1"]').getAttribute('title'),
        `1: ${names.at(-1)}`,
      );
      for (const tab of [page, editor]) {
        assert.equal((await storedPics(tab))[1]?.pose, '30,0,');
        assert.deepEqual((await shotPicRecords(tab)).A, { 1: '0,0,254' });
      }
    },
  ]),
  [
    'Q1125: a malformed saved crop keeps editing off until repaired, then edits run in turn',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        globalThis.probe.shots = [
          { name: 'Bad', pan: 30, tilt: 0, crop: [null, 0, 0.5, 0.5] },
        ];
      });
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('shotsLoadStatus').hidden,
      );
      assert.match(
        await page.locator('#shotsLoadStatus').textContent(),
        /shots\.json/,
      );
      assert.ok(await page.locator('#keySet').isDisabled());
      await page.evaluate(() => {
        globalThis.probe.shots = [
          { name: 'Fixed', pan: 30, tilt: 0, crop: [0.25, 0.25, 0.5, 0.5] },
        ];
      });
      await page.clock.fastForward(1100);
      await page.waitForFunction(
        () =>
          !document.getElementById('keySet').disabled &&
          document.getElementById('shotsLoadStatus').hidden,
      );
      // Clearing a zoomed slot formats its old pose after the save; the
      // next edit must still reach the bridge.
      await clearShotSlot(page, 1);
      await statusIs(page, /^Shot 1 cleared\./);
      await setSlot(page, 2, 'Two');
      await statusIs(page, /^Shot 2 saved: Two\./);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.shotPosts.map(([, shot, slot]) => [
            slot,
            shot?.name ?? null,
          ]),
        ),
        [
          [1, null],
          [2, 'Two'],
        ],
      );
    },
  ],
  [
    'Q1123: a rejected stale capture keeps the valid picture it would displace',
    async (page) => {
      const { editor } = await staleShotPeers(page, CENTER_SHOT);
      await setSlot(editor, 1, 'Wall');
      await statusIs(editor, /^Shot 1 saved: Wall\./);
      await settleShotPics(editor);
      const valid = (await storedPics(editor))[1];
      assert.equal(valid?.pose, '30,0,');
      const record = await editor.evaluate(() =>
        JSON.parse(
          localStorage.getItem(
            'gm-shotedit:gm-shotpics:' + location.origin + '/A:1',
          ),
        ),
      );
      assert.equal(record.pose, '0,0,');
      // Only the stale tab remains, so no in-memory copy can mask a loss.
      await editor.close();
      await staleCenterCapture(page);
      assert.deepEqual((await storedPics(page))[1], valid);
    },
  ],
  [
    'Q1124: reopening after a committed clear drops the cleared slot picture',
    async (page) => {
      const shots = nineShots(50);
      shots[0] = { name: 'Wall', pan: 30, tilt: 0, crop: null };
      await surveyApp(page, { shots, aimPan: 30, paused: true });
      await page.evaluate(() =>
        document.querySelector('input[name="keylabel"][value="pics"]').click(),
      );
      await shareShots([page], shots);
      await colorSnapshots(page, 'blue');
      await trackFrameDecodes(page);
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await settleFrameDecodes(page);
      await settleShotPics(page);
      assert.equal((await storedPics(page))[1]?.pose, '30,0,');
      // The bridge commits the clear; the tab closes before its answer.
      await page.evaluate(() => (globalThis.probe.holdShotAck = true));
      await clearShotSlot(page, 1);
      await page.waitForFunction(() => globalThis.probe.releaseShotAck);
      assert.equal(shots[0], null);
      const url = page.url();
      const reopened = await page.context().newPage();
      reopened.setDefaultTimeout(10000);
      await page.close();
      await reopened.goto(url);
      await surveyApp(reopened, { shots, aimPan: 30, paused: true });
      await reopened.evaluate(() =>
        document.querySelector('input[name="keylabel"][value="pics"]').click(),
      );
      for (let i = 0; i < 5; i++) {
        await reopened.clock.runFor(100);
        await settleShotPics(reopened);
      }
      assert.equal(
        await reopened.locator('#keys [data-slot="1"]').getAttribute('title'),
        '1: center (empty)',
      );
      assert.equal(
        await reopened.evaluate(
          () =>
            document.querySelector('#keys [data-slot="1"]').style
              .backgroundImage,
        ),
        '',
      );
      assert.equal((await storedPics(reopened))[1], undefined);
    },
  ],
  [
    'Q1185: a quota-limited clear survives its tab closing before a peer retries its held picture',
    async (page) => {
      const shots = nineShots(30);
      shots[0] = { ...CENTER_SHOT };
      const second = await page.context().newPage();
      await second.goto(page.url());
      for (const tab of [page, second]) {
        await surveyApp(tab, { shots, aimPan: 0, paused: true });
        await tab.evaluate(() => {
          globalThis.probe.holdSnapshot = true;
          document
            .querySelector('input[name="keylabel"][value="pics"]')
            .click();
        });
      }
      await shareShots([page, second], shots);
      await fillShotQuota(page);
      await page.evaluate(() => {
        globalThis.probe.holdSnapshot = false;
        globalThis.probe.resumeSnapshot?.();
      });
      await colorSnapshots(page, 'red');
      await settleFirstSnapshot(page);
      await page.waitForFunction(
        () =>
          document.querySelector('#keys [data-slot="1"]').style.backgroundImage,
      );
      await settleShotPics(page);
      assert.ok(
        !(await storedPics(page))[1]?.u,
        'picture must still be held only in memory',
      );
      await clearShotSlot(second, 1);
      await statusIs(second, /^Shot 1 cleared/);
      assert.equal(shots[0], null);
      await second.close();
      await page.evaluate(() => localStorage.removeItem('quota-fill-0'));
      await page.clock.fastForward(31000);
      await settleShotPics(page);
      const reopened = await page.context().newPage();
      await reopened.goto(page.url());
      await surveyApp(reopened, { shots, aimPan: 30, paused: true });
      await reopened.evaluate(() => {
        globalThis.probe.holdSnapshot = true;
        document.querySelector('input[name="keylabel"][value="pics"]').click();
      });
      await settleShotPics(reopened);
      const key = reopened.locator('#keys [data-slot="1"]');
      assert.equal(await key.getAttribute('title'), '1: center (empty)');
      assert.equal(
        await key.evaluate((button) => button.style.backgroundImage),
        '',
      );
      assert.ok(
        !(await storedPics(reopened))[1]?.u,
        'the peer restored the retired picture',
      );
    },
  ],
  ...[false, true].map((persisted) => [
    `Q856: readable ${persisted ? 'stale' : 'empty'} storage preserves consecutive in-memory thumbnails after quota failures`,
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : 30)),
        paused: true,
      });
      await page.evaluate((persisted) => {
        if (persisted) {
          const tile = document.createElement('canvas');
          const brush = tile.getContext('2d');
          brush.fillStyle = 'blue';
          brush.fillRect(0, 0, tile.width, tile.height);
          localStorage.setItem(
            'gm-shotpics:' + location.origin + '/A',
            JSON.stringify({
              1: { u: tile.toDataURL('image/jpeg'), cap: 1, at: 1 },
            }),
          );
        }
        const nativeSet = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (!globalThis.probe.quotaRestored && key.startsWith('gm-shotpics:'))
            throw new DOMException('full', 'QuotaExceededError');
          return nativeSet.call(this, key, value);
        };
        document.querySelector('input[name="keylabel"][value="pics"]').click();
      }, persisted);
      const visible = () =>
        page.evaluate(() =>
          [...document.querySelectorAll('#keys [data-slot]')]
            .filter((b) => b.style.backgroundImage)
            .map((b) => b.dataset.slot),
        );
      await settleFirstSnapshot(page);
      await page.waitForFunction(
        () =>
          document.querySelector('#keys [data-slot="1"]').style.backgroundImage,
      );
      assert.deepEqual(await visible(), ['1']);
      const firstImage = await page.evaluate(
        () =>
          document.querySelector('#keys [data-slot="1"]').style.backgroundImage,
      );
      const stale = await rawPics(page);
      await page.evaluate(() =>
        document.querySelector('#keys [data-slot="2"]').click(),
      );
      await page.waitForFunction(() =>
        /^Pan \+30 /.test(document.getElementById('pose').textContent),
      );
      await page.clock.runFor(1200);
      await colorSnapshots(page, 'red');
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(
        () =>
          document.querySelector('#keys [data-slot="2"]').style.backgroundImage,
      );
      assert.deepEqual(await visible(), [
        '1',
        '2',
        '3',
        '4',
        '5',
        '6',
        '7',
        '8',
        '9',
      ]);
      assert.equal(await rawPics(page), stale);
      assert.equal(
        await page.evaluate(
          () =>
            document.querySelector('#keys [data-slot="1"]').style
              .backgroundImage,
        ),
        firstImage,
      );
      await page.evaluate(() => (globalThis.probe.quotaRestored = true));
      await page.clock.fastForward(31000);
      await page.waitForFunction(
        () =>
          Object.keys(
            JSON.parse(
              globalThis.testStoredPictures(
                'gm-shotpics:' + location.origin + '/A',
              ),
            ) ?? {},
          ).length === 9,
      );
      assert.ok(firstImage.includes(JSON.parse(await rawPics(page))[1].u));
    },
  ]),
  [
    'Q981: a recall after All shots taken preserves every validated thumbnail',
    async (page) => {
      const shots = nineShots(0);
      for (const shot of shots.slice(1)) shot.crop = [0.25, 0.25, 0.5, 0.5];
      await surveyApp(page, { shots, paused: true });
      await settleFirstSnapshot(page);
      await colorSnapshots(page, 'red');
      await page.evaluate(() => {
        const seen = new WeakSet();
        const decode = window.createImageBitmap;
        const gate = new Promise(
          (resolve) => (globalThis.probe.releaseThumbs = resolve),
        );
        window.createImageBitmap = async (blob, ...args) => {
          if (seen.has(blob)) await gate;
          seen.add(blob);
          return decode(blob, ...args);
        };
        document.getElementById('keyAll').click();
      });
      await statusIs(page, /^All shots taken/);
      await colorSnapshots(page, 'blue');
      await page.keyboard.press('1');
      await statusIs(page, /^Fresh frame/);
      await page.evaluate(() => globalThis.probe.releaseThumbs());
      await page.waitForFunction(() => {
        const pics = JSON.parse(
          globalThis.testStoredPictures(
            'gm-shotpics:' + location.origin + '/A',
          ),
        );
        return (
          pics && Object.keys(pics).length === 9 && pics[1].cap > pics[9].cap
        );
      });
      assert.deepEqual(Object.values((await shotPicRecords(page)).A), [
        '0,0,254',
        ...Array(8).fill('red'),
      ]);
    },
  ],
  [
    'Q1067: relocating a slot during the first ALL capture cancels its old stop',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 2 ? 30 : 0)),
        paused: true,
      });
      await colorSnapshots(page, 'red');
      await settleFirstSnapshot(page);
      await statusIs(page, /^Fresh frame/);
      await colorSnapshots(page, 'blue');
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      assert.equal(await page.locator('#grid').isVisible(), true);

      await page.keyboard.press('s');
      await page.keyboard.press('2');
      await page.locator('#shotName').fill('New center');
      await page.keyboard.press('Enter');
      await statusIs(page, /^Shot 2 saved: New center/);
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ),
          )?.[2]?.u,
      );
      const replacement = JSON.parse(await rawPics(page))[2];
      assert.equal((await shotPicRecords(page)).A[2], 'red');

      await page.evaluate(() => {
        globalThis.probe.holdProfiled = false;
        globalThis.probe.resumeProfiled();
      });
      await page.clock.runFor(3000);
      await settleShotPics(page);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.travelRequests),
        [],
      );
      assert.equal(await page.locator('#grid').isHidden(), true);
      assert.deepEqual(JSON.parse(await rawPics(page))[2], replacement);
    },
  ],
  ...[false, true].map((repeat) => [
    `Q1068: ${repeat ? 'holding' : 'pressing'} S then a digit opens naming without travel`,
    async (page) => {
      await surveyApp(page, { shots: nineShots(30), paused: true });
      await page.keyboard.down('s');
      if (repeat) await page.keyboard.down('s');
      await page.keyboard.up('s');
      await page.keyboard.press('1');
      await page.clock.runFor(1200);
      assert.deepEqual(
        await page.evaluate(() => ({
          naming: !document.getElementById('shotForm').hidden,
          travels: globalThis.probe.travelRequests.length,
        })),
        { naming: true, travels: 0 },
      );
      assert.equal(await page.locator('#shotName').inputValue(), 's1');
    },
  ]),
  ...[false, true].map((relocate) => [
    `Q1069: a frame-less SET ${relocate ? 'clears a relocated' : 'keeps a renamed'} slot's cached picture`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        globalThis.probe.shots = {
          B: [{ name: 'Old', pan: 0, tilt: 0, crop: null }],
        };
      });
      await colorSnapshots(page, 'blue');
      await connect('B');
      await aimReady(page);
      await settleFirstSnapshot(page);
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/B',
            ),
          )?.[1]?.u,
      );
      const original = JSON.parse(await rawPics(page, 'B'));
      await page.evaluate(
        (pan) => {
          globalThis.probe.aimResponses = {
            B: {
              panMin: -100,
              panMax: 100,
              tiltMin: -20,
              tiltMax: 20,
              pan,
              tilt: 0,
            },
          };
        },
        relocate ? 20 : 0,
      );
      const before = await switchToBBeforeFirstFrame(page, connect);
      assert.equal(before.B[1], '0,0,254');
      await setSlot(page, 1, 'New name');
      await statusIs(page, /^Shot 1 saved: New name/);
      await settleShotPics(page);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotBridges),
        ['B', 'A'],
      );
      assert.deepEqual(await page.evaluate(() => globalThis.probe.shotPosts), [
        [
          'B',
          { name: 'New name', pan: relocate ? 20 : 0, tilt: 0, crop: null },
          1,
        ],
      ]);
      if (relocate) delete original[1];
      assert.deepEqual(JSON.parse(await rawPics(page, 'B')), original);
      assert.deepEqual((await shotPicRecords(page)).A, before.A);
    },
  ]),
  [
    'Q1070: Escape on the focused Save button cancels naming without a shot POST',
    async (page) => {
      await surveyApp(page, { shots: nineShots(30), paused: true });
      await page.keyboard.press('s');
      await page.keyboard.press('1');
      await page.locator('#shotName').fill('Canceled name');
      await page.keyboard.press('Tab');
      assert.equal(
        await page
          .locator('#shotForm button[type=submit]')
          .evaluate((b) => b === document.activeElement),
        true,
      );
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#shotForm').isHidden(), true);
      assert.equal(await page.locator('#keys').isVisible(), true);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.shotPosts),
        [],
      );
    },
  ],
  [
    'Q1051: keyboard recall during an accepted shot trip visits the second destination',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 30 : -30)),
        paused: true,
      });
      await settleFirstSnapshot(page);
      await page.keyboard.press('1');
      await page.waitForFunction(() =>
        /^Pan \+30 .*moving/.test(document.getElementById('pose').textContent),
      );
      // Hold the second receipt to inspect the selection before acceptance.
      await page.evaluate(() => (globalThis.probe.holdTravel = true));
      await page.keyboard.press('2');
      await statusIs(page, /^Shot 2 is waiting for the previous move\./);
      const selected = page.locator('#keys .at, #keys [aria-current]');
      assert.equal(await selected.count(), 0);
      const moves = () =>
        page.evaluate(() => globalThis.probe.travelRequests.map((r) => r.dx));
      assert.deepEqual(await moves(), [30]);

      await page.clock.runFor(2200);
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      assert.equal(await selected.count(), 0);
      assert.deepEqual(await moves(), [30, -60]);
      await page.evaluate(() => globalThis.probe.resumeTravel());
      await page.clock.runFor(1200);
      await page
        .locator('#keys .at[aria-current="location"][data-slot="2"]')
        .waitFor();
      assert.equal(await selected.count(), 1);
      assert.match(
        (await cellState(page)).pose,
        /^Pan -30 · Tilt 0 \(estimated\)/,
      );
      assert.deepEqual(await moves(), [30, -60]);
    },
  ],
  ...['accepted', 'refused', 'in transit'].map((outcome) => [
    `Q982: recall waits for a survey trip (${outcome}) before selecting or taking its frame`,
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : 30)),
        paused: true,
      });
      await settleFirstSnapshot(page);
      await page.evaluate(() => {
        globalThis.probe.holdTravel = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      const release = () =>
        page.evaluate((refuse) => {
          globalThis.probe.holdTravel = false;
          if (refuse) globalThis.probe.travelStatus = 429;
          globalThis.probe.resumeTravel();
        }, outcome === 'refused');
      if (outcome === 'in transit') {
        await release();
        await page.waitForFunction(() =>
          document.getElementById('pose').textContent.startsWith('Pan +30'),
        );
      }
      await page.keyboard.press('1');
      const full = () =>
        page.evaluate(() => globalThis.probe.fullSignals.length);
      assert.equal(await full(), 1);
      assert.equal(await page.locator('#keys .at').count(), 0);
      if (outcome !== 'in transit') await release();
      if (outcome !== 'refused') {
        await page.clock.runFor(600);
        assert.equal(await full(), 1);
        assert.equal(await page.locator('#keys .at').count(), 0);
        await page.clock.runFor(2500);
      }
      await page.waitForFunction(() =>
        document
          .querySelector('#keys [data-slot="1"]')
          .classList.contains('at'),
      );
      assert.equal(await full(), 2);
      assert.match((await cellState(page)).pose, /^Pan 0 .*estimated/);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.travelRequests.map((r) => r.dx),
        ),
        outcome === 'refused' ? [30] : [30, -30],
      );
    },
  ]),
  ...['headers', 'body'].map((stage) => [
    `Q1057/Q1146: stalled travel ${stage} end ALL with unknown position and no retry`,
    async (page) => {
      await surveyApp(page, { shots: nineShots(30), paused: true });
      await settleFirstSnapshot(page);
      await page.evaluate((stage) => {
        if (stage === 'headers') globalThis.probe.holdTravel = true;
        else {
          const fetch = window.fetch;
          window.fetch = async (url, options) => {
            const response = await fetch(url, options);
            if (url.endsWith('/api/travel')) {
              const read = response.json.bind(response);
              response.json = async () => {
                await new Promise(
                  (resolve) => (globalThis.probe.resumeTravel = resolve),
                );
                return read();
              };
            }
            return response;
          };
        }
        document.getElementById('keyAll').click();
      }, stage);
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      assert.equal((await cellState(page)).now, 9);
      await page.clock.fastForward(8001);
      await statusIs(page, /Travel reply timed out.*Position unknown.*Jack in/);
      assert.equal(await page.locator('#keyAll').isDisabled(), true);
      assert.equal(await page.locator('#grid').isHidden(), true);
      const state = await cellState(page);
      assert.equal(state.pose, 'Position unknown');
      assert.equal(state.now, 0);
      assert.equal(state.fresh, 0);
      await page.evaluate(() => globalThis.probe.resumeTravel());
      await page.clock.fastForward(120000);
      assert.deepEqual(await cellState(page), state);
      assert.equal(
        await page.evaluate(() => globalThis.probe.travelRequests.length),
        1,
      );
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotUrls),
        ['full'],
      );
    },
  ]),
  [
    'Q1217: an unread travel acknowledgment past the 20 s guard cannot block Find',
    async (page) => {
      const connect = await surveyApp(page, {
        shots: nineShots(30),
        paused: true,
      });
      await settleFirstSnapshot(page);
      await page.evaluate(() => {
        globalThis.probe.holdTravel = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      assert.equal((await cellState(page)).now, 9);
      // Past the movement guard's 20 s release, the reply is still unread.
      await page.clock.fastForward(20001);
      await statusIs(page, /Travel reply timed out.*Position unknown.*Jack in/);
      const state = await cellState(page);
      assert.equal(state.pose, 'Position unknown');
      assert.equal(state.now, 0);
      assert.equal(await page.locator('#grid').isHidden(), true);
      await page.clock.fastForward(20 * 60 * 1000);
      assert.deepEqual(await cellState(page), state);
      // Jack in reconciles the attempt (no receipt) instead of resending it.
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('limitsGo').disabled,
      );
      await statusIs(page, /^Travel checked\. Verify the camera aim\./);
      assert.match((await cellState(page)).pose, /^Pan 0 .*estimated/);
      assert.doesNotMatch((await cellState(page)).pose, /moving/);
      // The original reply arrives late: it cannot move, retry or re-guard.
      await page.evaluate(() => globalThis.probe.resumeTravel());
      await page.clock.fastForward(120000);
      assert.match((await cellState(page)).pose, /^Pan 0 .*estimated/);
      assert.equal(await page.locator('#limitsGo').isDisabled(), false);
      assert.deepEqual(
        await page.evaluate(() => ({
          travels: globalThis.probe.travelRequests.length,
          reconciles: globalThis.probe.reconciles,
        })),
        { travels: 1, reconciles: ['A'] },
      );
    },
    20000,
  ],
  [
    'Q1205: jacking out before a lost travel reply shows Position unknown',
    async (page) => {
      await surveyApp(page, { shots: nineShots(30), paused: true });
      await settleFirstSnapshot(page);
      await page.evaluate(() => (globalThis.probe.holdTravel = true));
      await page.keyboard.press('1');
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      await page.waitForFunction(() =>
        /moving/.test(document.getElementById('pose').textContent),
      );
      // Jack out manually while the receipt is still withheld.
      await page.evaluate(() => document.getElementById('jackOut').click());
      await statusIs(page, /^Jacked out\./);
      await page.clock.fastForward(9000);
      const unconfirmed = () =>
        page.evaluate(() =>
          Object.values(localStorage).some((v) =>
            v.includes('"travelUnconfirmed"'),
          ),
        );
      await page.waitForFunction(() =>
        Object.values(localStorage).some((v) =>
          v.includes('"travelUnconfirmed"'),
        ),
      );
      assert.equal((await cellState(page)).pose, 'Position unknown');
      assert.equal(await page.locator('#keys .at').count(), 0);
      // A late receipt for the abandoned attempt cannot restore a guess.
      await page.evaluate(() => globalThis.probe.resumeTravel());
      await page.clock.fastForward(120000);
      assert.equal((await cellState(page)).pose, 'Position unknown');
      assert.equal(await unconfirmed(), true);
      assert.equal(
        await page.evaluate(() => globalThis.probe.travelRequests.length),
        1,
      );
    },
  ],
  ...['headers', 'body', 'bridge switch'].map((stage) => [
    `Q991: a deferred recall settles safely after a lost travel reply (${stage})`,
    async (page) => {
      await withBridge(async ({ request }) => {
        // Buffer only the receipt. The real bridge dispatches the move and
        // owns its guard. Chromium reads a socket stalled at headers or JSON.
        const server = createServer(async (req, res) => {
          if (!req.url.startsWith('/A/api/'))
            return res.end('<title>Travel test</title>');
          let body = '';
          for await (const chunk of req) body += chunk;
          const accepted = await request(req.url.slice(2), {
            method: req.method,
            body: body || undefined,
          });
          if (req.url !== '/A/api/travel') {
            res.writeHead(accepted.status, {
              'Content-Type': 'application/json',
            });
            return res.end(await accepted.text());
          }
          if (stage !== 'headers') {
            res.writeHead(accepted.status, {
              'Content-Type': 'application/json',
            });
            res.write('{"ok":true,"dx":');
          }
          server.emit('receipt', accepted.status, once(res, 'close'));
        });
        try {
          await new Promise((resolve) =>
            server.listen(0, '127.0.0.1', resolve),
          );
          await page.goto(`http://127.0.0.1:${server.address().port}`);
          const connect = await surveyApp(page, {
            shots: nineShots((n) => (n === 1 ? 0 : 30)),
            paused: true,
          });
          await settleFirstSnapshot(page);
          await page.route('**/A/api/{travel,travel/reconcile,aim}', (route) =>
            route.continue(),
          );
          const pending = once(server, 'receipt');
          await page.evaluate(() => {
            globalThis.probe.nativeTravel = true;
            document.getElementById('keyAll').click();
          });
          const [status, closed] = await pending;
          assert.equal(status, 200);
          if (stage !== 'headers')
            await page.waitForFunction(() => globalThis.probe.travelHeaders);
          await page.keyboard.press('1');
          await statusIs(page, /waiting for the previous move/);
          if (stage === 'bridge switch') {
            await connect('B');
            await aimReady(page);
          }
          await page.clock.fastForward(8100);
          await closed;
          if (stage === 'bridge switch') {
            assert.equal(await page.locator('#keySet').isEnabled(), true);
            assert.doesNotMatch(
              await page.locator('#status').textContent(),
              /timed out/,
            );
          } else {
            await statusIs(page, /Travel reply timed out.*Jack in/);
            assert.equal(await page.locator('.pad button:enabled').count(), 0);
            assert.equal(
              await page.evaluate(() => globalThis.probe.fullSignals.length),
              1,
            );
          }
          assert.equal(await page.locator('#keys [aria-current]').count(), 0);
          await connect('A');
          await statusIs(page, /Travel unconfirmed: still moving/);
          assert.equal(await page.locator('#keySet').isEnabled(), false);
          // The page clock cannot expire a real bridge's travel guard.
          const attempt = await page.evaluate(
            () => globalThis.probe.travelRequests[0].attempt,
          );
          const check = () =>
            request('/api/travel/reconcile', {
              method: 'POST',
              body: JSON.stringify({ attempt }),
            });
          while ((await check()).status === 429)
            await new Promise((resolve) => setTimeout(resolve, 50));
          await connect('A');
          await aimReady(page);
          await assertAim(page, 30, 0);
          assert.equal(await page.locator('#keys .at').count(), 0);
          await page.keyboard.press('2');
          await page.waitForSelector('#keys [data-slot="2"].at');
          assert.deepEqual(
            await page.evaluate(() =>
              globalThis.probe.travelRequests.map((r) => r.dx),
            ),
            [30],
          );
        } finally {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
      });
    },
    15000,
  ]),
  ...['headers', 'body'].map((stage) => [
    `Q983: the travel ceiling aborts stalled arrival ${stage} before the destination picture`,
    async (page) => {
      await surveyApp(page, { shots: nineShots(30), paused: true });
      await settleFirstSnapshot(page);
      await page.evaluate((stage) => {
        globalThis.probe.stallProfiled = stage;
        document.getElementById('keyAll').click();
      }, stage);
      await page.waitForFunction(() =>
        document.getElementById('pose').textContent.startsWith('Pan +30'),
      );
      await page.clock.runFor(510);
      await page.waitForFunction(() => globalThis.probe.profiledPending);
      await page.evaluate(() => delete globalThis.probe.stallProfiled);
      await page.clock.runFor(300);
      await statusIs(page, /^All shots taken/);
      assert.deepEqual(
        await page.evaluate(() => [
          globalThis.probe.profiledAborted,
          globalThis.probe.profiledSignals.length,
          globalThis.probe.done,
        ]),
        [true, 2, ['A']],
      );
      assert.equal((await cellState(page)).fresh, 9);
    },
  ]),
  ...[false, true].map((setting) => [
    `Q1142: tapping the current survey cell ${setting ? 'in SET mode' : 'to recall it'} cancels the next stop`,
    async (page) => {
      const context = await page
        .context()
        .browser()
        .newContext({ hasTouch: true });
      try {
        const touch = await context.newPage();
        await touch.goto(page.url());
        await surveyApp(touch, {
          shots: nineShots((n) => (n === 1 ? 0 : 30)),
          paused: true,
        });
        await settleFirstSnapshot(touch);
        await touch.evaluate((setting) => {
          globalThis.probe.holdProfiled = true;
          if (setting) document.getElementById('keySet').click();
          document.getElementById('keyAll').click();
        }, setting);
        await touch.waitForFunction(() => globalThis.probe.resumeProfiled);
        await touch.locator('#grid [data-cell="1"]').tap();
        assert.equal(await touch.locator('#grid').isHidden(), true);
        assert.equal(await touch.locator('#shotForm').isVisible(), setting);
        assert.equal(
          await touch.evaluate(
            () => globalThis.probe.profiledSignals[0].aborted,
          ),
          true,
        );
        await touch.evaluate(() => {
          globalThis.probe.holdProfiled = false;
          globalThis.probe.resumeProfiled();
        });
        await touch.clock.runFor(5000);
        assert.deepEqual(
          await touch.evaluate(() => globalThis.probe.travelRequests),
          [],
        );
      } finally {
        await context.close();
      }
    },
  ]),
  ...['preset button', 'grid cell', 'numeric key'].map((input) => [
    `Q805/Q1055: recalling the current shot by ${input} stops the survey`,
    async (page) => {
      await surveyApp(page, { shots: nineShots((n) => (n === 1 ? 0 : 30)) });
      await settleFirstSnapshot(page);
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      const travels = await page.evaluate(
        () => globalThis.probe.travelRequests.length,
      );
      // Shot 1 is where the camera already is.
      if (input === 'numeric key') await page.keyboard.press('1');
      else {
        const selector =
          input === 'grid cell'
            ? '#grid [data-cell="1"]'
            : '#keys [data-slot="1"]';
        await page.locator(selector).evaluate((b) => b.click());
      }
      assert.equal(await page.locator('#grid').isHidden(), true);
      assert.equal(
        await page.evaluate(() => globalThis.probe.profiledSignals[0].aborted),
        true,
      );
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = false;
        globalThis.probe.resumeProfiled();
      });
      await page.clock.runFor(5000);
      assert.equal(
        await page.evaluate(() => globalThis.probe.travelRequests.length),
        travels,
        'the survey went on to its next stop',
      );
      assert.equal(
        await page.evaluate(
          () =>
            globalThis.probe.snapshotUrls.filter((u) => u === 'profiled')
              .length,
        ),
        1,
      );
    },
  ]),
  ...['fetch', 'decode'].map((stage) => [
    `Q876/Q986: pressing the current shot stops a sweep during ${stage}`,
    async (page) => {
      await openSweepCorner(page);
      await page.evaluate(() => (globalThis.probe.holdProfiled = true));
      await page.getByRole('button', { name: /^Sweep:/ }).evaluate((button) => {
        button.onclick().then(() => (globalThis.probe.sweepEnded = true));
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      if (stage === 'decode') {
        await page.evaluate(() => {
          const decode = window.createImageBitmap;
          window.createImageBitmap = async (...args) => {
            window.createImageBitmap = decode;
            const bmp = await decode(...args);
            globalThis.probe.sweepBitmap = bmp;
            await new Promise(
              (resolve) => (globalThis.probe.resumeDecode = resolve),
            );
            return bmp;
          };
          globalThis.probe.holdProfiled = false;
          globalThis.probe.resumeProfiled();
        });
        await page.waitForFunction(() => globalThis.probe.resumeDecode);
      }
      // Shot 1 is where the camera already is: no trip of its own, and the
      // survey stop alone would leave the sweep running.
      await page.evaluate(() =>
        document.querySelector('#keys [data-slot="1"]').click(),
      );
      await statusIs(page, /^Fresh frame/);
      await page.waitForFunction(() => globalThis.gjSpherePainted() >= 2);
      const painted = await page.evaluate(() => globalThis.gjSpherePainted());
      await page.evaluate((stage) => {
        if (stage === 'decode') globalThis.probe.resumeDecode();
        else {
          globalThis.probe.holdProfiled = false;
          globalThis.probe.resumeProfiled();
        }
      }, stage);
      // The sphere view's frames are slow on the page clock, so wait in real
      // time for the sweep to end or reach for its next stop, then close it.
      await page.waitForFunction(
        () =>
          globalThis.probe.sweepEnded || globalThis.probe.travelRequests.length,
      );
      assert.equal(
        await page.evaluate(() => globalThis.gjSpherePainted()),
        painted,
      );
      assert.match((await cellState(page)).status, /^Fresh frame/);
      if (stage === 'decode')
        assert.equal(
          await page.evaluate(() => globalThis.probe.sweepBitmap.width),
          0,
        );
      await page.evaluate(() => document.getElementById('keySphere').click());
      await page.clock.runFor(2000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.travelRequests),
        [],
        'the sweep went on to its next stop',
      );
      assert.equal(
        await page.evaluate(() => globalThis.probe.sweepEnded),
        true,
      );
      assert.equal(
        await page.evaluate(
          () =>
            globalThis.probe.snapshotUrls.filter((u) => u === 'profiled')
              .length,
        ),
        1,
      );
    },
  ]),
  ...['shot', 'Stop', 'deadline'].map((ending) => [
    `Q876/Q1198: ${ending === 'deadline' ? 'the picture deadline ends' : `pressing ${ending === 'shot' ? 'the current shot' : 'Stop'} ends`} a sweep whose picture body stalls`,
    async (page) => {
      await withStalledSweep(page, async () => {
        if (ending === 'shot')
          await page.evaluate(() =>
            document.querySelector('#keys [data-slot="1"]').click(),
          );
        else if (ending === 'Stop')
          await page
            .getByRole('button', { name: 'Stop the sweep' })
            .evaluate((button) => button.click());
        else {
          // Jump past the deadline: the sphere view's frames are slow to run
          // one by one on the page clock.
          await page.clock.fastForward(20000);
          await page.waitForFunction(() =>
            /^Sweep failed: the camera took too long/.test(
              document.querySelector('.spherenote').textContent,
            ),
          );
        }
      });
    },
    15000,
  ]),
  ...['dark', 'light'].map((theme) => [
    `Q1202: at 320px in ${theme}, the Sweep button lies inside the stage and a tap starts the sweep`,
    async (page) => {
      const context = await page
        .context()
        .browser()
        .newContext({
          hasTouch: true,
          isMobile: true,
          viewport: { width: 320, height: 568 },
        });
      try {
        const touch = await context.newPage();
        await touch.goto(page.url());
        await openSweepCorner(touch);
        await touch.evaluate((theme) => {
          if (document.documentElement.dataset.theme !== theme)
            document.getElementById('theme').click();
        }, theme);
        await touch.evaluate(() => (globalThis.probe.holdProfiled = true));
        const bounds = await touch.evaluate(() => {
          const stage = document
            .querySelector('.sphereview')
            .closest('.stage')
            .getBoundingClientRect();
          const box = (el) => {
            const r = el.getBoundingClientRect();
            return [r.left, r.top, r.right, r.bottom];
          };
          const inside = (el) => {
            const [left, top, right, bottom] = box(el);
            return (
              left >= stage.left &&
              top >= stage.top &&
              right <= stage.right &&
              bottom <= stage.bottom
            );
          };
          return {
            buttons: [
              ...document.querySelectorAll('.sphereview .spherebar button'),
            ].map((b) => [b.textContent, inside(b)]),
            scroll: document.documentElement.scrollWidth <= innerWidth,
          };
        });
        assert.deepEqual(bounds, {
          buttons: ['Sweep', 'Strip scan', 'Save sphere', 'Save 360°', '×'].map(
            (label) => [label, true],
          ),
          scroll: true,
        });
        // A normal tap at the button's center, with hit testing.
        await touch
          .getByRole('button', { name: /^Sweep:/ })
          .tap({ timeout: 2000 });
        await touch.waitForFunction(() => globalThis.probe.resumeProfiled);
        assert.equal(await sweepButtonText(touch), 'Stop');
        await touch.getByRole('button', { name: 'Stop the sweep' }).tap();
        await touch.evaluate(() => {
          globalThis.probe.holdProfiled = false;
          globalThis.probe.resumeProfiled();
        });
        await touch.waitForFunction(
          () =>
            document.querySelector('.sphereview .spherebar button')
              .textContent === 'Sweep',
        );
      } finally {
        await context.close();
      }
    },
    20000,
  ]),
  ...[
    [0, 0, 600, 0, 480, 0],
    [-300, 0, 300, 0, 180, 0],
    [-240, 0, 241, 0, 240, 0],
    [240, 0, -241, 0, -240, 0],
    [0, -95, 0, 96, 0, 95],
    [0, 95, 0, -96, 0, -95],
    // Q1180: one shared stop short on both axes (120 across, 50 up).
    [0, -140, 600, 100, 480, 50],
  ].map(([pan, tilt, targetPan, targetTilt, endPan, endTilt]) => [
    `Q1059/Q1144: a survey from (${pan}, ${tilt}) requesting (${targetPan - pan}, ${targetTilt - tilt}) stops at the acknowledged endpoint`,
    async (page) => {
      await withAimBridge(
        page,
        { pan, tilt, panMin: -700, panMax: 700, tiltMin: -150, tiltMax: 150 },
        async (client) => {
          await page.evaluate(
            ([pan, tilt]) => {
              globalThis.probe.shots = Array.from({ length: 9 }, () => ({
                name: 'Target',
                pan,
                tilt,
                crop: null,
              }));
            },
            [targetPan, targetTilt],
          );
          await client.connect();
          await page.waitForFunction(
            () => !document.getElementById('keyAll').disabled,
          );
          const reply = page.waitForResponse((response) =>
            response.url().endsWith('/A/api/travel'),
          );
          await page.locator('#keyAll').click();
          const response = await reply;
          const requested = response.request().postDataJSON();
          assert.deepEqual(
            [requested.dx, requested.dy],
            [targetPan - pan, targetTilt - tilt],
          );
          const receipt = await response.json();
          assert.deepEqual(
            [pan + receipt.dx, tilt + receipt.dy],
            [endPan, endTilt],
          );
          await page.waitForFunction(() =>
            document.getElementById('pose').textContent.includes('moving'),
          );
          // Advance directly to the ceiling, before any arrival probes. An
          // image requested at this point would be a false destination photo.
          await page.clock.fastForward(receipt.ms);
          await statusIs(page, /^No shots taken.*stopped short/);
          assert.equal(
            await page.evaluate(
              () => globalThis.probe.profiledSignals?.length ?? 0,
            ),
            0,
          );
          await client.flush();
          assert.deepEqual(
            [client.writes.at(-1)[0].pan, client.writes.at(-1)[0].tilt],
            [endPan, endTilt],
          );
          await assertAim(page, endPan, endTilt);
          assert.equal((await cellState(page)).fresh, 0);
          assert.equal(await page.locator('#keys [aria-current]').count(), 0);
          assert.deepEqual(client.movements, [['/api/travel', 200]]);
        },
      );
    },
  ]),
  ...[false, true].map((failedPicture) => [
    `Q807/Q987/Q1064: exactly one reached shot is current after a ${failedPicture ? 'failed' : 'successful'} picture`,
    async (page) => {
      const shots = nineShots((n) => (n === 1 ? 0 : 30));
      for (const shot of shots.slice(1)) shot.crop = [0.25, 0.25, 0.5, 0.5];
      await surveyApp(page, { shots });
      await settleFirstSnapshot(page);
      await page.evaluate((fail) => {
        const fetch = window.fetch;
        window.fetch = (url, options) =>
          fail && url.includes('/api/snapshot.jpg?profile=p1&crop=')
            ? Promise.resolve(
                Response.json(
                  { error: 'final picture unavailable' },
                  { status: 503 },
                ),
              )
            : fetch(url, options);
        document.getElementById('keyAll').click();
      }, failedPicture);
      await statusIs(
        page,
        failedPicture ? /^Only 1 of 9 shots taken/ : /^All shots taken/,
      );
      const current = page.locator('#keys [aria-current]');
      assert.equal(await current.count(), 1);
      assert.equal(await current.getAttribute('aria-current'), 'location');
      assert.equal(await current.getAttribute('data-slot'), '2');
      assert.equal(
        await page.locator('#keys .at').getAttribute('data-slot'),
        '2',
      );
      await page.keyboard.press('3');
      assert.equal(await current.count(), 1);
      assert.equal(await current.getAttribute('data-slot'), '3');
    },
  ]),
  ...[false, true].map((closeBeforeAck) => [
    `Q757/Q1054/Q1145: closing ALL ${closeBeforeAck ? 'before' : 'after'} acknowledgment and restarting waits for the trip ceiling`,
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(30),
        calibrated: true,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await page.waitForFunction(() => globalThis.gjSpherePainted() === 1);
      await page.evaluate(() => {
        globalThis.probe.travelMs = 2600;
        globalThis.probe.holdTravel = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      if (closeBeforeAck)
        await page.evaluate(() => document.getElementById('gridClose').click());
      await page.evaluate(() => globalThis.probe.resumeTravel());
      await page.waitForFunction(() =>
        /^Pan \+30 .*moving/.test(document.getElementById('pose').textContent),
      );
      await page.evaluate((closeBeforeAck) => {
        if (!closeBeforeAck) document.getElementById('gridClose').click();
        document.getElementById('keyAll').click();
      }, closeBeforeAck);
      await statusIs(page, /waiting for the previous move/);
      await page.evaluate(() => document.getElementById('shot').click());
      await statusIs(page, /^Hold that frame/);
      await page.clock.runFor(2599);
      const state = await cellState(page);
      assert.match(state.pose, /moving/);
      assert.equal(state.fresh, 0);
      assert.deepEqual(state.pics, []);
      assert.equal(await page.evaluate(() => globalThis.gjSpherePainted()), 1);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.snapshotUrls),
        ['full', 'full'],
      );
      await page.clock.runFor(1001);
      assert.doesNotMatch((await cellState(page)).pose, /moving/);
      assert.equal(
        await page.evaluate(() => globalThis.probe.aimPosts.at(-1)?.[1].pan),
        30,
      );
      await statusIs(page, /^All shots taken/);
      assert.equal((await cellState(page)).fresh, 9);
      assert.equal(
        await page.evaluate(() => globalThis.probe.travelRequests.length),
        1,
      );
    },
  ]),
  ...[false, true].map((detailed) => [
    `Q1146: ${detailed ? 'matching detailed' : 'featureless black'} frames ${detailed ? 'can confirm early arrival' : 'keep the full bridge travel estimate'}`,
    async (page) => {
      await surveyApp(page, { shots: nineShots(90), paused: true });
      await settleFirstSnapshot(page);
      await page.evaluate(async (detailed) => {
        if (detailed) {
          const canvas = document.createElement('canvas');
          const g = canvas.getContext('2d');
          g.fillStyle = 'black';
          g.fillRect(0, 0, canvas.width, canvas.height);
          g.fillStyle = 'white';
          g.fillRect(0, 0, canvas.width / 2, canvas.height);
          globalThis.probe.snapshotFrame = await new Promise((resolve) =>
            canvas.toBlob(resolve),
          );
        }
        globalThis.probe.travelMs = 6800;
        document.getElementById('keyAll').click();
      }, detailed);
      await page.waitForFunction(() =>
        /^Pan \+90 .*moving/.test(document.getElementById('pose').textContent),
      );
      // Allow the first two decoded probes to be compared.
      for (let i = 1; i <= 2; i++) {
        await page.clock.runFor(i === 1 ? 510 : 160);
        await page.waitForFunction(
          (n) => globalThis.probe.profiledSignals?.length >= n,
          i,
        );
      }
      if (!detailed) {
        await page.clock.runFor(6129);
        assert.equal((await cellState(page)).fresh, 0);
        assert.match((await cellState(page)).pose, /moving/);
        assert.deepEqual(
          await page.evaluate(() => globalThis.probe.done ?? []),
          [],
        );
        await page.clock.runFor(1);
      }
      await statusIs(page, /^All shots taken/);
      assert.equal((await cellState(page)).fresh, 9);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.done), ['A']);
    },
  ]),
  ...[false, true].map((programmatic) => [
    programmatic
      ? 'Q757/Q1393: a programmatic pad click cancels the pending survey capture'
      : 'Q757/Q1393: Escape aborts the survey before ArrowRight nudges again',
    async (page) => {
      await surveyApp(page);
      await settleFirstSnapshot(page);
      await page.waitForFunction(() =>
        globalThis.testStoredPictures('gm-shotpics:' + location.origin + '/A'),
      );
      const before = await rawPics(page);
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      const capture = await page.evaluateHandle(() => {
        globalThis.probe.holdProfiled = false;
        return globalThis.probe.profiledSignals.at(-1);
      });
      assert.equal(await capture.evaluate((signal) => signal.aborted), false);
      if (programmatic) {
        // DOM dispatch reaches the pad handler even though the grid makes
        // its ancestor inert to user input.
        await page
          .locator('.pad button[data-dx="10"]')
          .evaluate((b) => b.click());
        assert.equal(await capture.evaluate((signal) => signal.aborted), true);
      } else {
        await page.locator('#pose').click();
        await page.keyboard.press('ArrowRight');
        assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
        assert.equal(await capture.evaluate((signal) => signal.aborted), false);
        await page.keyboard.press('Escape');
        assert.equal(await capture.evaluate((signal) => signal.aborted), true);
        assert.ok(await page.locator('#grid').isHidden());
        assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
        await page.keyboard.press('ArrowRight');
      }
      await page.waitForFunction(() => globalThis.probe.moves === 1);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.moveRequests.map(([, { dx, dy }]) => [dx, dy]),
        ),
        [[10, 0]],
      );
      await page.clock.runFor(50);
      const responses = await page.evaluate(
        () => globalThis.probe.snapshotResponses,
      );
      await page.evaluate(() => globalThis.probe.resumeProfiled());
      await page.waitForFunction(
        (n) => globalThis.probe.snapshotResponses > n,
        responses,
      );
      await page.clock.runFor(50);
      const state = await cellState(page);
      assert.equal(state.fresh, 0);
      assert.equal(await rawPics(page), before);
      assert.doesNotMatch(state.status, /All shots taken/);
    },
  ]),
  [
    'Q757: an older snapshot decoded late cannot overwrite newer thumbnails or sphere pixels',
    async (page) => {
      await surveyApp(page, { calibrated: true, paused: true });
      await holdDecodes(page, true);
      await page.clock.fastForward(305);
      // frame, thumbnail and sphere decodes of the first (black) snapshot
      await page.waitForFunction(() => globalThis.probe.heldDecodes >= 3);
      await page.evaluate(() => globalThis.probe.restoreDecodes());
      await colorSnapshots(page, 'red');
      await page.clock.fastForward(2000);
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(() => globalThis.gjSpherePainted() >= 1);
      await page.waitForFunction(() => {
        const raw = globalThis.testStoredPictures(
          'gm-shotpics:' + location.origin + '/A',
        );
        return raw && Object.keys(JSON.parse(raw)).length === 9;
      });
      const red = Object.fromEntries(
        [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [n, 'red']),
      );
      assert.deepEqual((await shotPicRecords(page)).A, red);
      await page.evaluate(async () => {
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
      });
      await page.clock.runFor(100);
      assert.deepEqual((await shotPicRecords(page)).A, red);
      assert.equal(await lastFrameColor(page), 'red');
      await page.clock.fastForward(4100);
      assert.equal((await savedSphere(page, 'A')).center, 'red');
    },
  ],
  ...[
    ['a zero-byte picture', 'empty'],
    ['an HTTP 500', 'error'],
    ['a refused trip (429)', 'travel'],
  ].map(([what, kind]) => [
    `Q757: a survey reports ${what} instead of "All shots taken"`,
    async (page) => {
      await surveyApp(page, {
        shots: nineShots(kind === 'travel' ? 30 : 0),
      });
      await settleFirstSnapshot(page);
      if (kind !== 'travel')
        await page.waitForFunction(() =>
          globalThis.testStoredPictures(
            'gm-shotpics:' + location.origin + '/A',
          ),
        );
      const before = await rawPics(page);
      await page.evaluate((kind) => {
        const probe = globalThis.probe;
        if (kind === 'empty')
          probe.snapshotFrame = new Blob([], { type: 'image/jpeg' });
        if (kind === 'error') probe.failSnapshot = true;
        if (kind === 'travel') probe.travelStatus = 429;
        document.getElementById('keyAll').click();
      }, kind);
      await statusIs(page, /^No shots taken/);
      await page.clock.runFor(50);
      const state = await cellState(page);
      assert.equal(state.fresh, 0);
      assert.equal(state.now, 0);
      assert.equal(await rawPics(page), before);
      assert.match(state.status, /9 failed/);
      if (kind === 'travel') assert.match(state.pose, /^Pan 0 /);
    },
  ]),
  [
    'Q757: a survey where one stop fails reports the real count',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : 30)),
      });
      await settleFirstSnapshot(page);
      await page.evaluate(() => {
        globalThis.probe.travelStatus = 429;
        document.getElementById('keyAll').click();
      });
      await statusIs(page, /^Only 1 of 9 shots taken/);
      await page.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ) || '{}',
          )[1],
      );
      const state = await cellState(page);
      assert.equal(state.fresh, 1);
      assert.deepEqual(state.pics, ['1']);
      assert.match(state.status, /8 failed \(shots 2, 3, 4, 5, 6, 7, 8, 9\)/);
    },
  ],
  [
    'Q757: a survey capture that never answers times out and is reported',
    async (page) => {
      await surveyApp(page);
      await settleFirstSnapshot(page);
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      assert.equal((await cellState(page)).now, 9);
      await page.clock.fastForward(120000);
      await statusIs(page, /^No shots taken/);
      const state = await cellState(page);
      assert.equal(state.now, 0);
      assert.equal(state.fresh, 0);
      assert.match(state.status, /took too long/);
    },
  ],
  [
    'Q757: a superseded survey capture timing out does not touch the page',
    async (page) => {
      await surveyApp(page);
      await settleFirstSnapshot(page);
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      await page.evaluate(() => document.getElementById('gridClose').click());
      await page.clock.fastForward(120000);
      const state = await cellState(page);
      assert.equal(state.status, 'Grid closed.');
      assert.equal(state.now, 0);
    },
  ],
  ...[false, true].map((clear) => [
    clear
      ? "Q804/Q1060: a stale clear preserves another tab's picture"
      : 'Q757/Q1060: two tabs capturing disjoint slots without Web Locks keep both after null reads',
    async (page) => {
      const shots = nineShots((n) => n * 10);

      const second = await page.context().newPage();
      second.setDefaultTimeout(10000);
      await second.goto(page.url());
      const pose = (pan) => ({
        panMin: -100,
        panMax: 100,
        tiltMin: -20,
        tiltMax: 20,
        pan,
        tilt: 0,
      });
      const connectFirst = await openApp(page, false, false);
      const connectSecond = await openApp(second, false, false);
      for (const tab of [page, second])
        await tab.clock.pauseAt(await tab.evaluate(() => Date.now() + 10000));
      for (const [tab, pan, connect] of [
        [page, 10, connectFirst],
        [second, 20, connectSecond],
      ]) {
        await tab.evaluate(
          ([shots, aim]) => {
            globalThis.probe.shots = shots;
            globalThis.probe.aimResponses = { A: aim };
          },
          [shots, pose(pan)],
        );
        await connect('A');
        await tab.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
        await tab.waitForFunction(() =>
          document
            .querySelector('#keys [data-slot="9"]')
            .getAttribute('aria-label')
            .includes('s9'),
        );
      }
      await shareShots([page, second], shots);
      const observer = await page.context().newPage();
      await observer.goto(new URL(page.url()).origin);
      const key = 'gm-shotpics:' + new URL(page.url()).origin + '/A';
      for (const tab of [page, second]) {
        await tab.evaluate(
          ({ key, clear, peerSlot }) => {
            if (!clear)
              Object.defineProperty(navigator, 'locks', { value: undefined });
            const read = Storage.prototype.getItem;
            // Freeze this writer's view of the old aggregate at its initial null.
            const cached = read.call(localStorage, key);
            if (cached !== null) throw new Error('expected a cold cache');
            Storage.prototype.getItem = function (name) {
              // This tab cannot see the peer's slot, even if a storage event arrives.
              if (name === key + ':slot:' + peerSlot) return null;
              return name === key ? cached : read.call(this, name);
            };
          },
          { key, clear, peerSlot: tab === page ? 2 : 1 },
        );
      }
      // Both tabs loaded an empty slot map before either captured. (The two
      // pages share one fake clock, so it stays paused: pictures are taken
      // with the Snapshot button.)
      await colorSnapshots(second, 'red');
      await Promise.all(
        [page, second].map((tab) =>
          tab.evaluate(() => document.getElementById('shot').click()),
        ),
      );
      await observer.waitForFunction((key) => {
        const pictures = JSON.parse(globalThis.testStoredPictures(key));
        return pictures?.[1]?.u && pictures?.[2]?.u;
      }, key);
      const stored = (await shotPicRecords(observer)).A;
      assert.deepEqual(Object.keys(stored), ['1', '2']);
      assert.equal(stored[2], 'red');
      assert.notEqual(stored[1], 'red');

      if (clear) {
        // The first tab only sees slot 1. Slot 2 must survive its clear.
        await page.evaluate(() => {
          document.getElementById('keySet').click();
          document.querySelector('#keys [data-slot="1"]').click();
          document.getElementById('shotClear').click();
        });
        await statusIs(page, /^Shot 1 cleared\./);
        await observer.waitForFunction(
          (key) => !JSON.parse(globalThis.testStoredPictures(key))[1],
          key,
        );
        assert.deepEqual((await shotPicRecords(observer)).A, {
          2: stored[2],
        });
      }
    },
  ]),
  ...['before', 'after'].map((order) => [
    `Q869: a capture that starts ${order} another tab clears a slot cannot restore it`,
    async (page) => {
      // Slot 1 has a distinct, non-center pose (pan 10), so a stale capture
      // there can only be matched by the pose the slot used to mean.
      const shots = nineShots((n) => n * 10);
      const second = await page.context().newPage();
      second.setDefaultTimeout(10000);
      await second.goto(page.url());
      const connectFirst = await openApp(page, false, false);
      const connectSecond = await openApp(second, false, false);
      for (const tab of [page, second])
        await tab.clock.pauseAt(await tab.evaluate(() => Date.now() + 10000));
      for (const [tab, connect] of [
        [page, connectFirst],
        [second, connectSecond],
      ]) {
        await tab.evaluate((shots) => {
          globalThis.probe.shots = shots;
          globalThis.probe.aimResponses = {
            A: {
              panMin: -100,
              panMax: 100,
              tiltMin: -20,
              tiltMax: 20,
              pan: 10,
              tilt: 0,
            },
          };
        }, shots);
        await connect('A');
        await tab.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
        await tab.waitForFunction(() =>
          document
            .querySelector('#keys [data-slot="1"]')
            .getAttribute('aria-label')
            .includes('s1'),
        );
      }
      await shareShots([page, second], shots);
      await colorSnapshots(second, 'red');
      const startCapture = async () => {
        await holdDecodes(second, true);
        await second.evaluate(() => document.getElementById('shot').click());
        await second.waitForFunction(() => globalThis.probe.heldDecodes >= 1);
      };
      if (order === 'before') await startCapture();
      // The clear can reach the second tab on either side of a capture.
      await page.evaluate(() => {
        document.getElementById('keySet').click();
        document.querySelector('#keys [data-slot="1"]').click();
        document.getElementById('shotClear').click();
      });
      await statusIs(page, /^Shot 1 cleared\./);
      if (order === 'after') await startCapture();
      await second.evaluate(async () => {
        globalThis.probe.restoreDecodes();
        globalThis.probe.releaseDecodes();
        await Promise.all(globalThis.probe.decodes);
      });
      for (let i = 0; i < 3; i++) {
        await second.clock.runFor(10);
        await second.evaluate(
          () =>
            new Promise((r) => {
              const c = new MessageChannel();
              c.port1.onmessage = r;
              c.port2.postMessage(0);
            }),
        );
      }
      assert.deepEqual((await shotPicRecords(second)).A ?? {}, {});
      assert.deepEqual((await shotPicRecords(page)).A ?? {}, {});
    },
  ]),
  [
    'Q871: without Web Locks, two tabs clearing different slots keep both clears',
    async (page) => {
      const second = await page.context().newPage();
      second.setDefaultTimeout(10000);
      await second.goto(page.url());
      const connectFirst = await openApp(page, false, false);
      const connectSecond = await openApp(second, false, false);
      const tabs = [page, second];
      for (const tab of tabs)
        await tab.clock.pauseAt(await tab.evaluate(() => Date.now() + 10000));
      // Both tabs report a Web Locks-free browser; slots 1 and 2 hold pictures.
      await page.evaluate(() => {
        const u = document.createElement('canvas').toDataURL('image/jpeg', 0.7);
        localStorage.setItem(
          'gm-shotpics:' + location.origin + '/A',
          JSON.stringify({
            1: { u, at: 1, cap: 1, ir: false },
            2: { u, at: 1, cap: 1, ir: false },
          }),
        );
      });
      const shots = nineShots((n) => n * 10);
      for (const [tab, connect] of [
        [page, connectFirst],
        [second, connectSecond],
      ]) {
        await tab.evaluate((shots) => {
          Object.defineProperty(navigator, 'locks', {
            value: undefined,
            configurable: true,
          });
          globalThis.probe.shots = shots;
        }, shots);
        await connect('A');
        await tab.waitForFunction(
          () => !document.getElementById('shot').disabled,
        );
        await tab.waitForFunction(() =>
          document
            .querySelector('#keys [data-slot="2"]')
            .getAttribute('aria-label')
            .includes('s2'),
        );
      }
      await shareShots(tabs, shots);
      // A synchronous request the test answers only once both tabs have read
      // the stored map holds both writers at the read boundary.
      let waiting = [],
        arrivals = 0;
      for (const tab of tabs)
        await tab.route('**/__barrier', (route) => {
          arrivals++;
          waiting.push(route);
          if (waiting.length < 2) return;
          for (const r of waiting)
            r.fulfill({ body: 'go', contentType: 'text/plain' });
          waiting = [];
        });
      for (const tab of tabs)
        await tab.evaluate(() => {
          const read = Storage.prototype.getItem;
          let armed = true;
          Storage.prototype.getItem = function (key) {
            const value = read.call(this, key);
            if (
              armed &&
              key === 'gm-shotpics:' + location.origin + '/A' &&
              !new Error().stack.includes('readPicCache')
            ) {
              armed = false;
              const x = new XMLHttpRequest();
              x.open('GET', '/__barrier', false);
              x.send();
            }
            return value;
          };
        });
      await Promise.all(
        [1, 2].map((n) =>
          tabs[n - 1].evaluate((n) => {
            document.getElementById('keySet').click();
            document.querySelector(`#keys [data-slot="${n}"]`).click();
            document.getElementById('shotClear').click();
          }, n),
        ),
      );
      await statusIs(page, /^Shot 1 cleared\./);
      await statusIs(second, /^Shot 2 cleared\./);
      assert.equal(
        arrivals,
        2,
        'both tabs read the legacy map before either clear',
      );
      await page.waitForFunction(
        () =>
          globalThis.testStoredPictures(
            'gm-shotpics:' + location.origin + '/A',
          ) === '{}',
      );
      assert.deepEqual((await shotPicRecords(page)).A, {});
    },
  ],
  ...[
    ['local', 'bad'],
    ['session', [0.1, 'a', 0.5, 0.5]],
    ['tombstone', 7],
  ].map(([source, crop]) => [
    `Q1158: an unreadable ${source} edit leaves the bridge usable on reconnect`,
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(
        ([source, crop]) => {
          const key = 'gm-shotpics:' + location.origin + '/A';
          const picture = {
            u: document.createElement('canvas').toDataURL(),
            cap: 1,
            pose: '10,0,',
          };
          const shot = { name: 'Wall', pan: 10, tilt: 0, crop: null };
          const edit = { at: 9e15, shot: { ...shot, crop } };
          document
            .querySelector('input[name="keylabel"][value="pics"]')
            .click();
          globalThis.probe.shots = [shot];
          globalThis.probe.holdSnapshot = true;
          if (source === 'tombstone') {
            localStorage.setItem(
              key + ':slot:1',
              JSON.stringify({ ...picture, cleared: edit }),
            );
          } else {
            localStorage.setItem(key, JSON.stringify({ 1: picture }));
            const storage = source === 'local' ? localStorage : sessionStorage;
            storage.setItem('gm-shotedit:' + key + ':1', JSON.stringify(edit));
          }
        },
        [source, crop],
      );
      for (let attempt = 0; attempt < 2; attempt++) {
        await connect('A');
        await page.waitForFunction(
          () =>
            !document.getElementById('keySet').disabled ||
            document
              .getElementById('status')
              .textContent.includes('rig did not answer'),
        );
        assert.doesNotMatch(
          await page.locator('#status').textContent(),
          /rig did not answer/,
        );
        const slot = page.locator('#keys [data-slot="1"]');
        assert.equal(await slot.getAttribute('title'), '1: Wall');
        assert.match(
          await slot.evaluate((b) => b.style.backgroundImage),
          /data:image/,
        );
        assert.equal(
          await page
            .getByRole('status')
            .filter({ hasText: /browser.*shot picture data/i })
            .isVisible(),
          true,
        );
      }
      if (source === 'local') await checkNoticeAccessibility(page);
      await clearShotSlot(page, 1);
      await statusIs(page, /^Shot 1 cleared/);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.shotPosts), [
        ['A', null, 1],
      ]);
    },
  ]),
  [
    'Q1158: a valid legacy tombstone survives malformed local and session edits',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        const key = 'gm-shotpics:' + location.origin + '/A';
        const name = 'gm-shotedit:' + key + ':1';
        globalThis.probe.holdSnapshot = true;
        localStorage.setItem(name, '{');
        sessionStorage.setItem(
          name,
          JSON.stringify({ at: 9e15, shot: 5, result: '0,0,' }),
        );
        localStorage.setItem(
          key + ':slot:1',
          JSON.stringify({
            u: document.createElement('canvas').toDataURL(),
            cap: 1,
            pose: '0,0,',
            cleared: { at: 2, pose: '0,0,' },
          }),
        );
      });
      await connect('A');
      await page.waitForFunction(
        () =>
          localStorage.getItem(
            'gm-shotpics:' + location.origin + '/A:slot:1',
          ) === 'null',
      );
      assert.equal(await page.locator('#keySet').isEnabled(), true);
    },
  ],
  [
    'Q1158: a picture merge exception is reported separately from bridge and shot read failures',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        const key = 'gm-shotpics:' + location.origin + '/A';
        globalThis.probe.shots = [{ name: 'Door', pan: 10, tilt: 0 }];
        globalThis.probe.holdSnapshot = true;
        // A valid edit still cannot be compared with an unreadable picture pose.
        localStorage.setItem(
          'gm-shotedit:' + key + ':1',
          JSON.stringify({
            at: 1,
            shot: globalThis.probe.shots[0],
          }),
        );
        localStorage.setItem(
          key + ':slot:1',
          JSON.stringify({
            u: document.createElement('canvas').toDataURL(),
            pose: { toString: null },
          }),
        );
      });
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      assert.equal(await page.locator('#shotCacheNotice').isVisible(), true);
      assert.equal(await page.locator('#shotsLoadStatus').isVisible(), false);
      assert.equal(
        await page.locator('#keys [data-slot="1"]').getAttribute('title'),
        '1: Door',
      );
    },
  ],
  [
    'Q1159/Q1160: a confirmed save announces a picture failure and selects the saved slot',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        globalThis.probe.holdSnapshot = true;
        // This legacy picture has no pose. Its malformed capture timestamp
        // first participates in a freshness comparison after the bridge POST.
        localStorage.setItem(
          'gm-shotpics:' + location.origin + '/A',
          JSON.stringify({
            2: {
              u: document.createElement('canvas').toDataURL(),
              cap: { toString: null },
            },
          }),
        );
      });
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await setSlot(page, 2, 'Door');
      await page.waitForFunction(() =>
        localStorage.getItem(
          'gm-shotedit:gm-shotpics:' + location.origin + '/A:2',
        ),
      );
      assert.equal(
        await page.evaluate(() => globalThis.probe.shotLists.A[1].name),
        'Door',
      );
      assert.match(
        await page.locator('#status[role="status"]').textContent(),
        /Shot 2 saved on the bridge, but its picture change could not be saved/,
      );
      assert.equal(
        await page
          .locator('#keys [data-slot="2"]')
          .getAttribute('aria-current'),
        'location',
      );
      await clearShotSlot(page, 3);
      await statusIs(page, /^Shot 3 cleared/);
    },
  ],
  [
    'Q1160: a rejected shot write allows the next queued edit to post',
    async (page) => {
      const connect = await openApp(page, false, false, 'reject-shot-write');
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      await clearShotSlot(page, 1);
      await setSlot(page, 2, 'Door');
      await statusIs(page, /^Shot 2 saved: Door/);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.shotPosts.map(([, shot, slot]) => [slot, shot.name]),
        ),
        [[2, 'Door']],
      );
    },
  ],
  [
    'Q872: a malformed stored picture record cannot stall later shot clears',
    async (page) => {
      const connect = await openApp(page, false, false);
      await page.evaluate(() => {
        // A string where the slot map belongs: deleting from it throws.
        localStorage.setItem(
          'gm-shotpics:' + location.origin + '/A',
          JSON.stringify('123456789'),
        );
        globalThis.probe.shots = Array.from({ length: 9 }, (_, i) => ({
          name: 's' + (i + 1),
          pan: (i + 1) * 10,
          tilt: 0,
          crop: null,
        }));
      });
      // Pause before connecting: a live initial refresh landing after the
      // clears would replace their status with "Fresh frame." (Q1226).
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await connect('A');
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshots),
        0,
        'the paused initial refresh must not capture before the clears',
      );
      await page.evaluate(() => {
        for (const n of [1, 2]) {
          document.getElementById('keySet').click();
          document.querySelector(`#keys [data-slot="${n}"]`).click();
          document.getElementById('shotClear').click();
        }
      });
      await page.waitForFunction(() => globalThis.probe.shotPosts.length === 2);
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.shotPosts.map(([bridge, shot, slot]) => [
            bridge,
            shot,
            slot,
          ]),
        ),
        [
          ['A', null, 1],
          ['A', null, 2],
        ],
      );
      await statusIs(page, /^Shot 2 cleared\./);
    },
  ],
  [
    'Q1114: switching before the autosave deadline saves the capture under the old bridge',
    async (page) => {
      const connect = await surveyApp(page, { calibrated: true, paused: true });
      await colorSnapshots(page, 'red');
      await settleFirstSnapshot(page);
      await page.waitForFunction(() => globalThis.gjSpherePainted() === 1);
      assert.equal(await readSphere(page, 'A'), null);
      await connect('B');
      await page.waitForFunction(() => globalThis.gjSpherePainted() === 0);
      // The page clock stays paused. Only the switch can have started A's save.
      assert.equal((await savedSphere(page, 'A')).center, 'red');
      assert.equal(await readSphere(page, 'B'), null);
    },
  ],
  ...['bridge switch', 'page reload'].map((action) => [
    `Q757/Q1058: the survey panorama survives an immediate ${action}`,
    async (page) => {
      const connect = await surveyApp(page, { calibrated: true, paused: true });
      if (action === 'bridge switch') {
        await settleFirstSnapshot(page);
        await page.waitForFunction(() => globalThis.gjSpherePainted() === 1);
        assert.deepEqual(await stageColor(page), [0, 0, 0]);
      }
      // On reload the survey runs before the startup capture. Neither case
      // advances the clock far enough for an autosave.
      assert.equal(await readSphere(page, 'A'), null);
      await colorSnapshots(page, 'red');
      await page.evaluate(() => {
        const encode = HTMLCanvasElement.prototype.toBlob;
        HTMLCanvasElement.prototype.toBlob = function (...args) {
          if (this.width !== 2048) return encode.apply(this, args);
          HTMLCanvasElement.prototype.toBlob = encode;
          globalThis.probe.releasePanorama = () => encode.apply(this, args);
        };
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.releasePanorama);
      assert.doesNotMatch((await cellState(page)).status, /All shots taken/);
      await page.evaluate(() => globalThis.probe.releasePanorama());
      await statusIs(page, /^All shots taken/);
      if (action === 'page reload') await page.reload();
      else {
        await connect('B');
        await aimReady(page);
        assert.equal(await readSphere(page, 'B'), null);
      }
      const stored = await readSphere(page, 'A');
      assert.equal(stored?.center, 'red');
      assert.ok(stored.cells > 0);
    },
  ]),
  [
    'Q1058: a failed panorama checkpoint reports the storage failure and retries',
    async (page) => {
      await surveyApp(page, { calibrated: true, paused: true });
      await colorSnapshots(page, 'red');
      await page.evaluate(() => {
        const encode = HTMLCanvasElement.prototype.toBlob;
        HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
          if (this.width !== 2048) return encode.call(this, callback, ...args);
          HTMLCanvasElement.prototype.toBlob = encode;
          callback(null);
        };
        document.getElementById('keyAll').click();
      });
      await statusIs(page, /Panorama could not be saved/);
      assert.equal(await readSphere(page, 'A'), null);
      await page.clock.fastForward(4100);
      assert.equal((await savedSphere(page, 'A')).center, 'red');
    },
  ],
  [
    "Q864/Q1141: a direct switch and Jack out each end an active trip's ring and tether",
    async (page) => {
      const connect = await openApp(page, false, false, '', true);
      await page.evaluate(() => {
        globalThis.probe.shots = [{ name: 's1', pan: 80, tilt: 0 }];
        globalThis.probe.travelMs = 5000;
        globalThis.probe.aimLens = {
          A: { fovH: 60, fovV: 40, tiltDegPerUnit: 1 },
          B: { fovH: 60, fovV: 40, tiltDegPerUnit: 1 },
        };
      });
      await connect('A');
      await page.waitForFunction(
        () =>
          !document.getElementById('shot').disabled &&
          document
            .querySelector('#keys [data-slot="1"]')
            .getAttribute('aria-label')
            .includes('s1'),
      );
      // the optional scene loads on an idle callback
      for (let i = 0; i < 20; i++) {
        if (await page.evaluate(() => !!globalThis.gjSceneProbe)) break;
        await page.clock.fastForward(500);
        await new Promise((r) => setTimeout(r, 50));
      }
      const scene = () => page.evaluate(() => globalThis.gjSceneProbe());
      await page.evaluate(() =>
        document.querySelector('#keys [data-slot="1"]').click(),
      );
      await page.waitForFunction(() => globalThis.probe.travelRequests.length);
      await page.clock.fastForward(300);
      assert.equal((await scene()).trip, true, 'A trip is under way');
      await connect('B'); // directly, without Forget or Jack out
      await page.clock.fastForward(1500);
      assert.deepEqual(await scene(), {
        trip: false,
        ring: false,
        tether: false,
      });
      // Q1127: Jack out must end a trip of its own. Start one on B while B
      // stays connected, see its ring and tether, then disconnect.
      await page.waitForFunction(
        () =>
          !document.getElementById('shot').disabled &&
          document
            .querySelector('#keys [data-slot="1"]')
            .getAttribute('aria-label')
            .includes('s1'),
      );
      const trips = await page.evaluate(
        () => globalThis.probe.travelRequests.length,
      );
      await page.evaluate(() =>
        document.querySelector('#keys [data-slot="1"]').click(),
      );
      await page.waitForFunction(
        (n) => globalThis.probe.travelRequests.length > n,
        trips,
      );
      await page.clock.fastForward(300);
      assert.deepEqual(
        await scene(),
        { trip: true, ring: true, tether: true },
        "B's trip shows its ring and tether",
      );
      assert.equal(
        await page.locator('#uplinkState').textContent(),
        'Jacked in',
      );
      assert.equal(await page.locator('#jackOut').isDisabled(), false);
      await page.evaluate(() => document.getElementById('jackOut').click());
      assert.equal(
        await page.locator('#uplinkState').textContent(),
        'Flatline',
      );
      await page.clock.fastForward(500);
      assert.deepEqual(await scene(), {
        trip: false,
        ring: false,
        tether: false,
      });
      assert.equal(
        await page.evaluate(() => globalThis.gjSceneMoving()),
        false,
      );
      assert.doesNotMatch(await page.locator('#pose').textContent(), /moving/);
    },
    20000,
  ],
  ...[false, true].map((disconnect) => [
    `Q1137: canceling a held touch during accepted travel clears indicators on ${disconnect ? 'Jack out' : 'arrival'}`,
    async (page) => {
      const connect = await openApp(page, false, false, '', true);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        globalThis.probe.shots = [{ name: 'Destination', pan: 80, tilt: 0 }];
        globalThis.probe.travelMs = 30000;
        globalThis.probe.aimLens = {
          A: { fovH: 60, fovV: 40, tiltDegPerUnit: 1 },
        };
      });
      await connect('A');
      await aimReady(page);
      const slot = page.locator('#keys [data-slot="1"]');
      await page.waitForFunction(() =>
        document
          .querySelector('#keys [data-slot="1"]')
          .ariaLabel.includes('Destination'),
      );
      for (let i = 0; i < 20; i++) {
        if (await page.evaluate(() => !!globalThis.gjSceneProbe)) break;
        await page.clock.fastForward(500);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const model = page.locator('#model');
      await model.evaluate((element) => {
        globalThis.probe.touchCanceled = false;
        element.addEventListener('pointercancel', () => {
          globalThis.probe.touchCanceled = true;
        });
      });
      const box = await model.boundingBox();
      const session = await page.context().newCDPSession(page);
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
      });
      await slot.focus();
      await slot.press('Enter');
      await page.waitForFunction(
        () => globalThis.probe.travelRequests.length === 1,
      );
      await page.clock.runFor(300);
      const indicators = () =>
        page.evaluate(() => ({
          ...globalThis.gjSceneProbe(),
          moving: globalThis.gjSceneMoving(),
        }));
      assert.deepEqual(await indicators(), {
        trip: true,
        ring: true,
        tether: true,
        moving: true,
      });
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchCancel',
        touchPoints: [],
      });
      assert.equal(
        await page.evaluate(() => globalThis.probe.touchCanceled),
        true,
      );
      assert.deepEqual(
        await indicators(),
        {
          trip: true,
          ring: true,
          tether: true,
          moving: true,
        },
        'canceling the preview preserves the accepted trip',
      );
      assert.match(
        await page.locator('#pose').textContent(),
        /estimated, moving/,
      );
      if (disconnect) {
        await page.evaluate(() => document.getElementById('jackOut').click());
        assert.equal(
          await page.locator('#uplinkState').textContent(),
          'Flatline',
        );
        assert.deepEqual(await indicators(), {
          trip: false,
          ring: false,
          tether: false,
          moving: false,
        });
        assert.doesNotMatch(
          await page.locator('#pose').textContent(),
          /moving/,
        );
      }
      await page.clock.fastForward(31700);
      assert.deepEqual(await indicators(), {
        trip: false,
        ring: false,
        tether: false,
        moving: false,
      });
      assert.equal(
        await page.locator('#pose').textContent(),
        'Pan +80 · Tilt 0 (estimated)',
      );
      assert.equal(
        await page.locator('#uplinkState').textContent(),
        disconnect ? 'Flatline' : 'Jacked in',
      );
      assert.equal(
        await page.evaluate(() => globalThis.probe.travelRequests.length),
        1,
      );
      await session.detach();
    },
    20000,
  ]),
  [
    'Q1137/Q1206: canceling a second touch during a small-step drag clears the moving color',
    async (page) => {
      const connect = await openApp(page, false, false, '', true);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10000));
      await page.evaluate(() => {
        globalThis.probe.holdMove = true;
        globalThis.probe.aimLens = {
          A: { fovH: 60, fovV: 40, tiltDegPerUnit: 1 },
        };
      });
      await connect('A');
      await aimReady(page);
      for (let i = 0; i < 20; i++) {
        if (await page.evaluate(() => !!globalThis.gjSceneProbe)) break;
        await page.clock.fastForward(500);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await page.clock.fastForward(1200);
      const model = page.locator('#model');
      await model.evaluate((element) => {
        globalThis.probe.touchCanceled = false;
        element.addEventListener('pointercancel', () => {
          globalThis.probe.touchCanceled = true;
        });
      });
      const box = await model.boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      const session = await page.context().newCDPSession(page);
      const touch = (type, touchPoints) =>
        session.send('Input.dispatchTouchEvent', { type, touchPoints });
      const moves = () =>
        page.evaluate(() => globalThis.probe.moveRequests?.length ?? 0);
      const indicators = () =>
        page.evaluate(() => ({
          ...globalThis.gjSceneProbe(),
          moving: globalThis.gjSceneMoving(),
        }));
      // 60 px at 3 px a step is 20 units: two small steps of 10.
      await touch('touchStart', [{ x, y }]);
      await touch('touchMove', [{ x: x + 30, y }]);
      await touch('touchMove', [{ x: x + 60, y }]);
      await touch('touchEnd', []);
      await page.waitForFunction(() => globalThis.probe.resumeMove);
      assert.equal(await moves(), 1);
      assert.equal((await indicators()).moving, true, 'the drag is moving');
      await assertArrowsDisabled(page);
      // A second touch starts before the last step is sent, then cancels.
      await touch('touchStart', [{ x, y }]);
      await touch('touchCancel', []);
      assert.equal(
        await page.evaluate(() => globalThis.probe.touchCanceled),
        true,
        'the second touch delivers pointercancel',
      );
      await page.evaluate(() => globalThis.probe.resumeMove());
      await page.waitForFunction(() =>
        document.getElementById('pose').textContent.startsWith('Pan +10 '),
      );
      await page.clock.fastForward(5000);
      assert.equal(await moves(), 1, 'the interrupted drag sends no more');
      assert.deepEqual(await indicators(), {
        trip: false,
        ring: false,
        tether: false,
        moving: false,
      });
      assert.doesNotMatch(await page.locator('#pose').textContent(), /moving/);
      await session.detach();
    },
    20000,
  ],
  [
    'Q1147: a snapshot response held across a nudge is filed at neither pose',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : 10)),
        calibrated: true,
        paused: true,
      });
      await colorSnapshots(page, 'red');
      await page.evaluate(() => {
        const probe = globalThis.probe;
        probe.holdSnapshot = true;
        probe.origin = document.getElementById('shot').onclick();
      });
      await page.waitForFunction(() => globalThis.probe.resumeSnapshot);
      await page.evaluate(() => (globalThis.probe.holdSnapshot = false));
      await nudgeRight(page);
      await page.waitForFunction(() =>
        document
          .getElementById('pose')
          .textContent.startsWith('Pan +10 · Tilt 0 '),
      );
      // Release the center picture before the settled refresh at +10 runs.
      await page.evaluate(async () => {
        const probe = globalThis.probe;
        probe.resumeSnapshot();
        await probe.origin;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await settleShotPics(page);
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshotResponses),
        1,
      );
      // Movement overlapped the capture: neither slot 1 (where it was asked
      // for) nor slots 2-9 (where it arrived) may claim it, nor the sphere.
      assert.deepEqual((await shotPicRecords(page)).A ?? {}, {});
      assert.equal(await page.evaluate(() => globalThis.gjSpherePainted()), 0);
      // The settled refresh at +10 files only into the +10 slots.
      await colorSnapshots(page, 'blue');
      await page.clock.runFor(1000);
      await statusIs(page, /^Fresh frame/);
      await page.waitForFunction(() => {
        const pics = JSON.parse(
          globalThis.testStoredPictures(
            'gm-shotpics:' + location.origin + '/A',
          ) || '{}',
        );
        return pics[9]?.u;
      });
      await settleShotPics(page);
      const after = (await shotPicRecords(page)).A;
      assert.deepEqual(Object.keys(after), [
        '2',
        '3',
        '4',
        '5',
        '6',
        '7',
        '8',
        '9',
      ]);
      assert.ok(Object.values(after).every((color) => color !== 'red'));
    },
  ],
  [
    'Q1148: a same-millisecond picture requested first cannot replace the later stored one',
    async (page) => {
      const second = await shotPeers(page);
      const initial = await initialPeerFrame(page);
      const stamp = new Date('2035-01-01T00:00:00Z');
      for (const tab of [page, second]) await tab.clock.setFixedTime(stamp);
      // The first tab asks for a black picture and its decodes stall.
      await holdDecodes(page, true);
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(() => globalThis.probe.heldDecodes >= 2);
      // The second tab asks later in the same millisecond and stores red.
      await colorSnapshots(second, 'red');
      await second.evaluate(() => document.getElementById('shot').click());
      await second.waitForFunction(
        (stamp) =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ) || '{}',
          )[1]?.cap === stamp,
        +stamp,
      );
      await settleShotPics(second);
      await second.waitForFunction(() => localStorage.getItem('lastFrame'));
      const red = JSON.parse(await rawPics(page))[1];
      assert.equal(red.cap, +stamp);
      assert.equal((await shotPicRecords(page)).A[1], 'red');
      assert.equal(await lastFrameColor(page), 'red');
      await page.evaluate(async () => {
        const probe = globalThis.probe;
        probe.restoreDecodes();
        probe.releaseDecodes();
        await Promise.all(probe.decodes);
      });
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        await settleShotPics(page);
      }
      assert.equal(
        await page.evaluate(() => globalThis.probe.snapshots),
        initial + 1,
      );
      // The thumbnail and the last-frame cache agree: red is the later request.
      assert.equal((await shotPicRecords(page)).A[1], 'red');
      assert.equal(await lastFrameColor(page), 'red');
      for (const tab of [page, second])
        await tab.waitForFunction(
          (u) =>
            document
              .querySelector('#keys [data-slot="1"]')
              .style.backgroundImage.includes(u),
          red.u,
        );
    },
  ],
  [
    "Q1149: a stale tab's clear keeps another tab's slot and a late decode cannot restore it",
    async (page) => {
      const second = await shotPeers(page, 10, 20);
      await initialPeerFrame(page);
      // The first tab's slot 1 capture is still decoding when it clears slot 1.
      await holdDecodes(page, true);
      await page.evaluate(() => document.getElementById('shot').click());
      await page.waitForFunction(() => globalThis.probe.heldDecodes >= 2);
      await colorSnapshots(second, 'red');
      await second.evaluate(() => document.getElementById('shot').click());
      await second.waitForFunction(
        () =>
          JSON.parse(
            globalThis.testStoredPictures(
              'gm-shotpics:' + location.origin + '/A',
            ) || '{}',
          )[2]?.u,
      );
      await settleShotPics(second);
      assert.deepEqual((await shotPicRecords(page)).A, {
        1: '1,1,1',
        2: 'red',
      });
      await clearShotSlot(page, 1);
      await statusIs(page, /^Shot 1 cleared\./);
      await settleShotPics(page);
      assert.deepEqual((await shotPicRecords(page)).A, { 2: 'red' });
      await page.evaluate(async () => {
        const probe = globalThis.probe;
        probe.restoreDecodes();
        probe.releaseDecodes();
        await Promise.all(probe.decodes);
      });
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        await settleShotPics(page);
      }
      assert.deepEqual((await shotPicRecords(page)).A, { 2: 'red' });
      assert.equal(
        await page
          .locator('#keys [data-slot="1"]')
          .evaluate((b) => b.style.backgroundImage),
        '',
      );
    },
  ],
  [
    'Q1150: thumbnails held in memory by a full store survive the next capture and persist later',
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : 10)),
        paused: true,
      });
      await page.evaluate(() => {
        const set = Storage.prototype.setItem;
        globalThis.probe.restoreQuota = () => (Storage.prototype.setItem = set);
        // Only thumbnail writes fail; reads and other keys keep working.
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith('gm-shotpics:'))
            throw new DOMException('full', 'QuotaExceededError');
          return set.call(this, key, value);
        };
        document.querySelector('input[name="keylabel"][value="pics"]').click();
      });
      const shown = () =>
        page
          .locator('#keys [data-slot]')
          .evaluateAll((keys) =>
            keys
              .filter((b) => b.style.backgroundImage)
              .map((b) => b.dataset.slot),
          );
      await settleFirstSnapshot(page);
      await page.waitForFunction(
        () =>
          document.querySelector('#keys [data-slot="1"]').style.backgroundImage,
      );
      assert.deepEqual(await shown(), ['1']);
      await colorSnapshots(page, 'red');
      await nudgeRight(page);
      await page.waitForFunction(() => globalThis.probe.moves === 1);
      await page.clock.runFor(1050);
      await page.waitForFunction(
        () =>
          document.querySelector('#keys [data-slot="2"]').style.backgroundImage,
      );
      await settleShotPics(page);
      assert.deepEqual(await shown(), [
        '1',
        '2',
        '3',
        '4',
        '5',
        '6',
        '7',
        '8',
        '9',
      ]);
      assert.equal(await rawPics(page), null);
      // Once space returns, the retry writes both captures, not just the last.
      await page.evaluate(() => globalThis.probe.restoreQuota());
      await page.clock.runFor(31000);
      await page.waitForFunction(
        () =>
          Object.keys(
            JSON.parse(
              globalThis.testStoredPictures(
                'gm-shotpics:' + location.origin + '/A',
              ) || '{}',
            ),
          ).length === 9,
      );
      const stored = (await shotPicRecords(page)).A;
      assert.notEqual(stored[1], 'red');
      for (let n = 2; n <= 9; n++) assert.equal(stored[n], 'red');
      assert.deepEqual(await shown(), [
        '1',
        '2',
        '3',
        '4',
        '5',
        '6',
        '7',
        '8',
        '9',
      ]);
    },
  ],
  [
    'Q1151: a bridge switch after a survey with held decodes keeps the red survey in A only',
    async (page) => {
      const connect = await surveyApp(page, { calibrated: true, paused: true });
      await settleFirstSnapshot(page);
      await page.waitForFunction(() => globalThis.gjSpherePainted() === 1);
      assert.equal(await readSphere(page, 'A'), null);
      await colorSnapshots(page, 'red');
      // The survey picture's own validation decode runs; every later decode
      // (its thumbnail and any other consumer) waits past the switch.
      await holdDecodes(page, true);
      await page.evaluate(() => document.getElementById('keyAll').click());
      await statusIs(page, /^All shots taken/);
      assert.equal(await page.evaluate(() => globalThis.gjSpherePainted()), 2);
      // The survey's thumbnail decode is still held. Later decodes (including
      // this test's own reads) run normally.
      await page.waitForFunction(() => globalThis.probe.heldDecodes >= 1);
      await page.evaluate(() => globalThis.probe.restoreDecodes());
      // Completion is announced only after the survey is durable in A.
      assert.equal((await readSphere(page, 'A'))?.center, 'red');
      // Bridge B's own pictures are blue, so any red there came from A.
      await colorSnapshots(page, 'blue');
      await connect('B');
      await aimReady(page);
      await page.evaluate(async () => {
        const probe = globalThis.probe;
        probe.releaseDecodes();
        await Promise.all(probe.decodes);
      });
      await page.clock.fastForward(5000);
      const a = await savedSphere(page, 'A');
      assert.equal(a.center, 'red');
      assert.ok(a.cells > 0);
      // B never received A's survey, black or red.
      assert.equal(await readSphere(page, 'B'), null);
      // A late survey thumbnail is dropped rather than written under either
      // bridge (by design); it must never reach B.
      const thumbnails = await shotPicRecords(page);
      assert.ok(Object.values(thumbnails.B ?? {}).every((c) => c !== 'red'));
      const blue = /^0,0,2\d\d$/;
      assert.ok(Object.values(thumbnails.A ?? {}).every((c) => !blue.test(c)));
    },
  ],
  [
    'Q1152: a reload right after a red survey restores red over a stored black frame',
    async (page) => {
      await surveyApp(page, { calibrated: true, paused: true });
      await settleFirstSnapshot(page);
      await page.waitForFunction(() => globalThis.gjSpherePainted() === 1);
      // The first black frame reaches IndexedDB through the quiet autosave.
      await page.clock.fastForward(4100);
      const black = await savedSphere(page, 'A');
      assert.equal(black.center, '0,0,0');
      await colorSnapshots(page, 'red');
      await page.evaluate(() => document.getElementById('keyAll').click());
      await statusIs(page, /^All shots taken/);
      assert.equal(await page.evaluate(() => globalThis.gjSpherePainted()), 2);
      // Reload well inside the four-second autosave delay.
      await page.reload();
      assert.equal((await readSphere(page, 'A'))?.center, 'red');
      const restored = await page.evaluate(async () => {
        const { createSphere, keep } = await import('/sphere.js');
        const sphere = createSphere();
        await keep(sphere).use('gm-sphere:' + location.origin + '/A');
        const [r, g, b, a] = sphere.canvas
          .getContext('2d')
          .getImageData(1024, 512, 1, 1).data;
        return r > 240 && g < 10 && b < 10 && a === 255 ? 'red' : [r, g, b, a];
      });
      assert.equal(restored, 'red');
    },
  ],
  ...['headers', 'body'].map((stage) => [
    `Q1181: re-center reconciles a receipt held at ${stage} for 120 seconds`,
    async (page) => {
      const connect = await surveyApp(page, {
        shots: nineShots(30),
        aimPan: 50,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await page.evaluate((stage) => {
        const probe = globalThis.probe;
        probe.travelMs = 40750;
        const fetch = window.fetch;
        let receipt;
        const hold = () =>
          new Promise((resolve) => (probe.resumeTravel = resolve));
        window.fetch = async (url, options) => {
          if (url.endsWith('/api/travel/reconcile')) {
            (probe.checkedAttempts ??= []).push(
              JSON.parse(options.body).attempt,
            );
            return Response.json({ outcome: 'accepted', receipt });
          }
          const response = await fetch(url, options);
          if (url.endsWith('/api/travel')) {
            probe.sentAttempt = JSON.parse(options.body).attempt;
            receipt = await response.clone().json();
            // The bridge has accepted the move. Deliver its reply even if
            // the page has already abandoned the read.
            if (stage === 'headers') await hold();
            else {
              const json = response.json.bind(response);
              response.json = async () => {
                await hold();
                return json();
              };
            }
          }
          return response;
        };
        document.getElementById('recenter').click();
      }, stage);
      await page.waitForFunction(() => globalThis.probe.resumeTravel);
      assert.match((await cellState(page)).pose, /moving/);
      await page.clock.fastForward(8001);
      await statusIs(page, /Travel reply timed out.*Position unknown.*Jack in/);
      await page.clock.fastForward(120000 - 8001);
      assert.equal((await cellState(page)).pose, 'Position unknown');
      assert.equal(await page.locator('.pad button:enabled').count(), 0);
      const cached = await cachedAim(page, 'A');
      assert.equal(cached.pan, 50);
      assert.equal(
        cached.travelUnconfirmed,
        await page.evaluate(() => globalThis.probe.sentAttempt),
      );
      await page.evaluate(() => globalThis.probe.resumeTravel());
      assert.equal((await cellState(page)).pose, 'Position unknown');
      await connect('A');
      await aimReady(page);
      await assertAim(page, 0, 0);
      assert.equal(await page.locator('.pad button:enabled').count(), 4);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.checkedAttempts),
        [cached.travelUnconfirmed],
      );
      assert.equal(
        await page.evaluate(() => globalThis.probe.travelRequests.length),
        1,
      );
    },
  ]),
  [
    "Q1203: Jack out in an idle tab keeps another tab's unconfirmed travel record",
    async (page) => {
      const shots = nineShots(80);
      const mover = await page.context().newPage();
      mover.setDefaultTimeout(10000);
      await mover.goto(page.url());
      for (const tab of [page, mover]) {
        await surveyApp(tab, { shots, paused: true });
        await settleFirstSnapshot(tab);
      }
      // The mover recalls slot 1 and never hears back from the bridge.
      await mover.evaluate(() => (globalThis.probe.holdTravel = true));
      await mover.keyboard.press('1');
      await mover.waitForFunction(() => globalThis.probe.resumeTravel);
      await mover.clock.fastForward(8001);
      await statusIs(mover, /Travel reply timed out.*Position unknown/);
      assert.ok((await cachedAim(page, 'A')).travelUnconfirmed);
      // The idle tab still holds its own stale pose for bridge A in memory.
      await jackOut(page);
      await page.waitForFunction(
        () => document.getElementById('jackOut').disabled,
      );
      assert.ok((await cachedAim(page, 'A')).travelUnconfirmed);
      // A fresh page must still fence the attempt exactly once.
      const fresh = await page.context().newPage();
      fresh.setDefaultTimeout(10000);
      await fresh.goto(page.url());
      await surveyApp(fresh, { shots, paused: true });
      assert.deepEqual(
        await fresh.evaluate(() => globalThis.probe.reconciles ?? []),
        ['A'],
      );
    },
  ],
  ...['recall', 'ALL'].map((via) => [
    `Q1183: a duration-only travel reply keeps the last finite pose (${via})`,
    async (page) => {
      await surveyApp(page, { shots: nineShots(30), paused: true });
      await settleFirstSnapshot(page);
      await page.evaluate((via) => {
        globalThis.probe.travelReply = { ms: 40750 };
        if (via === 'ALL') document.getElementById('keyAll').click();
      }, via);
      if (via === 'recall') await page.keyboard.press('1');
      await statusIs(
        page,
        /Travel reply incomplete.*Position unknown.*Jack in/,
      );
      const state = await cellState(page);
      assert.equal(state.pose, 'Position unknown');
      assert.equal(state.fresh, 0);
      const cached = await cachedAim(page, 'A');
      assert.equal(cached.pan, 0);
      assert.equal(cached.tilt, 0);
      assert.equal(cached.moves, undefined);
      assert.ok(cached.travelUnconfirmed);
      await page.clock.fastForward(120000);
      assert.doesNotMatch(
        await page.locator('#pose').textContent(),
        /NaN|moving/,
      );
      assert.equal(await page.locator('.pad button:enabled').count(), 0);
      assert.equal(await page.locator('#keys .at').count(), 0);
    },
  ]),
  ...[409, 503].map((status) => [
    `Q1182: a connected tab reloads its shots after a write returns ${status} for a list needing repair`,
    async (page) => {
      await surveyApp(page, { shots: nineShots(30), paused: true });
      await settleFirstSnapshot(page);
      const reads = () =>
        page.evaluate(() => globalThis.probe.shotReads.length);
      const before = await reads();
      // Hold the first clear, queue a second edit behind it, then let the
      // bridge answer the first with its repair error.
      await page.evaluate(() => (globalThis.probe.holdShotPost = 'A'));
      for (const n of [1, 2])
        await page.evaluate((n) => {
          document.getElementById('keySet').click();
          document.querySelector(`#keys [data-slot="${n}"]`).click();
          document.getElementById('shotClear').click();
        }, n);
      await page.waitForFunction(() => globalThis.probe.finishShotPost);
      await page.evaluate((status) => {
        globalThis.probe.shotRepairStatus = status;
        globalThis.probe.shotRepair =
          'Repair shots.json on the bridge: expected up to nine valid saved shots.';
        globalThis.probe.finishShotPost(200);
      }, status);
      await statusIs(page, /^Shot not saved: Repair shots\.json/);
      assert.equal(await page.locator('#keySet').isDisabled(), true);
      assert.equal(await page.locator('#shotsLoadStatus').isVisible(), true);
      assert.match(
        await page.locator('#shotsLoadStatus').textContent(),
        /^Repair shots\.json/,
      );
      // The queued edit belonged to the list that needs repair.
      await page.clock.fastForward(35000);
      assert.equal(
        await page.evaluate(() => globalThis.probe.shotPosts.length),
        1,
      );
      assert.ok((await reads()) > before + 1);
      assert.equal(await page.locator('#keySet').isDisabled(), true);
      assert.match(
        await page.locator('#shotsLoadStatus').textContent(),
        /^Repair shots\.json.*Retrying/,
      );
      // Once repaired, the next retry restores the bridge's own list.
      await page.evaluate(() => {
        globalThis.probe.shots[0].name = 'Repaired view';
        globalThis.probe.shotRepair = null;
      });
      await page.clock.fastForward(31000);
      await page.waitForFunction(
        () => !document.getElementById('keySet').disabled,
      );
      assert.equal(await page.locator('#shotsLoadStatus').isHidden(), true);
      for (const n of [1, 2])
        assert.match(
          await page
            .locator(`#keys [data-slot="${n}"]`)
            .getAttribute('aria-label'),
          new RegExp(`go to shot ${n}$`),
        );
      assert.match(
        await page.locator('#keys [data-slot="1"]').getAttribute('aria-label'),
        /Repaired view/,
      );
      // Editing works again on the repaired list.
      await page.evaluate(() => {
        document.getElementById('keySet').click();
        document.querySelector('#keys [data-slot="1"]').click();
        document.getElementById('shotClear').click();
      });
      await statusIs(page, /^Shot 1 cleared/);
      assert.equal(
        await page.evaluate(() => globalThis.probe.shotPosts.length),
        2,
      );
    },
  ]),
  [
    'Q1210: a reload after the bridge accepts an ALL trip never repeats that trip',
    async (page) => {
      await withAimBridge(
        page,
        {
          pan: 0,
          tilt: 0,
          panMin: -200,
          panMax: 200,
          tiltMin: -20,
          tiltMax: 20,
        },
        async (client, attach, read) => {
          const shots = nineShots(90);
          await page.evaluate((s) => (globalThis.probe.shots = s), shots);
          await client.connect();
          await page.waitForFunction(
            () => !document.getElementById('keyAll').disabled,
          );
          // The bridge accepts the trip; the page never reads the receipt.
          client.holdMove = true;
          const held = new Promise((resolve) => (client.held = resolve));
          await page.locator('#keyAll').click();
          await held;
          assert.deepEqual(client.movements, [['/api/travel', 200]]);
          // Navigate the same tab, then connect and press ALL during the trip.
          const again = await attach(page);
          await page.evaluate((s) => (globalThis.probe.shots = s), shots);
          await again.connect();
          await page.waitForFunction(
            () => !document.getElementById('keyAll').disabled,
          );
          await page.locator('#keyAll').click();
          // Outlast the bridge's real 6,800 ms guard. The page's paused clock
          // then drives its recovery reads, which answer in real time.
          await new Promise((resolve) => setTimeout(resolve, 7200));
          for (let i = 0; i < 60; i++) {
            const status = await page.locator('#status').textContent();
            if (/^All shots taken/.test(status)) break;
            await page.clock.runFor(500);
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          assert.deepEqual(again.movements, []);
          await statusIs(page, /^All shots taken/);
          const final = await read();
          assert.deepEqual([final.pan, final.tilt], [90, 0]);
          assert.deepEqual(final.openMoves, []);
          await assertAim(page, 90, 0);
        },
      );
    },
    30000,
  ],
  [
    'Q1210: lost nudge acknowledgments cannot grow the shared aim record forever',
    async () => {
      // Forty receipts whose pages went away before settling them.
      const lost = Array.from({ length: 40 }, (_, i) => i + 1);
      await withBridge(
        async ({ request, home }) => {
          const file = join(home, '.config', 'ghostjack', 'aim.json');
          const r = await request('/api/move', {
            method: 'POST',
            body: JSON.stringify({ dx: 10, dy: 0, trackAim: true }),
          });
          assert.equal(r.status, 200);
          assert.equal((await r.json()).ticket, 41);
          const saved = JSON.parse(await readFile(file, 'utf8'));
          assert.equal(saved.issued, 41);
          assert.ok(
            saved.openMoves.length <= 32,
            `${saved.openMoves.length} open tickets kept`,
          );
          assert.equal(saved.openMoves.at(-1), 41);
          assert.deepEqual(
            saved.openMoves,
            [...saved.openMoves].sort((a, b) => a - b),
          );
        },
        undefined,
        {
          aimSource: JSON.stringify({
            updated: 1,
            revision: 40,
            issued: 40,
            openMoves: lost,
            pan: 0,
            tilt: 0,
          }),
        },
      );
    },
  ],
  [
    'Q1211: an ended live stream cannot confirm arrival from its last frame',
    async (page) => {
      // A short, detailed recording made where real time runs.
      const maker = await page.context().newPage();
      const bytes = await maker.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 36;
        const ctx = canvas.getContext('2d');
        const draw = () => {
          ctx.fillStyle = 'black';
          ctx.fillRect(0, 0, 64, 36);
          ctx.fillStyle = 'white';
          ctx.fillRect(0, 0, 32, 36);
        };
        const stream = canvas.captureStream(15);
        const recording = new MediaRecorder(stream, {
          mimeType: 'video/webm',
        });
        const chunk = new Promise((resolve) => {
          recording.ondataavailable = (event) => resolve(event.data);
        });
        recording.start();
        draw();
        const timer = setInterval(draw, 60);
        await new Promise((resolve) => setTimeout(resolve, 600));
        recording.stop();
        clearInterval(timer);
        stream.getTracks().forEach((track) => track.stop());
        return Array.from(new Uint8Array(await (await chunk).arrayBuffer()));
      });
      await maker.close();
      await surveyApp(page, { shots: nineShots(90) });
      await page.route('**/A/api/stream*', (route) =>
        route.fulfill({ contentType: 'video/webm', body: Buffer.from(bytes) }),
      );
      await page.locator('#live').press('Enter');
      await page.waitForFunction(() => {
        const v = document.getElementById('video');
        return v.ended && v.readyState >= 2;
      });
      assert.equal(
        await page.locator('#live').getAttribute('aria-pressed'),
        'true',
      );
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      await page.evaluate(() => (globalThis.probe.travelMs = 6800));
      await page.keyboard.press('1');
      await page.waitForFunction(() =>
        /^Pan \+90 .*moving/.test(document.getElementById('pose').textContent),
      );
      for (let i = 0; i < 67; i++) await page.clock.runFor(100);
      await page.clock.runFor(99);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.done ?? []),
        [],
      );
      assert.match((await cellState(page)).pose, /moving/);
      await page.clock.runFor(2);
      await page.waitForFunction(
        () => !/moving/.test(document.getElementById('pose').textContent),
      );
      assert.deepEqual(await page.evaluate(() => globalThis.probe.done), ['A']);
    },
    20000,
  ],
  ...['advancing', 'still'].map((motion) => [
    `Q1212: a single ${motion} bright pixel on black keeps the full travel estimate`,
    async (page) => {
      await surveyApp(page, { shots: nineShots(90), paused: true });
      await settleFirstSnapshot(page);
      await page.evaluate(async (motion) => {
        const frames = [];
        for (let x = 0; x < 32; x++) {
          const canvas = document.createElement('canvas');
          canvas.width = 32;
          canvas.height = 18;
          const g = canvas.getContext('2d');
          g.fillStyle = 'black';
          g.fillRect(0, 0, 32, 18);
          g.fillStyle = 'white';
          g.fillRect(motion === 'still' ? 8 : x, 9, 1, 1);
          frames.push(await new Promise((r) => canvas.toBlob(r)));
        }
        let next = 0;
        Object.defineProperty(globalThis.probe, 'snapshotFrame', {
          get: () => frames[next++ % frames.length],
          configurable: true,
        });
        globalThis.probe.travelMs = 6800;
        document.getElementById('keyAll').click();
      }, motion);
      await page.waitForFunction(() =>
        /^Pan \+90 .*moving/.test(document.getElementById('pose').textContent),
      );
      for (let i = 1; i <= 2; i++) {
        await page.clock.runFor(i === 1 ? 510 : 160);
        await page.waitForFunction(
          (n) => globalThis.probe.profiledSignals?.length >= n,
          i,
        );
      }
      await page.clock.runFor(6129);
      assert.equal((await cellState(page)).fresh, 0);
      assert.match((await cellState(page)).pose, /moving/);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.done ?? []),
        [],
      );
      await page.clock.runFor(1);
      await statusIs(page, /^All shots taken/);
      assert.deepEqual(await page.evaluate(() => globalThis.probe.done), ['A']);
    },
  ]),
  [
    "Q1213: tapping a survey cell during a peer's thumbnail refresh ends the survey",
    async (page) => {
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 0 : 90)),
        paused: true,
      });
      await settleFirstSnapshot(page);
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = true;
        document.getElementById('keyAll').click();
      });
      await page.waitForFunction(() => globalThis.probe.resumeProfiled);
      // A peer tab holds the picture lock and writes a thumbnail record, so
      // this tab receives a real storage event and starts refreshing.
      const peer = await holdPictureLock(page);
      await peer.evaluate(() =>
        localStorage.setItem(
          'gm-shotpics:' + location.origin + '/A:slot:9',
          'null',
        ),
      );
      await page.waitForFunction(
        () => document.getElementById('keyAll').disabled,
      );
      assert.equal(
        await page.locator('#grid [data-cell="1"]').isEnabled(),
        true,
      );
      await page.locator('#grid [data-cell="1"]').click();
      assert.equal(await page.locator('#grid').isHidden(), true);
      assert.equal(
        await page.evaluate(() => globalThis.probe.profiledSignals[0].aborted),
        true,
      );
      await page.evaluate(() => {
        globalThis.probe.holdProfiled = false;
        globalThis.probe.resumeProfiled();
      });
      await page.clock.runFor(5000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.travelRequests),
        [],
      );
      await peer.evaluate(() => globalThis.releasePictures());
    },
  ],
  [
    'Q1214: a shot beyond the measured limit is never pictured at the clamped stop',
    async (page) => {
      // Slot 1 is exactly at the +100 limit; slots 2 to 9 are at +600.
      await surveyApp(page, {
        shots: nineShots((n) => (n === 1 ? 100 : 600)),
        panLimit: 100,
        paused: true,
      });
      await settleFirstSnapshot(page);
      await settleShotPics(page);
      await page.evaluate(() => document.getElementById('keyAll').click());
      await page.waitForFunction(() => globalThis.probe.travelRequests.length);
      await page.clock.runFor(1000);
      await statusIs(page, /^(All|Only \d+ of 9|No) shots taken/);
      assert.match(
        (await cellState(page)).status,
        /^Only 1 of 9 shots taken\. 8 failed .*beyond the measured limits/,
      );
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.travelRequests.map((t) => t.dx),
        ),
        [100],
      );
      await assertAim(page, 100, 0);
      const state = await cellState(page);
      assert.equal(state.fresh, 1);
      assert.equal(
        await page
          .locator('#grid [data-cell="1"]')
          .evaluate((b) => b.classList.contains('fresh')),
        true,
      );
      await settleShotPics(page);
      const pics = await storedPics(page);
      assert.deepEqual(Object.keys(pics), ['1']);
      assert.equal(pics[1].pose, '100,0,');
      const current = page.locator('#keys [aria-current]');
      assert.equal(await current.count(), 1);
      assert.equal(await current.getAttribute('data-slot'), '1');
    },
  ],
];

// Observe only synthetic profiled pictures; keep native bitmaps to check closure.
async function observeStripPictures(page, failure = '', failAt = 2) {
  await page.evaluate(
    ({ failure, failAt }) => {
      const probe = globalThis.probe;
      const fetch = window.fetch;
      const decode = window.createImageBitmap;
      const pictures = new WeakMap();
      let count = 0;
      probe.stripBitmaps = [];
      probe.lateStripBitmaps = [];
      probe.stripDecodes = [];
      const gate = new Promise(
        (resolve) => (probe.releaseStripDecodes = resolve),
      );
      window.fetch = async (url, options) => {
        const response = await fetch(url, options);
        if (!/\/api\/snapshot\.jpg\?profile=/.test(url)) return response;
        const index = ++count;
        const blob = response.blob.bind(response);
        response.blob = async () => {
          const body =
            failure === 'decode error' && index >= failAt
              ? new Blob([])
              : await blob();
          pictures.set(body, index);
          return body;
        };
        return response;
      };
      window.createImageBitmap = (...args) => {
        const index = pictures.get(args[0]);
        if (!index) return decode(...args);
        const late = failure === 'timeout' && index >= failAt;
        const result = (late ? gate : Promise.resolve())
          .then(() => decode(...args))
          .then((bmp) => {
            (late ? probe.lateStripBitmaps : probe.stripBitmaps).push(bmp);
            return bmp;
          });
        probe.stripDecodes.push(result.catch(() => {}));
        return result;
      };
    },
    { failure, failAt },
  );
}

async function openTestStrips(page) {
  await page.keyboard.press('o');
  await page.locator('.sphereview').waitFor();
  await page.evaluate(() => globalThis.testOpenStrips());
}

const mediumReviewCases = [
  [
    'Q1468: twelve blank scan attempts and reload cannot grow unresolved receipts past the bridge window',
    async (page) => {
      await surveyApp(page, { aimPan: 0, isolate: 'strip', paused: true });
      await settleFirstSnapshot(page);
      await openTestStrips(page);
      await page.evaluate(() => {
        const fetch = window.fetch;
        const probe = globalThis.probe;
        probe.issuedTickets = [];
        probe.openTickets = [];
        window.fetch = async (url, options) => {
          const response = await fetch(url, options);
          if (!url.endsWith('/api/move')) return response;
          const ticket = probe.issuedTickets.length + 1;
          probe.issuedTickets.push(ticket);
          probe.openTickets.push(ticket);
          probe.openTickets = probe.openTickets.slice(-32);
          return Response.json({ ...(await response.json()), ticket });
        };
      });
      const sizes = [];
      const start = page.locator('.stripbar button').first();
      for (let attempt = 0; attempt < 12; attempt++) {
        await start.click();
        for (let tick = 0; tick < 80; tick++) {
          const note = await page.locator('.stripnote').textContent();
          if (
            /Too little image detail|Run Find limits/.test(note) &&
            (await start.textContent()) === 'Start'
          )
            break;
          await page.clock.fastForward(250);
          await page.clock.runFor(1);
        }
        const aim = await cachedAim(page, 'A');
        sizes.push(aim.stripSteps.length);
      }
      console.log(
        `Q1468 twelve attempts: unresolved counts ${sizes.join(', ')}`,
      );
      assert.deepEqual(sizes, Array(12).fill(3));
      assert.deepEqual(
        await page.evaluate(() => globalThis.probe.issuedTickets),
        [1, 2, 3],
      );
      assert.deepEqual(
        (await cachedAim(page, 'A')).stripSteps.map((s) => s.ticket),
        [1, 2, 3],
      );
      await page.reload();
      const connect = await openApp(page, false, false, 'strip');
      await connect('A');
      await aimReady(page);
      await openTestStrips(page);
      await page.getByRole('button', { name: /Start the strip scan/ }).click();
      assert.match(
        await page.locator('.stripnote').textContent(),
        /Run Find limits/,
      );
      assert.equal((await cachedAim(page, 'A')).stripSteps.length, 3);
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
    },
    180_000,
  ],
  ...[false, true, 'legacy'].map((captured) => [
    `Q1469: Tape restores ${captured} infrared metadata independently of opposite live polls`,
    async (page) => {
      await surveyApp(page, { aimPan: 0, isolate: 'ir-poll' });
      await settleFirstSnapshot(page);
      const poll = (on) =>
        page.evaluate((on) => {
          globalThis.probe.statusBody = JSON.stringify({
            night: 'auto',
            inNightVision: on,
          });
          return globalThis.testPollIR();
        }, on);
      const from = captured === true;
      await poll(from);
      await colorSnapshots(page, 'rgb(128, 128, 128)');
      await page.locator('#shot').click();
      await statusIs(page, /^Hold that frame/);
      if (captured === 'legacy') {
        await page.evaluate(async () => {
          const tape = await import('/tape.js');
          await tape.add({
            kind: 'image',
            blob: globalThis.probe.snapshotFrame,
            name: 'legacy.jpg',
          });
        });
        await page.evaluate(() => globalThis.testRenderTape());
      } else {
        await page.locator('#shotSave').click();
        await statusIs(page, /^Saved to the Tape/);
      }
      await poll(!from);
      await page.locator('#tab-tape').click();
      await page
        .locator('#tapeList')
        .getByRole('button', { name: 'View', exact: true })
        .click();
      const check = async () => {
        const pixel = await stagePixel(page);
        assert.ok(
          from
            ? pixel[0] - pixel[1] > 60
            : Math.max(...pixel) - Math.min(...pixel) <= 6,
          `Tape capture ${captured}: ${pixel}`,
        );
        assert.equal(await page.locator('#lastBar').isHidden(), true);
        assert.match(
          await page.locator('#snap').getAttribute('alt'),
          /^Saved Tape snapshot/,
        );
      };
      await check();
      await poll(from);
      await poll(!from);
      await check();
      // Re-saving a Tape view also keeps its capture metadata.
      await page.locator('#shotSave').click();
      await statusIs(page, /^Saved to the Tape/);
      assert.equal(
        await page.evaluate(
          async () => (await (await import('/tape.js')).list())[0].ir,
        ),
        from,
      );
    },
    30_000,
  ]),
  ...['timeout', 'decode error'].map((failure) => [
    `Q1470: calibration closes its first native bitmap after second-picture ${failure}`,
    async (page) => {
      await surveyApp(page, { aimPan: 0, isolate: 'strip', paused: true });
      await settleFirstSnapshot(page);
      await openTestStrips(page);
      await observeStripPictures(page, failure);
      await page.getByRole('button', { name: /Start the strip scan/ }).click();
      await page.waitForFunction(
        () => globalThis.probe.stripBitmaps.length === 1,
      );
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.stripBitmaps.map((b) => [b.width, b.height]),
        ),
        [[300, 150]],
      );
      for (let i = 0; i < 60; i++) {
        if (
          /^Strip scan failed/.test(
            await page.locator('.stripnote').textContent(),
          )
        )
          break;
        await page.clock.fastForward(1200);
        await page.clock.runFor(50);
      }
      assert.match(
        await page.locator('.stripnote').textContent(),
        /^Strip scan failed/,
      );
      assert.equal(
        await page.evaluate(() => globalThis.probe.stripDecodes.length),
        5,
      );
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.stripBitmaps.map((b) => [b.width, b.height]),
        ),
        [[0, 0]],
        'first calibration bitmap must be explicitly closed',
      );
      if (failure === 'timeout') {
        await page.evaluate(async () => {
          globalThis.probe.releaseStripDecodes();
          await Promise.all(globalThis.probe.stripDecodes);
        });
        assert.deepEqual(
          await page.evaluate(() =>
            globalThis.probe.lateStripBitmaps.map((b) => [b.width, b.height]),
          ),
          Array.from({ length: 4 }, () => [0, 0]),
        );
      }
    },
    40_000,
  ]),
  [
    'Q1471: keyboard Stop during the first calibration pause announces cancellation in the panel',
    async (page) => {
      await surveyApp(page, { aimPan: 0, isolate: 'strip', paused: true });
      await settleFirstSnapshot(page);
      await openTestStrips(page);
      await observeStripPictures(page);
      const start = page.getByRole('button', { name: /Start the strip scan/ });
      await start.click();
      await page.waitForFunction(
        () => globalThis.probe.stripBitmaps.length === 1,
      );
      await page.keyboard.press('Escape');
      await page.clock.runFor(1600);
      assert.equal(await start.textContent(), 'Start');
      assert.equal(
        await page.locator('.stripnote').textContent(),
        'Strip scan stopped. Partial coverage.',
      );
      assert.equal(
        await page.locator('#status').textContent(),
        'Strip scan stopped. Partial coverage.',
      );
      assert.deepEqual(
        await page.evaluate(() =>
          globalThis.probe.stripBitmaps.map((b) => [b.width, b.height]),
        ),
        [[0, 0]],
      );
      assert.equal(await page.evaluate(() => globalThis.probe.moves), 0);
    },
    30_000,
  ],
  [
    'Q1472: a failed connection switch followed by Forget retires the armed descriptor',
    async (page) => {
      const connect = await surveyApp(page, {
        aimPan: 0,
        isolate: 'refresh-retention',
        paused: true,
      });
      await settleFirstSnapshot(page);
      await nudgeRight(page);
      await page.waitForFunction(() => globalThis.testRefreshRetention().armed);
      await page.evaluate(() => {
        const fetch = window.fetch;
        window.fetch = (url, options) =>
          url.endsWith('/B/api/hello')
            ? Promise.reject(new TypeError('fixture connection unavailable'))
            : fetch(url, options);
      });
      await connect('B');
      await statusIs(page, /Nothing answered/);
      await page.locator('#forgetIce').evaluate((button) => button.click());
      await page.clock.fastForward(60_000);
      assert.deepEqual(
        await page.evaluate(() => globalThis.testRefreshRetention()),
        {
          timer: false,
          armed: false,
          discarded: false,
          disconnected: true,
        },
      );
    },
    30_000,
  ],
];
surveyRaceCases.push(...mediumReviewCases);

// Shared browser fixtures for the storage suite.
export {
  openApp,
  playBlueVideo,
  aimReady,
  cachedAim,
  nudgeRight,
  withAimBridge,
};

if (process.argv[1] === fileURLToPath(import.meta.url))
  await runSphereTests([...reloadCases, ...surveyRaceCases]);
